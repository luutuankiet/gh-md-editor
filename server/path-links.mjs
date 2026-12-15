// Which paths written in a source file name a real file: the lookup behind
// Cmd/Ctrl-click on a path in a comment or a string in a code tab.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_PATHS = 64;
const MAX_PATH_LENGTH = 1024;
// More folders than any real project nests, so a hostile depth stays cheap.
const MAX_FOLDERS = 40;

const isInside = (dir, abs) => abs === dir || abs.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

// Nearest folder at or above `dir` that holds .git (a file in a worktree).
async function repositoryOf(dir) {
  for (let d = dir, i = 0; i < MAX_FOLDERS; d = path.dirname(d), i++) {
    if (await fs.stat(path.join(d, '.git')).catch(() => null)) return d;
    if (d === path.dirname(d)) return null;
  }
  return null;
}

// The folders to try, nearest first, each with the folder its results may not
// leave. A file in the workspace walks up to the workspace; a file outside it
// walks up to its own repository, or stays in its own folder when it has none.
async function searchFolders(fileDir, workspace, root) {
  const out = [];
  if (fileDir) {
    const top = isInside(workspace, fileDir) ? workspace : (await repositoryOf(fileDir)) ?? fileDir;
    for (let d = fileDir; out.length < MAX_FOLDERS; d = path.dirname(d)) {
      out.push({ dir: d, top });
      if (d === top || d === path.dirname(d)) break;
    }
  }
  for (const dir of [workspace, root]) {
    if (!out.some((f) => f.dir === dir)) out.push({ dir, top: dir });
  }
  return out;
}

/**
 * Body {from, ws, paths} -> {found: {<path as written>: <client path>}}.
 * `from` is the file holding the text ('' for an unsaved tab), `ws` the open
 * workspace. `resolveSafe` is the same gate /api/file reads through, so this
 * never answers for a file the client could not open. A relative path that
 * climbs out of the folder being searched is dropped, not probed.
 */
export async function resolveWrittenPaths(body, { root, resolveSafe, toClientPath }) {
  const text = (v) => (typeof v === 'string' ? v : '');
  const workspace = resolveSafe(text(body?.ws) || '.') ?? root;
  const file = text(body?.from) ? resolveSafe(body.from) : null;
  const folders = await searchFolders(file && path.dirname(file), workspace, root);
  const asked = (Array.isArray(body?.paths) ? body.paths : [])
    .filter((p) => typeof p === 'string' && p && p.length <= MAX_PATH_LENGTH && !p.includes('\0'))
    .slice(0, MAX_PATHS);

  const found = {};
  await Promise.all(asked.map(async (written) => {
    const p = written.startsWith('~/') ? path.join(os.homedir(), written.slice(2)) : written;
    const candidates = path.isAbsolute(p)
      ? [p]
      : folders.flatMap(({ dir, top }) => {
        const abs = path.resolve(dir, p);
        return isInside(top, abs) ? [abs] : [];
      });
    for (const candidate of candidates) {
      const abs = resolveSafe(candidate);
      const st = abs && await fs.stat(abs).catch(() => null);
      if (st?.isFile()) { found[written] = toClientPath(abs); return; }
    }
  }));
  return { found };
}
