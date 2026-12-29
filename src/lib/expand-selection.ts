import { EditorSelection, type EditorState, type SelectionRange } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';

// Shrink is only meaningful as the inverse of grow, so each view keeps the
// ladder it climbed: the whole selection, every caret, before and after each
// step. Keyed weakly: a closed tab's view is garbage either way.
const history = new WeakMap<EditorView, { before: EditorSelection; after: EditorSelection }[]>();

// The block that starts on this line and runs while indentation stays deeper.
// The fallback for StreamLanguage grammars (shell, ini, dotenv, the whole
// legacy-modes tail), whose parse trees are flat token streams — there are no
// enclosing nodes for selectParentSyntax to climb, so it reports no growth.
function indentBlock(state: EditorState, range: SelectionRange) {
  const startLine = state.doc.lineAt(range.from);
  const endLine = state.doc.lineAt(range.to);
  const indentOf = (text: string) => text.match(/^\s*/)![0].length;

  // Walk up to the nearest line that is shallower than the selection: that is
  // the block header (`if ...`, `def ...`, a section comment), and the block
  // is it plus everything indented under it.
  let base = startLine;
  let baseIndent = indentOf(startLine.text);
  if (!startLine.text.trim()) return null;
  for (let i = startLine.number - 1; i >= 1; i--) {
    const l = state.doc.line(i);
    if (!l.text.trim()) continue;
    const ind = indentOf(l.text);
    if (ind < baseIndent) {
      base = l;
      baseIndent = ind;
      break;
    }
  }

  let last = Math.max(base.number, endLine.number);
  for (let i = last + 1; i <= state.doc.lines; i++) {
    const l = state.doc.line(i);
    if (!l.text.trim()) continue;
    if (indentOf(l.text) > baseIndent) last = i;
    else break;
  }
  const block = { from: base.from, to: state.doc.line(last).to };
  // Only useful if it actually contains more than what is already selected.
  if (block.from >= range.from && block.to <= range.to) return null;
  return block;
}

type Span = { from: number; to: number };

const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const CLOSE: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
// How far either side of the selection the bracket scan looks. Pairs that open
// before the window are missed, which only costs the outermost rungs of a
// very long file; the indent block and whole-document rungs still follow.
const WINDOW = 50_000;

const STRING_NODE = /string|quoted/i;
const SKIP_NODE = /string|comment|regexp|quoted/i;

// Shrink a span past surrounding whitespace, so "inside the brackets" is the
// text itself rather than the newline and indentation around it.
function trimSpan(text: string, offset: number, from: number, to: number): Span {
  while (from < to && /\s/.test(text[from - offset])) from++;
  while (to > from && /\s/.test(text[to - 1 - offset])) to--;
  return { from, to };
}

// Every bracket pair in a window around the selection, found by one forward
// pass. Brackets inside strings, comments and regexes are ignored when the
// grammar marks them; a file with no grammar treats every bracket as code.
// Each pair also collects the commas that sit directly inside it, which is
// how one argument or one dict entry becomes a rung of its own.
function bracketPairs(state: EditorState, sel: Span) {
  const from = Math.max(0, sel.from - WINDOW);
  const to = Math.min(state.doc.length, sel.to + WINDOW);
  const text = state.sliceDoc(from, to);
  const skip = new Uint8Array(text.length);
  syntaxTree(state).iterate({
    from,
    to,
    enter: (n) => {
      if (!SKIP_NODE.test(n.name)) return;
      for (let i = Math.max(n.from, from); i < Math.min(n.to, to); i++) skip[i - from] = 1;
      return false;
    },
  });
  const pairs: { open: number; close: number; commas: number[] }[] = [];
  const stack: { ch: string; at: number; commas: number[] }[] = [];
  for (let i = 0; i < text.length; i++) {
    if (skip[i]) continue;
    const ch = text[i];
    if (OPEN[ch]) stack.push({ ch, at: from + i, commas: [] });
    else if (CLOSE[ch]) {
      // A stray closer pops back to its own opener if there is one; an
      // unmatched one is ignored rather than allowed to wreck the stack.
      let k = stack.length - 1;
      while (k >= 0 && stack[k].ch !== CLOSE[ch]) k--;
      if (k < 0) continue;
      const top = stack[k];
      stack.length = k;
      pairs.push({ open: top.at, close: from + i, commas: top.commas });
    } else if (ch === ',' && stack.length) stack[stack.length - 1].commas.push(from + i);
  }
  return { pairs, text, offset: from };
}

// Quote pairs on the selection's line, for files with no grammar at all. With
// a grammar the string node is the authority, since a line scan cannot tell
// `'sql/" + x + "'` (two strings) from one string.
function lineQuotes(state: EditorState, sel: Span): Span[] {
  const line = state.doc.lineAt(sel.from);
  if (sel.to > line.to) return [];
  const out: Span[] = [];
  const open: Record<string, number> = {};
  for (let i = 0; i < line.text.length; i++) {
    const ch = line.text[i];
    if (ch !== '"' && ch !== "'" && ch !== '`') continue;
    if (i > 0 && line.text[i - 1] === '\\') continue;
    if (open[ch] === undefined) open[ch] = i;
    else {
      const a = line.from + open[ch];
      const b = line.from + i + 1;
      out.push({ from: a + 1, to: b - 1 }, { from: a, to: b });
      delete open[ch];
    }
  }
  return out;
}

