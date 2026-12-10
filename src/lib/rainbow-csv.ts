// Rainbow CSV for the code editor: every column of a .csv/.tsv file in its own
// rotating colour, a hover that names the column, a header line that stays
// pinned once it scrolls away, and the Align / Shrink rewrites.
//
// Only the lines on screen are decorated. What a line needs to be coloured
// correctly is the state at its start (inside a quoted field or not, and which
// column it starts in, since a quoted field may span lines). That state is
// scanned forward from the top once and kept as a checkpoint every CHUNK lines,
// so a jump to the end of a 100k-row file scans the file once and every later
// scroll scans at most CHUNK lines. An edit drops only the checkpoints below it.
import { EditorView, ViewPlugin, Decoration, hoverTooltip, showPanel, type DecorationSet, type ViewUpdate, type Panel } from '@codemirror/view';
import { RangeSetBuilder, StateEffect, type Text, type Extension } from '@codemirror/state';

export type Delim = ',' | '\t' | ';' | '|';
export const COLORS = 10;

/** The delimiter a file name implies, or null when it is not a delimited table. */
export function csvDelimiterFor(name: string): Delim | null {
  const n = name.toLowerCase();
  if (n.endsWith('.csv')) return ',';
  if (n.endsWith('.tsv') || n.endsWith('.tab')) return '\t';
  if (n.endsWith('.psv')) return '|';
  if (n.endsWith('.scsv') || n.endsWith('.ssv')) return ';';
  return null;
}

type LineState = { q: boolean; col: number };
const CHUNK = 512;

/** Walks one line. `onField(from, to, col)` gets each field's span inside the line. */
function scanLine(text: string, d: string, st: LineState, onField?: (from: number, to: number, col: number) => void): LineState {
  let { q, col } = st;
  let start = 0;
  let atFieldStart = !q;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (q) {
      if (c === 34) {
        if (text.charCodeAt(i + 1) === 34) i++;
        else q = false;
      }
      continue;
    }
    if (atFieldStart && c === 32) continue; // padding left by Align
    if (atFieldStart && c === 34) { q = true; atFieldStart = false; continue; }
    atFieldStart = false;
    if (text[i] === d) {
      onField?.(start, i, col);
      col++;
      start = i + 1;
      atFieldStart = true;
    }
  }
  onField?.(start, text.length, col);
  return q ? { q, col } : { q: false, col: 0 };
}

class Checkpoints {
  cps: LineState[] = [{ q: false, col: 0 }];
  constructor(public d: string) {}
  /** State at the start of line `n` (1-based). */
  at(doc: Text, n: number): LineState {
    const k = Math.min(Math.floor((n - 1) / CHUNK), Math.floor((doc.lines - 1) / CHUNK));
    while (this.cps.length <= k) {
      const from = (this.cps.length - 1) * CHUNK + 1;
      let st = this.cps[this.cps.length - 1];
      for (let l = from; l < from + CHUNK; l++) st = scanLine(doc.line(l).text, this.d, st);
      this.cps.push(st);
    }
    let st = this.cps[k];
    for (let l = k * CHUNK + 1; l < n; l++) st = scanLine(doc.line(l).text, this.d, st);
    return st;
  }
  invalidateFrom(line: number) {
    const keep = Math.floor((line - 1) / CHUNK) + 1;
    if (this.cps.length > keep) this.cps.length = Math.max(1, keep);
  }
}

const marks = Array.from({ length: COLORS }, (_, i) => Decoration.mark({ class: `cm-rcsv${i}` }));

function build(view: EditorView, cp: Checkpoints): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  let last = 0;
  for (const { from, to } of view.visibleRanges) {
    let n = Math.max(doc.lineAt(from).number, last + 1);
    const end = doc.lineAt(to).number;
    if (n > end) continue;
    let st = cp.at(doc, n);
    for (; n <= end; n++) {
      const line = doc.line(n);
      st = scanLine(line.text, cp.d, st, (a, z, col) => {
        if (z > a) b.add(line.from + a, line.from + z, marks[col % COLORS]);
      });
    }
    last = end;
  }
  return b.finish();
}

// Fast scrolling (scrollbar drag, page jumps) lands on a fresh viewport every
// frame; building ~7 mark spans per line for each one doubled frame time. So a
// jump that does not overlap the colored range shows plain text and is colored
// once scrolling has been quiet for SETTLE_MS.
const SETTLE_MS = 90;
const recolor = StateEffect.define<null>();

