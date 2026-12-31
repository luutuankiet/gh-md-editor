// Every exercise this server can reach: the list behind the home page, what
// was opened when, their chats, and deleting them.
//
//   GET  /api/exercises?folder=&fresh=        → topics of one folder (sidebar)
//   GET  /api/exercises/home?workspace=&fresh= → all exercises, newest first
//   GET  /api/exercises/item?path=            → one exercise, no scan needed
//   POST /api/exercises/opened          {path, openFiles?}
//   POST /api/exercises/forget          {path}  → drop the record of a gone one
//   POST /api/exercises/delete-preview  {paths} | {topicPath} | {allDone, workspace?}
//   POST /api/exercises/delete          {items: [{path, token}], onlyDone?}
//   GET  /api/chats?workspace=&fresh=         → every exercise's chats
//
// index.mjs passes in what it owns; this file never imports it.
import { promises as fs, realpathSync, constants } from 'node:fs';
import path from 'node:path';
import { EX_ROOT, createScanner, pool, withinScope } from './exercise-scan.mjs';
import { attemptLog, byTime, newEid, parseAttempts } from './exercise-attempts.mjs';
import { createRecords } from './exercise-records.mjs';
import { deleteOwnedChat, ownedChatFile } from './exercise-chats.mjs';
import { ignoredFolders, isIgnored } from './exercise-ignore.mjs';
import { Refusal, checkDeletable, measure, removeEmptyParents, sweepLeftovers, takeAway } from './exercise-delete.mjs';
import { readLesson, readTopicMeta } from './exercise-lesson.mjs';
import { blockedWrite, findMoved, folderForNew, homeFolder, idsOf, isMoving, loadMoves, placeOf, updateMoved } from './exercise-place.mjs';

const MAX_ITEMS = 500;
const MAX_OPEN_FILES = 20;

class HttpError extends Error {
  constructor(code, message, more = {}) { super(message); this.code = code; this.more = more; }
}

const isDir = async (abs) => !!(await fs.stat(abs).catch(() => null))?.isDirectory();
const under = (abs, folder) => abs === folder || abs.startsWith(folder + path.sep);
const later = (...times) => Math.max(0, ...times.filter((t) => Number.isFinite(t)));
const subfolders = async (abs) => (await fs.readdir(abs, { withFileTypes: true }).catch(() => []))
  .filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort((a, b) => a.localeCompare(b));

// The exercise folder a path belongs to: the directory right under a topic
// under teaching-exercises/.
export function exerciseDirOf(abs) {
  const parts = abs.split(path.sep);
  const i = parts.lastIndexOf(EX_ROOT);
  if (i === -1 || parts.length < i + 3) return null;
  return parts.slice(0, i + 3).join(path.sep) || null;
}

const attemptsFile = (exAbs) => path.join(exAbs, '.grade', 'attempts.jsonl');

async function readAttempts(exAbs) {
  const rows = byTime(parseAttempts(await fs.readFile(attemptsFile(exAbs), 'utf8').catch(() => '')));
  // `reopened` takes back every completion by hand before it; a passed check stays.
  const undo = rows.findLastIndex((r) => r.event === 'reopened');
  return rows.filter((r, i) => r.event !== 'reopened' && !(i < undo && r.event === 'manual-complete'));
}

// The whole log for the sync service, or null when it cannot be read now: only
// an exercise that is there and has no log file counts as one without attempts.
export async function attemptLogOf(exAbs) {
  const text = await fs.readFile(attemptsFile(exAbs), 'utf8').catch(async (e) => (e.code === 'ENOENT' && await isDir(exAbs) ? '' : null));
  return text === null ? null : attemptLog(byTime(parseAttempts(text)));
}

function exerciseState(attempts) {
  if (attempts.length === 0) return 'new';
  return attempts.some((a) => a.event === 'manual-complete' || a.verdict === 'pass') ? 'done' : 'attempted';
}

// One entry per session id that was not deleted, newest first.
function chatsOf(attempts) {
  const gone = new Set(attempts.filter((a) => a.event === 'chat-deleted').map((a) => a.session_id));
  const byId = new Map();
  for (const a of attempts) {
    if (typeof a.session_id !== 'string' || !a.session_id || gone.has(a.session_id)) continue;
    byId.delete(a.session_id);
    byId.set(a.session_id, { sessionId: a.session_id, ts: a.ts ?? null, verdict: a.verdict ?? null });
  }
  return [...byId.values()].reverse();
}

// The file an exercise opens on: the README's `Entrypoint: <path>` line, else
// ex.*, else the first visible file. A README path that escapes the folder or
// does not exist is ignored.
export async function exerciseEntrypoint(exAbs, ents) {
  const readme = await fs.readFile(path.join(exAbs, 'README.md'), 'utf8').catch(() => '');
  const m = /^Entrypoint:\s*(.+?)\s*$/m.exec(readme);
  if (m) {
    const abs = path.resolve(exAbs, m[1]);
    if (abs.startsWith(exAbs + path.sep) && (await fs.stat(abs).catch(() => null))?.isFile()) return path.relative(exAbs, abs);
  }
  const ex = ents.find((e) => e.isFile() && /^ex\./.test(e.name));
  if (ex) return ex.name;
  const files = ents.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name).sort();
  return files.find((n) => n !== 'README.md') ?? files[0] ?? null;
}

