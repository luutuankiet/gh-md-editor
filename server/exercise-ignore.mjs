// Folders the exercise lists leave out: the user-only setting
// `exercises.ignoredFolders`, a list of absolute or ~/ paths. For a host whose
// served folder holds other machines' files (a container's home, a mirror).
import os from 'node:os';
import path from 'node:path';

// One entry as an absolute folder, or null when it cannot name one. A relative
// path is refused: which folder it is relative to would be a guess. "/" would
// hide every exercise, so it is refused too.
export function ignoredFolder(raw, homeDir = os.homedir()) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const full = text === '~' || text.startsWith('~/') ? path.join(homeDir, text.slice(1)) : text;
  if (!path.isAbsolute(full)) return null;
  const abs = path.resolve(full);
  return abs === path.parse(abs).root ? null : abs;
}

export const ignoredFolders = (value, homeDir) =>
  [...new Set((Array.isArray(value) ? value : []).map((v) => ignoredFolder(v, homeDir)).filter(Boolean))];

// Whole folder names only: ignoring /a/dev leaves /a/dev-two alone.
export const isIgnored = (abs, folders) => folders.some((f) => abs === f || abs.startsWith(f + path.sep));