function plugin(d: Delim) {
  return ViewPlugin.fromClass(
    class {
      cp = new Checkpoints(d);
      decorations: DecorationSet;
      span = { from: 0, to: 0 };
      timer = 0;
      constructor(view: EditorView) { this.decorations = this.rebuild(view); }
      rebuild(view: EditorView): DecorationSet {
        this.span = { from: view.viewport.from, to: view.viewport.to };
        return build(view, this.cp);
      }
      update(u: ViewUpdate) {
        if (u.docChanged) {
          let first = Infinity;
          u.changes.iterChangedRanges((fromA) => { first = Math.min(first, fromA); });
          if (first !== Infinity) this.cp.invalidateFrom(u.startState.doc.lineAt(first).number);
        }
        const kicked = u.transactions.some((t) => t.effects.some((e) => e.is(recolor)));
        if (u.docChanged || kicked) { this.decorations = this.rebuild(u.view); return; }
        if (!u.viewportChanged) return;
        const { from, to } = u.view.viewport;
        if (from < this.span.to && to > this.span.from) { this.decorations = this.rebuild(u.view); return; }
        this.decorations = Decoration.none;
        this.span = { from: 0, to: 0 };
        clearTimeout(this.timer);
        const view = u.view;
        this.timer = window.setTimeout(() => view.dispatch({ effects: recolor.of(null) }), SETTLE_MS);
      }
      destroy() { clearTimeout(this.timer); }
    },
    { decorations: (v) => v.decorations },
  );
}

/** Splits the header (first line) into its field texts, unquoted. */
function headerFields(doc: Text, d: string): string[] {
  const text = doc.line(1).text;
  const out: string[] = [];
  scanLine(text, d, { q: false, col: 0 }, (a, z) => out.push(unquote(text.slice(a, z))));
  return out;
}

export function unquote(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') return t.slice(1, -1).replace(/""/g, '"');
  return t;
}

function columnHover(d: Delim, pl: ReturnType<typeof plugin>) {
  return hoverTooltip((view, pos) => {
    const p = view.plugin(pl);
    if (!p) return null;
    const line = view.state.doc.lineAt(pos);
    let hit = -1;
    scanLine(line.text, d, p.cp.at(view.state.doc, line.number), (a, z, col) => {
      if (pos - line.from >= a && pos - line.from <= z && hit < 0) hit = col;
    });
    if (hit < 0) return null;
    const name = headerFields(view.state.doc, d)[hit];
    return {
      pos,
      above: true,
      create: () => {
        const dom = document.createElement('div');
        dom.className = 'cm-rcsv-tip';
        dom.textContent = `Col ${hit + 1}${name ? `: ${name}` : ''}`;
        return { dom };
      },
    };
  });
}

// The header line pinned above the text once line 1 has scrolled out of view.
// It follows the text sideways so each name stays over its column.
function stickyHeader(d: Delim): Extension {
  return showPanel.of((view): Panel => {
    const dom = document.createElement('div');
    dom.className = 'cm-rcsv-sticky';
    const inner = document.createElement('div');
    inner.className = 'cm-rcsv-sticky-inner';
    dom.appendChild(inner);
    let shownFor = '';
    const render = () => {
      const text = view.state.doc.line(1).text;
      if (text === shownFor) return;
      shownFor = text;
      inner.textContent = '';
      scanLine(text, d, { q: false, col: 0 }, (a, z, col) => {
        if (a > 0) inner.appendChild(document.createTextNode(text.slice(a - 1, a)));
        const s = document.createElement('span');
        s.className = `cm-rcsv${col % COLORS}`;
        s.textContent = text.slice(a, z);
        inner.appendChild(s);
      });
    };
    // Scroll handling only writes styles, and only when they change: reading
    // layout here (rects, computed style) forced a reflow per scroll event
    // and halved the frame rate on a 100k-row file.
    let shown: boolean | null = null, shiftX = NaN;
    const onScroll = () => {
      const scroller = view.scrollDOM;
      const show = scroller.scrollTop > view.defaultLineHeight * 0.5;
      if (show !== shown) { shown = show; dom.style.display = show ? '' : 'none'; }
      if (scroller.scrollLeft !== shiftX) { shiftX = scroller.scrollLeft; inner.style.transform = `translateX(${-shiftX}px)`; }
    };
    const place = () => {
      const scroller = view.scrollDOM;
      const gut = view.dom.querySelector('.cm-gutters') as HTMLElement | null;
      const line = view.contentDOM.querySelector('.cm-line') as HTMLElement | null;
      const padL = line ? parseFloat(getComputedStyle(line).paddingLeft) || 0 : 6;
      const contentL = view.contentDOM.getBoundingClientRect().left - view.dom.getBoundingClientRect().left + scroller.scrollLeft;
      inner.style.paddingLeft = `${(gut ? Math.max(contentL, gut.offsetWidth) : contentL) + padL}px`;
      onScroll();
    };
    render();
    return {
      dom,
      top: true,
      mount() {
        view.scrollDOM.addEventListener('scroll', onScroll, { passive: true });
        place();
      },
      update(u) {
        if (u.docChanged) render();
        if (u.geometryChanged || u.docChanged) place();
      },
      destroy() { view.scrollDOM.removeEventListener('scroll', onScroll); },
    };
  });
}

