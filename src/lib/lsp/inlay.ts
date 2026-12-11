// Inlay hints (`textDocument/inlayHint`): parameter names and inferred types
// drawn inline. A file up to WHOLE_DOC_LINES lines is asked for in one go, a
// longer one in a wide band around the viewport. Each answer is merged into
// the hints already shown rather than replacing them, so scrolling back to a
// part of the file seen before draws it as it was, with no shift. VS Code's
// editor.inlayHints.enabled decides per language; the palette's Toggle Inlay
// Hints flips that for the session. What a server puts in its hints
// (typescript.inlayHints.* and the like) is its own setting, delivered through
// workspace/configuration.
import { LSPPlugin } from '@codemirror/lsp-client';
import { RangeSetBuilder, StateEffect, StateField, countColumn, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, showTooltip, type DecorationSet, type Tooltip, type ViewUpdate } from '@codemirror/view';
import { languageIdFor, pathForUri } from './client';
import { editorSetting } from '../lang-assoc.svelte';

type Hint = {
  position: { line: number; character: number };
  label: string | { value: string; tooltip?: unknown }[];
  paddingLeft?: boolean; paddingRight?: boolean;
  tooltip?: string | { value: string };
};

export const INLAY_CHANGED = 'gmd:inlay-hints-changed';

// Toggle Inlay Hints inverts the setting for this page load, as VS Code's does.
let flipped = false;
export function toggleInlayHints() {
  flipped = !flipped;
  window.dispatchEvent(new CustomEvent(INLAY_CHANGED));
}

/** "on" and "onUnlessPressed" (no press-and-hold here) are on; the default is on. */
function settingOn(v: unknown): boolean {
  return !(v === false || v === 'off' || v === 'offUnlessPressed');
}

function enabledFor(uri: string): boolean {
  const path = pathForUri(uri);
  const lang = path == null ? null : languageIdFor(path);
  return settingOn(editorSetting('editor.inlayHints.enabled', lang)) !== flipped;
}

// VS Code's editor.inlayHints.maximumLength: the most characters a hint
// shows before it is cut with an ellipsis. 0 lifts the cap. Width fitting
// below still applies either way.
function maxLength(uri: string): number {
  const path = pathForUri(uri);
  const lang = path == null ? null : languageIdFor(path);
  // Unset (undefined) or not a number falls back to VS Code's default.
  const v = editorSetting('editor.inlayHints.maximumLength', lang);
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 43;
}

const ELLIPSIS = '\u2026';

function cut(text: string, n: number): string {
  return text.length > n ? text.slice(0, Math.max(0, n)).trimEnd() + ELLIPSIS : text;
}

// One hint as the server sent it. `full` is the whole label, `cap` the
// maximumLength in force, `tip` the server's own tooltip text.
class HintWidget extends WidgetType {
  constructor(readonly full: string, readonly cap: number, readonly tip: string, readonly padL: boolean, readonly padR: boolean,
              // The text drawn; `full` cut to the room the line has.
              readonly text: string = cap > 0 ? cut(full, cap) : full) { super(); }
  get isCut() { return this.text !== this.full; }
  withText(text: string) { return text === this.text ? this : new HintWidget(this.full, this.cap, this.tip, this.padL, this.padR, text); }
  eq(o: HintWidget) {
    return o.text === this.text && o.full === this.full && o.tip === this.tip && o.padL === this.padL && o.padR === this.padR;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-inlay-hint';
    el.textContent = this.text;
    // A cut hint, or one the server gave its own tooltip, opens the hint card
    // on hover (hintHover below) with the full text.
    if (this.isCut || this.tip) { el.classList.add('cm-inlay-more'); hintOf.set(el, this); }
    if (this.padL) el.style.marginLeft = '0.3em';
    if (this.padR) el.style.marginRight = '0.3em';
    return el;
  }
  ignoreEvent() { return false; }
}

const hintOf = new WeakMap<HTMLElement, HintWidget>();

// `set` holds the hints for `from`..`to`; hints outside that span stay as
// they are. `null` clears every hint.
const setHints = StateEffect.define<{ set: DecorationSet; from: number; to: number } | null>();

const hintField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setHints)) continue;
      if (!e.value) { set = Decoration.none; continue; }
      const { from, to } = e.value;
      const add: Range<Decoration>[] = [];
      for (const it = e.value.set.iter(); it.value; it.next()) add.push(it.value.range(it.from, it.to));
      set = set.update({ filter: (f) => f < from || f > to, add });
    }
    return set;
  },
});

