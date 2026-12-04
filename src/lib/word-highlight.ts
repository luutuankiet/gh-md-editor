// Selection-instance highlight, ported from the cmd_f VS Code extension and
// widened to match VS Code's own selection highlight. A selection that is
// exactly one whole word (what a double-click makes) lights up the other
// whole-word copies; any other non-blank selection inside one line lights up
// its literal copies. Empty and multi-line selections clear it, which keeps
// the plain cursor quiet: the old always-on cursor-word layer (removed in
// v0.5.x as noise) is what this gating replaces.
// Imports stay inside the vite ONE-CM-CORE dedupe graph.
import { EditorView, Decoration, ViewPlugin } from '@codemirror/view';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';
import type { EditorState, Text } from '@codemirror/state';

const MAX_MATCHES = 2000;
// Longer selections are almost never repeated and cost a scan for nothing.
const MAX_LENGTH = 200;

// Every occurrence of the selected text, the selection's own included, or []
// when the selection does not qualify (see the header). Shared by the
// decoration plugin below and the hosts' scrollbar tick rails.
export function wordMatchRanges(state: EditorState): { from: number; to: number }[] {
  const sel = state.selection.main;
  if (sel.empty || sel.to - sel.from > MAX_LENGTH) return [];
  const text = state.sliceDoc(sel.from, sel.to);
  if (!text.trim() || text.includes('\n')) return [];
  const word = state.wordAt(sel.from);
  const whole = !!word && word.from === sel.from && word.to === sel.to;
  // Both the decoration plugin and the scrollbar ticks ask on every update;
  // the whole-document scan runs once per document, text and mode.
  const hit = cache.get(state.doc);
  if (hit && hit.text === text && hit.whole === whole) return hit.ranges;
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(whole ? `\\b${escaped}\\b` : escaped, 'g');
  const doc = state.doc.toString();
  const ranges: { from: number; to: number }[] = [];
  for (let m: RegExpExecArray | null; (m = re.exec(doc)) !== null; ) {
    ranges.push({ from: m.index, to: m.index + text.length });
    if (ranges.length >= MAX_MATCHES) break;
  }
  cache.set(state.doc, { text, whole, ranges });
  return ranges;
}
const cache = new WeakMap<Text, { text: string; whole: boolean; ranges: { from: number; to: number }[] }>();

const mark = Decoration.mark({ class: 'cm-gmd-word' });

function build(state: EditorState): DecorationSet {
  const ranges = wordMatchRanges(state);
  // A lone match is just the selection itself, nothing to point at.
  if (ranges.length < 2) return Decoration.none;
  // The selected copy gets no mark: a tint laid over the selection colour
  // made it look like one more match, so you could not tell which one you
  // were on. It keeps the plain selection colour; the others get a box.
  const sel = state.selection.main;
  return Decoration.set(ranges.filter((r) => r.from !== sel.from || r.to !== sel.to).map((r) => mark.range(r.from, r.to)));
}

const plugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view.state);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet) this.decorations = build(u.state);
    }
  },
  { decorations: (v) => v.decorations },
);

const theme = EditorView.baseTheme({
  // A softer fill than the focused selection plus a solid outline, so a copy
  // reads as "same text elsewhere" and never as a second selection.
  '&light .cm-gmd-word': {
    backgroundColor: 'rgba(9, 105, 218, 0.10)',
    outline: '1px solid rgba(9, 105, 218, 0.65)',
    borderRadius: '2px',
  },
  '&dark .cm-gmd-word': {
    backgroundColor: 'rgba(56, 139, 253, 0.12)',
    outline: '1px solid rgba(88, 166, 255, 0.75)',
    borderRadius: '2px',
  },
});

export const wordHighlight = [plugin, theme];