const DARK = ['#d4d4d4', '#4fc1ff', '#ce9178', '#c586c0', '#dcdcaa', '#4ec9b0', '#f48771', '#b5cea8', '#569cd6', '#d7ba7d'];
const LIGHT = ['#333333', '#0070c1', '#a31515', '#af00db', '#795e26', '#098658', '#cd3131', '#267f99', '#0000ff', '#b05a00'];

const theme = EditorView.baseTheme({
  ...Object.fromEntries(DARK.map((c, i) => [`&dark .cm-rcsv${i}`, { color: c }])),
  ...Object.fromEntries(LIGHT.map((c, i) => [`&light .cm-rcsv${i}`, { color: c }])),
  // The syntax colours of a plain-text grammar must not override the columns.
  '.cm-line [class^="cm-rcsv"] *': { color: 'inherit' },
  '.cm-rcsv-tip': { padding: '2px 8px', font: '12px system-ui, sans-serif' },
  '.cm-rcsv-sticky': { overflow: 'hidden', whiteSpace: 'pre', fontFamily: 'var(--cm-font, monospace)', borderBottom: '1px solid #404040' },
  '&dark .cm-rcsv-sticky': { background: '#1e1e1e', boxShadow: '0 2px 4px rgba(0,0,0,0.5)' },
  '&light .cm-rcsv-sticky': { background: '#fffffe', boxShadow: '0 2px 4px rgba(0,0,0,0.15)' },
  '.cm-rcsv-sticky-inner': { fontWeight: 'bold', lineHeight: '1.4', willChange: 'transform' },
});

/** The whole Rainbow CSV editor extension for one delimiter. */
export function rainbowCsv(d: Delim): Extension {
  const pl = plugin(d);
  return [pl, columnHover(d, pl), stickyHeader(d), theme];
}

// --- whole-document parsing, for Align / Shrink and the query console ---

/** Splits the document into records of raw field texts (quotes kept). */
export function parseRecords(text: string, d: string): string[][] {
  const recs: string[][] = [];
  let fields: string[] = [];
  let start = 0, q = false, atStart = true;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (q) {
      if (c === 34) {
        if (text.charCodeAt(i + 1) === 34) i++;
        else q = false;
      }
      continue;
    }
    if (atStart && c === 32) continue;
    if (atStart && c === 34) { q = true; atStart = false; continue; }
    atStart = false;
    if (text[i] === d) {
      fields.push(text.slice(start, i));
      start = i + 1;
      atStart = true;
    } else if (c === 10) {
      const e = text.charCodeAt(i - 1) === 13 ? i - 1 : i;
      fields.push(text.slice(start, e));
      recs.push(fields);
      fields = [];
      start = i + 1;
      atStart = true;
    }
  }
  if (start < n || fields.length) {
    fields.push(text.slice(start, n));
    recs.push(fields);
  }
  return recs;
}

const width = (s: string) => {
  // Wide (CJK, emoji) characters take two cells in a monospace font.
  let w = 0;
  for (const ch of s) w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1f300}-\u{1faff}]/u.test(ch) ? 2 : 1;
  return w;
};

/** Pads every column to its widest field (`field , next`), like Rainbow CSV's Align. */
export function alignText(text: string, d: string): { text: string } | { error: string } {
  const recs = parseRecords(text, d);
  if (recs.some((r) => r.some((f) => f.includes('\n')))) return { error: 'Align skipped: a quoted field spans several lines.' };
  const w: number[] = [];
  const cells = recs.map((r) => r.map((f, i) => {
    const t = f.trim();
    const cw = width(t);
    if (!(w[i] >= cw)) w[i] = cw;
    return t;
  }));
  const sep = d === '\t' ? '\t' : d + ' ';
  const out = cells.map((r) => r.map((t, i) => (i < r.length - 1 ? t + ' '.repeat(w[i] - width(t)) + (d === '\t' ? '' : ' ') : t)).join(sep));
  return { text: out.join('\n') + (text.endsWith('\n') ? '\n' : '') };
}

/** Removes the padding Align added (spaces around every field). */
export function shrinkText(text: string, d: string): string {
  const recs = parseRecords(text, d);
  return recs.map((r) => r.map((f) => f.trim()).join(d)).join('\n') + (text.endsWith('\n') ? '\n' : '');
}

/** Records as plain values, for the query console. */
export function tableOf(text: string, d: string): string[][] {
  return parseRecords(text, d).filter((r) => !(r.length === 1 && r[0].trim() === '')).map((r) => r.map(unquote));
}
