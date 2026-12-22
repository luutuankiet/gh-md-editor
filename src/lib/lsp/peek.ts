// The inline peek: Peek Definition and Find All References shown in a block
// under the line that asked, the way VS Code does it. The left pane is a real
// CodeMirror view carrying the main editor's theme and the file's language, so
// the code reads in the same colours as the code around it. It is editable:
// it shares its text with the file's tab when one is open (./doc-share), gets
// the language server's hover and lens, and Mod+S saves that file. Its
// editing keys, find box, gutters and display settings come from the same
// shared set as the main editor (../editor-core, ../editor-prefs). The
// right pane lists every location grouped by file; picking a row swaps the
// left pane to that file and line. Not the git change peek (`gmd-peek`), which
// is a different widget entirely.

import { StateField, StateEffect, Prec, EditorState, Text, Compartment, type Extension } from '@codemirror/state';
import {
  EditorView, Decoration, WidgetType, keymap, ViewPlugin, tooltips,
  type DecorationSet, type ViewUpdate,
} from '@codemirror/view';
import { history } from '@codemirror/commands';
import { searchPanelOpen, closeSearchPanel } from '@codemirror/search';
import { describeFor } from '../lang-detect';
import { editingCore, editingKeymap, editingTheme } from '../editor-core';
import { gutterExtensions, prefsExtensions, indentExtensions } from '../editor-prefs';
import { shareDoc, liveText, tabOwns, saveViaTab, fromShare } from './doc-share';
import { isAbsPath, lspFor, languageIdFor, referenceOnly, type Conn } from './client';
import { referencesLens } from './lens';
import { setCardHost } from './card-host';
import { lspDefinition, lspReferences, PATIENT_MS, type LspLoc } from './actions';
import { overviewRuler, wordSource, RULER_COLORS, type RulerSource } from '../cm-overview-ruler';
import { dotenvCloakArmed } from '../dotenv-cloak';
import { isDotenvFile } from '../lang-dotenv';
import { eolOf, splitLines, textOf, withEol, type Eol } from '../eol';

export interface PeekHit { path: string; line: number; text: string; cols?: [number, number][] }

export interface PeekSpec {
  at: number; // end of the line the widget hangs under
  kind: 'refs' | 'def';
  name: string; // the symbol, boxed in the preview when a hit carries no columns
  hits: PeekHit[]; // sorted by path, then line
  truncated?: boolean;
  // Where the symbol is defined, when the caller asked the server. References
  // open on the row at this spot, so the first thing read is the source.
  def?: { path: string; line: number; col?: number };
  here: string; // path of the outer buffer, whose live text is used for it
  theme: Extension; // the outer editor's theme bundle, so the colours match
}

// Right-click in the peeked code. The peek sends it as a bubbling, cancelable
// `gmd:peek-menu` event; the tab it hangs in shows its own menu for it and
// cancels the event. Nobody cancels: the browser's menu opens as usual.
export interface PeekMenu {
  x: number;
  y: number;
  view: EditorView;
  path: string;
  pos: number;
  inSel: boolean;
  // Null without a language server for the peeked file.
  run: ((act: 'def' | 'peek' | 'refs') => void) | null;
}
export const PEEK_MENU = 'gmd:peek-menu';

export const setPeek = StateEffect.define<PeekSpec | null>();

// How many lines of code the left pane shows at once, until the user drags
// the bottom edge; the dragged height (pixels of the body) is kept per browser.
const ROWS = 18;
// Each file's own line ending, kept so a save from the peek writes it back.
const eols = new Map<string, Eol>();
const HEAD = 24;
const GRIP = 5;
const HEIGHT_KEY = 'gmd:peek-height';
const MIN_BODY = 80;
// The list beside the code: 'show' or 'hide' once the user has toggled it with
// the header button, else shown only on a peek at least NARROW pixels wide.
// One hit always starts with the list hidden; the header names it already.
const LIST_KEY = 'gmd:peek-list';
const NARROW = 700;

function listPref(): boolean | null {
  const v = localStorage.getItem(LIST_KEY);
  return v === 'show' ? true : v === 'hide' ? false : null;
}

function maxBody() { return Math.max(MIN_BODY, Math.round(window.innerHeight * 0.8)); }

function bodyHeight(lineHeight: number) {
  const saved = Number(localStorage.getItem(HEIGHT_KEY));
  const h = Number.isFinite(saved) && saved > 0 ? saved : Math.round(ROWS * lineHeight);
  return Math.min(maxBody(), Math.max(MIN_BODY, h));
}

function openAt(path: string, line: number, word?: string, col?: [number, number]) {
  window.dispatchEvent(new CustomEvent('gmd:open-request', { detail: { kind: 'file', path, line, word, col } }));
}

function splitPath(path: string) {
  const cut = path.lastIndexOf('/');
  return { base: cut < 0 ? path : path.slice(cut + 1), dir: cut < 0 ? '' : shortDir(path.slice(0, cut)) };
}

