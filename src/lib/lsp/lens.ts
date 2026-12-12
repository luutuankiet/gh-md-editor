// The `N references` row above each declaration, from the language server
// only. Positions come from `textDocument/documentSymbol`, so a decorator or a
// local variable never gets a row; counts come from `textDocument/references`
// without the declaration, asked lazily for the symbols on screen and cached
// per document version. A server with its own code lenses is shown as is.
// Clicking a row opens the References peek with the very locations it counted.

import { StateEffect, StateField, RangeSetBuilder, type Extension, type Text } from '@codemirror/state';
import { EditorView, Decoration, WidgetType, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { Conn } from './client';
import { typingLeft, typingPause } from './typing-pause';
import { askAt, lspReferencesAt, normalize, type LspLoc, type LspPosition } from './actions';

export interface LensOpts {
  conn: Conn;
  uri: string;
  /** Opens the References peek under `pos` with `locs`. */
  open(view: EditorView, pos: number, name: string, locs: LspLoc[]): void;
}

interface Row {
  line: number; // 1-based line the row sits above
  title: string;
  name: string;
  at: LspPosition; // where the symbol's name is
  locs: LspLoc[] | null; // what a click opens; null asks the server again
  // Not counted yet: an empty row that only holds the row's height, so the
  // count arriving later changes text, never layout.
  pending?: boolean;
}

// Module, Namespace, Class, Method, Constructor, Enum, Interface, Function.
const KINDS = new Set([2, 3, 5, 6, 9, 10, 11, 12]);
const DEBOUNCE_MS = 300;
const RETRY_MS = 1000;
const EMPTY_RETRY_MS = 2000;
const EMPTY_RETRIES = 4;
// The row's fixed height in pixels, so the height CodeMirror estimates for a
// row it has not drawn yet is the height it measures once it has.
const LENS_H = 17;

interface Pos { line: number; character: number }
interface RangeL { start: Pos; end: Pos }
interface DocSymbol { name: string; kind: number; range: RangeL; selectionRange: RangeL; children?: DocSymbol[] }
interface SymInfo { name: string; kind: number; location: { range: RangeL } }
// `exact` is false when the server gave only a whole range (flat
// SymbolInformation, as some servers send): its start is the `def` or the
// decorator, where asking for references finds nothing.
interface Sym { name: string; line: number; at: LspPosition; exact: boolean }

// Finds the symbol's name on or after `at`, scanning a few lines forward to
// get past decorators. Falls back to `at` when the name is not found.
function nameAt(doc: Text, at: LspPosition, name: string): LspPosition {
  const word = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^\\w$])(${word})(?![\\w$])`);
  for (let i = 0; i < 6 && at.line + 1 + i <= doc.lines; i++) {
    const text = doc.line(at.line + 1 + i).text;
    const from = i === 0 ? at.character : 0;
    const m = re.exec(text.slice(from));
    if (m) return { line: at.line + i, character: from + m.index + m[1].length };
  }
  return at;
}

function flatten(raw: unknown): Sym[] {
  const out: Sym[] = [];
  const walk = (list: (DocSymbol | SymInfo)[]) => {
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      if ('location' in s) {
        if (KINDS.has(s.kind)) out.push({ name: s.name, line: s.location.range.start.line + 1, at: s.location.range.start, exact: false });
        continue;
      }
      // The row sits above the name's line, not the full range: that starts
      // at a decorator or a doc comment, and the row would drift off the name.
      if (KINDS.has(s.kind)) out.push({ name: s.name, line: s.selectionRange.start.line + 1, at: s.selectionRange.start, exact: true });
      if (s.children) walk(s.children);
    }
  };
  if (Array.isArray(raw)) walk(raw as (DocSymbol | SymInfo)[]);
  return out;
}

// The widget a row's DOM currently shows, so a reused row clicks through to
// its latest locations, not the ones it was first drawn with.
const widgetOf = new WeakMap<HTMLElement, LensWidget>();

class LensWidget extends WidgetType {
  constructor(readonly row: Row, readonly indent: number, readonly click: (row: Row, dom: HTMLElement) => void) { super(); }
  eq(o: LensWidget) {
    return o.row.title === this.row.title && o.row.line === this.row.line && o.indent === this.indent && o.row.locs === this.row.locs
      && !!o.row.pending === !!this.row.pending;
  }
  get live() { return !this.row.pending && (this.row.locs == null || this.row.locs.length > 0); }
  toDOM() {
    const wrap = document.createElement('div');
    wrap.addEventListener('mousedown', (e) => {
      const w = widgetOf.get(wrap);
      if (e.button !== 0 || !w?.live || !(e.target as HTMLElement).closest('.cm-refLensLink')) return;
      // Without this the click also places the caret, which scrolls the
      // buffer away from the declaration the peek opens under.
      e.preventDefault();
      e.stopPropagation();
      w.click(w.row, wrap);
    });
    this.paint(wrap);
    return wrap;
  }
  // A new answer for an unchanged row (new locations, the row moved down a
  // line) reuses the row's element instead of replacing it, so rows do not
  // flicker each time the counts come back.
  updateDOM(dom: HTMLElement) {
    const was = widgetOf.get(dom);
    if (!was) return false;
    if (was.row.title !== this.row.title || !!was.row.pending !== !!this.row.pending || was.indent !== this.indent || was.live !== this.live) this.paint(dom);
    else widgetOf.set(dom, this);
    return true;
  }
  private paint(wrap: HTMLElement) {
    widgetOf.set(wrap, this);
    wrap.className = this.live ? 'cm-refLens' : 'cm-refLens empty';
    wrap.replaceChildren();
    wrap.style.paddingLeft = '';
    if (this.row.pending) { wrap.textContent = ' '; return; }
    // Aligned with its declaration: a nested method's row at column zero reads
    // as belonging to the class above it.
    wrap.style.paddingLeft = `${this.indent}ch`;
    const link = document.createElement('span');
    link.className = 'cm-refLensLink';
    link.textContent = this.row.title;
    if (this.live) link.setAttribute('role', 'button');
    wrap.appendChild(link);
  }
  get estimatedHeight() { return LENS_H; }
  ignoreEvent() { return true; }
}

function plural(n: number) { return n === 1 ? '1 reference' : `${n} references`; }

export function referencesLens(opts: LensOpts): Extension {
  const setRows = StateEffect.define<{ rows: Row[]; view: EditorView }>();

  const plugin = ViewPlugin.fromClass(class {
    timer: ReturnType<typeof setTimeout> | undefined;
    seq = 0;
    syms = new WeakMap<Text, Promise<Sym[]>>();
    counts = new WeakMap<Text, Map<string, Promise<LspLoc[] | null>>>();
    done = new WeakMap<Text, Map<string, LspLoc[]>>();
    lenses = new WeakMap<Text, Promise<Row[] | null>>();
    // A server still indexing answers "no references"; re-ask a few times.
    emptyTries = 0;
    sawEmpty = false;
    constructor(readonly view: EditorView) { this.schedule(); }
    // Rows are added and removed only once the typing pauses: a row showing
    // up above the line being typed pushed it down mid-word.
    update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged) this.schedule(Math.max(DEBOUNCE_MS, typingLeft(u.state) + 20)); }
    destroy() { clearTimeout(this.timer); this.seq++; }
    schedule(ms = DEBOUNCE_MS) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.refresh(), ms);
    }

    async refresh() {
      const view = this.view;
      const doc = view.state.doc;
      const seq = ++this.seq;
      const client = opts.conn.client;
      const caps = client.serverCapabilities;
      // A server started while this tab is open is mounted before its
      // handshake ends; nothing else would ask again until an edit or scroll.
      if (!client.connected || !caps) { this.schedule(RETRY_MS); return; }
      let rows: Row[] | null = null;
      try {
        if (caps.codeLensProvider) rows = await this.serverLenses(doc);
        if (!rows && caps.referencesProvider) {
          rows = await this.countedRows(doc, (early) => {
            if (seq === this.seq && view.state.doc === doc) view.dispatch({ effects: setRows.of({ rows: early, view }) });
          });
        }
      } catch { return; /* keep the last rows; the next settle asks again */ }
      if (seq !== this.seq || view.state.doc !== doc || !rows) return;
      view.dispatch({ effects: setRows.of({ rows, view }) });
      if (this.sawEmpty) {
        this.sawEmpty = false;
        this.schedule(EMPTY_RETRY_MS * 2 ** this.emptyTries++);
      }
    }

    symbols(doc: Text): Promise<Sym[]> {
      let p = this.syms.get(doc);
      if (!p) {
        p = (async () => {
          const c = opts.conn.client;
          c.sync();
          return flatten(await c.request('textDocument/documentSymbol', { textDocument: { uri: opts.uri } }));
        })();
        p.catch(() => this.syms.delete(doc));
        this.syms.set(doc, p);
      }
      return p;
    }

    // Every declaration in the file gets its row, counted or not: a row that
    // appeared only once its line was on screen pushed the code below it down
    // after it was drawn, each time the line came back into view.
    async countedRows(doc: Text, early: (rows: Row[]) => void): Promise<Row[]> {
      const syms = await this.symbols(doc);
      // Only what is on screen is counted; each row's count is one search of
      // the whole project.
      const vis = this.view.visibleRanges;
      const first = vis.length ? doc.lineAt(vis[0].from).number : 1;
      const last = vis.length ? doc.lineAt(vis[vis.length - 1].to).number : doc.lines;
      let map = this.counts.get(doc);
      if (!map) this.counts.set(doc, (map = new Map()));
      const per = map;
      let got = this.done.get(doc);
      if (!got) this.done.set(doc, (got = new Map()));
      const known = got;
      const seen = new Set<number>();
      const todo: { s: Sym; line: number; at: LspPosition; key: string }[] = [];
      const jobs: Promise<void>[] = [];
      for (const s of syms) {
        const at = s.exact ? s.at : nameAt(doc, s.at, s.name);
        // A flat symbol's range starts at its decorator; its row goes on the
        // line where the name was found, as a nested symbol's does.
        const line = s.exact ? s.line : at.line + 1;
        if (seen.has(line)) continue;
        seen.add(line);
        const key = `${at.line}:${at.character}`;
        todo.push({ s, line, at, key });
        if (line < first - 1 || line > last + 1) continue;
        let p = per.get(key);
        if (!p) {
          p = lspReferencesAt(opts.conn, opts.uri, at, false).catch(() => null);
          per.set(key, p);
        }
        jobs.push(p.then((locs) => {
          if (locs && !locs.length && this.emptyTries < EMPTY_RETRIES) {
            per.delete(key);
            this.sawEmpty = true;
          }
          if (locs) known.set(key, locs);
        }));
      }
      const build = () => todo.map(({ s, line, at, key }): Row => {
        const locs = known.get(key);
        return locs
          ? { line, title: plural(locs.length), name: s.name, at, locs }
          : { line, title: '', name: s.name, at, locs: null, pending: true };
      }).sort((a, b) => a.line - b.line);
      // The rows' room is taken now, before the counts come back.
      if (jobs.length) early(build());
      await Promise.all(jobs);
      return build();
    }

    serverLenses(doc: Text): Promise<Row[] | null> {
      let p = this.lenses.get(doc);
      if (!p) {
        p = (async () => {
          const c = opts.conn.client;
          c.sync();
          type Lens = { range: RangeL; command?: { title: string; arguments?: unknown[] }; data?: unknown };
          const got = (await c.request('textDocument/codeLens', { textDocument: { uri: opts.uri } })) as Lens[] | null;
          if (!got?.length) return null;
          const resolve = !!(c.serverCapabilities?.codeLensProvider as { resolveProvider?: boolean } | undefined)?.resolveProvider;
          const done = await Promise.all(got.map(async (l) => (
            l.command || !resolve ? l : ((await c.request('codeLens/resolve', l).catch(() => l)) as Lens)
          )));
          const rows: Row[] = [];
          for (const l of done) {
            if (!l.command?.title) continue;
            // VS Code's show-references command carries the locations as its
            // third argument; other commands get the server's references.
            const args = l.command.arguments;
            const locs = Array.isArray(args) && Array.isArray(args[2]) ? normalize(args[2]) : null;
            rows.push({ line: l.range.start.line + 1, title: l.command.title, name: '', at: l.range.start, locs });
          }
          return rows.sort((a, b) => a.line - b.line);
        })();
        p.catch(() => this.lenses.delete(doc));
        this.lenses.set(doc, p);
      }
      return p;
    }
  });

  const click = (view: EditorView) => async (row: Row, dom: HTMLElement) => {
    let at: number;
    try { at = view.posAtDOM(dom); } catch { at = view.state.selection.main.head; }
    // The peek hangs under the declaration's name line, below a decorator.
    const doc = view.state.doc;
    const nameLine = row.at.line + 1;
    if (nameLine >= 1 && nameLine <= doc.lines) at = doc.line(nameLine).from;
    let locs = row.locs;
    if (!locs) {
      try { locs = await lspReferencesAt(opts.conn, opts.uri, row.at, false); } catch { locs = []; }
    }
    const w = view.state.wordAt(Math.min(doc.length, at + row.at.character));
    const name = row.name || (w ? view.state.sliceDoc(w.from, w.to) : '');
    opts.open(view, at, name, locs);
  };

  const field = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(set, tr) {
      let next = set.map(tr.changes);
      for (const e of tr.effects) {
        if (!e.is(setRows)) continue;
        const doc = tr.state.doc;
        const view = e.value.view;
        // After an edit a row not yet counted again keeps the count it showed,
        // as VS Code does, instead of going blank until it is back on screen.
        const shown = new Map<number, Row>();
        for (const it = next.iter(); it.value; it.next()) {
          const w = it.value.spec.widget;
          if (w instanceof LensWidget && !w.row.pending && it.from <= doc.length) shown.set(doc.lineAt(it.from).number, w.row);
        }
        const b = new RangeSetBuilder<Decoration>();
        for (let r of e.value.rows) {
          const old = r.pending ? shown.get(r.line) : undefined;
          if (old) r = { ...r, title: old.title, locs: null, pending: false };
          if (r.line < 1 || r.line > doc.lines) continue;
          const ln = doc.line(r.line);
          const indent = /^[ \t]*/.exec(ln.text)?.[0].length ?? 0;
          b.add(ln.from, ln.from, Decoration.widget({
            widget: new LensWidget(r, indent, click(view)),
            block: true,
            side: -1,
          }));
        }
        next = b.finish();
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });


  // A revealed line counts its row as part of itself, as in VS Code: keep that
  // much room at the top whenever the editor scrolls a target into view, or a
  // line revealed at the top edge has its row (often drawn after the scroll)
  // just above the viewport. Always on, not only once rows exist, because the
  // rows of a freshly opened file arrive after its first reveal.
  const margin = EditorView.scrollMargins.of(() => ({ top: LENS_H + 4 }));

  return [typingPause, plugin, field, lensTheme, margin];
}

const lensTheme = EditorView.baseTheme({
  // Deliberately quiet: it sits above every declaration in the file, so
  // anything louder would out-shout the code it annotates.
  '.cm-refLens': {
    paddingTop: '2px',
    height: `${LENS_H}px`,
    boxSizing: 'border-box',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    fontSize: '11px',
    lineHeight: `${LENS_H - 2}px`,
    color: '#7a7a7a',
    userSelect: 'none',
    fontFamily: 'system-ui, sans-serif',
  },
  '.cm-refLensLink': { cursor: 'pointer' },
  '.cm-refLensLink:hover': { color: '#4daafc', textDecoration: 'underline' },
  '.cm-refLens.empty .cm-refLensLink': { cursor: 'default', opacity: '0.65' },
});