// Width fitting. The editor does not wrap lines, so a hint pushes the rest of
// its line to the right, and two long type hints on one line pushed the real
// code past the right edge. Each line's hints now share the room its code
// leaves free: a hint that fits stays whole, the rest split what is left and
// can shrink to a bare ellipsis, so code that fits on its own stays in view.
// A line with no room even for that shows no hints.
// Everything is measured once per resize (character width, font size, the
// visible width), never per hint, and worked out for the whole document, so
// scrolling never changes a hint and never moves the view.
type Room = { width: number; charW: number; fontPx: number };
const setRoom = StateEffect.define<Room>();
const roomField = StateField.define<Room | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setRoom)) v = e.value;
    return v;
  },
});

// Hint text is 0.9em with 3px padding each side (see the theme below).
const HINT_SCALE = 0.9;
const CHIP_PAD_PX = 6;
// Kept free at the line end so the last character is never flush with the edge.
const SLACK_CHARS = 1;

function fitted(state: EditorState): DecorationSet {
  const hints = state.field(hintField);
  const room = state.field(roomField);
  if (!room || !room.width || !hints.size) return hints;
  const doc = state.doc;
  const hintW = room.charW * HINT_SCALE;
  const chip = (w: HintWidget, chars: number) =>
    chars * hintW + CHIP_PAD_PX + (w.padL ? 0.3 * HINT_SCALE * room.fontPx : 0) + (w.padR ? 0.3 * HINT_SCALE * room.fontPx : 0);
  const out = new RangeSetBuilder<Decoration>();
  let group: { at: number; w: HintWidget }[] = [];
  const flush = () => {
    if (!group.length) return;
    const line = doc.lineAt(group[0].at);
    const room0 = room.width - (countColumn(line.text, state.tabSize) + SLACK_CHARS) * room.charW;
    let spare = room0;
    const need = group.map((g) => chip(g.w, g.w.text.length));
    const texts = group.map((g) => g.w.text);
    const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
    if (sum(need) > spare) {
      // Shortest first: a hint that fits in an even share keeps its text and
      // gives the rest of its share back; the others split what remains.
      const order = group.map((_, i) => i).sort((a, b) => need[a] - need[b]);
      let left = order.length;
      for (const i of order) {
        const share = Math.max(0, spare) / left--;
        if (need[i] <= share) { spare -= need[i]; continue; }
        const w = group[i].w;
        // One character goes to the ellipsis itself.
        const chars = Math.floor((share - chip(w, 0)) / hintW) - 1;
        texts[i] = cut(texts[i], Math.max(0, chars));
        spare -= chip(w, texts[i].length);
      }
    }
    // Real code wins over a hint: when even the bare ellipsis chips would
    // push the line past the visible edge, the line shows no hints at all.
    if (sum(group.map((g, i) => chip(g.w, texts[i].length))) > room0 + 0.5) { group = []; return; }
    group.forEach((g, i) => out.add(g.at, g.at, Decoration.widget({ widget: g.w.withText(texts[i]), side: 1 })));
    group = [];
  };
  for (const it = hints.iter(); it.value; it.next()) {
    if (group.length && doc.lineAt(it.from).number !== doc.lineAt(group[0].at).number) flush();
    group.push({ at: it.from, w: it.value.spec.widget as HintWidget });
  }
  flush();
  return out.finish();
}

const fittedHints = EditorView.decorations.compute([hintField, roomField], fitted);

// Reads the room once on start and again whenever the editor's geometry
// changes (resize, font, gutter width), and stores it only when it moved.
const roomPlugin = ViewPlugin.fromClass(class {
  constructor(readonly view: EditorView) { this.measure(); }
  update(u: ViewUpdate) { if (u.geometryChanged) this.measure(); }
  measure() {
    this.view.requestMeasure({
      key: this,
      read: (view): Room => {
        // A wrapping editor gives a long line more rows instead: no fitting.
        if (view.lineWrapping) return { width: 0, charW: 0, fontPx: 0 };
        const sr = view.scrollDOM.getBoundingClientRect();
        const cr = view.contentDOM.getBoundingClientRect();
        // The content's left edge inside the scroller, past the gutters.
        const left = cr.left - sr.left + view.scrollDOM.scrollLeft;
        const cs = getComputedStyle(view.contentDOM);
        const line = view.contentDOM.querySelector('.cm-line');
        const ls = line ? getComputedStyle(line) : null;
        const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
          + (parseFloat(ls?.paddingLeft ?? '') || 0) + (parseFloat(ls?.paddingRight ?? '') || 0);
        return {
          width: Math.max(0, view.scrollDOM.clientWidth - left - pad),
          charW: view.defaultCharacterWidth,
          fontPx: parseFloat(cs.fontSize) || 14,
        };
      },
      write: (room, view) => {
        const cur = view.state.field(roomField, false);
        if (cur && Math.abs(cur.width - room.width) < 1 && cur.charW === room.charW && cur.fontPx === room.fontPx) return;
        // Not inside the measure cycle: dispatching there is not allowed.
        queueMicrotask(() => { try { view.dispatch({ effects: setRoom.of(room) }); } catch { /* view closed meanwhile */ } });
      },
    });
  }
});

