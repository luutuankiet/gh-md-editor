// Per-tab undo history for the IDE shell, kept in memory only.
//
// The shell renders a group's active tab inside a `{#key}` block, so switching
// tabs destroys the CodeMirror view and builds a fresh one from the buffer text,
// and the undo stack died with it: Ctrl+Z after coming back to a tab did
// nothing. The editor's state is serialized here when the view goes away and
// handed back when the same tab is shown again.
//
// Never written to localStorage: a history holds every change ever typed into
// the buffer, which is far too large for the session snapshot, and an undo
// stack that outlives a reload would replay edits against text it never saw.

const CAP = 50;
// Insertion order doubles as least-recently-used order: every save re-inserts.
const saved = new Map<string, { doc: string; json: unknown }>();
// A rename moves the entry, but the view still showing the tab is torn down
// afterwards and saves under the name it was created with. This sends that
// late save to the new name.
const movedTo = new Map<string, string>();

export function saveHistory(key: string, doc: string, json: unknown) {
  if (!key) return;
  const to = movedTo.get(key);
  if (to !== undefined) movedTo.delete(key);
  const k = to ?? key;
  saved.delete(k);
  saved.set(k, { doc, json });
  while (saved.size > CAP) saved.delete(saved.keys().next().value as string);
}

// The stored state for `key`, only if it was taken from exactly this text.
// A file reloaded from disk or changed elsewhere in the meantime gets a fresh
// history: replaying old changes against different text would corrupt it.
export function takeHistory(key: string, doc: string): unknown | null {
  if (!key) return null;
  const s = saved.get(key);
  if (!s) return null;
  saved.delete(key);
  // CodeMirror stores every line break as \n.
  return s.doc === doc.replace(/\r\n?/g, '\n') ? s.json : null;
}

export function renameHistory(from: string, to: string) {
  if (!from || from === to) return;
  movedTo.set(from, to);
  const s = saved.get(from);
  if (!s) return;
  saved.delete(from);
  saved.set(to, s);
}

// Drops the history of tabs that are no longer open anywhere.
export function pruneHistory(open: Set<string>) {
  for (const k of [...saved.keys()]) if (!open.has(k)) saved.delete(k);
}