async function readExercise(exAbs) {
  const ents = await fs.readdir(exAbs, { withFileTypes: true }).catch(() => null);
  if (!ents) return null;
  const entry = await exerciseEntrypoint(exAbs, ents);
  if (!entry && !ents.some((e) => e.isDirectory() && e.name === '.grade')) return null;
  const attempts = await readAttempts(exAbs);
  const chats = chatsOf(attempts);
  const last = attempts.findLast((a) => a.event === 'graded') ?? null;
  const lastId = last?.session_id ?? null;
  return { entry, attempts, chats, last, lastSessionId: chats.some((c) => c.sessionId === lastId) ? lastId : null };
}

// What the challenge is about: the first plain line of task.md, and the summary
// its heading carries after the folder name (`# 02-slug: summary`).
async function taskText(exAbs) {
  const text = await fs.readFile(path.join(exAbs, '.grade', 'task.md'), 'utf8').catch(() => '');
  const lines = text.split('\n').map((l) => l.trim());
  const line = lines.find((l) => l && !l.startsWith('#') && !/^(-{3,}|```)/.test(l));
  const heading = lines.find((l) => /^#\s/.test(l))?.replace(/^#\s+/, '') ?? '';
  const name = path.basename(exAbs);
  const summary = heading.startsWith(name) ? heading.slice(name.length).replace(/^\s*[:,-]\s*/, '') : heading;
  return { task: line ? line.slice(0, 400) : null, summary: summary ? summary.slice(0, 200) : null };
}

// When it was first finished, and how many checks that took.
function winOf(attempts) {
  const at = attempts.findIndex((a) => a.event === 'manual-complete' || a.verdict === 'pass');
  const graded = (rows) => rows.filter((a) => a.event === 'graded').length;
  const tries = graded(attempts);
  // Grader passes only: a manual complete is never evidence of skill.
  const passes = attempts.filter((a) => a.verdict === 'pass' && a.event === 'graded' && typeof a.ts === 'string').map((a) => a.ts);
  if (at === -1) return { doneAt: null, tries, firstTry: false, byHand: false, passes };
  const byHand = !attempts.some((a) => a.verdict === 'pass' && a.event !== 'manual-complete');
  return { doneAt: attempts[at].ts ?? null, tries, byHand, passes, firstTry: attempts[at].verdict === 'pass' && attempts[at].event === 'graded' && graded(attempts.slice(0, at)) === 0 };
}

// Whether the grading command exists. It is looked up, never run.
async function graderStatus(cmd) {
  const first = Array.isArray(cmd) ? String(cmd[0] ?? '') : String(cmd ?? '').trim().split(/\s+/).find((w) => !/^\w+=/.test(w)) ?? '';
  const places = first.includes('/') ? [first] : (process.env.PATH ?? '').split(path.delimiter).map((d) => path.join(d || '.', first));
  for (const p of first ? places : []) {
    const ok = await fs.access(p, constants.X_OK).then(() => fs.stat(p)).then((st) => st.isFile(), () => false);
    if (ok) return { ok: true, command: first, reason: null };
  }
  return { ok: false, command: first, reason: first ? `${first} is not on this server's PATH (setting exercises.graderCommand)` : 'exercises.graderCommand is empty' };
}

export function createExercises(deps) {
  const { root, configHome, resolveSafe, toClientPath, sendJson, readBody, settings, offReason, broadcast, chatTerminals, refreshChats, killTerminal, openConversations } = deps;
  const rootReal = realpathSync(root);
  const scanner = createScanner(deps.limits);
  const records = createRecords(() => path.join(configHome(), 'exercises'));
  // Deleting a finished exercise deletes its attempts, and a streak must not
  // shrink because somebody tidied up: its win is kept here, one JSON line each.
  const winsFile = () => path.join(configHome(), 'exercise-wins.jsonl');
  async function keepWin(real, attempts) {
    const win = winOf(attempts);
    if (!win.doneAt) return;
    const row = { ts: win.doneAt, name: path.basename(real), topic: path.basename(path.dirname(real)), firstTry: win.firstTry };
    await fs.mkdir(configHome(), { recursive: true });
    await fs.appendFile(winsFile(), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }
  async function pastWins() {
    const text = await fs.readFile(winsFile(), 'utf8').catch(() => '');
    return text.split('\n').flatMap((line) => {
      try {
        const w = JSON.parse(line);
        return typeof w?.ts === 'string' ? [{ ts: w.ts, name: String(w.name ?? ''), topic: String(w.topic ?? ''), firstTry: w.firstTry === true }] : [];
      } catch { return []; }
    });
  }
  const grading = new Map(); // real path → running grades
  const deleting = new Set();
  let deletes = Promise.resolve();

  // Client path → absolute, with a symlinked served folder already resolved;
  // toClient is the way back.
  const toAbs = (p) => {
    const abs = resolveSafe(p);
    if (abs === root) return rootReal;
    return abs?.startsWith(root + path.sep) ? rootReal + abs.slice(root.length) : abs;
  };
  const toClient = (abs) => toClientPath(abs === rootReal ? root : abs.startsWith(rootReal + path.sep) ? root + abs.slice(rootReal.length) : abs);
  const realOf = async (p) => {
    const abs = toAbs(p);
    if (!abs) throw new HttpError(400, 'path escapes root');
    return await fs.realpath(abs).catch(() => abs);
  };
  // Only a chat whose program still runs; an ended one stays listed for its text.
  const runningChats = () => chatTerminals().filter((s) => !['ended', 'idle'].includes(s.state));
  const liveTerminal = (id) => runningChats().find((s) => s.resume === id) ?? null;
  // The chats of an exercise: tagged with it, resumed from it, or started in it.
  // Links in a chat's folder are resolved now, while the folder is still there.
  // An old path of the exercise counts only while no other exercise is there.
  async function chatsIn(real, ids, from = []) {
    const old = (await Promise.all(from.map(async (f) => ((await isDir(f)) ? null : f)))).filter(Boolean);
    const homes = [real, ...old];
    const hit = await Promise.all(chatTerminals().map(async (s) => {
      const cwd = await fs.realpath(s.cwd).catch(() => s.cwd);
      return ids.includes(s.resume) || homes.some((h) => s.exercise === h || under(cwd, h));
    }));
    return chatTerminals().filter((_, i) => hit[i]);
  }
  // Why the files of an exercise are in use here, or null.
  async function busyIn(real) {
    if (grading.has(real)) return 'a check is running';
    await refreshChats();
    const live = new Set(runningChats().map((s) => s.id));
    return (await chatsIn(real, [], (await placeAt(real)).from)).some((s) => live.has(s.id)) ? 'a chat is running in it' : null;
  }
  const checkPath = async (p) => checkDeletable(p, { toAbs, exerciseDirOf, root: rootReal, exerciseHome: homeFolder(await settings()), isGrading: (real) => grading.has(real) });

  async function exercisesIn(exRoot) {
    const found = [];
    for (const topic of await subfolders(exRoot)) {
      for (const name of await subfolders(path.join(exRoot, topic))) found.push(path.join(exRoot, topic, name));
    }
    return found;
  }

  async function describe(at, rec, workspace) {
    const { real } = at;
    const ex = await readExercise(real);
    if (!ex) return null;
    const mtime = ex.entry ? (await fs.stat(path.join(real, ex.entry)).catch(() => null))?.mtimeMs : 0;
    const activity = later(Date.parse(rec?.lastOpenedAt), Date.parse(ex.attempts.at(-1)?.ts), mtime);
    const born = await fs.stat(real).catch(() => null);
    const openFiles = await pool(rec?.openFiles ?? [], 4, async (f) => ((await fs.stat(path.join(real, f)).catch(() => null))?.isFile() ? f : null));
    return {
      ...place(at, workspace),
      missing: false,
      exFile: ex.entry ? toClient(path.join(real, ex.entry)) : null,
      state: exerciseState(ex.attempts),
      opened: !!rec,
      lastOpenedAt: rec?.lastOpenedAt ?? null,
      lastActivity: activity ? new Date(activity).toISOString() : null,
      createdAt: born ? new Date(born.birthtimeMs > 0 ? born.birthtimeMs : born.ctimeMs).toISOString() : null,
      ...await taskText(real),
      lesson: await readLesson(real),
      ...winOf(ex.attempts),
      lastVerdict: ex.last?.verdict ?? null,
      lastMessage: ex.last?.message ?? null,
      lastSessionId: ex.lastSessionId,
      openFiles: openFiles.filter(Boolean),
      chats: ex.chats.map((c) => {
        const live = liveTerminal(c.sessionId);
        return { ...c, live: !!live, terminalId: live?.id ?? null };
      }),
    };
  }

  // Fields only a root file can give are there only when it has one.
  function place(at, workspace) {
    const { real, project, projectName, logical, repo, repoMissing, inHome } = at;
    return {
      path: toClient(real),
      dir: real,
      name: path.basename(real),
      topic: path.basename(path.dirname(real)),
      topicPath: toClient(path.dirname(real)),
      project: toClient(project),
      projectName,
      inWorkspace: under(real, workspace) || under(logical, workspace),
      ...(at.rooted ? { repo: repo && toClient(repo), logical: toClient(logical), repoMissing, inHome } : {}),
    };
  }

  const movesNow = () => loadMoves(configHome());
  const placeAt = async (real, moves) => placeOf(real, await settings(), moves ?? await movesNow());

  // `exercises move` runs in another process, so a search kept from before it
  // does not know the new folders. The lock is part of the stamp: a search made
  // during the move is dropped when the move ends.
  let movesSeen = null;
  async function findRoots(start, fresh, exact = false, kept = false) {
    const { moved, lock, journals } = await movesNow();
    const stamp = JSON.stringify([[...moved], lock.held, journals.map((j) => j.file)]);
    if (movesSeen !== null && stamp !== movesSeen) scanner.clear();
    movesSeen = stamp;
    return scanner.find(start, fresh, exact, kept);
  }

  // The real paths of the exercises in the exercise home, and whether the scan
  // was cut short. None on a practice-space server, which has no home. New ones
  // are made here, each in a new folder, so the search is an exact one.
  async function inTheHome(fresh) {
    const home = homeFolder(await settings());
    if (!home) return { found: [], partial: false };
    const { roots, partial } = await findRoots(home, fresh, true);
    return { found: (await pool(roots, 8, exercisesIn)).flat(), partial };
  }

  // Which exercise folders there are now, as one string: names only, no file is
  // read. Null when the search was cut short, so a gap never looks like a change.
  async function folderList() {
    const [scan, home] = await Promise.all([findRoots(rootReal, false, false, true), inTheHome(false)]);
    if (scan.partial || home.partial) return null;
    const served = (await pool(scan.roots, 8, exercisesIn)).flat().filter((ex) => withinScope(ex, scan.only));
    return [...new Set([...served, ...home.found])].sort().join('\n');
  }

  // The new absolute path for one that is gone, also when moved again by hand.
  async function movedPath(abs, moves) {
    const conf = await settings();
    const places = await pool((await inTheHome(false)).found, 8, (real) => placeOf(real, conf, moves));
    return findMoved(abs, moves, places);
  }

  // The ignored folders, each also as its real path: exercises are compared by
  // real path, and the setting may name a symlink.
  async function ignored() {
    const folders = ignoredFolders((await settings())['exercises.ignoredFolders']);
    const reals = await Promise.all(folders.map((f) => fs.realpath(f).catch(() => f)));
    return [...new Set([...folders, ...reals])];
  }

  // Everything under the served folder, the open workspace and the exercise
  // home, plus whatever was opened before anywhere else.
  // `ids`: real path → exercise id, for every one that is there.
  // `places`: real path → its placeOf().
  async function listAll(workspaceParam, fresh, { withIgnored = false } = {}) {
    await refreshChats();
    const workspace = await realOf(workspaceParam || '.');
    const scans = await Promise.all([...new Set([rootReal, workspace])].map((start) => findRoots(start, fresh)));
    const [recs, moves, conf, home] = await Promise.all([records.all(), movesNow(), settings(), inTheHome(fresh)]);
    // A start inside a tree lists only what is under it, never its sibling topics.
    const perScan = await pool(scans, 2, async (s) => (await pool(s.roots, 8, exercisesIn)).flat().filter((ex) => withinScope(ex, s.only)));
    // Left out before anything is read, so an ignored exercise keeps its record
    // and comes back unchanged when its folder is no longer ignored.
    const skip = withIgnored ? [] : await ignored();
    const reals = new Set([...perScan.flat(), ...home.found, ...recs.keys()].filter((abs) => !isIgnored(abs, skip)));
    const places = await pool([...reals], 8, (real) => placeOf(real, conf, moves));
    const items = await pool(places, 8, async (at) => {
      const { real } = at;
      const rec = recs.get(real) ?? null;
      const item = await describe(at, rec, workspace);
      if (item || !rec) return item;
      // The project is there and the exercise is not: deleted by hand. With
      // the project gone too it may only be unmounted, so it stays listed.
      // A moved one is listed at its new place, and while a move is unfinished
      // no record is removed.
      if (findMoved(real, moves, places)) return null;
      if (!moves.keepRecords && await isDir(at.project)) {
        await records.remove(real);
        return null;
      }
      return {
        ...place(at, workspace), missing: true, exFile: null, state: null, opened: true, lastOpenedAt: rec.lastOpenedAt ?? null, lastActivity: rec.lastOpenedAt ?? null,
        task: null, summary: null, lesson: null, doneAt: null, tries: 0, firstTry: false, byHand: false, lastVerdict: null, lastMessage: null, lastSessionId: null, openFiles: [], chats: [],
      };
    });
    const newestFirst = (a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '') || a.path.localeCompare(b.path);
    // `own`: without what only the open workspace, outside the served folder, adds.
    const own = new Set([...perScan[0], ...home.found, ...recs.keys()]);
    const listed = items.filter(Boolean).sort(newestFirst);
    const there = new Set(listed.filter((i) => !i.missing).map((i) => i.dir));
    const ids = idsOf(places.filter((p) => there.has(p.real)));
    return { partial: home.partial || scans.some((s) => s.partial), items: listed, own: listed.filter((i) => own.has(i.dir)), ids, places: new Map(places.map((p) => [p.real, p])) };
  }

  // A page that opens asks for the list and for roadmaps, and both need every
  // exercise. The page sends one `load` id with those requests and they share one
  // read. The id is new for each load, so an answer is never older than the load
  // it belongs to; a request without an id, or with an unknown one, reads again.
  const LOAD_KEPT = 5000;
  const loads = new Map();
  function keepLoad(id, read) {
    if (!/^[\w-]{8,64}$/.test(id ?? '') || loads.has(id)) return;
    loads.set(id, { read });
    const drop = () => setTimeout(() => loads.delete(id), LOAD_KEPT).unref();
    read.then(drop, drop);
  }

  async function apiTopics(params) {
    const base = resolveSafe(params.get('folder') || '.');
    if (!base) throw new HttpError(400, 'folder escapes root');
    // A folder inside a tree (a topic, an exercise) comes back with `only`:
    // its own topic, or its one exercise.
    const { roots, partial, only } = await findRoots(base, params.get('fresh') === '1');
    const recs = await records.all();
    const topics = [];
    const seen = new Set();
    const row = async (exAbs, client) => {
      const ex = await readExercise(exAbs);
      if (!ex) return null;
      const real = await fs.realpath(exAbs).catch(() => exAbs);
      seen.add(real);
      return {
        ...await deps.standIns?.().marksOf(real),
        name: path.basename(exAbs),
        path: client(exAbs),
        exFile: ex.entry ? client(path.join(exAbs, ex.entry)) : null,
        state: exerciseState(ex.attempts),
        opened: recs.has(real),
        lastVerdict: ex.last?.verdict ?? null,
        lastMessage: ex.last?.message ?? null,
        lastSessionId: ex.lastSessionId,
      };
    };
    const addTopic = async (topicAbs, exercises, client) => {
      if (exercises.length === 0) return;
      const done = exercises.filter((x) => x.state === 'done').length;
      topics.push({ name: path.basename(topicAbs), path: client(topicAbs), root: client(path.dirname(topicAbs)), done, total: exercises.length, exercises, topicMeta: await readTopicMeta(topicAbs) });
    };
    for (const exRoot of roots) {
      for (const name of await subfolders(exRoot)) {
        const topicAbs = path.join(exRoot, name);
        if (only && !(only + path.sep).startsWith(topicAbs + path.sep)) continue;
        const exercises = [];
        for (const exName of await subfolders(topicAbs)) {
          const exAbs = path.join(topicAbs, exName);
          if (!withinScope(exAbs, only)) continue;
          const found = await row(exAbs, toClientPath);
          if (found) exercises.push(found);
        }
        await addTopic(topicAbs, exercises, toClientPath);
      }
    }
    // Those in the exercise home that were made for this folder or are below it.
    const [baseReal, home, conf, skip] = await Promise.all([realOf(params.get('folder') || '.'), inTheHome(params.get('fresh') === '1'), settings(), ignored()]);
    const byTopic = new Map();
    for (const real of home.found.filter((abs) => !seen.has(abs) && !isIgnored(abs, skip))) {
      const at = await placeOf(real, conf);
      const found = under(at.logical, baseReal) || under(real, baseReal) ? await row(real, toClient) : null;
      if (found) byTopic.set(path.dirname(real), [...(byTopic.get(path.dirname(real)) ?? []), found]);
    }
    for (const [topicAbs, exercises] of byTopic) await addTopic(topicAbs, exercises, toClient);
    // Where a new exercise for this folder goes; null when there is no usable home.
    const newFolder = homeFolder(conf) ? await folderForNew({ project: baseReal, settings: conf }).catch(() => null) : null;
    return { topics, partial: partial || home.partial, newFolder };
  }

  // → topic folder path → its cleaned topic.json; a topic without a readable one is left out.
  async function topicMetaOf(items) {
    const folders = new Map(items.filter((i) => !i.missing).map((i) => [i.topicPath, path.dirname(i.dir)]));
    const read = await pool([...folders], 8, async ([key, abs]) => [key, await readTopicMeta(abs)]);
    return Object.fromEntries(read.filter(([, meta]) => meta));
  }

  // Work done for a host that is down is the original's row: `host`, `id`, `standIn`.
  const withMarks = (items) => pool(items, 8, async (i) => ({ ...i, ...(i.missing ? {} : await deps.standIns?.().marksOf(i.dir)) }));

  async function apiHome(params) {
    const read = listAll(params.get('workspace'), params.get('fresh') === '1');
    keepLoad(params.get('load'), read);
    const [list, conf] = await Promise.all([read, settings()]);
    return { partial: list.partial, grader: await graderStatus(conf['exercises.graderCommand']), items: await withMarks(list.items), topicMeta: await topicMetaOf(list.items), pastWins: await pastWins() };
  }

  async function exerciseAt(p) {
    if (typeof p !== 'string' || !p) throw new HttpError(400, 'path is required');
    const real = exerciseDirOf(await realOf(p));
    if (!real) throw new HttpError(400, `not inside ${EX_ROOT}/<topic>/<exercise>/`);
    if (!(await readExercise(real))) throw new HttpError(404, 'the exercise is gone');
    return real;
  }

  // `movedTo`: the present path of the file asked for, only when that has moved.
  async function apiItem(params) {
    const moves = await movesNow();
    const asked = await realOf(params.get('path') || '.');
    const gone = exerciseDirOf(asked) && !(await isDir(exerciseDirOf(asked)));
    const to = gone ? await movedPath(asked, moves) : null;
    const real = await exerciseAt(to ? toClient(to) : params.get('path'));
    return { ...(to ? { movedTo: toClient(to) } : {}), item: await describe(await placeAt(real, moves), (await records.all()).get(real) ?? null, await realOf(params.get('workspace') || '.')) };
  }

  async function apiOpened(body) {
    const files = body.openFiles;
    const bad = (f) => typeof f !== 'string' || !f || f.length > 1000 || path.isAbsolute(f) || f.split(/[\\/]/).includes('..');
    if (files !== undefined && (!Array.isArray(files) || files.some(bad))) throw new HttpError(400, 'openFiles must be paths inside the exercise');
    if (typeof body.path === 'string' && body.path) {
      const asked = await realOf(body.path);
      const no = blockedWrite(asked, await movesNow());
      if (no) throw new HttpError(no.code, no.message, no.movedTo ? { movedTo: toClient(no.movedTo) } : {});
    }
    const real = await exerciseAt(body.path);
    const saved = await records.save(real, files?.slice(0, MAX_OPEN_FILES), () => (deleting.has(real) ? false : isDir(real)));
    if (saved === 'gone') throw new HttpError(404, 'the exercise is gone');
    if (saved === 'newer') throw new HttpError(409, 'a newer version of the editor wrote this record');
    if (saved === 'changed') broadcast({ t: 'exercises' });
    return { ok: true };
  }

  async function apiForget(body) {
    const abs = typeof body.path === 'string' ? toAbs(body.path) : null;
    if (!abs || exerciseDirOf(abs) !== abs) throw new HttpError(400, 'not an exercise path');
    if (await fs.lstat(abs).catch(() => null)) throw new HttpError(409, 'the exercise folder exists; delete it instead');
    if (!(await records.all()).has(abs)) throw new HttpError(404, 'nothing is remembered about it');
    await records.remove(abs);
    broadcast({ t: 'exercises' });
    return { ok: true };
  }

  async function pathsToPreview(body) {
    if (Array.isArray(body.paths)) return body.paths;
    if (typeof body.topicPath === 'string') {
      if (body.topicPath.split(/[\\/]/).includes('..')) throw new HttpError(400, 'the path contains ".."');
      const topic = toAbs(body.topicPath);
      if (!topic || path.basename(path.dirname(topic)) !== EX_ROOT) throw new HttpError(400, 'topicPath is not a topic folder');
      const all = (await subfolders(topic)).map((name) => path.join(topic, name));
      return (await pool(all, 8, async (real) => ((await readExercise(real)) ? toClient(real) : null))).filter(Boolean);
    }
    if (body.allDone === true) {
      const { items } = await listAll(body.workspace, true);
      return items.filter((i) => i.state === 'done' && (!body.workspace || i.inWorkspace)).map((i) => i.path);
    }
    throw new HttpError(400, 'expected paths, topicPath or allDone');
  }

  async function apiPreview(body) {
    const paths = await pathsToPreview(body);
    if (paths.length > MAX_ITEMS) throw new HttpError(400, `at most ${MAX_ITEMS} exercises at a time`);
    await refreshChats();
    const items = await pool(paths, 4, async (p) => {
      try {
        const { real, token } = await checkPath(p);
        const { from } = await placeAt(real);
        const attempts = await readAttempts(real);
        const ids = chatsOf(attempts);
        const own = (await pool(ids, 4, (c) => ownedChatFile(real, c.sessionId, from))).filter(Boolean);
        const running = (await chatsIn(real, ids.map((c) => c.sessionId), from)).filter((s) => s.state !== 'ended')
          .map((s) => ({ id: s.id, name: s.name ?? s.title, origin: s.origin }));
        const size = await measure(real);
        const chatBytes = own.reduce((n, c) => n + c.bytes, 0);
        return { path: p, ok: true, reason: null, token, ...size, chats: own.length, chatsKept: ids.length - own.length, chatBytes, running, state: exerciseState(attempts) };
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        return { path: p, ok: false, reason: e.message, token: null, files: 0, bytes: 0, chats: 0, chatsKept: 0, chatBytes: 0, running: [], state: null };
      }
    });
    return { items, bytes: items.reduce((n, i) => n + i.bytes + i.chatBytes, 0) };
  }

  // A chat that is still running would write its file again on the way out.
  // → the chats that would not stop.
  async function stopChats(hit) {
    // A failure here is one that is gone already, or shows as a survivor below.
    await Promise.all(hit.map((s) => killTerminal(s).catch(() => {})));
    return await stillAlive(hit);
  }

  // → those of the stopped chats that still run after 3 seconds.
  async function stillAlive(hit) {
    // The whole group: the login shell can be gone before the chat it ran.
    const alive = (pid) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
    const survivors = () => hit.filter((s) => (s.pids ?? [s.pid]).some(alive));
    for (let i = 0; i < 60 && survivors().length > 0; i++) await new Promise((r) => setTimeout(r, 50));
    return survivors();
  }

  // Stops a chat that continues a grading and deletes its conversation, and the
  // one a /clear in it began. A conversation picked there with /resume is older
  // than the chat and stays. → {deleted, kept: why a file stayed, or null}
  async function stopGradingChat(chat) {
    await killTerminal(chat);
    const kept = (why) => ({ deleted: 0, kept: why });
    if ((await stillAlive([chat])).length > 0) return kept('the chat is still shutting down');
    const real = chat.exercise || exerciseDirOf(await fs.realpath(chat.cwd).catch(() => chat.cwd));
    if (!real) return kept('it does not belong to an exercise');
    const moves = await movesNow();
    if (isMoving(real, moves)) return kept('its exercise is being moved');
    const { from } = await placeAt(real, moves);
    const startedOn = chat.startedOn ?? chat.resume;
    const ids = [startedOn];
    if (chat.resume !== startedOn && (await ownedChatFile(real, chat.resume, from))?.bornMs >= chat.created * 1000) ids.push(chat.resume);
    const open = await openConversations();
    if (ids.some((id) => open.has(id))) return kept('it is open in another program');

    const freed = await pool(ids, 1, (id) => deleteOwnedChat(real, id, from));
    // The exercise must not offer a conversation that is gone.
    const known = new Set(chatsOf(await readAttempts(real)).map((c) => c.sessionId));
    for (const id of ids.filter((x) => known.has(x))) await append(real, { event: 'chat-deleted', session_id: id });
    return { deleted: freed.filter((bytes) => bytes !== null).length, kept: freed[0] === null ? 'no file of this exercise was found for it' : null };
  }

  // The rename comes first: until it has proven to hold the previewed folder,
  // nothing is removed, the chats included.
  async function deleteOne({ path: p, token }, onlyDone) {
    const checked = await checkPath(p);
    const { real } = checked;
    if (checked.token !== token) throw new Refusal('the folder is not the one that was previewed');
    if (onlyDone && exerciseState(await readAttempts(real)) !== 'done') throw new Refusal('it is no longer done');
    await deps.standIns?.().beforeDelete(real).catch((e) => { throw new Refusal(e.message); });
    const moves = await movesNow();
    const { id: exId, from } = await placeAt(real, moves);
    const isMoved = [...moves.moved.values()].some((m) => m.id === exId);
    if (isMoving(real, moves) || (isMoved && moves.lock.held)) throw new Refusal('exercises are being moved; try again in a moment');
    deleting.add(real);
    try {
      await sweepLeftovers(path.dirname(real));
      await refreshChats();
      const running = await chatsIn(real, chatsOf(await readAttempts(real)).map((c) => c.sessionId), from);
      const parked = await takeAway(checked, deps.hooks);
      const attempts = await readAttempts(parked);
      const ids = chatsOf(attempts).map((c) => c.sessionId);
      const survivors = await stopChats(running);
      if (survivors.length > 0) {
        await fs.rename(parked, real);
        throw new Refusal(`its chat ${survivors.map((s) => s.name ?? s.title).join(', ')} did not stop`);
      }
      const freedChats = await pool(ids, 1, (id) => deleteOwnedChat(real, id, from).catch(() => null));
      const { bytes } = await measure(parked);
      await fs.rm(parked, { recursive: true, force: true });
      await keepWin(real, attempts).catch((e) => console.error(`exercises: could not keep the win of ${real}: ${e.message}`));
      await records.remove(real);
      if (isMoved) {
        await updateMoved(configHome(), (m) => { for (const to of m.values()) if (to.id === exId) to.deleted = true; })
          .catch((e) => console.error(`exercises: could not note that ${real} was deleted: ${e.message}`));
      }
      const home = homeFolder(await settings());
      const parents = await removeEmptyParents(real, { exerciseHome: home && under(real, home) ? home : null, keep: [rootReal] });
      const own = freedChats.filter((b) => b !== null);
      return {
        path: p, ok: true, reason: null, freed: bytes + own.reduce((n, b) => n + b, 0),
        chatsDeleted: own.length, chatsKept: ids.length - own.length, parentsRemoved: parents.map(toClient),
      };
    } finally {
      deleting.delete(real);
    }
  }

  async function apiDelete(body) {
    const items = body.items;
    const good = (i) => typeof i?.path === 'string' && typeof i?.token === 'string';
    if (!Array.isArray(items) || items.length === 0 || !items.every(good)) throw new HttpError(400, 'items must be [{path, token}] from delete-preview');
    if (items.length > MAX_ITEMS) throw new HttpError(400, `at most ${MAX_ITEMS} exercises at a time`);
    const run = deletes.then(async () => {
      const results = [];
      for (const item of items) {
        try {
          results.push(await deleteOne(item, body.onlyDone === true));
        } catch (e) {
          results.push({ path: item.path, ok: false, reason: e.message, freed: 0, chatsDeleted: 0, chatsKept: 0, parentsRemoved: [] });
        }
      }
      return results;
    });
    deletes = run.catch(() => {});
    const results = await run;
    const gone = results.filter((r) => r.ok).map((r) => r.path);
    scanner.clear();
    if (gone.length > 0) broadcast({ t: 'exercises', deleted: gone });
    return { results, freed: results.reduce((n, r) => n + r.freed, 0) };
  }

  async function apiChats(params) {
    const { items, partial } = await listAll(params.get('workspace'), params.get('fresh') === '1');
    const chats = items.flatMap((i) => i.chats.map((c) => ({
      ...c, cwd: i.path, exercise: i.name, topic: i.topic, project: i.project, projectName: i.projectName, inWorkspace: i.inWorkspace,
    })));
    chats.sort((a, b) => Number(b.inWorkspace) - Number(a.inWorkspace) || String(b.ts ?? '').localeCompare(String(a.ts ?? '')));
    return { partial, chats };
  }

  // One appended line, so two writers cannot lose each other's attempt. Only
  // .grade itself may be created: a verdict that arrives after the exercise
  // was deleted must not bring its folder back.
  async function append(exAbs, row) {
    await fs.mkdir(path.join(exAbs, '.grade')).catch((e) => { if (e.code !== 'EEXIST') throw e; });
    await fs.appendFile(attemptsFile(exAbs), JSON.stringify({ ts: new Date().toISOString(), eid: newEid(), ...await deps.standIns?.().stamp(exAbs), ...row }) + '\n');
    broadcast({ t: 'exercises' });
  }

  // Claude only finds a conversation from the folder it started in, so a
  // resume that names no folder gets its exercise's.
  async function folderOfSession(id) {
    if (!(await settings())['exercises.enabled']) return null;
    const { items } = await listAll('.', false);
    const owner = items.find((i) => i.chats.some((c) => c.sessionId === id));
    return owner ? toAbs(owner.path) : null;
  }

  // The exercise a chat folder belongs to: its real path, and the same folder
  // written under the served root. Null unless it is an existing exercise that
  // is really inside the served folder or the exercise home, symlinks resolved.
  async function exerciseForChat(folder) {
    const abs = toAbs(folder);
    const real = abs && exerciseDirOf(await fs.realpath(abs).catch(() => ''));
    if (!real) return null;
    const home = homeFolder(await settings());
    if (!under(real, rootReal) && !(home && under(real, home))) return null;
    if (path.basename(real).startsWith('.') || !(await readExercise(real))) return null;
    return { real, cwd: resolveSafe(toClient(real)) };
  }

  // Marks a grading as running; → the function that ends it, or null while
  // the exercise is being deleted.
  async function beginGrade(exAbs) {
    const real = await fs.realpath(exAbs).catch(() => null);
    if (!real || deleting.has(real)) return null;
    grading.set(real, (grading.get(real) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = grading.get(real) - 1;
      if (left > 0) grading.set(real, left);
      else grading.delete(real);
    };
  }

  const EX = ['exercises.enabled'];
  const CHAT = ['chat.enabled', 'exercises.enabled'];
  const routes = {
    'GET /api/exercises': [EX, apiTopics],
    'GET /api/exercises/home': [EX, apiHome],
    'GET /api/exercises/item': [EX, apiItem],
    'POST /api/exercises/opened': [EX, apiOpened],
    'POST /api/exercises/forget': [EX, apiForget],
    'POST /api/exercises/delete-preview': [EX, apiPreview],
    'POST /api/exercises/delete': [EX, apiDelete],
    'GET /api/chats': [CHAT, apiChats],
  };

  async function jsonBody(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'content-type must be application/json');
    let body = null;
    try { body = JSON.parse(String(await readBody(req))); } catch { throw new HttpError(400, 'invalid JSON body'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'expected an object');
    return body;
  }

  // → true when the request was one of the routes above.
  async function route(req, res, url) {
    const hit = routes[`${req.method} ${url.pathname}`];
    if (!hit) return false;
    const [needs, handler] = hit;
    try {
      const conf = needs.length > 0 ? await settings() : {};
      const off = needs.find((k) => !conf[k]);
      if (off) throw new HttpError(403, offReason(conf, off));
      sendJson(res, 200, await handler(req.method === 'GET' ? url.searchParams : await jsonBody(req)));
    } catch (e) {
      sendJson(res, e instanceof HttpError ? e.code : e instanceof Refusal ? 409 : 500, { error: String(e?.message ?? e), ...(e instanceof HttpError ? e.more : {}) });
    }
    return true;
  }

  // Whether a grade or a chat uses this exercise now, so its folder must stay.
  async function inUse(real) {
    if (grading.has(real) || deleting.has(real)) return true;
    await refreshChats();
    const ids = chatsOf(await readAttempts(real)).map((c) => c.sessionId);
    return (await chatsIn(real, ids)).some((s) => s.state !== 'ended');
  }

  const newFolder = async (project) => folderForNew({ project, settings: await settings() });
  const blocked = async (abs) => blockedWrite(abs, await movesNow());
  return { placeAt, blockedWrite: blocked, folderForNew: newFolder, route, append, beginGrade, busyIn, folderOfSession, exerciseForChat, stopGradingChat, inUse, folderList, listAll, loadOf: (id) => loads.get(id) ?? null, scanner, records };
}
