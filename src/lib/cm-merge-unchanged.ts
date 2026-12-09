import { ViewPlugin, Decoration, EditorView, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { RangeSetBuilder, type EditorState } from '@codemirror/state';
import { getChunks } from '@codemirror/merge';

// Shades the stretches of a diff that the merge view can fold away, the way
// VS Code paints `diffEditor.unchangedCodeBackground` over its hideable
// unchanged regions. Folded, the shade is invisible behind the strip; once a
// strip is opened (or everything is expanded from the toolbar) the revealed
// lines stay greyed, so the changed hunks and their few lines of context are
// what stands out.
//
// The ranges must be exactly the ones the package folds, or a revealed region
// would show a band of unshaded lines at its edges. @codemirror/merge keeps its
// range builder private, so this repeats its arithmetic: `margin` lines of
// context kept beside every chunk (none at the very start or end of the file),
// and only stretches of at least `minSize` lines count. Pass the same numbers
// given to the merge view's `collapseUnchanged`.
export const UNCHANGED_MARGIN = 3;
export const UNCHANGED_MIN_SIZE = 4;

const shade = Decoration.line({ class: 'cm-unchangedCode' });

function build(state: EditorState, margin: number, minLines: number): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const info = getChunks(state);
  if (!info) return b.finish();
  const isA = info.side === 'a';
  const doc = state.doc;
  let prevLine = 1;
  for (let i = 0; ; i++) {
    const chunk = i < info.chunks.length ? info.chunks[i] : null;
    const from = i ? prevLine + margin : 1;
    const to = chunk ? doc.lineAt(isA ? chunk.fromA : chunk.fromB).number - 1 - margin : doc.lines;
    if (to - from + 1 >= minLines) {
      for (let n = from; n <= to; n++) b.add(doc.line(n).from, doc.line(n).from, shade);
    }
    if (!chunk) break;
    prevLine = doc.lineAt(Math.min(doc.length, isA ? chunk.toA : chunk.toB)).number;
  }
  return b.finish();
}

export function unchangedShade(margin = UNCHANGED_MARGIN, minSize = UNCHANGED_MIN_SIZE) {
  return [
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = build(view.state, margin, minSize);
        }
        update(u: ViewUpdate) {
          if (u.docChanged || getChunks(u.state)?.chunks !== getChunks(u.startState)?.chunks) {
            this.decorations = build(u.state, margin, minSize);
          }
        }
      },
      { decorations: (p) => p.decorations },
    ),
    // VS Code's default for diffEditor.unchangedCodeBackground.
    EditorView.baseTheme({
      '&dark .cm-unchangedCode': { backgroundColor: '#74747429' },
      '&light .cm-unchangedCode': { backgroundColor: '#b8b8b829' },
    }),
  ];
}
