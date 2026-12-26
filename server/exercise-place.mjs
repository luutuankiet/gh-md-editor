// Where an exercise belongs, whatever folder it is in.
//
// An exercise can live in the exercise home, away from the repo it was made
// for. Its `.grade/root.json` names that repo. Everything that needs an
// exercise's id, project or repo asks here instead of reading the path. An
// exercise without a root file, on a host where nothing was moved, gets exactly
// what its path says.
//
// Files under <config home>/exercise-moves/, written by the move command:
//   moved.json      {version:1, moved:{"<old path>":{id, path:"<new path>", deleted?:true}}}
//   lock.json       {version:1, pid, startedAt, sets:[{from, to}]}
//   journal/*.json  {version:1, done:false, from, to, ...}   one per set
//
// Reading never writes. A linked worktree is never recorded as a repo.
import { promises as fs, accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { EX_ROOT, EX_SKIP, IS_DEMO } from './exercise-scan.mjs';
import { ignoredFolders, isIgnored } from './exercise-ignore.mjs';

const VERSION = 1;
const HOME_KEY = 'exercises.home';
const NO_REPO = '_no-repo';
const ID = /^[0-9a-f]{16}$/;
const DATE_FOLDER = /^\d{8}(-\d+)?$/;

const under = (abs, folder) => abs === folder || abs.startsWith(folder + path.sep);
const isAbs = (v) => typeof v === 'string' && path.isAbsolute(v);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const sha = (text) => createHash('sha1').update(text).digest('hex').slice(0, 16);

const said = new Set();
function sayOnce(text) {
  if (!said.has(text)) console.error(`exercises: ${text}`);
  said.add(text);
}

// `abs` with its links resolved, also when its last folders do not exist yet.
function realish(abs) {
  for (let dir = abs; ; dir = path.dirname(dir)) {
    try { return path.join(realpathSync(dir), path.relative(dir, abs)); } catch { /* try the folder above */ }
    if (dir === path.dirname(dir)) return abs;
  }
}

// → {value, missing, broken}
async function readJson(file) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); } catch (e) { return { value: null, missing: e.code === 'ENOENT', broken: e.code !== 'ENOENT' }; }
  try {
    const value = JSON.parse(text);
    if (isObject(value) && value.version === VERSION) return { value, missing: false, broken: false };
  } catch { /* reported below */ }
  sayOnce(`cannot use ${file}: not valid, or from a newer version`);
  return { value: null, missing: false, broken: true };
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, file);
}

// ---- The home folder -------------------------------------------------------

// Checks one value of the setting `exercises.home`; an empty one means the default.
// → {home: absolute real path or null, error: text or null, warning: text or null}
// It creates nothing: for a missing folder the nearest one above it must be writable.
export function checkHome(value, settings = {}, homeDir = os.homedir()) {
  const found = locateHome(value, settings, homeDir);
  if (found.error) return found;
  let dir = found.home;
  while (!existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
  try { accessSync(dir, constants.W_OK | constants.X_OK); } catch { return { home: null, error: `cannot write to ${dir}`, warning: null }; }
  return found;
}

// The checks that need no write access: exercises in a read-only home can still be read.
function locateHome(value, settings, homeDir = os.homedir()) {
  const no = (error) => ({ home: null, error, warning: null });
  if (value !== undefined && value !== null && typeof value !== 'string') return no('the exercise folder must be text');
  const text = value?.trim() || '~/dev/exercises';
  const full = text === '~' || text.startsWith('~/') ? path.join(homeDir, text.slice(1)) : text;
  if (!path.isAbsolute(full)) return no('use a full path, or one that starts with ~/');
  const home = realish(path.resolve(full));
  if (home === path.parse(home).root) return no('the exercise folder cannot be /');
  if (home === realish(homeDir)) return no('the exercise folder cannot be your home folder itself');
  if (home.split(path.sep).includes(EX_ROOT)) return no(`the exercise folder cannot be inside a ${EX_ROOT} folder`);
  if (isIgnored(home, ignoredFolders(settings['exercises.ignoredFolders'], homeDir).flatMap((f) => [f, realish(f)]))) return no('that folder is in the ignored exercise folders');
  try { if (!statSync(home).isDirectory()) return no('that path is a file'); } catch { /* made on the first write */ }
  let warning = null;
  if (home.split(path.sep).includes('tmp')) warning = 'this folder is inside a folder named tmp';
  for (let dir = home; !warning && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) warning = 'this folder is inside a git repo';
  }
  return { home, error: null, warning };
}

