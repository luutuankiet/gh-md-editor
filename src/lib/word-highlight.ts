// Selection-instance highlight, ported from the cmd_f VS Code extension and
// widened to match VS Code's own selection highlight. A selection that is
// exactly one whole word (what a double-click makes) lights up the other
// whole-word copies; any other non-blank selection inside one line lights up
// its literal copies. Multi-line selections clear it. A plain cursor counts as
// a double-click on its word only where cursorWordOccurrences is on (the
// editor.occurrencesHighlight setting), so single and double click look alike.
// That cursor highlight never follows typing: any edit clears it, and the
// caret moves an edit makes do not bring it back. What does bring it back is
// set by occurrenceTrigger: a mouse click only ('click'), or also a keyboard
// caret move ('cursor', VS Code's behaviour).
// Imports stay inside the vite ONE-CM-CORE dedupe graph.
import { EditorView, Decoration, ViewPlugin } from '@codemirror/view';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';
import { Facet, StateField, type EditorState, type Text, type Transaction } from '@codemirror/state';

const MAX_MATCHES = 2000;
// Longer selections are almost never repeated and cost a scan for nothing.
const MAX_LENGTH = 200;

// Every occurrence of the selected text, the selection's own included, or []
// when the selection does not qualify (see the header). Shared by the
// decoration plugin below and the hosts' scrollbar tick rails.
export function wordMatchRanges(state: EditorState): { from: number; to: number }[] {
  const sel = state.selection.main;
  let text: string, whole: boolean;
  if (sel.empty) {
    // A plain cursor counts as a double-click on the word it sits in, when the
    // editor.occurrencesHighlight setting turned that on for this view.
    if (!state.facet(cursorWordOccurrences)) return [];
    // Typed into, or reached in a way the trigger does not count.
    if (!state.field(cursorWordArmed, false)) return [];
    const w = state.wordAt(sel.head);
    if (!w) return [];
    text = state.sliceDoc(w.from, w.to);
    whole = true;
  } else {
    if (sel.to - sel.from > MAX_LENGTH) return [];
    text = state.sliceDoc(sel.from, sel.to);
    if (!text.trim() || text.includes('\n')) return [];
    const word = state.wordAt(sel.from);
    whole = !!word && word.from === sel.from && word.to === sel.to;
  }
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
// On in a view that wants the word around a plain cursor treated like a
// double-clicked word (editor.occurrencesHighlight).
export const cursorWordOccurrences = Facet.define<boolean, boolean>({ combine: (v) => v.some(Boolean) });

// Which caret moves light up the word under a plain cursor: 'click' only a
// mouse click (gh-md-editor.occurrencesHighlight.trigger), 'cursor' any caret
// move the user makes. A pane that never sets it keeps 'cursor'.
export type OccurrenceTrigger = 'click' | 'cursor';
export const occurrenceTrigger = Facet.define<OccurrenceTrigger, OccurrenceTrigger>({
  combine: (v) => (v.length ? v[v.length - 1] : 'cursor'),
});

// Whether the plain cursor's word may light up now. Starts off so opening a
// file highlights nothing until the first click.
function armed(tr: Transaction, was: boolean): boolean {
  // An edit (typing, paste, undo, format) clears it, and the caret move that
  // comes with the edit does not count as a fresh move.
  if (tr.docChanged) return false;
  if (!tr.selection) return was;
  if (tr.isUserEvent('select.pointer')) return true;
  // Arrow keys, Home and End, go-to: user selection events that are not a
  // pointer. Programmatic moves (search jumps, reveal) carry no user event.
  return tr.state.facet(occurrenceTrigger) === 'cursor' && tr.isUserEvent('select');
}
const cursorWordArmed = StateField.define<boolean>({
  create: () => false,
  update: (was, tr) => armed(tr, was),
});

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
      if (u.docChanged || u.selectionSet || u.transactions.some((t) => t.reconfigured)) this.decorations = build(u.state);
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

export const wordHighlight = [cursorWordArmed, plugin, theme];
