// When the user last typed in an editor, so the language server features that
// redraw on their own (diagnostics, Error Lens, reference lens rows) can hold
// still until a pause instead of flickering at every keystroke.

import { StateField, type EditorState, type Extension } from '@codemirror/state';

// How long after the last keystroke counts as still typing.
export const TYPING_PAUSE_MS = 1000;

const lastInput = StateField.define<number>({
  create: () => 0,
  // Typed, pasted, deleted or accepted a completion; undo and programmatic
  // edits (format, a file reload) do not count.
  update: (t, tr) => (tr.docChanged && (tr.isUserEvent('input') || tr.isUserEvent('delete')) ? Date.now() : t),
});

/** Milliseconds until the current typing burst counts as paused, 0 when it already has. */
export function typingLeft(state: EditorState): number {
  const t = state.field(lastInput, false);
  return t ? Math.max(0, t + TYPING_PAUSE_MS - Date.now()) : 0;
}

/** Install once per editor that reads typingLeft(); extra copies are merged. */
export const typingPause: Extension = lastInput;