// The absolute real path of the home, for reading. A bad setting gives the
// default. Null on a practice-space server, which has no home.
export function homeFolder(settings) {
  if (IS_DEMO) return null;
  return locateHome(settings?.[HOME_KEY], settings).home ?? locateHome(undefined, {}).home;
}

// ---- The root file ---------------------------------------------------------

export const rootFileOf = (exReal) => path.join(exReal, '.grade', 'root.json');

function cleanRoot(raw) {
  const within = typeof raw?.within === 'string' ? raw.within : '';
  const rootOk = raw?.root === '' || isAbs(raw?.root);
  if (!rootOk || path.isAbsolute(within) || within.split(/[\\/]/).includes('..')) return null;
  const known = typeof raw.id === 'string' && ID.test(raw.id) && isAbs(raw.path);
  return {
    version: VERSION,
    root: raw.root,
    within,
    ...(typeof raw.remote === 'string' && raw.remote ? { remote: raw.remote } : {}),
    ...(known ? { id: raw.id, path: raw.path, from: (Array.isArray(raw.from) ? raw.from : []).filter(isAbs) } : {}),
  };
}

// → {version, root, within, remote?, id?, path?, from?}, or null when there is
// no usable root file. `id`, `path` and `from` come together or not at all.
export async function readRoot(exReal) {
  const { value } = await readJson(rootFileOf(exReal));
  return value ? cleanRoot(value) : null;
}

// Replaces the root file whole. Throws when `data` would not read back.
export async function writeRoot(exReal, data) {
  const clean = cleanRoot({ ...data, version: VERSION });
  if (!clean || (data.id && !clean.id)) throw new Error('not a valid root file');
  await writeJson(rootFileOf(exReal), clean);
  return clean;
}

const git = (cwd, args) => new Promise((done) => {
  execFile('git', ['-C', cwd, ...args], { timeout: 5000 }, (error, out) => done(error ? null : out.trim()));
});

// An origin URL without its user and password. `git@host:org/repo` holds no
// secret and is kept, since it is no address without its user.
export function cleanRemote(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (!u.host) return url;
    u.username = '';
    u.password = '';
    return u.href;
  } catch { return url; }
}

