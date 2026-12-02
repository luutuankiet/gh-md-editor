// Sticky scroll, as in VS Code: the header lines of the scopes that enclose
// the top of the viewport stay pinned over the top of the editor, outermost
// first, at most editor.stickyScroll.maxLineCount deep (5 by default). A scope is anything the editor can fold
// (`foldable`, so grammar fold info first, then any foldService such as the
// indentation fallback), which covers classes, functions, plain blocks and
// markdown sections with one rule: a line is a header when it starts a fold
// range that contains the line under its slot.
//
// The stack is a plain DOM layer inside `view.dom`, placed over the top of
// `view.scrollDOM` and as wide as its client area, so it sits below top panels
// (the find box) and stops short of the overview ruler on the right.
//
// Cost: the scope walk runs only when the top line or the document changes,
// and DOM is rebuilt only when the pinned lines change. A scroll that stays on
// the same top line only moves the push-up offset and the horizontal shift.

import { ViewPlugin, EditorView, type ViewUpdate } from '@codemirror/view';
import { EditorSelection, Facet, type EditorState, type Extension } from '@codemirror/state';
import { foldable, highlightingFor, syntaxTree } from '@codemirror/language';
import { highlightTree } from '@lezer/highlight';

// editor.stickyScroll.maxLineCount; the first value given wins.
const maxRows = Facet.define<number, number>({ combine: (v) => (v.length ? v[0] : 5) });
// How far up from the top line the header search looks. Far enough for any
// realistic function or section, bounded so a huge flat file stays cheap.
const MAX_SCAN = 3000;

interface Header {
  line: number; // 1-based line number of the header line
  from: number; // header line start
  end: number; // fold range end
}

const indentOf = (text: string, tab: number) => {
  let n = 0;
  for (const ch of text) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += tab - (n % tab);
    else break;
  }
  return n;
};

// Headers whose fold range contains `pos`, outermost first. Walks upward from
// the line holding `pos`; a header can only be as indented as what it
// encloses, so deeper lines are skipped without asking `foldable`. Equal
// indentation stays a candidate: markdown headings and the text they own both
// sit at column 0.
function enclosing(state: EditorState, pos: number): Header[] {
  const doc = state.doc;
  const tab = state.tabSize;
  const start = doc.lineAt(pos);
  let limit = start.text.trim() ? indentOf(start.text, tab) : Infinity;
  const out: Header[] = [];
  const stop = Math.max(1, start.number - MAX_SCAN);
  for (let n = start.number - 1; n >= stop; n--) {
    const l = doc.line(n);
    if (!l.text.trim()) continue;
    const ind = indentOf(l.text, tab);
    if (ind > limit) continue;
    const r = foldable(state, l.from, l.to);
    if (!r || r.to < pos || r.from >= pos) continue;
    out.push({ line: n, from: l.from, end: r.to });
    limit = ind;
  }
  return out.reverse();
}

function escHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// The header line, highlighted by whatever highlighters the editor itself is
// running, so a pinned row reads exactly like the code it stands for.
function lineHtml(state: EditorState, from: number, to: number): string {
  const doc = state.doc;
  let out = '';
  let pos = from;
  try {
    const hl = { style: (tags: Parameters<typeof highlightingFor>[1]) => highlightingFor(state, tags) };
    highlightTree(syntaxTree(state), hl, (f, t, classes) => {
      if (f > pos) out += escHtml(doc.sliceString(pos, f));
      out += `<span class="${classes}">${escHtml(doc.sliceString(f, t))}</span>`;
      pos = t;
    }, from, to);
  } catch {
    return escHtml(doc.sliceString(from, to));
  }
  if (pos < to) out += escHtml(doc.sliceString(pos, to));
  return out;
}

interface Layout {
  rows: Header[];
  shift: number; // px the last row is pushed up as its scope ends
  scrollLeft: number;
  textLeft: number; // text start, in unscrolled scroller coordinates
  numRight: number; // right edge of the line-number column
  gutterW: number;
  width: number;
  top: number;
  lineH: number;
  font: string;
  color: string;
  bg: string;
  gutterBg: string;
}