// The hint card: hovering (or clicking) a hint that was cut, or that carries
// the server's own tooltip, opens the editor's hover card with the full text
// in a code block, the same card the symbol hover uses.
const setCard = StateEffect.define<{ pos: number; w: HintWidget } | null>();
const cardField = StateField.define<Tooltip | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setCard)) v = e.value && cardFor(e.value.pos, e.value.w);
    if (v && tr.docChanged) v = null;
    return v;
  },
  provide: (f) => showTooltip.from(f),
});

function cardFor(pos: number, w: HintWidget): Tooltip {
  return {
    pos, above: true,
    create(view) {
      const dom = document.createElement('div');
      // cm-tooltip-hover picks up the hover card's frame and shadow.
      dom.className = 'cm-tooltip-hover gmd-hint-card';
      const body = document.createElement('div');
      body.className = 'cm-lsp-hover-tooltip cm-lsp-documentation gmd-hover';
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = w.full.trim();
      pre.appendChild(code);
      body.appendChild(pre);
      if (w.tip) {
        const tip = document.createElement('div');
        tip.className = 'gmd-hover-body';
        tip.style.whiteSpace = 'pre-wrap';
        tip.textContent = w.tip;
        body.appendChild(tip);
      }
      dom.appendChild(body);
      dom.addEventListener('mouseenter', () => hover(view)?.keep());
      dom.addEventListener('mouseleave', () => hover(view)?.leave());
      return { dom };
    },
  };
}

const HOVER_MS = 300;
const LEAVE_MS = 200;
const hintHover = ViewPlugin.fromClass(class {
  timer: ReturnType<typeof setTimeout> | undefined;
  constructor(readonly view: EditorView) {}
  open(el: HTMLElement, now: boolean) {
    const w = hintOf.get(el);
    if (!w) return;
    clearTimeout(this.timer);
    const show = () => {
      if (!el.isConnected) return;
      const pos = this.view.posAtDOM(el);
      const cur = this.view.state.field(cardField, false);
      if (cur && cur.pos === pos) return;
      this.view.dispatch({ effects: setCard.of({ pos, w }) });
    };
    if (now) show(); else this.timer = setTimeout(show, HOVER_MS);
  }
  keep() { clearTimeout(this.timer); }
  leave() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.view.state.field(cardField, false)) this.view.dispatch({ effects: setCard.of(null) });
    }, LEAVE_MS);
  }
  destroy() { clearTimeout(this.timer); }
}, {
  eventHandlers: {
    mouseover(e) {
      const el = (e.target as HTMLElement | null)?.closest?.('.cm-inlay-more') as HTMLElement | null;
      if (el) this.open(el, false);
    },
    mouseout(e) {
      const el = (e.target as HTMLElement | null)?.closest?.('.cm-inlay-more');
      if (el && !el.contains(e.relatedTarget as Node | null)) this.leave();
    },
    mousedown(e) {
      const el = (e.target as HTMLElement | null)?.closest?.('.cm-inlay-more') as HTMLElement | null;
      if (el) this.open(el, true);
    },
  },
});

const hover = (view: EditorView) => view.plugin(hintHover);

const textOf = (t: unknown) => (typeof t === 'string' ? t : (t as { value?: string } | undefined)?.value ?? '');

const DEBOUNCE_MS = 300;
// A file this short is asked for whole: every hint is in place before its
// line is first scrolled to.
const WHOLE_DOC_LINES = 5000;
// Lines asked for beyond the viewport in a longer file.
const MARGIN_LINES = 500;