// The repo part of a root file for a project folder: {root, within, remote?}.
// A linked worktree gives its main checkout; a folder outside git gives itself.
export async function repoOf(projectAbs) {
  const real = realish(projectAbs);
  const top = await git(real, ['rev-parse', '--show-toplevel']);
  if (!top) return { root: real, within: '' };
  const common = await git(real, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const root = common && path.basename(common) === '.git' ? path.dirname(common) : top;
  const remote = cleanRemote(await git(real, ['remote', 'get-url', 'origin']));
  return { root, within: path.relative(top, real), ...(remote ? { remote } : {}) };
}

// ---- What the move command left behind -------------------------------------

export const movesDir = (configHome) => path.join(configHome, 'exercise-moves');
export const movedFile = (configHome) => path.join(movesDir(configHome), 'moved.json');
export const lockFile = (configHome) => path.join(movesDir(configHome), 'lock.json');
export const journalDir = (configHome) => path.join(movesDir(configHome), 'journal');

// → {moved: Map old path -> {id, path, deleted}, broken}
export async function readMoved(configHome) {
  const { value, broken } = await readJson(movedFile(configHome));
  const rows = Object.entries(isObject(value?.moved) ? value.moved : {})
    .filter(([old, to]) => isAbs(old) && ID.test(to?.id) && isAbs(to?.path))
    .map(([old, to]) => [old, { id: to.id, path: to.path, deleted: to.deleted === true }]);
  return { moved: new Map(rows), broken };
}

// Changes moved.json: `change` edits the Map in place. Refuses a file it cannot
// read, so a newer version's entries are never lost. Not safe against another
// process writing at the same moment: the move command calls it under its lock.
export async function updateMoved(configHome, change) {
  const { moved, broken } = await readMoved(configHome);
  if (broken) throw new Error(`cannot read ${movedFile(configHome)}, so it was not changed`);
  await change(moved);
  const rows = [...moved].map(([old, to]) => [old, { id: to.id, path: to.path, ...(to.deleted ? { deleted: true } : {}) }]);
  await writeJson(movedFile(configHome), { version: VERSION, moved: Object.fromEntries(rows) });
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const cleanSets = (sets) => (Array.isArray(sets) ? sets : []).filter((s) => isAbs(s?.from) && isAbs(s?.to)).map((s) => ({ from: s.from, to: s.to }));

// → {held, pid, sets:[{from, to}]}. `held` is true only while the process that
// took the lock still runs.
export async function readLock(configHome) {
  const { value } = await readJson(lockFile(configHome));
  return { held: alive(value?.pid), pid: value?.pid ?? null, sets: cleanSets(value?.sets) };
}

// → the journals not marked `done: true`, each {file, broken, from, to, data}.
// One that cannot be read counts as unfinished: nobody knows what it covers.
export async function unfinishedJournals(configHome) {
  let names;
  try { names = await fs.readdir(journalDir(configHome)); } catch (e) {
    return e.code === 'ENOENT' ? [] : [{ file: journalDir(configHome), broken: true, from: null, to: null, data: null }];
  }
  const all = await Promise.all(names.filter((n) => n.endsWith('.json')).sort().map(async (n) => {
    const file = path.join(journalDir(configHome), n);
    const { value, missing, broken } = await readJson(file);
    if (missing || value?.done === true) return null;
    const [set] = cleanSets([value]);
    return { file, broken: broken || !set, from: set?.from ?? null, to: set?.to ?? null, data: value };
  }));
  return all.filter(Boolean);
}

// Everything above in one read: pass it to the functions below. Read it again
// for each request, never keep it.
// → {moved, movedBroken, lock, journals, keepRecords}
// `keepRecords`: no record of a missing exercise may be cleaned up now.
export async function loadMoves(configHome) {
  const [{ moved, broken }, lock, journals] = await Promise.all([readMoved(configHome), readLock(configHome), unfinishedJournals(configHome)]);
  return { moved, movedBroken: broken, lock, journals, keepRecords: lock.held || journals.length > 0 || broken };
}

export const NO_MOVES = Object.freeze({ moved: new Map(), movedBroken: false, lock: { held: false, pid: null, sets: [] }, journals: [], keepRecords: false });

// Whether `abs` is in a set that a running command is moving right now.
export const isMoving = (abs, moves) => moves.lock.held && moves.lock.sets.some((s) => under(abs, s.from) || under(abs, s.to));

// ---- Identity --------------------------------------------------------------

// {id, rule}. Rule 1: the root file says this folder owns its id. Rule 2: it was
// moved by hand, and the moves know the id. Rule 4: from the path. A copy lands
// on rule 4, and so does a new exercise where a moved one used to be, with a
// different hash because the plain one is still in use.
function identify(real, root, moves) {
  if (root?.id && root.path === real) return { id: root.id, rule: 1 };
  if (root?.id && !existsSync(root.path) && [...moves.moved.values()].some((m) => m.id === root.id && !m.deleted)) return { id: root.id, rule: 2 };
  const was = moves.moved.get(real);
  if (!was) return { id: sha(real), rule: 4 };
  // Between the entry in moved.json and the rename, this still is that exercise.
  const sets = [...moves.journals, ...(moves.lock.held ? moves.lock.sets : [])];
  if (!root?.id && !existsSync(was.path) && sets.some((s) => s.from && under(real, s.from))) return { id: was.id, rule: 2 };
  return { id: sha(`2\0${real}`), rule: 4 };
}

// ---- The resolver ----------------------------------------------------------

// The folder holding tmp/, else the one holding teaching-exercises/.
export function projectFromPath(real) {
  const holder = path.dirname(path.dirname(path.dirname(real)));
  const tmp = path.dirname(holder);
  return /^\d{8}$/.test(path.basename(holder)) && path.basename(tmp) === 'tmp' ? path.dirname(tmp) : holder;
}

// All that is known about one exercise folder (its real path).
// → {real, id, idRule, rooted, repo, project, projectName, logical, from, inHome, repoMissing}
//   rooted      it has a usable root file
//   repo        main checkout, or null when none is recorded
//   project     folder it was made for; the client may show it even when gone
//   logical     where it would sit inside its project; `real` when not known
//   from        its old paths, oldest first
//   repoMissing a repo is recorded and is not on this disk
// `moves` comes from loadMoves(); leave it out only where ids do not matter.
export async function placeOf(exReal, settings, moves = NO_MOVES) {
  const root = await readRoot(exReal);
  const { id, rule } = identify(exReal, root, moves);
  const home = homeFolder(settings);
  const inHome = !!home && under(exReal, home);
  const place = { real: exReal, id, idRule: rule, rooted: !!root, repo: null, from: root?.from ?? [], inHome, repoMissing: false };
  if (!root) {
    const project = projectFromPath(exReal);
    return { ...place, project, projectName: path.basename(project), logical: exReal };
  }
  if (!root.root) {
    const project = inHome ? path.join(home, NO_REPO) : projectFromPath(exReal);
    return { ...place, project, projectName: inHome ? 'No project' : path.basename(project), logical: exReal };
  }
  const project = path.join(root.root, root.within);
  const [exercise, set, , date] = exReal.split(path.sep).reverse();
  const logical = !inHome && under(exReal, project) ? exReal
    : path.join(project, ...(DATE_FOLDER.test(date) ? ['tmp', date] : []), EX_ROOT, set, exercise);
  return { ...place, repo: root.root, project, projectName: path.basename(project), logical, repoMissing: !existsSync(root.root) };
}

// Map real path -> id for one listing, each id given once: the folder that owns
// it first, then one moved by hand, in path order. Any other gets its own.
export function idsOf(places) {
  const order = [...places].sort((a, b) => a.idRule - b.idRule || (a.real < b.real ? -1 : 1));
  const used = new Set();
  const ids = new Map();
  for (const p of order) {
    if (ids.has(p.real)) continue;
    const id = used.has(p.id) ? sha(`2\0${p.real}`) : p.id;
    used.add(id);
    ids.set(p.real, id);
  }
  return ids;
}

// The new path for an old one: an exercise, any file below it, or its set
// folder. Null when it never moved, or when the exercise was deleted since.
// `places` (optional) also finds one moved again by hand. Ask only for a path
// that does not exist: a new exercise may live at the old place.
export function findMoved(oldAbs, moves, places = []) {
  let abs = path.resolve(oldAbs);
  const seen = new Set();
  for (;;) {
    const hit = [...moves.moved].find(([old]) => under(abs, old) || path.dirname(old) === abs);
    if (!hit || seen.has(hit[0])) break;
    const [old, to] = hit;
    if (to.deleted) return null;
    seen.add(old);
    const isSet = path.dirname(old) === abs;
    abs = isSet ? path.dirname(to.path) : path.join(to.path, path.relative(old, abs));
    if (existsSync(isSet ? abs : to.path)) return abs;
    const now = places.find((p) => p.id === to.id);
    if (now) return isSet ? path.dirname(now.real) : path.join(now.real, path.relative(to.path, abs));
  }
  for (const p of places) {
    const old = p.from.find((f) => under(path.resolve(oldAbs), f));
    if (old) return path.join(p.real, path.relative(old, path.resolve(oldAbs)));
  }
  return seen.size > 0 ? abs : null;
}

// Whether a write to `abs` must be refused. Null when it may go on, else
// {code, message, movedTo}: 423 while its set is being moved, 409 when the
// exercise moved away and the write would bring its old folder back.
export function blockedWrite(abs, moves) {
  if (isMoving(abs, moves)) return { code: 423, message: 'this exercise is being moved; try again in a moment', movedTo: null };
  const old = [...moves.moved.keys()].find((o) => under(abs, o));
  if (!old || existsSync(old)) return null;
  const movedTo = findMoved(abs, moves);
  return movedTo ? { code: 409, message: `this exercise moved to ${movedTo}`, movedTo } : null;
}

// ---- New exercises ---------------------------------------------------------

export function today(now = new Date()) {
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
}

// A folder name the exercise scan would skip gets a name it reads.
function mirrorName(name) {
  if (name.startsWith('.')) return `_${name.slice(1)}`;
  return EX_SKIP.has(name) || name === 'tmp' || name === EX_ROOT ? `${name}_` : name;
}

// The project's folder in the home. It is there for people to read: the repo
// always comes from the root file, never from this path.
export function mirrorOf(project, home, homeDir = os.homedir()) {
  const base = path.dirname(home);
  const names = (rel) => rel.split(path.sep).filter(Boolean).map(mirrorName);
  if (!project || project === base || under(project, home)) return NO_REPO;
  if (under(project, base)) return path.join(...names(path.relative(base, project)));
  if (under(project, homeDir)) return path.join('_home', ...names(path.relative(homeDir, project)));
  return path.join('_root', ...names(project));
}

// <home>/<mirror>/<today>/teaching-exercises for a new exercise. `project` is
// an absolute folder, or null for none. Throws, with a message to show, when
// the setting is wrong. On a practice-space server it is the project's own tmp/.
export async function folderForNew({ project, settings }) {
  if (IS_DEMO) return path.join(project, 'tmp', today(), EX_ROOT);
  const { home, error } = checkHome(settings?.[HOME_KEY], settings);
  if (error) throw new Error(`setting ${HOME_KEY}: ${error}`);
  const repo = project ? await repoOf(project) : null;
  return path.join(home, mirrorOf(repo && path.join(repo.root, repo.within), home, realish(os.homedir())), today(), EX_ROOT);
}

// ---- The repo's packages ---------------------------------------------------

const isDirAt = (abs) => { try { return statSync(abs).isDirectory(); } catch { return false; } };

// Lets the packages of an exercise's repo resolve from the home. For the project
// and each folder above it up to the repo root that has a node_modules, a
// relative link at the same level of the mirror, above every exercise folder.
// Only a link that points elsewhere is replaced, never a real folder. An
// exercise that does not sit under that part of the mirror gets no link there.
// → [{link, target, state: 'made' | 'kept' | 'in the way'}]
export async function linkPackages(place, settings) {
  const home = homeFolder(settings);
  if (!home || !place?.repo || !under(place.real, home)) return [];
  const out = [];
  for (let dir = place.project; under(dir, place.repo); dir = path.dirname(dir)) {
    const target = path.join(dir, 'node_modules');
    const level = path.join(home, mirrorOf(dir, home, realish(os.homedir())));
    if (path.basename(level) !== NO_REPO && under(place.real, level) && isDirAt(target)) {
      out.push({ link: path.join(level, 'node_modules'), target, state: await linkTo(target, path.join(level, 'node_modules')) });
    }
    if (dir === path.dirname(dir)) break;
  }
  return out;
}

// A repo was renamed: a link above this exercise that led into the old place
// leads to the same folder of the new one. The mirror keeps its old name, so
// linkPackages() does not look there. The set and what is in it are not touched.
export async function repointPackages(exReal, home, oldRoot, newRoot) {
  for (let dir = path.dirname(path.dirname(exReal)); dir !== home && under(dir, home); dir = path.dirname(dir)) {
    const link = path.join(dir, 'node_modules');
    const now = await fs.readlink(link).catch(() => null);
    const target = now && path.resolve(dir, now);
    if (target && under(target, oldRoot)) await linkTo(path.join(newRoot, path.relative(oldRoot, target)), link);
  }
}

async function linkTo(target, link) {
  const now = await fs.lstat(link).catch(() => null);
  if (now && !now.isSymbolicLink()) return 'in the way';
  const want = path.relative(path.dirname(link), target);
  if (now && await fs.readlink(link) === want) return 'kept';
  await fs.mkdir(path.dirname(link), { recursive: true });
  // Made beside it and renamed over it, so a server never finds the link gone.
  const tmp = `${link}.${process.pid}.${randomUUID()}.tmp`;
  await fs.symlink(want, tmp);
  try { await fs.rename(tmp, link); } catch (e) { await fs.unlink(tmp).catch(() => {}); throw e; }
  return 'made';
}