const stickyPlugin = ViewPlugin.fromClass(
  class {
    dom: HTMLDivElement;
    key = '';
    // Scope chains by probe position, so a scroll within the same lines does
    // no fold queries at all. Dropped whenever the document or tree changes.
    chains = new Map<number, Header[]>();
    onScroll = () => this.schedule();

    constructor(readonly view: EditorView) {
      this.dom = document.createElement('div');
      this.dom.className = 'cm-stickyScroll';
      this.dom.setAttribute('aria-hidden', 'true');
      this.dom.style.display = 'none';
      this.dom.addEventListener('mousedown', (e) => {
        const row = (e.target as HTMLElement).closest('.cm-stickyRow') as HTMLElement | null;
        if (!row) return;
        e.preventDefault();
        const line = Number(row.dataset.line);
        const v = this.view;
        if (!line || line > v.state.doc.lines) return;
        const at = v.state.doc.line(line).from;
        // Land just below the rows that will still be pinned above it (its
        // ancestors), so the line does not end up hidden under the stack.
        const depth = Number(row.dataset.depth) || 0;
        v.dispatch({
          selection: EditorSelection.cursor(at),
          effects: EditorView.scrollIntoView(at, { y: 'start', yMargin: depth * v.defaultLineHeight }),
        });
        v.focus();
      });
      view.dom.appendChild(this.dom);
      view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
      this.schedule();
    }

    update(u: ViewUpdate) {
      if (u.docChanged) this.chains.clear();
      if (u.docChanged || u.viewportChanged || u.geometryChanged || u.heightChanged) this.schedule();
      else if (syntaxTree(u.state) !== syntaxTree(u.startState)) {
        this.chains.clear();
        this.key = '';
        this.schedule();
      }
    }

    schedule() {
      this.view.requestMeasure({ key: this, read: (v) => this.read(v), write: (l) => this.write(l) });
    }

    read(v: EditorView): Layout | null {
      const sd = v.scrollDOM;
      const lineH = v.defaultLineHeight;
      if (!lineH || !sd.clientHeight) return null;
      const sRect = sd.getBoundingClientRect();
      // Viewport top in document height coordinates.
      const top = sRect.top - v.documentTop;
      const state = v.state;
      const rows: Header[] = [];
      let shift = 0;
      if (top > 0) {
        for (let depth = 0, max = state.facet(maxRows); depth < max; depth++) {
          const slotTop = top + depth * lineH;
          const block = v.lineBlockAtHeight(slotTop + 1);
          const probe = block.from;
          let chain = this.chains.get(probe);
          if (!chain) {
            if (this.chains.size > 256) this.chains.clear();
            chain = enclosing(state, probe);
            this.chains.set(probe, chain);
          }
          if (chain.length <= depth) break;
          let same = true;
          for (let i = 0; i < depth; i++) if (chain[i].line !== rows[i].line) { same = false; break; }
          if (!same) break;
          const h = chain[depth];
          // Its own line still shows at or below this slot: no copy needed.
          if (v.lineBlockAt(h.from).top >= slotTop) break;
          rows.push(h);
        }
        if (rows.length) {
          const last = rows[rows.length - 1];
          const endBottom = v.lineBlockAt(last.end).bottom;
          const rowBottom = top + rows.length * lineH;
          if (endBottom < rowBottom) shift = Math.max(-lineH, endBottom - rowBottom);
        }
      }
      const gutters = v.dom.querySelector('.cm-gutters') as HTMLElement | null;
      const nums = v.dom.querySelector('.cm-lineNumbers') as HTMLElement | null;
      const line = v.contentDOM.querySelector('.cm-line') as HTMLElement | null;
      const cs = getComputedStyle(v.contentDOM);
      const lineCs = line ? getComputedStyle(line) : null;
      const textLeft = line
        ? line.getBoundingClientRect().left + parseFloat(lineCs!.paddingLeft || '0') - sRect.left + sd.scrollLeft
        : (gutters?.offsetWidth ?? 0);
      const numRight = nums ? nums.getBoundingClientRect().right - sRect.left : 0;
      const bg = getComputedStyle(v.dom).backgroundColor;
      const gbg = gutters ? getComputedStyle(gutters).backgroundColor : '';
      const opaque = (c: string) => (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent' ? c : '');
      return {
        rows,
        shift,
        scrollLeft: sd.scrollLeft,
        textLeft,
        numRight,
        gutterW: gutters?.offsetWidth ?? 0,
        width: sd.clientWidth,
        top: sd.offsetTop,
        lineH,
        font: `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} / ${lineH}px ${cs.fontFamily}`,
        color: cs.color,
        bg: opaque(bg) || '#1e1e1e',
        gutterBg: opaque(gbg) || opaque(bg) || '#1e1e1e',
      };
    }

    write(l: Layout | null) {
      const d = this.dom;
      if (!l || !l.rows.length) {
        if (d.style.display !== 'none') d.style.display = 'none';
        this.key = '';
        return;
      }
      const s = d.style;
      s.display = '';
      s.top = `${l.top}px`;
      s.width = `${l.width}px`;
      s.font = l.font;
      s.color = l.color;
      s.tabSize = String(this.view.state.tabSize);
      s.setProperty('--sticky-bg', l.bg);
      s.setProperty('--sticky-gutter-bg', l.gutterBg);
      s.setProperty('--sticky-row-h', `${l.lineH}px`);
      s.height = `${l.rows.length * l.lineH + l.shift}px`;
      const key = l.rows.map((r) => r.line).join(',') + `|${l.gutterW}|${l.numRight}|${l.lineH}`;
      if (key !== this.key) {
        this.key = key;
        const state = this.view.state;
        d.innerHTML = '';
        l.rows.forEach((r, i) => {
          const dl = state.doc.line(r.line);
          const row = document.createElement('div');
          row.className = 'cm-stickyRow';
          row.dataset.line = String(r.line);
          row.dataset.depth = String(i);
          row.title = `Line ${r.line}`;
          row.style.top = `${i * l.lineH}px`;
          const text = document.createElement('div');
          text.className = 'cm-stickyText';
          text.innerHTML = lineHtml(state, dl.from, dl.to);
          const gut = document.createElement('div');
          gut.className = 'cm-stickyGutter';
          gut.style.width = `${l.gutterW}px`;
          const num = document.createElement('span');
          num.className = 'cm-stickyNum';
          num.textContent = String(r.line);
          num.style.width = `${l.numRight}px`;
          gut.appendChild(num);
          row.append(text, gut);
          d.appendChild(row);
        });
      }
      const rows = d.children;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i] as HTMLElement;
        const last = i === rows.length - 1;
        row.style.transform = last && l.shift ? `translateY(${l.shift}px)` : '';
        (row.firstChild as HTMLElement).style.transform = `translateX(${l.textLeft - l.scrollLeft}px)`;
      }
    }

    destroy() {
      this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
      this.dom.remove();
    }
  },
);

