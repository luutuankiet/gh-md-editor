// The editing behaviour every code pane shares: the main editor (CodeTab) and
// the inline peek's code pane (lsp/peek.ts) both build from this, so a key or
// a find-box tweak added here reaches both, and the two cannot drift apart.
// What stays per pane is what depends on that pane: the tab's word-wrap
// toggle, its save, go to definition and the peeks it opens.

import { Prec, type Extension } from '@codemirror/state';
import { EditorView, keymap, type KeyBinding } from '@codemirror/view';
import { defaultKeymap, historyKeymap, indentWithTab } from '@codemirror/commands';
import { indentOnInput, foldKeymap } from '@codemirror/language';
import { search, searchKeymap } from '@codemirror/search';
import { acceptCompletion } from '@codemirror/autocomplete';
import { expandSelection, shrinkSelection, resetSelectionHistory } from './expand-selection';
import { selectAllOccurrences } from './select-occurrences';
import { multiCursorMouse } from './cm-multi-cursor';
import { matchCountBadge } from './search-count';
import { wordHighlight } from './word-highlight';

/** The shared key bindings, in priority order. A pane puts its own keymap before this one. */
export const editingKeys: readonly KeyBinding[] = [
  // Structural selection. Declared before defaultKeymap so these win
  // the chord outright rather than depending on list order luck.
  // Deliberately NOT bound to Mod-, which is Cmd on macOS and would
  // shadow the platform-native select-to-line-start/end.
  { key: 'Ctrl-Shift-ArrowRight', preventDefault: true, run: expandSelection },
  { key: 'Ctrl-Shift-ArrowLeft', preventDefault: true, run: shrinkSelection },
  // VS Code's own chord for the same pair on Windows/Linux. Left off
  // macOS, where Alt+Shift+Arrow is native select-word-left/right.
  { win: 'Alt-Shift-ArrowRight', linux: 'Alt-Shift-ArrowRight', preventDefault: true, run: expandSelection },
  { win: 'Alt-Shift-ArrowLeft', linux: 'Alt-Shift-ArrowLeft', preventDefault: true, run: shrinkSelection },
  // macOS swallows Ctrl+Shift+Arrow at the window-server level, so the
  // chord above never reaches the page there. Adding Cmd clears it
  // while keeping right = expand, left = shrink on every platform, the
  // same direction as VS Code's Shift+Alt+Right.
  { mac: 'Cmd-Ctrl-Shift-ArrowRight', preventDefault: true, run: expandSelection },
  { mac: 'Cmd-Ctrl-Shift-ArrowLeft', preventDefault: true, run: shrinkSelection },
  // Select all occurrences of the selection, the all-at-once form of
  // Mod-d. Bound twice on purpose: Shift+D is the chord asked for, and
  // Shift+L is VS Code's own; some browsers claim Shift+D for
  // "bookmark all tabs" and never let the page see the keystroke.
  // Declared here so it beats searchKeymap's own Mod-Shift-l below.
  { key: 'Mod-Shift-d', preventDefault: true, run: selectAllOccurrences },
  { key: 'Mod-Shift-l', preventDefault: true, run: selectAllOccurrences },
  // Tab indents, Shift-Tab outdents. Without this nothing consumes Tab,
  // so the browser falls back to native focus traversal and lands on the
  // language picker in the corner instead of touching the document.
  indentWithTab,
  ...defaultKeymap,
  ...historyKeymap,
  // Mod-g / Shift-Mod-g are dropped: CodeMirror calls preventDefault on
  // them but never stops propagation, so the window-level panel toggle
  // would fire in the same keystroke. Enter and Shift-Enter inside the
  // find field still step through matches, so nothing is lost.
  ...searchKeymap.filter((b) => b.key !== 'Mod-g' && b.key !== 'Shift-Mod-g'),
  ...foldKeymap,
];

// Float the find box instead of docking it. Left in the flex flow a
// panel shrinks .cm-scroller, which both pushes the text down and
// desyncs the overview ruler: it scales by scroller
// clientHeight while the rail spans the full container, so every tick
// lands short by the panel's height. Out of flow fixes both at once.
// Ported from the markdown pane, which has floated since v0.7.0.
// Colors live in editor-theme.ts (Compartment-swapped light/dark).
// The bracket rules must come after the syntax theme bundle: those ship their
// own faint .cm-matchingBracket rule, and later extensions win. Click a
// bracket and BOTH boundaries need to be obvious at a glance.
/** Find box and bracket match styling. Place it after the pane's theme bundle. */
export const editingTheme: Extension = EditorView.theme({
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'rgba(229, 133, 32, 0.35)',
    outline: '1px solid rgba(84, 122, 255, 0.9)',
    borderRadius: '2px',
  },
  '.cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket': {
    backgroundColor: 'rgba(248, 81, 73, 0.25)',
    outline: '1px solid rgba(248, 81, 73, 0.9)',
    borderRadius: '2px',
  },
  '.cm-panels': { backgroundColor: 'transparent', border: 'none' },
  '.cm-panels.cm-panels-top': { borderBottom: 'none' },
  '.cm-panel.cm-search': {
    position: 'absolute',
    top: '8px',
    right: '30px',
    maxWidth: '460px',
    padding: '6px 8px',
    backdropFilter: 'blur(8px)',
    WebkitBackdropFilter: 'blur(8px)',
    borderRadius: '6px',
    boxShadow: '0 4px 12px rgba(0,0,0,0.12)',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '4px',
    fontSize: '12px',
    zIndex: '15',
  },
  '.cm-panel.cm-search input.cm-textfield': {
    padding: '2px 6px',
    fontSize: '12px',
    minWidth: '180px',
    borderRadius: '4px',
  },
  '.cm-panel.cm-search button[name]': {
    padding: '2px 8px',
    fontSize: '11px',
    border: '1px solid transparent',
    borderRadius: '3px',
    background: 'transparent',
    cursor: 'pointer',
    color: 'inherit',
  },
  '.cm-panel.cm-search label': {
    fontSize: '11px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
  },
  '.cm-panel.cm-search br': { display: 'none' },
});

/**
 * Multi-cursor mouse, auto-indent, the find box with its match count and the
 * highlight of the word under the caret. History is left to the pane, which
 * may restore a saved one; the keys come separately (editingKeymap) so a pane
 * can put its own bindings ahead of them.
 */
export function editingCore(): Extension {
  return [
    multiCursorMouse,
    indentOnInput(),
    search({ top: true }),
    matchCountBadge,
    wordHighlight,
    // The expand/shrink ladder holds document offsets; an edit invalidates them.
    EditorView.updateListener.of((u) => { if (u.docChanged) resetSelectionHistory(u.view); }),
  ];
}

/** The shared keys as one keymap. Declare the pane's own keymap before it to win a chord. */
export function editingKeymap(): Extension {
  return [acceptOnTab, keymap.of(editingKeys as KeyBinding[])];
}

// Tab accepts the highlighted suggestion while the completion list is open,
// as in VS Code; with no list open acceptCompletion returns false and Tab falls
// through to indentWithTab (or to the next snippet field). Highest precedence
// so an open list also beats snippet-field Tab, matching VS Code, where the
// suggest widget takes Tab before the snippet does.
const acceptOnTab: Extension = Prec.highest(keymap.of([{ key: 'Tab', run: acceptCompletion }]));