// An installed package's folder is a long cache path whose head says nothing
// (`/home/u/.cache/uv/archive-v0/<hash>/lib/python3.12/site-packages/pkg`).
// Show it from the package-root folder on; the row's title keeps the full path.
function shortDir(dir: string): string {
  if (!isAbsPath(dir)) return dir;
  const m = /(?:^|\/)((?:site-packages|dist-packages|node_modules|typeshed)(?:\/.*)?)$/.exec(dir);
  if (m) return m[1];
  const segs = dir.split('/').filter(Boolean);
  return segs.length > 2 ? '…/' + segs.slice(-2).join('/') : dir;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const n = document.createElement(tag);
  n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

// Where the symbol sits on a hit's line: the server's columns when it sent
// them, else the first whole-word occurrence of the name.
function colsOf(hit: PeekHit, text: string, name: string): [number, number] | null {
  const c = hit.cols?.[0];
  if (c && c[1] > c[0]) return c;
  if (!name) return null;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?<![\\w$])${esc}(?![\\w$])`).exec(text);
  return m ? [m.index, m.index + name.length] : null;
}

// A row that declares, imports or assigns the symbol rather than only using
// it: a declaring keyword before the name with no `=` in between (so
// `const x = name` is a use), or an `=` right after it, past an optional type.
const DECL_BEFORE = /(?:^|[^\w$.])(?:import|from|def|class|function|func|fn|const|let|var|val|type|interface|enum|struct|trait|module)\b[^=]*$/;
const ASSIGN_AFTER = /^\s*(?::[^=;,)]*)?=(?![=>])/;
function declares(hit: PeekHit, name: string): boolean {
  const c = colsOf(hit, hit.text, name);
  return !!c && (DECL_BEFORE.test(hit.text.slice(0, c[0])) || ASSIGN_AFTER.test(hit.text.slice(c[1])));
}

// The row a references peek opens on, so the code pane shows the symbol's
// source first: the definition's row when it is among the hits; else, in the
// file shown first (the one asked from, when it has hits), the earliest row
// that declares, imports or assigns it; else the row under the caret
// (`caretLine`), then the first in the file asked from, as VS Code does.
// A definition peek's rows are the definitions already.
function initialSel(spec: PeekSpec, caretLine?: number): number {
  const hits = spec.hits;
  if (spec.kind === 'refs') {
    const d = spec.def;
    if (d) {
      const same = (h: PeekHit) => h.path === d.path && h.line === d.line;
      let i = hits.findIndex((h) => same(h) && (d.col == null || h.cols?.[0]?.[0] === d.col));
      if (i < 0) i = hits.findIndex(same);
      if (i >= 0) return i;
    }
    const shown = hits.some((h) => h.path === spec.here) ? spec.here : hits[0]?.path;
    const i = hits.findIndex((h) => h.path === shown && declares(h, spec.name));
    if (i >= 0) return i;
  }
  if (caretLine == null) return 0;
  let sel = hits.findIndex((h) => h.path === spec.here && h.line === caretLine);
  if (sel < 0) sel = hits.findIndex((h) => h.path === spec.here);
  return Math.max(0, sel);
}

// --- the left pane's target line and boxed word -----------------------------
const setMark = StateEffect.define<{ line: number; cols: [number, number] | null }>();
const markField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setMark)) continue;
      const { line, cols } = e.value;
      if (line < 1 || line > tr.state.doc.lines) { v = Decoration.none; continue; }
      const ln = tr.state.doc.line(line);
      const ranges = [Decoration.line({ class: 'cm-peekTarget' }).range(ln.from)];
      if (cols) {
        const from = Math.min(ln.to, ln.from + cols[0]);
        const to = Math.min(ln.to, ln.from + cols[1]);
        if (to > from) ranges.push(Decoration.mark({ class: 'cm-peekMatch' }).range(from, to));
      }
      v = Decoration.set(ranges);
    }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// The peek's own surface. Selectors start below the outer editor's scope class,
// so they outrank the single-class theme rules the nested view inherits.
const innerTheme = EditorView.theme({
  '&': { height: '100%' },
  '.cm-scroller': { overflow: 'auto' },
});

// The target line on the peek's own overview ruler, beside the built-in lanes.
const peekRulerSource: RulerSource = (state) => {
  const out: ReturnType<RulerSource> = [];
  state.field(markField, false)?.between(0, state.doc.length, (from) => {
    out.push({ from, lane: 'center', color: RULER_COLORS.matchCurrent });
  });
  return out.slice(0, 1);
};

// Pixels of the box around the body: header, the resize grip, the borders.
const CHROME = HEAD + GRIP + 4;

interface Group { path: string; base: string; dir: string; hits: number[] }

class Peek {
  dom: HTMLElement;
  private head: HTMLElement;
  private list: HTMLElement | null = null;
  private inner: EditorView | null = null;
  // Holds the inner editor's cards, beside the outer editor: inside the box
  // the outer editor's later lines are painted over them.
  private cards = el('div', 'cm-peekCards');
  private innerPath: string | null = null;
  private seq = 0;
  private groups: Group[];
  private body: HTMLElement;
  private width = 0;
  private listShown = false;
  private sizeWatch: ResizeObserver | null = null;

  constructor(readonly spec: PeekSpec, readonly st: UiState, readonly outer: EditorView) {
    const box = el('div', 'cm-peekW');
    box.contentEditable = 'false';
    box.style.height = `${CHROME + bodyHeight(outer.defaultLineHeight)}px`;
    this.head = el('div', 'cm-peekHead');
    const body = el('div', 'cm-peekBody');
    this.body = body;
    const left = el('div', 'cm-peekCode');
    body.append(left);
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      left.addEventListener(type, () => { this.held = null; }, { capture: true, passive: true });
    }

    const by = new Map<string, number[]>();
    spec.hits.forEach((h, i) => {
      const arr = by.get(h.path);
      if (arr) arr.push(i);
      else by.set(h.path, [i]);
    });
    this.groups = [...by].map(([path, hits]) => ({ path, ...splitPath(path), hits }));

    // A single definition needs no list: the header already names where it is.
    if (spec.kind === 'refs' || spec.hits.length > 1) {
      this.list = el('div', 'cm-peekList');
      this.list.tabIndex = 0;
      this.list.addEventListener('keydown', (e) => this.listKey(e));
      body.append(this.list);
    }
    const grip = el('div', 'cm-peekGrip');
    grip.title = 'Drag to resize';
    grip.addEventListener('pointerdown', (e) => this.drag(e, grip));
    box.append(this.head, body, grip);
    this.dom = box;

    // The box sits inside the outer editor's DOM, so without this every
    // pointer move over the peek also reaches the outer editor's hover
    // handling. That editor reads a move over a widget as a hover on the line
    // the widget hangs from, so it opened its own card for that line next to
    // the peek's card. The card then stayed put: the pointer never left the
    // outer editor, and the peek's own card counts as inside it. Moves stop
    // here, after the peek's editor has seen them, and entering the box tells
    // the outer editor the pointer has left, which closes its card and drops
    // a hover it was about to open.
    // A move with a button held is a drag, which CodeMirror follows from the
    // document, so those still go through.
    box.addEventListener('mousemove', (e) => { if (e.buttons === 0) e.stopPropagation(); });
    // Escape in the find box closes the box (the search panel's own binding)
    // and then bubbles; it ends here so nothing further up acts on it too.
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.stopPropagation(); });
    box.addEventListener('mouseenter', () => {
      outer.dom.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: null }));
    });

    this.inner = new EditorView({
      parent: left,
      state: EditorState.create({ doc: '' }),
    });
    (outer.dom.parentElement ?? document.body).append(this.cards);
    setCardHost(this.inner, this.cards);
    this.followWrap();
    this.renderList();
    // The width decides whether the list shows by default, so follow it as the
    // window or the panes around the editor resize.
    this.width = parseFloat(outer.dom.style.getPropertyValue('--gmd-peek-w')) || outer.scrollDOM.clientWidth;
    this.applyList();
    this.sizeWatch = new ResizeObserver((es) => {
      const w = es[0]?.contentRect.width;
      if (!w || w === this.width) return;
      this.width = w;
      this.applyList();
    });
    this.sizeWatch.observe(box);
    void this.select(st.sel, false);
  }

  // Whether the location list shows beside the code; see LIST_KEY.
  private wantList(): boolean {
    if (!this.list) return false;
    if (this.st.list != null) return this.st.list;
    if (this.spec.hits.length <= 1) return false;
    return listPref() ?? this.width >= NARROW;
  }

  private applyList() {
    const on = this.wantList();
    if (on === this.listShown && this.head.childElementCount) return;
    const hadFocus = !!this.list && this.list.contains(document.activeElement);
    this.listShown = on;
    this.body.classList.toggle('cm-peekNoList', !on);
    this.renderHead();
    if (on) this.list?.querySelector('.cm-peekHit.sel')?.scrollIntoView({ block: 'nearest' });
    else if (hadFocus) this.inner?.focus();
  }

  // The header button: remembered for this peek, and for every later peek with
  // more than one location.
  private toggleList() {
    const on = !this.listShown;
    this.st.list = on;
    if (this.spec.hits.length > 1) {
      try { localStorage.setItem(LIST_KEY, on ? 'show' : 'hide'); } catch { /* quota */ }
    }
    this.applyList();
    if (on) this.list?.focus();
  }

  get estimatedHeight() {
    return CHROME + bodyHeight(this.outer.defaultLineHeight);
  }

  // Dragging the bottom edge sets the height of every peek from now on.
  private drag(e: PointerEvent, grip: HTMLElement) {
    if (e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const y0 = e.clientY;
    const h0 = this.dom.getBoundingClientRect().height - CHROME;
    let body = h0;
    const move = (m: PointerEvent) => {
      body = Math.min(maxBody(), Math.max(MIN_BODY, Math.round(h0 + m.clientY - y0)));
      this.dom.style.height = `${CHROME + body}px`;
      this.remeasure();
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      try { localStorage.setItem(HEIGHT_KEY, String(body)); } catch { /* quota */ }
      this.remeasure();
      this.inner?.requestMeasure();
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  }

  // requestMeasure alone re-reads line heights only when the content's own
  // height changed, and a short file is held at the editor's min-height, so
  // a resized peek left the gutter and every click below it off by the
  // difference. The flag is CodeMirror's own "content was redrawn" marker.
  private remeasure() {
    const vs = (this.outer as unknown as { viewState?: { mustMeasureContent?: boolean | string } }).viewState;
    if (vs && !vs.mustMeasureContent) vs.mustMeasureContent = true;
    this.outer.requestMeasure();
  }

  // Opening a location in the main editor ends the peek, as in VS Code. The
  // location opens even when unsaved peek edits keep the peek up.
  private openOut(path: string, line: number, word?: string, col?: [number, number]) {
    if (confirmDiscard(this.st)) this.outer.dispatch({ effects: setPeek.of(null) });
    openAt(path, line, word, col);
  }

  close() {
    if (!confirmDiscard(this.st)) return;
    this.outer.dispatch({ effects: setPeek.of(null) });
    this.outer.focus();
  }

  // Replaces this peek with another one hanging at the same line.
  private move(next: Omit<PeekSpec, 'at'>) {
    const at = this.outer.state.field(field, false)?.at ?? this.spec.at;
    const spec = { ...next, at };
    // Unsaved edits to files with no tab travel with the peek.
    ui.set(spec, { sel: initialSel(spec), folded: new Set(), cache: this.st.cache, mtime: this.st.mtime, dirty: this.st.dirty });
    this.outer.dispatch({ effects: setPeek.of(spec) });
  }

  private ls: { conn: Conn; uri: string } | null = null;
  private lspSlot = new Compartment();
  private wrapSlot = new Compartment();
  private wrapWatch: MutationObserver | null = null;
  private wrapped = false;

  private outerWraps(): boolean {
    return this.outer.contentDOM.classList.contains('cm-lineWrapping');
  }

  // Word wrap is the tab's: Alt+Z, the palette command and the setting all
  // reconfigure the outer editor, which shows as its content class. Reading
  // that only when the peek opened left the peek stuck on whatever the tab had
  // then, with no way to flip it.
  private followWrap() {
    this.wrapped = this.outerWraps();
    this.wrapWatch = new MutationObserver(() => {
      const on = this.outerWraps();
      if (on === this.wrapped || !this.inner) return;
      this.wrapped = on;
      this.inner.dispatch({ effects: this.wrapSlot.reconfigure(on ? EditorView.lineWrapping : []) });
    });
    this.wrapWatch.observe(this.outer.contentDOM, { attributes: true, attributeFilter: ['class'] });
  }
  private lspSeq = 0;
  // Bumped by every go to definition inside the peek, so a slow answer for an
  // older click is dropped.
  private defSeq = 0;

  // Hover, completion and the references lens for the file in the left pane,
  // when a running server covers it.
  private async attachLsp(path: string) {
    const seq = ++this.lspSeq;
    this.ls = null;
    const got = await lspFor(path).catch(() => null);
    if (seq !== this.lspSeq || !got || !this.inner || this.innerPath !== path) return;
    this.ls = { conn: got.conn, uri: got.uri };
    const open = (_v: EditorView, _pos: number, name: string, locs: LspLoc[]) => {
      void hitsFromLocs(locs).then((hits) => {
        if (hits.length) this.move({ ...this.spec, kind: 'refs', name, hits, truncated: false });
      });
    };
    this.inner.dispatch({
      effects: this.lspSlot.reconfigure([got.extension, referencesLens({ conn: got.conn, uri: got.uri, open })]),
    });
  }

  // Mod+click or Alt+F12 on a symbol in the left pane: the peek moves to its
  // definition. F12 (`full`) opens the definition in its own tab instead.
  private async gotoDef(v: EditorView, pos: number, full = false) {
    const ls = this.ls;
    if (!ls) return;
    // A slow server (a first ty query on a fresh environment) is waited on
    // like the tab's own go to definition; a newer click, or the peek moving
    // to another file, ends the wait.
    const seq = ++this.defSeq;
    const path = this.innerPath;
    const current = () => seq === this.defSeq && this.innerPath === path && this.ls === ls;
    const hit = (await lspDefinition(ls.conn, ls.uri, v, pos, { totalMs: PATIENT_MS, onSlow: current }).catch(() => []))[0];
    if (!hit || !current()) return;
    const w = v.state.wordAt(pos);
    const end = hit.endLine === hit.line ? hit.endCol : hit.col;
    if (full) { this.openOut(hit.path, hit.line, undefined, [hit.col, end]); return; }
    this.move({
      ...this.spec,
      kind: 'def',
      name: w ? v.state.sliceDoc(w.from, w.to) : '',
      hits: [{ path: hit.path, line: hit.line, text: '', cols: [[hit.col, end]] }],
      truncated: false,
    });
  }

  // Shift+F12 in the left pane: the peek shows the references of the symbol
  // under the caret, as a peek inside VS Code's peek does.
  private async refsAt(v: EditorView, pos: number) {
    const ls = this.ls;
    if (!ls) return;
    const w = v.state.wordAt(pos);
    const defP = definitionInGrace(lspDefinition(ls.conn, ls.uri, v, pos).then((d) => d[0] ?? null));
    const locs = await lspReferences(ls.conn, ls.uri, v, pos).catch(() => [] as LspLoc[]);
    const def = await defP();
    const hits = await hitsFromLocs(withDefinition(locs, def));
    if (!hits.length) return;
    this.move({ ...this.spec, kind: 'refs', name: w ? v.state.sliceDoc(w.from, w.to) : this.spec.name, hits, truncated: false, def: def ?? undefined });
  }

  // F4 / Shift+F4: the next or previous location, wrapping, as VS Code's
  // Go to Next / Previous Reference. Walks the rows on screen; a folded group
  // is skipped, and a peek with no list walks every hit.
  step(dir: 1 | -1) {
    const vis = this.listShown ? this.visible() : this.spec.hits.map((_, i) => i);
    if (!vis.length) return;
    const at = vis.indexOf(this.st.sel);
    const next = at < 0 ? 0 : (at + dir + vis.length) % vis.length;
    void this.select(vis[next]);
  }

  // Mod+S: through the file's tab when one is open (that is what clears its
  // dirty dot), else straight to disk with the same conflict check the tab uses.
  private async save(path: string) {
    if (tabOwns(path)) { saveViaTab(path); return; }
    const inner = this.inner;
    if (!inner || this.innerPath !== path) return;
    const content = withEol(inner.state.doc, eols.get(path) ?? '\n');
    const put = (baseMtimeMs?: number) => fetch('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, content, baseMtimeMs }),
    });
    try {
      let r = await put(this.st.mtime.get(path));
      if (r.status === 409) {
        const j = (await r.json()) as { mtimeMs?: number };
        if (!confirm(`${path} changed on disk since the peek loaded it. Overwrite it?`)) return;
        r = await put(j.mtimeMs);
      }
      if (!r.ok) { alert(`Could not save ${path}`); return; }
      const j = (await r.json()) as { mtimeMs?: number };
      if (typeof j.mtimeMs === 'number') this.st.mtime.set(path, j.mtimeMs);
      this.st.dirty.delete(path);
      window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
    } catch {
      alert(`Could not save ${path}`);
    }
  }

  focus() {
    if (this.list && this.listShown) this.list.focus();
    else this.inner?.focus();
  }

  private renderHead() {
    const hit = this.spec.hits[this.st.sel];
    const { base, dir } = splitPath(hit?.path ?? '');
    const h = this.head;
    h.textContent = '';
    const title = el('span', 'cm-peekTitle');
    title.title = 'Double-click to open';
    title.ondblclick = () => hit && this.openOut(hit.path, hit.line, this.spec.name);
    title.append(el('span', 'cm-peekBase', base));
    if (dir) title.append(el('span', 'cm-peekDir', dir));
    const n = this.spec.hits.length;
    title.append(el('span', 'cm-peekKind', this.spec.kind === 'refs'
      ? ` - References (${n}${this.spec.truncated ? '+' : ''})`
      : n > 1 ? ` - Definitions (${n})` : ' - Definition'));
    h.append(title);
    // With the list hidden, the header carries the way between locations.
    if (!this.listShown && n > 1) {
      const nav = el('span', 'cm-peekNav');
      const prev = el('span', 'cm-peekBtn', '‹');
      prev.title = 'Previous location (Shift+F4)';
      prev.onclick = () => this.step(-1);
      const next = el('span', 'cm-peekBtn', '›');
      next.title = 'Next location (F4)';
      next.onclick = () => this.step(1);
      const pick = el('select', 'cm-peekPick');
      pick.title = 'Go to a location';
      this.spec.hits.forEach((x, i) => {
        const o = el('option', '', `${splitPath(x.path).base}:${x.line}  ${x.text.trim()}`);
        o.value = String(i);
        pick.append(o);
      });
      pick.value = String(this.st.sel);
      pick.onchange = () => void this.select(Number(pick.value));
      // The picker shows only the position; the open menu lists every row.
      const pos = el('span', 'cm-peekPos', `${this.st.sel + 1}/${n}`);
      const wrap = el('span', 'cm-peekPickWrap');
      wrap.append(pos, pick);
      nav.append(prev, wrap, next);
      h.append(nav);
    }
    if (this.list) {
      const tog = el('span', this.listShown ? 'cm-peekBtn cm-peekTog on' : 'cm-peekBtn cm-peekTog', '☰');
      tog.title = this.listShown ? 'Hide the location list' : 'Show the location list';
      tog.onclick = () => this.toggleList();
      h.append(tog);
    }
    const close = el('span', 'cm-peekClose', '✕');
    close.title = 'Close (Escape)';
    close.onclick = () => this.close();
    h.append(close);
  }

  private renderList() {
    const list = this.list;
    if (!list) return;
    list.textContent = '';
    for (const g of this.groups) {
      const folded = this.st.folded.has(g.path);
      const row = el('div', 'cm-peekFile');
      row.append(
        el('span', folded ? 'cm-peekChev folded' : 'cm-peekChev', '⌄'),
        el('span', 'cm-peekFileBase', g.base),
        el('span', 'cm-peekFileDir', g.dir),
        el('span', 'cm-peekCount', String(g.hits.length)),
      );
      row.title = g.path;
      row.onclick = () => { this.toggle(g.path); list.focus(); };
      list.append(row);
      if (folded) continue;
      for (const i of g.hits) {
        const h = this.spec.hits[i];
        const r = el('div', i === this.st.sel ? 'cm-peekHit sel' : 'cm-peekHit');
        r.dataset.i = String(i);
        // Leading indentation dropped so the matched word sits as far left as
        // the list can put it.
        const lead = h.text.length - h.text.trimStart().length;
        const c = colsOf(h, h.text, this.spec.name);
        const from = c ? Math.max(lead, c[0]) : lead;
        const to = c ? Math.max(from, c[1]) : from;
        r.append(
          // Two hits on one line read as a duplicate row without the number.
          el('span', 'cm-peekHitLine', String(h.line)),
          document.createTextNode(h.text.slice(lead, from)),
          el('mark', 'cm-peekHitMark', h.text.slice(from, to)),
          document.createTextNode(h.text.slice(to)),
        );
        r.title = `${h.path}:${h.line} - Enter or double-click to open`;
        r.onclick = () => { void this.select(i); list.focus(); };
        r.ondblclick = () => this.openOut(h.path, h.line, this.spec.name);
        list.append(r);
      }
    }
    list.querySelector('.cm-peekHit.sel')?.scrollIntoView({ block: 'nearest' });
  }

  // Moves the highlight without rebuilding the rows: a rebuild between the two
  // clicks of a double-click removes the row under the pointer, and the
  // browser then never fires the dblclick that opens the location.
  private markSel() {
    const list = this.list;
    if (!list) return;
    const row = list.querySelector(`.cm-peekHit[data-i="${this.st.sel}"]`);
    if (!row) { this.renderList(); return; }
    list.querySelector('.cm-peekHit.sel')?.classList.remove('sel');
    row.classList.add('sel');
    row.scrollIntoView({ block: 'nearest' });
  }

  private toggle(path: string) {
    if (this.st.folded.has(path)) this.st.folded.delete(path);
    else this.st.folded.add(path);
    this.renderList();
  }

  // Arrow keys walk what is on screen; a hit inside a folded group is not.
  private visible(): number[] {
    return this.groups.filter((g) => !this.st.folded.has(g.path)).flatMap((g) => g.hits);
  }

  private listKey(e: KeyboardEvent) {
    const k = e.key;
    if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); return; }
    const hit = this.spec.hits[this.st.sel];
    if (k === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (hit) this.openOut(hit.path, hit.line, this.spec.name);
      return;
    }
    if (k === 'F4') {
      e.preventDefault();
      e.stopPropagation();
      this.step(e.shiftKey ? -1 : 1);
      return;
    }
    // Tab moves to the code pane; Mod+clicking or clicking a row moves back.
    if (k === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      this.inner?.focus();
      return;
    }
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      if (!hit) return;
      const folded = this.st.folded.has(hit.path);
      if (k === 'ArrowLeft' ? !folded : folded) this.toggle(hit.path);
      return;
    }
    if (k !== 'ArrowDown' && k !== 'ArrowUp') return;
    e.preventDefault();
    e.stopPropagation();
    const vis = this.visible();
    if (!vis.length) return;
    const at = vis.indexOf(this.st.sel);
    const next = at < 0 ? 0 : (at + (k === 'ArrowDown' ? 1 : vis.length - 1)) % vis.length;
    void this.select(vis[next]);
  }

  // An open editor's live text first, then this peek's own edited copy, then disk.
  private async text(path: string): Promise<string | null> {
    const live = liveText(path);
    if (live != null) return live;
    if (path === this.spec.here) return this.outer.state.doc.toString();
    const hit = this.st.cache.get(path);
    if (hit !== undefined) return hit;
    try {
      const j = (await (await fetch(`/api/file?path=${encodeURIComponent(path)}`)).json()) as {
        content?: string; mtimeMs?: number;
      };
      if (typeof j.content !== 'string') return null;
      this.st.cache.set(path, j.content);
      if (typeof j.mtimeMs === 'number') this.st.mtime.set(path, j.mtimeMs);
      return j.content;
    } catch {
      return null;
    }
  }

  private innerExtensions(lang: Extension, path: string, doc: Text): Extension {
    const langId = languageIdFor(path);
    // A library file (a uv cache, or site-packages in a venv no server's folder
    // holds) is for reading: Mod+S must never write into an installed package.
    const libFile = referenceOnly(path);
    return [
      EditorState.readOnly.of(libFile),
      // Line numbers and fold arrows, as settings.json has them.
      gutterExtensions(),
      history(),
      // Active line, cursor, brackets, guides, whitespace and rulers from
      // settings.json. Its drawSelection matters beyond the setting: the outer
      // editor's drawSelection hides the native caret and selection in every
      // .cm-line below it, these included, so this pane draws its own.
      prefsExtensions(langId),
      indentExtensions(langId, doc),
      // Wrapped when the editor it hangs in is, and kept in step with it.
      this.wrapSlot.of(this.outerWraps() ? EditorView.lineWrapping : []),
      this.spec.theme,
      editingTheme,
      innerTheme,
      tooltips({ parent: this.cards }),
      lang,
      // .env values covered, as in the main editor; the file name decides.
      dotenvCloakArmed(isDotenvFile(path.slice(path.lastIndexOf('/') + 1))),
      markField,
      overviewRuler([peekRulerSource, wordSource]),
      shareDoc(path, 'peek'),
      this.lspSlot.of([]),
      Prec.highest(keymap.of([
        // As in VS Code: the first Escape closes the find box, the next the peek.
        { key: 'Escape', run: (v) => { if (searchPanelOpen(v.state)) closeSearchPanel(v); else this.close(); return true; } },
        { key: 'Mod-s', preventDefault: true, run: () => { if (!libFile) void this.save(path); return true; } },
        { key: 'F4', preventDefault: true, run: () => { this.step(1); return true; } },
        { key: 'Shift-F4', preventDefault: true, run: () => { this.step(-1); return true; } },
        { key: 'F12', preventDefault: true, run: (v) => { void this.gotoDef(v, v.state.selection.main.head, true); return true; } },
        { key: 'Alt-F12', preventDefault: true, run: (v) => { void this.gotoDef(v, v.state.selection.main.head); return true; } },
        ...['Shift-F12', 'Shift-Alt-F12'].map((key) => ({
          key, preventDefault: true, run: (v: EditorView) => { void this.refsAt(v, v.state.selection.main.head); return true; },
        })),
      ])),
      // The main editor's keys: expand / shrink selection, multi-cursor, find
      // (Mod+F, F3, Enter in the box), comment, indent, fold, undo.
      editingCore(),
      editingKeymap(),
      // A file with no open tab keeps its edits here until saved or discarded.
      EditorView.updateListener.of((u) => {
        if (u.heightChanged && !u.docChanged && this.held != null && this.held <= u.state.doc.lines) {
          u.view.dispatch({ effects: this.reveal(u.view, u.state.doc.line(this.held).from) });
        }
        if (!u.docChanged || tabOwns(path)) return;
        this.st.cache.set(path, withEol(u.state.doc, eols.get(path) ?? '\n'));
        if (!u.transactions.some((tr) => tr.annotation(fromShare))) this.st.dirty.add(path);
      }),
      // Escape is handled above; stopping it here keeps the same keystroke from
      // also reaching a panel listener further up the page.
      EditorView.domEventHandlers({
        keydown: (e) => { if (e.key === 'Escape') e.stopPropagation(); return false; },
        mousedown: (e, v) => {
          if (e.button !== 0 || !(e.metaKey || e.ctrlKey) || !this.ls) return false;
          const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
          if (pos == null) return false;
          e.preventDefault();
          void this.gotoDef(v, pos);
          return true;
        },
        contextmenu: (e, v) => {
          const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
          if (pos == null) return false;
          const inSel = v.state.selection.ranges.some((r) => !r.empty && pos >= r.from && pos <= r.to);
          const at = inSel ? v.state.selection.main.head : pos;
          const run = !this.ls ? null : (act: 'def' | 'peek' | 'refs') => {
            if (act === 'refs') void this.refsAt(v, at);
            else void this.gotoDef(v, at, act === 'def');
          };
          const detail: PeekMenu = { x: e.clientX, y: e.clientY, view: v, path, pos: at, inSel, run };
          const shown = !this.dom.dispatchEvent(new CustomEvent(PEEK_MENU, { detail, bubbles: true, cancelable: true }));
          if (!shown) return false;
          e.preventDefault();
          if (!inSel) v.dispatch({ selection: { anchor: pos } });
          return true;
        },
        // As in VS Code, a double-click in the peeked file opens it in its own
        // editor with the clicked word selected. It goes by column, not by
        // word: a word makes the opener jump to that symbol's declaration.
        dblclick: (e, v) => {
          if (e.button !== 0) return false;
          const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
          if (pos == null) return false;
          const ln = v.state.doc.lineAt(pos);
          const w = v.state.wordAt(pos) ?? { from: pos, to: pos };
          this.openOut(path, ln.number, undefined, [w.from - ln.from, w.to - ln.from]);
          return true;
        },
      }),
    ];
  }

  async select(i: number, rerender = true) {
    const hit = this.spec.hits[i];
    if (!hit) return;
    this.st.sel = i;
    this.renderHead();
    if (rerender) this.markSel();
    const seq = ++this.seq;
    const inner = this.inner;
    if (!inner) return;
    if (this.innerPath !== hit.path) {
      const content = await this.text(hit.path);
      if (seq !== this.seq || !this.inner) return;
      const desc = describeFor(hit.path);
      let lang: Extension = [];
      if (desc) {
        try { lang = desc.support ?? (await desc.load()); } catch { /* plain text */ }
      }
      if (seq !== this.seq || !this.inner) return;
      const raw = content ?? `Could not load ${hit.path}`;
      eols.set(hit.path, eolOf(raw));
      const doc = textOf(raw);
      inner.setState(EditorState.create({ doc, extensions: this.innerExtensions(lang, hit.path, doc) }));
      this.innerPath = hit.path;
      void this.attachLsp(hit.path);
    }
    const doc = inner.state.doc;
    const n = Math.max(1, Math.min(hit.line, doc.lines));
    const ln = doc.line(n);
    const cols = colsOf(hit, ln.text, this.spec.name);
    inner.dispatch({
      effects: [
        setMark.of({ line: n, cols }),
        this.reveal(inner, ln.from),
      ],
      selection: { anchor: ln.from + (cols?.[0] ?? 0) },
    });
    this.held = n;
  }

  // A few lines of context above the target, as VS Code leaves.
  private reveal(inner: EditorView, pos: number) {
    return EditorView.scrollIntoView(pos, { y: 'start', yMargin: 4 * inner.defaultLineHeight });
  }

  // The line kept in place until the reader scrolls, clicks or types in the
  // code. The `N references` rows arrive after the first reveal, one above
  // every declaration in the file, and pushed a target far down a file out of
  // the pane.
  private held: number | null = null;

  destroy() {
    this.seq++;
    this.lspSeq++;
    this.wrapWatch?.disconnect();
    this.wrapWatch = null;
    this.sizeWatch?.disconnect();
    this.sizeWatch = null;
    this.inner?.destroy();
    this.inner = null;
    this.cards.remove();
  }
}

// What survives the widget being torn down and rebuilt, which CodeMirror does
// whenever the line it hangs under scrolls out of the viewport and back.
// `cache` doubles as the edited copy of a file with no open tab; `dirty` names
// the ones not yet saved.
interface UiState {
  sel: number;
  folded: Set<string>;
  cache: Map<string, string>;
  mtime: Map<string, number>;
  dirty: Set<string>;
  list?: boolean; // the header button's choice for this peek
}
const ui = new WeakMap<PeekSpec, UiState>();

function confirmDiscard(st: UiState | undefined): boolean {
  if (!st?.dirty.size) return true;
  if (!confirm(`Discard unsaved peek edits to ${[...st.dirty].join(', ')}?`)) return false;
  st.dirty.clear();
  return true;
}

class PeekWidget extends WidgetType {
  private peek: Peek | null = null;
  constructor(readonly spec: PeekSpec) { super(); }
  eq(o: PeekWidget) { return o.spec === this.spec; }
  get estimatedHeight() { return CHROME + bodyHeight(19); }
  toDOM(view: EditorView) {
    let st = ui.get(this.spec);
    const first = !st;
    if (!st) {
      const line = view.state.doc.lineAt(Math.min(this.spec.at, view.state.doc.length)).number;
      st = { sel: initialSel(this.spec, line), folded: new Set(), cache: new Map(), mtime: new Map(), dirty: new Set() };
      ui.set(this.spec, st);
    }
    this.peek = new Peek(this.spec, st, view);
    const p = this.peek;
    if (first) setTimeout(() => { if (p.dom.isConnected) p.focus(); }, 0);
    return p.dom;
  }
  destroy() { this.peek?.destroy(); this.peek = null; }
  // Clicks and keys inside belong to the peek, not to the outer editor.
  ignoreEvent() { return true; }
}

// Edits keep the peek open (the peek itself edits the same text): the line it
// hangs under is mapped through them and snapped back to that line's end, while
// the widget stays the same object so its pane and caret survive.
const field = StateField.define<{ spec: PeekSpec; at: number } | null>({
  create: () => null,
  update(v, tr) {
    if (v && tr.docChanged) {
      const at = tr.state.doc.lineAt(tr.changes.mapPos(v.at, 1)).to;
      v = { spec: v.spec, at };
    }
    for (const e of tr.effects) if (e.is(setPeek)) v = e.value ? { spec: e.value, at: e.value.at } : null;
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) =>
    v ? Decoration.set([Decoration.widget({ widget: new PeekWidget(v.spec), block: true, side: 1 }).range(v.at)]) : Decoration.none),
});

// The peek spans the visible width rather than the content's, which on a file
// with long lines is far wider than the screen and would push the list and the
// close button out of sight. Sticky against the scroller, beside the gutter.
const widthSync = ViewPlugin.fromClass(class {
  constructor(v: EditorView) { this.sync(v); }
  update(u: ViewUpdate) { if (u.geometryChanged || u.viewportChanged) this.sync(u.view); }
  sync(v: EditorView) {
    v.requestMeasure({
      read: () => {
        const g = v.dom.querySelector('.cm-gutters') as HTMLElement | null;
        return { w: v.scrollDOM.clientWidth, g: g?.offsetWidth ?? 0 };
      },
      write: (m) => {
        v.dom.style.setProperty('--gmd-peek-w', `${Math.max(200, m.w - m.g)}px`);
        v.dom.style.setProperty('--gmd-peek-left', `${m.g}px`);
      },
    });
  }
});

const accent = '#4daafc';
const theme = EditorView.baseTheme({
  '.cm-peekW': {
    position: 'sticky',
    left: 'var(--gmd-peek-left, 0)',
    width: 'var(--gmd-peek-w, 100%)',
    boxSizing: 'border-box',
    // No vertical margin: CodeMirror measures a block widget by its border
    // box, so a margin pushes every line below off its gutter number.
    borderTop: `2px solid ${accent}`,
    borderBottom: `2px solid ${accent}`,
    display: 'flex',
    flexDirection: 'column',
    fontFamily: 'system-ui, sans-serif',
    fontSize: '13px',
    whiteSpace: 'normal',
    cursor: 'default',
  },
  '&dark .cm-peekW': { backgroundColor: '#252526', color: '#cccccc', colorScheme: 'dark' },
  '&light .cm-peekW': { backgroundColor: '#f3f3f3', color: '#333333', colorScheme: 'light' },
  '.cm-peekHead': {
    flex: `0 0 ${HEAD}px`,
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '0 8px 0 12px',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
  },
  '&dark .cm-peekHead': { backgroundColor: '#1f2a36', borderBottom: '1px solid #2b3b4f' },
  '&light .cm-peekHead': { backgroundColor: '#e4eef8', borderBottom: '1px solid #c8d8e8' },
  '.cm-peekTitle': { flex: '1 1 auto', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis' },
  '.cm-peekBase': { fontWeight: '600' },
  '.cm-peekDir': { marginLeft: '6px', opacity: '0.6' },
  '.cm-peekKind': { opacity: '0.9' },
  '.cm-peekClose': { flex: '0 0 auto', cursor: 'pointer', padding: '0 4px', opacity: '0.8' },
  '.cm-peekClose:hover': { opacity: '1' },
  '.cm-peekBody': { flex: '1 1 auto', display: 'flex', minHeight: '0' },
  '.cm-peekCode': { flex: '1 1 65%', minWidth: '0', height: '100%' },
  // The code keeps the editor theme's own background, so it reads exactly like
  // the file around it; the blue borders and header frame it as a peek.
  '.cm-peekCode .cm-editor': { height: '100%' },
  '.cm-peekCode .cm-editor.cm-focused': { outline: 'none' },
  '&dark .cm-peekCode .cm-peekTarget': { backgroundColor: 'rgba(255, 255, 255, 0.11)' },
  '&light .cm-peekCode .cm-peekTarget': { backgroundColor: 'rgba(0, 0, 0, 0.10)' },
  '.cm-peekCode .cm-peekMatch': {
    backgroundColor: 'rgba(234, 92, 0, 0.33)',
    outline: '1px solid #f38518',
  },
  '.cm-peekGrip': { flex: `0 0 ${GRIP}px`, cursor: 'ns-resize', touchAction: 'none' },
  '&dark .cm-peekGrip:hover': { backgroundColor: accent },
  '&light .cm-peekGrip:hover': { backgroundColor: accent },
  // Header buttons: list toggle, and previous / position / next with it hidden.
  '.cm-peekNav': { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: '2px' },
  '.cm-peekBtn': { flex: '0 0 auto', cursor: 'pointer', padding: '0 5px', borderRadius: '3px', opacity: '0.8', lineHeight: '18px' },
  '.cm-peekBtn:hover': { opacity: '1' },
  '&dark .cm-peekBtn:hover, &dark .cm-peekTog.on': { backgroundColor: 'rgba(255, 255, 255, 0.12)' },
  '&light .cm-peekBtn:hover, &light .cm-peekTog.on': { backgroundColor: 'rgba(0, 0, 0, 0.10)' },
  // A native select laid invisibly over `n/N ▾`, so the closed picker stays
  // narrow and its open menu lists every location.
  '.cm-peekPickWrap': { position: 'relative', display: 'inline-block', padding: '0 4px', fontVariantNumeric: 'tabular-nums' },
  '.cm-peekPos::after': { content: '" ▾"', opacity: '0.7' },
  '.cm-peekPick': { position: 'absolute', inset: '0', width: '100%', opacity: '0', cursor: 'pointer', font: 'inherit' },
  '.cm-peekNoList .cm-peekList': { display: 'none' },
  '.cm-peekList': {
    flex: '0 0 30%',
    maxWidth: '360px',
    minWidth: '160px',
    overflow: 'auto',
    padding: '2px 0',
    outline: 'none',
  },
  '&dark .cm-peekList': { borderLeft: '1px solid #2b3b4f' },
  '&light .cm-peekList': { borderLeft: '1px solid #c8d8e8' },
  '.cm-peekFile': {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '1px 8px 1px 6px',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    lineHeight: '22px',
  },
  '.cm-peekChev': { flex: '0 0 12px', textAlign: 'center', opacity: '0.8', transition: 'transform 0.1s' },
  '.cm-peekChev.folded': { transform: 'rotate(-90deg)' },
  '.cm-peekFileBase': { flex: '0 0 auto' },
  '.cm-peekFileDir': { flex: '1 1 auto', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', opacity: '0.6', fontSize: '12px' },
  '.cm-peekCount': {
    flex: '0 0 auto',
    minWidth: '18px',
    padding: '0 5px',
    borderRadius: '9px',
    fontSize: '11px',
    lineHeight: '18px',
    textAlign: 'center',
  },
  '&dark .cm-peekCount': { backgroundColor: '#4d4d4d', color: '#ffffff' },
  '&light .cm-peekCount': { backgroundColor: '#c4c4c4', color: '#333333' },
  '.cm-peekHit': {
    padding: '1px 8px 1px 30px',
    cursor: 'pointer',
    whiteSpace: 'pre',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    lineHeight: '22px',
  },
  '&dark .cm-peekFile:hover, &dark .cm-peekHit:hover': { backgroundColor: '#2a2d2e' },
  '&light .cm-peekFile:hover, &light .cm-peekHit:hover': { backgroundColor: '#e8e8e8' },
  '&dark .cm-peekHit.sel': { backgroundColor: '#0e5a8f', color: '#ffffff' },
  '&light .cm-peekHit.sel': { backgroundColor: '#b6d6fb' },
  '.cm-peekHitLine': { display: 'inline-block', minWidth: '2.5em', marginRight: '6px', opacity: '0.55', fontVariantNumeric: 'tabular-nums' },
  '.cm-peekHitMark': {
    backgroundColor: 'rgba(234, 92, 0, 0.33)',
    color: 'inherit',
    borderRadius: '2px',
  },
});

const escape = Prec.high(keymap.of([{
  key: 'Escape',
  run: (v) => {
    const open = v.state.field(field, false);
    if (!open) return false;
    if (!confirmDiscard(ui.get(open.spec))) return true;
    v.dispatch({ effects: setPeek.of(null) });
    return true;
  },
}]));

export const peekInline: Extension = [field, theme, escape, widthSync];

/**
 * Close the peek open in `view`, if any, as a navigation away from it does in
 * VS Code. False when there was none or the user kept its unsaved edits.
 */
export function closePeek(view: EditorView): boolean {
  const open = view.state.field(field, false);
  if (!open) return false;
  if (!confirmDiscard(ui.get(open.spec))) return false;
  view.dispatch({ effects: setPeek.of(null) });
  return true;
}

/** Open the peek under the line holding `pos`. */
export function showPeek(view: EditorView, pos: number, spec: Omit<PeekSpec, 'at'>) {
  const at = view.state.doc.lineAt(Math.min(pos, view.state.doc.length)).to;
  view.dispatch({ effects: setPeek.of({ ...spec, at }) });
}

// A definition asked for beside a references search: call the result once the
// references are in. It then gets a short grace, not its full timeout, and a
// failure counts as no definition.
export function definitionInGrace(asked: Promise<LspLoc | null>): () => Promise<LspLoc | null> {
  const def = asked.catch(() => null);
  return () => Promise.race([def, new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
}

// References with the definition among them, sorted by path, then line. A
// server may leave the declaration out of its references even when asked for it
// (ty does for a file it does not index). One on the same line counts as
// present: servers differ on the column a declaration starts at.
export function withDefinition(locs: LspLoc[], def: LspLoc | null): LspLoc[] {
  const missing = def && !locs.some((l) => l.path === def.path && l.line === def.line);
  // Project files first: an absolute path (a library outside the root) sorts
  // by `/` above every project folder otherwise.
  const outside = (l: LspLoc) => (isAbsPath(l.path) ? 1 : 0);
  return (missing ? [...locs, def] : [...locs])
    .sort((a, b) => outside(a) - outside(b) || a.path.localeCompare(b.path) || a.line - b.line);
}

/** Server locations as peek rows, each line read from an open editor or disk. */
export async function hitsFromLocs(locs: LspLoc[]): Promise<PeekHit[]> {
  const texts = new Map<string, string[]>();
  for (const path of new Set(locs.map((l) => l.path))) {
    let t = liveText(path);
    if (t == null) {
      try {
        t = ((await (await fetch(`/api/file?path=${encodeURIComponent(path)}`)).json()) as { content?: string }).content ?? '';
      } catch { t = ''; }
    }
    texts.set(path, splitLines(t));
  }
  return locs.map((l) => {
    const text = texts.get(l.path)?.[l.line - 1] ?? '';
    const end = l.endLine === l.line ? l.endCol : text.length;
    return { path: l.path, line: l.line, text, cols: [[l.col, end]] };
  });
}