const hintPlugin = ViewPlugin.fromClass(class {
  timer: ReturnType<typeof setTimeout> | undefined;
  seq = 0;
  // Spans of the current document whose hints are up to date. An edit empties
  // it; the hints themselves stay, mapped through the edit, until the answer
  // for the new text replaces them.
  covered: { from: number; to: number }[] = [];
  readonly onChanged: () => void;

  constructor(readonly view: EditorView) {
    this.onChanged = () => { this.covered = []; this.schedule(0); };
    window.addEventListener(INLAY_CHANGED, this.onChanged);
    this.schedule(DEBOUNCE_MS);
  }

  update(u: ViewUpdate) {
    if (u.docChanged) { this.covered = []; this.schedule(DEBOUNCE_MS); return; }
    // Setting the hints can itself report a viewport change; only a scroll
    // into a span not asked for yet needs a new request.
    const vp = u.view.viewport;
    if (u.viewportChanged && !this.covered.some((c) => c.from <= vp.from && c.to >= vp.to)) this.schedule(DEBOUNCE_MS);
  }

  schedule(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), ms);
  }

  clear() {
    if (this.view.state.field(hintField, false)?.size) this.view.dispatch({ effects: setHints.of(null) });
  }

  async run() {
    const view = this.view;
    const seq = ++this.seq;
    const plugin = LSPPlugin.get(view);
    // Attached before the server finished initializing: ask again shortly.
    if (plugin && !plugin.client.serverCapabilities) { this.schedule(1000); return; }
    if (!plugin || !plugin.client.serverCapabilities?.inlayHintProvider || !enabledFor(plugin.uri)) {
      this.covered = [];
      this.clear();
      return;
    }
    const doc = view.state.doc;
    let range = { from: 0, to: doc.length };
    if (doc.lines > WHOLE_DOC_LINES) {
      const from = doc.lineAt(view.viewport.from).number;
      const to = doc.lineAt(view.viewport.to).number;
      range = { from: doc.line(Math.max(1, from - MARGIN_LINES)).from, to: doc.line(Math.min(doc.lines, to + MARGIN_LINES)).to };
    }
    plugin.client.sync();
    const hints = await plugin.client.request<unknown, Hint[] | null>('textDocument/inlayHint', {
      textDocument: { uri: plugin.uri },
      range: { start: plugin.toPosition(range.from), end: plugin.toPosition(range.to) },
    }).catch(() => null);
    if (seq !== this.seq || LSPPlugin.get(view) !== plugin) return;
    // Edited while the server answered: the edit has already asked again, and
    // the hints shown meanwhile are mapped through it.
    if (view.state.doc !== doc) return;
    // A failed request keeps what is shown; the next scroll or edit asks again.
    if (!hints) return;
    const len = plugin.syncedDoc.length;
    const max = maxLength(plugin.uri);
    const out = hints.map((h) => {
      let at: number;
      try { at = plugin.fromPosition(h.position, plugin.syncedDoc); } catch { at = len; }
      at = plugin.unsyncedChanges.mapPos(Math.min(Math.max(at, 0), len));
      const full = typeof h.label === 'string' ? h.label : h.label.map((p) => p.value).join('');
      const tip = textOf(h.tooltip) || (Array.isArray(h.label) ? h.label.map((p) => textOf(p.tooltip)).filter(Boolean).join('\n') : '');
      return { at, w: new HintWidget(full, max, tip, !!h.paddingLeft, !!h.paddingRight) };
    }).filter((x) => x.w.full).sort((a, b) => a.at - b.at);
    const b = new RangeSetBuilder<Decoration>();
    for (const x of out) b.add(x.at, x.at, Decoration.widget({ widget: x.w, side: 1 }));
    this.covered.push(range);
    view.dispatch({ effects: setHints.of({ set: b.finish(), ...range }) });
  }

  destroy() {
    clearTimeout(this.timer);
    window.removeEventListener(INLAY_CHANGED, this.onChanged);
  }
});

const theme = EditorView.baseTheme({
  '.cm-inlay-hint': {
    color: '#969696', backgroundColor: 'rgba(128,128,128,0.15)', borderRadius: '3px',
    padding: '0 3px', fontSize: '0.9em', fontStyle: 'normal', fontWeight: 'normal',
  },
  '.cm-inlay-more': { cursor: 'default' },
  '.cm-inlay-more:hover': { backgroundColor: 'rgba(128,128,128,0.3)' },
});

export const inlayHints: Extension = [hintField, roomField, fittedHints, roomPlugin, hintPlugin, cardField, hintHover, theme];
