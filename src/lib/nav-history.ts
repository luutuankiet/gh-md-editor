// Go Back / Go Forward, as in VS Code: every jump (go to definition, a
// reference, a peek's "open", a jump inside one file) first records where the
// caret was, so Back returns there. Kept in memory only; a reload starts a
// fresh history, as VS Code's does per window.

export interface NavLoc {
  // Workspace path as tabs key it (root-relative inside the served root).
  path: string;
  // 1-based line and 0-based column of the caret; absent when unknown.
  line?: number;
  col?: number;
}

const CAP = 50;
const back: NavLoc[] = [];
const fwd: NavLoc[] = [];

// Each mounted code editor registers how to read its caret, so the shell can
// record "where I am" for whichever tab is active without reaching into it.
const cursors = new Map<string, () => { line: number; col: number } | null>();

export function registerNavCursor(path: string, read: () => { line: number; col: number } | null): () => void {
  cursors.set(path, read);
  return () => {
    if (cursors.get(path) === read) cursors.delete(path);
  };
}

/** The caret location in `path`'s editor, or just the path when none is mounted. */
export function locOf(path: string): NavLoc {
  const c = cursors.get(path)?.();
  return c ? { path, line: c.line, col: c.col } : { path };
}

// Two records on the same line of the same file are one place: a second
// Mod+click on the line you just came back to should not need two Backs.
function same(a: NavLoc | undefined, b: NavLoc): boolean {
  return !!a && a.path === b.path && (a.line ?? 1) === (b.line ?? 1);
}

/** Records `from` as the place to come back to; a new jump drops the forward list. */
export function pushNav(from: NavLoc) {
  if (!from.path) return;
  fwd.length = 0;
  if (same(back[back.length - 1], from)) back[back.length - 1] = from;
  else back.push(from);
  if (back.length > CAP) back.splice(0, back.length - CAP);
}

/** Pops the previous place, recording `here` for Forward. Null when there is none. */
export function navBack(here: NavLoc | null): NavLoc | null {
  let to = back.pop();
  while (to && here && same(to, here)) to = back.pop();
  if (!to) return null;
  if (here?.path) fwd.push(here);
  return to;
}

/** The inverse of navBack. */
export function navForward(here: NavLoc | null): NavLoc | null {
  let to = fwd.pop();
  while (to && here && same(to, here)) to = fwd.pop();
  if (!to) return null;
  if (here?.path) back.push(here);
  return to;
}
