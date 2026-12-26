// Language servers for exercises kept outside the project they were made for.
// Such an exercise is served from its own folder, while everything decided by
// where a file sits (which remembered servers start for it, which programs and
// which Python it gets) follows the place it would have inside its project.

import { accessSync, constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { homeFolder, placeOf, readRoot } from './exercise-place.mjs';
import { projectTySettings } from './lsp-ty-settings.mjs';

const EX_ROOT = 'teaching-exercises';
const WINDOWS = process.platform === 'win32';

const holds = (folder, abs) => abs === folder || abs.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);

function canRun(file) {
  try { accessSync(file, fsConstants.X_OK); return true; } catch { return false; }
}

// The exercise an absolute path is in (or is), when it is served by the rules
// above; null for any other path, and for an exercise with no root file inside
// the served root, which is served from where it sits.
// → {folder, logicalFolder, project, repo}, the last two null when not known
export async function placedExercise(abs, settings, insideRoot) {
  const parts = abs.split(path.sep);
  const at = parts.lastIndexOf(EX_ROOT);
  if (at === -1 || parts.length < at + 3) return null;
  const folder = parts.slice(0, at + 3).join(path.sep);
  const real = await fs.realpath(folder).catch(() => null);
  if (!real) return null;
  if (!(await readRoot(real))) {
    const home = homeFolder(settings);
    return !insideRoot(folder) && home && holds(home, real) ? { folder, logicalFolder: folder, project: null, repo: null } : null;
  }
  const place = await placeOf(real, settings);
  return {
    folder,
    logicalFolder: place.repo ? place.logical : folder,
    project: place.repo ? place.project : null,
    repo: place.repo,
  };
}

// Where a path in the exercise would sit inside its project.
export const logicalPath = (placed, abs) => path.join(placed.logicalFolder, path.relative(placed.folder, abs));

const projectFolders = (placed) => [...new Set([placed?.project, placed?.repo].filter(Boolean))];

// The project's folders of installed programs, nearest first.
export function programFolders(placed) {
  return projectFolders(placed).map((dir) => path.join(dir, 'node_modules', '.bin'));
}

// The Python a file without its own environment would find by walking up from
// inside its project. An activated environment comes first, as it does there.
function projectPython(placed, env = process.env) {
  if (!placed || env.VIRTUAL_ENV) return null;
  return projectFolders(placed)
    .map((dir) => path.join(dir, '.venv', ...(WINDOWS ? ['Scripts', 'python.exe'] : ['bin', 'python'])))
    .find(canRun) ?? null;
}

function foldersAbove(folder) {
  const out = [];
  for (let dir = folder; dir !== path.dirname(dir); dir = path.dirname(dir)) out.push(path.dirname(dir));
  return out;
}

// What ty would find by walking up from inside the project, as its
// `configuration` setting; null when there is nothing to add. A script with a
// header has an environment of its own, never the project's.
export async function projectTy(placed, script) {
  if (!placed?.repo) return null;
  const [topic, set] = foldersAbove(placed.folder);
  const found = await projectTySettings([placed.folder, topic, set], foldersAbove(placed.logicalFolder).slice(2));
  const python = script?.scope.metadata ? null : projectPython(placed);
  // Inside the project such a script gets the project's extra paths, not its root.
  if (script?.scope.metadata) delete found?.environment?.root;
  if (!found && !python) return null;
  return { ...found, environment: { ...(python && { python }), ...found?.environment } };
}

// Those settings under the ones the server gets anyway. ty joins its lists of
// folders, the project's first.
export function underTySettings(project, settings, merge) {
  const out = merge({ ty: { configuration: project } }, settings);
  const own = settings.ty?.configuration?.environment ?? {};
  for (const key of ['root', 'extra-paths']) {
    if (project.environment[key] && own[key]) out.ty.configuration.environment[key] = [...project.environment[key], ...own[key]];
  }
  return out;
}

// The nearest folder at or above `from`, up to `top`, that holds `marker`.
async function markerAbove(marker, from, top) {
  for (let dir = from; holds(top, dir); dir = path.dirname(dir)) {
    if (await fs.access(path.join(dir, marker)).then(() => true, () => false)) return dir;
    if (dir === path.dirname(dir)) break;
  }
  return null;
}

// The folder to offer a server in; null when the kind needs a marker file and
// neither the exercise nor its project has one above the file.
export async function offerFolder(placed, spec, fileAbs) {
  if (!spec.marker) return placed.folder;
  const own = await markerAbove(spec.marker, path.dirname(fileAbs), placed.folder);
  if (own) return own;
  const top = placed.repo ?? placed.project;
  return top && (await markerAbove(spec.marker, path.dirname(placed.logicalFolder), top)) ? placed.folder : null;
}

// The folder to start a remembered server in for a file of the exercise, or
// null when what was remembered does not cover it.
export function startFolder(placed, remembered, fileAbs) {
  if (holds(remembered, fileAbs)) return holds(placed.folder, remembered) ? remembered : placed.folder;
  return holds(remembered, logicalPath(placed, fileAbs)) ? placed.folder : null;
}

// The folder to remember for a server started in the exercise: the one that
// would have been offered inside the project, so one yes covers the project's
// other exercises too.
export async function rememberedFolder(placed, spec, folderAbs, workspaceAbs, root) {
  if (!placed || folderAbs !== placed.folder) return folderAbs;
  if (spec.marker) {
    const top = placed.repo ?? placed.project;
    const own = await markerAbove(spec.marker, folderAbs, folderAbs);
    return own ?? (top && (await markerAbove(spec.marker, path.dirname(placed.logicalFolder), top))) ?? folderAbs;
  }
  return [workspaceAbs, root].find((dir) => dir && holds(dir, placed.logicalFolder)) ?? placed.project ?? folderAbs;
}