const stickyTheme = EditorView.baseTheme({
  '.cm-stickyScroll': {
    position: 'absolute',
    left: '0',
    zIndex: '3',
    overflow: 'hidden',
    pointerEvents: 'none',
    // VS Code's scrollbar.shadow under the stack.
    boxShadow: '0 4px 4px -3px rgba(0, 0, 0, 0.6)',
  },
  '&light .cm-stickyScroll': { boxShadow: '0 4px 4px -3px rgba(0, 0, 0, 0.25)' },
  '.cm-stickyRow': {
    position: 'absolute',
    left: '0',
    right: '0',
    height: 'var(--sticky-row-h)',
    lineHeight: 'var(--sticky-row-h)',
    overflow: 'hidden',
    whiteSpace: 'pre',
    // Translucent like VS Code: the covered lines show faintly through, so
    // the header reads as floating over the code rather than replacing it.
    background: 'color-mix(in srgb, var(--sticky-bg) 82%, transparent)',
    cursor: 'pointer',
    pointerEvents: 'auto',
  },
  '.cm-stickyRow:last-child': { height: 'calc(var(--sticky-row-h) + 1px)' },
  '.cm-stickyText': { position: 'absolute', left: '0', top: '0', whiteSpace: 'pre' },
  '.cm-stickyGutter': {
    position: 'absolute',
    left: '0',
    top: '0',
    bottom: '0',
    background: 'color-mix(in srgb, var(--sticky-gutter-bg) 82%, transparent)',
  },
  '.cm-stickyNum': {
    display: 'inline-block',
    boxSizing: 'border-box',
    paddingRight: '3px',
    textAlign: 'right',
    color: '#6e7681',
  },
  '&dark .cm-stickyRow:hover': { background: '#2a2d2e' },
  '&dark .cm-stickyRow:hover .cm-stickyGutter': { background: '#2a2d2e' },
  '&light .cm-stickyRow:hover, &light .cm-stickyRow:hover .cm-stickyGutter': { background: '#f0f0f0' },
});

export function stickyScroll(rows = 5): Extension {
  return [maxRows.of(rows), stickyPlugin, stickyTheme];
}