// Inside of a string node: past any prefix (r, b, f, u...) and the quote run,
// including Python's triple quotes.
function stringInner(text: string, from: number): Span | null {
  const m = /^([A-Za-z]{0,2})("""|'''|"|'|`)/.exec(text);
  if (!m) return null;
  const q = m[2];
  if (text.length < m[0].length + q.length || !text.endsWith(q)) return null;
  return { from: from + m[0].length, to: from + text.length - q.length };
}

// Every range a press could grow to, before picking the smallest. The sources,
// after VS Code's smart select: the word, each enclosing syntax node, the
// inside of each enclosing string, the inside and the whole of each enclosing
// bracket pair, the comma-separated item inside it, and the selection's lines
// without their indentation.
export function expansionCandidates(state: EditorState, sel: Span): Span[] {
  const out: Span[] = [];
  const doc = state.doc;

  if (sel.from === sel.to) {
    const word = state.wordAt(sel.from);
    if (word && !word.empty) out.push({ from: word.from, to: word.to });
  }

  const tree = syntaxTree(state);
  const seen = new Set<unknown>();
  const starts = [
    tree.resolveInner(sel.from, 1),
    tree.resolveInner(sel.from, -1),
    tree.resolveInner(sel.to, -1),
    tree.resolveInner(sel.to, 1),
  ];
  for (const start of starts) {
    for (let n: SyntaxNode | null = start; n && n.parent; n = n.parent) {
      if (n.from > sel.from || n.to < sel.to) continue;
      const key = `${n.from}:${n.to}:${n.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ from: n.from, to: n.to });
      if (STRING_NODE.test(n.name) && n.to - n.from <= WINDOW) {
        const inner = stringInner(state.sliceDoc(n.from, n.to), n.from);
        if (inner) out.push(inner);
      }
    }
  }
  if (tree.length === 0) out.push(...lineQuotes(state, sel));

  const { pairs, text, offset } = bracketPairs(state, sel);
  for (const p of pairs) {
    if (p.open > sel.from || p.close + 1 < sel.to) continue;
    out.push({ from: p.open, to: p.close + 1 });
    out.push(trimSpan(text, offset, p.open + 1, p.close));
    if (p.commas.length) {
      const edges = [p.open, ...p.commas, p.close];
      for (let i = 0; i + 1 < edges.length; i++) {
        if (edges[i] < sel.from && edges[i + 1] >= sel.to) {
          out.push(trimSpan(text, offset, edges[i] + 1, edges[i + 1]));
          break;
        }
      }
    }
  }

  const first = doc.lineAt(sel.from);
  const last = doc.lineAt(sel.to);
  const lines = trimSpan(doc.sliceString(first.from, last.to), first.from, first.from, last.to);
  out.push(lines);

  return out.filter(
    (c) => c.from <= sel.from && c.to >= sel.to && (c.from < sel.from || c.to > sel.to) && c.to > c.from,
  );
}

// The smallest range that strictly contains the selection, or null when only
// the fallbacks (indent block, whole document) are left.
export function nextExpansion(state: EditorState, sel: Span): Span | null {
  let best: Span | null = null;
  for (const c of expansionCandidates(state, sel)) {
    if (!best || c.to - c.from < best.to - best.from) best = c;
  }
  return best;
}

// One structural step for one range: the smallest candidate above, then the
// indentation block (for grammars with flat trees), then the whole document.
function nextStep(state: EditorState, range: SelectionRange): Span | null {
  const next = nextExpansion(state, range) ?? indentBlock(state, range);
  if (next) return next;
  const whole = { from: 0, to: state.doc.length };
  return range.from > whole.from || range.to < whole.to ? whole : null;
}

// Grow every range by one step. The markdown pane passes its own step, which
// also climbs heading sections. A step that would swallow another caret waits
// while any other caret can still grow, so carets only merge when nothing else
// is left to select; the ladder still brings them all back.
export function growSelection(view: EditorView, step: (state: EditorState, range: SelectionRange) => Span | null): boolean {
  const before = view.state.selection;
  const steps = before.ranges.map((range) => step(view.state, range));
  if (!steps.some(Boolean)) return false;

  const swallows = (span: Span, own: number) =>
    before.ranges.some((other, i) => i !== own && other.from >= span.from && other.to <= span.to);
  const apart = steps.map((span, i) => (span && swallows(span, i) ? null : span));
  const taken = apart.some(Boolean) ? apart : steps;

  const ranges = before.ranges.map((range, i) => {
    const span = taken[i];
    return span ? EditorSelection.range(span.from, span.to) : range;
  });
  view.dispatch({ selection: EditorSelection.create(ranges, before.mainIndex), scrollIntoView: true });
  const ladder = history.get(view) ?? [];
  ladder.push({ before, after: view.state.selection });
  history.set(view, ladder);
  return true;
}

export const expandSelection = (view: EditorView): boolean => growSelection(view, nextStep);

// Step back down the ladder this view climbed. A selection changed by hand since
// the last step has no ladder: going back would drop carets added after it, or
// jump to where the caret used to be. The key is always taken, or Alt+Shift+Left
// would fall through to CodeMirror's select-syntax-left.
export function shrinkSelection(view: EditorView): boolean {
  const ladder = history.get(view);
  const last = ladder?.pop();
  if (!last) return true;
  if (!last.after.eq(view.state.selection)) {
    history.delete(view);
    return true;
  }
  view.dispatch({ selection: last.before, scrollIntoView: true });
  return true;
}

// Edits invalidate the ladder — the ranges it holds no longer describe the
// document. Called from the editor's update listener.
export function resetSelectionHistory(view: EditorView) {
  history.delete(view);
}
