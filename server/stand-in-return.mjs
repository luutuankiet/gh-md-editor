// Work done on another computer (a stand-in) while this host was down comes
// back into the original exercise here: files, then attempts, then the answer
// to the service that it arrived.
//
//   GET  /api/sync/stand-in-conflicts          → {conflicts, waiting, returned}
//   POST /api/sync/stand-in-conflicts/resolve  {sid, path, choice: 'mine' | 'theirs' | 'merged', text?, ownHash?}
//   POST /api/sync/unsaved                     {page, paths}: files with unsaved edits in a page, repeated while they last
//
// On disk, under `<config home>/stand-ins/`:
//   <sid>/home.json               what was merged, and what the next merge starts from
//   <sid>/backup/<hash>/<path>    each file as it was before it was replaced, and older texts that were not used
//   <sid>/theirs/<hash>/<path>    the other version of each conflict
//   <sid>/base/<hash>/<path>      the text both sides started from, when it could be had
//   <sid>/refused.json            files that may not be written here, with their text
//
// Order: backups, files, attempts, home.json, answer. Every step can be done
// again, so a server killed anywhere ends the same after its next start.
// What to do with each file is decided in stand-in-merge.mjs.
import { constants, copyFileSync, linkSync, lstatSync, promises as fs, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { blueprintHash, pathProblem } from './exercise-blueprint.mjs';
import { parseAttempts } from './exercise-attempts.mjs';
import { attemptLines, attemptsToAdd, fileHash, mergeFiles, resolveConflict } from './stand-in-merge.mjs';

const RETRY = 60_000;            // while a chat or an unsaved edit holds a merge up
const UNSAVED_FOR = 90_000;      // a page repeats its report before this ends
const LOCK_STALE = 10 * 60_000;  // far longer than one merge takes
const MAX_NOTE = 2000;           // what the service takes
const MAX_TEXT = 1024 * 1024;
const SID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const HASH_RE = /^[0-9a-f]{40}$/;
const PAGE_RE = /^[A-Za-z0-9_-]{1,80}$/;
const HOST_FILE_RE = /^\.grade\/(attempts\.jsonl|root\.json|restored\.json|stand-in\.json)$/i;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const at = (map, key) => (map && Object.hasOwn(map, key) ? map[key] : null);
const missing = (e) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; };
const lstat = (abs) => fs.lstat(abs).catch(missing);
// A file that is there and cannot be read must stop the merge, not count as absent.
const readJson = async (abs) => {
  const text = await fs.readFile(abs, 'utf8').catch(missing);
  return text === null ? null : JSON.parse(text);
};

class Wait extends Error {}      // nothing is wrong; tried again later
class Changed extends Error {}   // the disk changed under a merge; decided again

// Why a file of an upload is not written here, or null. A copy never holds
// hidden files or folders but `.grade`, so one that does was not made by us.
function refusal(file) {
  const bad = pathProblem(file?.path);
  if (bad) return bad;
  if (typeof file.text !== 'string') return 'no text';
  const parts = file.path.split('/');
  if (parts.some((s, i) => s.startsWith('.') && !(i === 0 && s === '.grade' && parts.length > 1))) return 'hidden file';
  if (/^\.grade$/i.test(parts[0]) && parts[0] !== '.grade') return 'hidden file';
  return null;
}

// Writes a file of ours whole or not at all.
async function writeWhole(abs, data) {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}`;
  const file = await fs.open(tmp, 'w', 0o600);
  try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
  await fs.rename(tmp, abs);
}

// Where `rel` is inside the exercise and what is there now. `hash` is null when
// nothing is; something that is not a plain file, or lies behind a link, gets a
// `problem` and a hash equal to no text, so it is never written over.
async function look(real, rel) {
  const parts = rel.split('/');
  const abs = path.join(real, ...parts);
  let dir = real;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    const st = await lstat(dir);
    if (!st) return { abs, hash: null };
    if (!st.isDirectory()) return { abs, hash: 'not-a-folder', problem: st.isSymbolicLink() ? 'its folder is a link' : 'a file stands where its folder should be' };
  }
  const st = await lstat(abs);
  if (!st) return { abs, hash: null };
  if (!st.isFile()) return { abs, hash: 'not-a-file', problem: st.isSymbolicLink() ? 'it is a link' : 'it is not a file' };
  const bytes = await fs.readFile(abs);
  return { abs, hash: fileHash(bytes), bytes, mode: st.mode & 0o777 };
}

const tempFor = (abs) => path.join(path.dirname(abs), `.${path.basename(abs)}.gmd-return`);
const asideFor = (abs) => path.join(path.dirname(abs), `.${path.basename(abs)}.gmd-own`);

// Gives `from` a second name `to`, only when nothing stands there. → done
function linkNew(from, to) {
  try {
    linkSync(from, to);
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(e.code)) throw e;
    try { copyFileSync(from, to, constants.COPYFILE_EXCL); } catch (e2) { if (e2.code === 'EEXIST') return false; throw e2; }
  }
  return true;
}

// Puts the file `tmp` at `abs` when what stands there has the hash `replaces`.
// A check followed by a rename would lose a save that lands between the two, so
// what stands there is moved aside first and checked there: no save can be lost.
// All in one tick: no save of this server comes between, and the name is gone
// only for an instant. → whether it was done
function swapIn(tmp, abs, aside, replaces) {
  if (replaces === null) return linkNew(tmp, abs);
  try { renameSync(abs, aside); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  if (!lstatSync(aside).isFile()) { renameSync(aside, abs); return false; }
  let done = false;
  try {
    done = fileHash(readFileSync(aside)) === replaces && linkNew(tmp, abs);
  } finally {
    if (!done) linkNew(aside, abs);
  }
  return done;
}

// Puts `text` at `rel` only when the file is still the one with hash `replaces`.
// `keep` saves bytes in the backup.
async function replaceFile(real, rel, text, replaces, keep) {
  const before = await look(real, rel);
  if (before.problem || before.hash !== replaces) throw new Changed(rel);
  await fs.mkdir(path.dirname(before.abs), { recursive: true });
  const [tmp, aside] = [tempFor(before.abs), asideFor(before.abs)];
  await clearLeftovers(before.abs, keep);
  try {
    const bom = before.bytes?.subarray(0, 3).equals(BOM) && !text.startsWith('\ufeff');
    await fs.writeFile(tmp, bom ? Buffer.concat([BOM, Buffer.from(text)]) : text, { flag: 'wx' });
    if (before.mode !== undefined) await fs.chmod(tmp, before.mode);
    if ((await look(real, rel)).problem) throw new Changed(rel);
    const done = swapIn(tmp, before.abs, aside, replaces);
    // A program that had the old file open may still be writing into it.
    if (replaces !== null) await new Promise((r) => setTimeout(r, 20));
    if (!done) throw new Changed(rel);
  } finally {
    await clearLeftovers(before.abs, keep);
  }
}

// Removes the two side files, also those of a server killed in the middle. The
// one moved aside goes back when its place is empty, and is backed up always.
async function clearLeftovers(abs, keep) {
  const aside = asideFor(abs);
  const st = await lstat(aside);
  if (st?.isFile()) {
    linkNew(aside, abs);
    await keep(await fs.readFile(aside));
    await fs.rm(aside);
  }
  await fs.rm(tempFor(abs), { force: true });
}

// Parents before the ones that continued them, else the oldest change first.
function inOrder(records) {
  const left = [...records].sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)) || a.sid.localeCompare(b.sid));
  const out = [];
  while (left.length > 0) {
    const next = left.findIndex((r) => !left.some((p) => p !== r && p.sid === r.parent));
    out.push(...left.splice(Math.max(0, next), 1));
  }
  return out;
}

export function createStandInReturn({ root, configHome, exercises, snapshotItems, call, fleet, config, stillOn, changed, broadcast, fail }) {
  const home = () => path.join(configHome(), 'stand-ins');
  const folderOf = (sid) => path.join(home(), sid);
  const stateFile = (sid) => path.join(folderOf(sid), 'home.json');
  const kept = (sid, kind, hash, rel) => path.join(folderOf(sid), kind, hash, ...rel.split('/'));
  const askedBase = new Set(); // base texts the service was already asked for
  let supported = ''; // the service and user known to have the routes
  let waiting = new Map(); // sid → {sid, by, id, reason, real?}
  let retry = null;
  let line = Promise.resolve();
  let lastNote = '';

  function note(text) {
    if (text !== lastNote) console.log(`[stand-ins] ${text}`);
    lastNote = text;
  }

  // One merge or resolve at a time, also among the servers of this config home.
  async function takeLock() {
    const file = path.join(home(), 'return.lock');
    await fs.mkdir(home(), { recursive: true });
    for (let i = 0; i < 100; i++) {
      try {
        await fs.writeFile(file, String(process.pid), { flag: 'wx' });
        return { touch: () => fs.utimes(file, new Date(), new Date()).catch(() => {}), free: () => fs.rm(file, { force: true }) };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      const [pid, st] = [Number(await fs.readFile(file, 'utf8').catch(() => '')), await fs.stat(file).catch(() => null)];
      let alive = pid !== process.pid; // ours is held only inside `alone`
      try { if (pid) process.kill(pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
      const age = st ? Date.now() - st.mtimeMs : 0;
      // An empty file is one being written right now, unless it stays so.
      if (st && ((pid && !alive) || (!pid && age > 5_000) || age > LOCK_STALE)) await fs.rm(file, { force: true });
      else await new Promise((r) => setTimeout(r, 100));
    }
    throw new Wait('another server is bringing work home');
  }
  function alone(fn) {
    const run = line.then(async () => {
      const lock = await takeLock();
      try { return await fn(lock); } finally { await lock.free(); }
    });
    line = run.catch(() => {});
    return run;
  }

  // ---- What holds a merge up ------------------------------------------------

  const unsavedDir = () => path.join(home(), 'unsaved');
  const realOf = async (p) => {
    const abs = path.resolve(root, p);
    return fs.realpath(abs).catch(async () => path.join(await fs.realpath(path.dirname(abs)).catch(() => path.dirname(abs)), path.basename(abs)));
  };

  async function apiUnsaved(body) {
    const { page, paths } = body;
    if (typeof page !== 'string' || !PAGE_RE.test(page)) fail(400, 'page must be a short id');
    if (!Array.isArray(paths) || paths.length > 500 || paths.some((p) => typeof p !== 'string' || p.includes('\0'))) fail(400, 'paths must be a list of paths');
    const file = path.join(unsavedDir(), `${page}.json`);
    if (paths.length === 0) await fs.rm(file, { force: true });
    else await writeWhole(file, JSON.stringify({ until: Date.now() + UNSAVED_FOR, files: await Promise.all(paths.map(realOf)) }));
    return { ok: true };
  }

  async function unsavedFiles() {
    const out = new Set();
    for (const name of await fs.readdir(unsavedDir()).catch(() => [])) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(unsavedDir(), name);
      const report = await readJson(file).catch(() => null);
      if (report && report.until > Date.now()) for (const f of report.files) out.add(f);
      else await fs.rm(file, { force: true });
    }
    return out;
  }

  // The first file in the folder that an open page holds unsaved text for, or null.
  async function unsavedIn(dir) {
    const real = await realOf(dir);
    for (const f of await unsavedFiles()) if (f.startsWith(real + path.sep)) return path.relative(real, f);
    return null;
  }

  // Why files of the exercise must be left alone now, or null.
  async function busy(real) {
    const refused = await exercises.blockedWrite(real);
    if (refused) return refused.message;
    const running = await exercises.busyIn(real);
    if (running) return running;
    const unsaved = await unsavedIn(real);
    return unsaved ? `unsaved changes in ${unsaved}` : null;
  }

  // ---- One stand-in ---------------------------------------------------------

  // What both sides started from. One that continued another stand-in may start
  // from texts this host never had: those count as unknown, so that they show
  // up as a conflict and are not taken for this host's own older text.
  // Except when a later upload of the parent is home, one made after this
  // stand-in began: it grew out of that text, so where both still have the file
  // the text is only an older one, and a copy left as it was brings nothing new.
  async function startingBase(record, own) {
    if (!record.parent) return record.base ?? {};
    const parent = SID_RE.test(record.parent) ? await readJson(stateFile(record.parent)) : null;
    const wentOn = Date.parse(parent?.uploadedAt) > Date.parse(record.createdAt); // both by the clock of the service
    const outdated = (p) => wentOn && at(own, p) !== null && parent.paths.includes(p);
    return Object.fromEntries(Object.entries(record.base ?? {})
      .filter(([p, hash]) => [at(own, p), at(parent?.base, p), at(parent?.seen, p)].includes(hash) || outdated(p)));
  }

  // The text with this hash at `rel`, from what is kept of the stand-in, or null.
  // Never a guess: the hash of what was read has to be the one asked for.
  async function keptText(sid, rel, hash) {
    if (!HASH_RE.test(hash)) return null; // it becomes a part of the path
    for (const kind of ['base', 'theirs', 'backup']) {
      const bytes = await fs.readFile(kept(sid, kind, hash, rel)).catch(() => null);
      if (bytes && fileHash(bytes) === hash) return asText(bytes);
    }
    return null;
  }
  async function keepBase(sid, rel, hash, text) {
    if (await keptText(sid, rel, hash) === null) await writeWhole(kept(sid, 'base', hash, rel), text);
  }

  // Keeps the starting text of each file that both sides changed. The service's
  // copy of the exercise still has it, but only until the next push from here
  // replaces it, so this runs before the merge, also when the merge has to wait.
  // It only helps the learner compare: a failure never holds the merge up.
  async function saveBase(c, record, real, state) {
    const { sid, parent } = record;
    const base = state?.base ?? record.base ?? {};
    const wanted = [];
    for (const f of record.files) {
      const hash = at(base, f?.path);
      if (!HASH_RE.test(hash) || HOST_FILE_RE.test(f.path) || refusal(f)) continue;
      const theirs = fileHash(f.text);
      const own = (await look(real, f.path)).hash;
      if (theirs === hash || own === hash || own === theirs || await keptText(sid, f.path, hash) !== null) continue;
      const older = parent && SID_RE.test(parent) ? await keptText(parent, f.path, hash) : null;
      if (older !== null) await keepBase(sid, f.path, hash, older);
      else if (!askedBase.has(`${sid} ${hash} ${f.path}`)) wanted.push({ path: f.path, hash });
    }
    if (wanted.length === 0) return;
    const copy = await call(c, 'GET', `/v1/exercises/${encodeURIComponent(c.host)}/${record.origin.id}`);
    const texts = new Map((Array.isArray(copy?.files) ? copy.files : []).map((f) => [f?.path, f?.text]));
    for (const w of wanted) {
      askedBase.add(`${sid} ${w.hash} ${w.path}`);
      const text = texts.get(w.path);
      if (typeof text === 'string' && fileHash(text) === w.hash) await keepBase(sid, w.path, w.hash, text);
    }
  }
  const trySaveBase = (...args) => saveBase(...args).catch((e) => note(`${args[1].sid}: no starting text kept: ${e?.message ?? e}`));

  async function backUp(sid, rel, now) {
    if (now.bytes) await writeWhole(kept(sid, 'backup', now.hash, rel), now.bytes);
  }
  const keeper = (sid, rel) => (bytes) => backUp(sid, rel, { bytes, hash: fileHash(bytes) });

  // What is at `rel` now, after putting right what a killed server left there.
  async function lookClean(sid, real, rel) {
    const now = await look(real, rel);
    if (now.problem) return now; // not behind a link
    await clearLeftovers(now.abs, keeper(sid, rel));
    return look(real, rel);
  }

  async function mergeOnce(record, real, state) {
    const { sid } = record;
    const refused = [];
    const files = [];
    for (const f of record.files) {
      if (HOST_FILE_RE.test(f?.path)) continue;
      const reason = refusal(f);
      if (reason) refused.push({ path: String(f?.path).slice(0, 300), reason, text: f?.text ?? null });
      else files.push(f);
    }
    const starting = state?.base ?? record.base ?? {};
    const paths = [...new Set([...Object.keys(starting), ...files.map((f) => f.path)])].filter((p) => !refusal({ path: p, text: '' }));
    const disk = new Map();
    for (const p of paths) {
      disk.set(p, await lookClean(sid, real, p));
    }
    const own = Object.fromEntries([...disk].filter(([, now]) => now.hash !== null).map(([p, now]) => [p, now.hash]));
    const base = state?.base ?? await startingBase(record, own);
    const merged = mergeFiles({ base, own, files, seen: state?.seen ?? {} });

    for (const t of merged.take) await backUp(sid, t.path, disk.get(t.path));
    // A text of the parent that never was on this host: not used, but kept.
    if (!state && record.parent) {
      for (const f of files) {
        const bytes = Buffer.from(f.text);
        const hash = fileHash(bytes);
        if (at(base, f.path) === hash && at(own, f.path) !== hash) await backUp(sid, f.path, { bytes, hash });
      }
    }
    for (const x of merged.conflicts) if (x.isNew) await writeWhole(kept(sid, 'theirs', x.hash, x.path), x.text);
    if (refused.length > 0) await writeWhole(path.join(folderOf(sid), 'refused.json'), JSON.stringify(refused, null, 2));
    for (const t of merged.take) await replaceFile(real, t.path, t.text, t.replaces, keeper(sid, t.path));
    // What both sides have now is what a later conflict starts from.
    for (const f of files) {
      const hash = at(merged.base, f.path);
      if (hash === fileHash(f.text)) await keepBase(sid, f.path, hash, f.text).catch(() => {});
    }
    return { merged, refused: refused.map(({ text, ...r }) => r), paths: files.map((f) => f.path) };
  }

  async function addAttempts(record, real) {
    const grade = path.join(real, '.grade');
    const file = path.join(grade, 'attempts.jsonl');
    const [dirStat, fileStat] = [await lstat(grade), await lstat(file)];
    if ((dirStat && !dirStat.isDirectory()) || (fileStat && !fileStat.isFile())) throw new Wait('its attempts log is a link');
    const text = await fs.readFile(file, 'utf8').catch(missing) ?? '';
    const theirs = (record.attempts ?? []).filter((r) => r && r.event !== 'chat-deleted');
    const rows = attemptsToAdd(parseAttempts(text), theirs, record.by);
    if (rows.length === 0) return 0;
    if (text) await writeWhole(kept(record.sid, 'backup', fileHash(text), '.grade/attempts.jsonl'), text);
    // Not recursive: an exercise deleted meanwhile must not come back as a folder.
    await fs.mkdir(grade).catch((e) => { if (e.code !== 'EEXIST') throw e; });
    await fs.appendFile(file, attemptLines(text, rows));
    return rows.length;
  }

  async function bringHome(c, record, real) {
    const { sid } = record;
    if (blueprintHash(record.files) !== record.filesHash) throw new Wait('its files do not match their hash');
    // Counts as a running check, so the exercise is not deleted meanwhile.
    const end = await exercises.beginGrade(real);
    if (!end) throw new Wait('it is being deleted');
    try {
      const state = await readJson(stateFile(sid));
      let result = null;
      for (let i = 0; !result; i++) {
        try {
          result = await mergeOnce(record, real, state);
        } catch (e) {
          if (!(e instanceof Changed)) throw e;
          if (i === 4) throw new Wait(`${e.message} keeps changing`);
          await trySaveBase(c, record, real, state);
        }
      }
      const attempts = await addAttempts(record, real);
      const { merged, refused, paths } = result;
      const next = {
        sid, by: record.by, origin: record.origin, version: record.version, mergedHash: record.filesHash, needsAck: true, mergedAt: new Date().toISOString(),
        uploadedAt: record.updatedAt, paths, // for one that continued this one
        base: merged.base, seen: merged.seen, deleted: merged.deleted, refused,
        taken: [...new Set([...(state?.taken ?? []), ...merged.take.map((t) => t.path)])], attempts: (state?.attempts ?? 0) + attempts,
      };
      await writeWhole(stateFile(sid), JSON.stringify(next, null, 2));
      note(`${sid}: version ${record.version} from ${record.by} is home, ${merged.take.length} files, ${attempts} attempts, ${merged.conflicts.length} conflicts`);
      await acknowledge(c, next);
      return merged.take.length + attempts + merged.conflicts.length > 0;
    } finally {
      end();
    }
  }

  // Tells the service what arrived. Not answered: tried again on the next push.
  async function acknowledge(c, state) {
    const notes = [
      ...state.deleted.map((p) => `not deleted here: ${p}`),
      ...state.refused.map((r) => `refused: ${r.path} (${r.reason})`),
    ];
    const body = { host: c.host, version: state.version, mergedHash: state.mergedHash, conflicts: Object.keys(state.seen), ...(notes.length > 0 ? { note: notes.join('\n').slice(0, MAX_NOTE) } : {}) };
    try {
      await call(c, 'POST', `/v1/stand-ins/${encodeURIComponent(state.sid)}/ack`, body);
    } catch (e) {
      if (e?.status !== 404) return false; // 404: the record is gone, nobody waits for an answer
    }
    await writeWhole(stateFile(state.sid), JSON.stringify({ ...state, needsAck: false }, null, 2));
    return true;
  }

  // ---- All of them ----------------------------------------------------------

  async function hasRoutes(c) {
    const key = `${c.endpoint}|${c.username}`;
    if (supported !== key && Array.isArray((await fleet(c))?.standIns)) supported = key;
    return supported === key;
  }

  // Brings home what waits in the service. Runs before the snapshot of a push,
  // so that push already carries the result. → whether anything here changed
  async function run(c) {
    if (!await hasRoutes(c)) return false;
    const reply = await call(c, 'GET', `/v1/stand-ins?host=${encodeURIComponent(c.host)}`);
    const rows = [];
    for (const r of Array.isArray(reply?.standIns) ? reply.standIns : []) {
      if (r?.origin?.host !== c.host || !(r.version > 1) || !SID_RE.test(r.sid)) continue; // version 1 holds no work
      const state = await readJson(stateFile(r.sid)).catch(() => null);
      if (state?.version !== r.version || state.needsAck || r.ack?.version !== r.version) rows.push(r);
    }
    const nowWaiting = new Map();
    let any = false;
    if (rows.length > 0) {
      const places = new Map((await snapshotItems()).map((i) => [i.id, i.path]));
      const records = [];
      for (const r of rows) records.push({ ...await call(c, 'GET', `/v1/stand-ins/${encodeURIComponent(r.sid)}`), sid: r.sid });
      const held = new Set(); // a later one never overtakes an earlier one of the same exercise
      await alone(async (lock) => {
        for (const record of inOrder(records)) {
          const real = places.get(record.origin?.id);
          try {
            if (!await stillOn(c)) return;
            await lock.touch();
            const state = await readJson(stateFile(record.sid));
            if (state?.version === record.version) { await acknowledge(c, state); continue; }
            if (!real) throw new Wait('the exercise is not on this host now');
            if (Array.isArray(record.files)) await trySaveBase(c, record, real, state);
            if (held.has(real)) throw new Wait('an earlier one waits');
            const reason = await busy(real);
            if (reason) throw new Wait(reason);
            if (!Array.isArray(record.files) || record.origin.host !== c.host) throw new Wait('it holds no files');
            any = await bringHome(c, record, real) || any;
          } catch (e) {
            if (real) held.add(real);
            nowWaiting.set(record.sid, { sid: record.sid, by: record.by, id: record.origin?.id, reason: String(e?.message ?? e), real });
            note(`${record.sid} waits: ${e?.message ?? e}`);
          }
        }
      });
    }
    const list = (m) => JSON.stringify([...m.values()]);
    if (any || list(waiting) !== list(nowWaiting)) broadcast?.({ t: 'exercises' });
    waiting = nowWaiting;
    if ([...waiting.values()].some((w) => w.real)) retryLater();
    return any;
  }

  // While all of them are still held up here, the service is not asked again.
  function retryLater() {
    clearTimeout(retry);
    retry = setTimeout(async () => {
      try {
        const reasons = await Promise.all([...waiting.values()].filter((w) => w.real).map((w) => busy(w.real)));
        if (reasons.length === 0) return;
        if (reasons.every(Boolean)) return retryLater();
        const c = await config();
        if (c.enabled && !c.problem && await run(c)) changed();
      } catch { /* the next push tries again */ }
    }, RETRY);
    retry.unref?.();
  }

  // ---- For the page ---------------------------------------------------------

  async function states() {
    const out = [];
    for (const sid of await fs.readdir(home()).catch(() => [])) {
      const state = SID_RE.test(sid) ? await readJson(stateFile(sid)).catch(() => null) : null;
      if (state) out.push(state);
    }
    return out.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  }

  const asText = (bytes) => (bytes.includes(0) ? null : bytes.toString('utf8'));

  async function apiList() {
    const all = await states();
    const items = new Map(all.length + waiting.size > 0 ? (await snapshotItems()).map((i) => [i.id, i]) : []);
    const exerciseOf = (id) => { const i = items.get(id); return i ? { id, path: i.clientPath, topic: i.topic, name: i.name } : null; };
    const conflicts = [];
    for (const s of all) {
      const item = items.get(s.origin.id);
      for (const [rel, hash] of Object.entries(s.seen)) {
        const now = item ? await look(item.path, rel) : { hash: null, problem: 'the exercise is not on this host now' };
        const baseHash = at(s.base, rel);
        const baseText = baseHash === null ? null : await keptText(s.sid, rel, baseHash);
        conflicts.push({
          sid: s.sid, by: s.by, version: s.version, mergedAt: s.mergedAt, exercise: exerciseOf(s.origin.id), path: rel,
          file: item ? path.join(item.clientPath, rel) : null,
          own: { hash: now.hash, text: now.bytes ? asText(now.bytes) : null, problem: now.problem ?? null },
          theirs: { hash, text: await fs.readFile(kept(s.sid, 'theirs', hash, rel), 'utf8').catch(() => null) },
          base: baseText === null ? null : { hash: baseHash, text: baseText },
        });
      }
    }
    return {
      conflicts,
      waiting: [...waiting.values()].map(({ real, ...w }) => ({ ...w, exercise: exerciseOf(w.id) })),
      returned: all.map((s) => ({
        sid: s.sid, by: s.by, at: s.mergedAt, exercise: exerciseOf(s.origin.id), taken: s.taken, attempts: s.attempts,
        conflicts: Object.keys(s.seen).length, notDeleted: s.deleted, refused: s.refused, folder: folderOf(s.sid), acknowledged: !s.needsAck,
      })),
    };
  }

  async function apiResolve(body) {
    const { sid, path: rel, choice, text, ownHash } = body;
    if (typeof sid !== 'string' || !SID_RE.test(sid) || typeof rel !== 'string') fail(400, 'sid and path are needed');
    if (!['mine', 'theirs', 'merged'].includes(choice)) fail(400, "choice must be 'mine', 'theirs' or 'merged'");
    if (choice === 'merged' && (typeof text !== 'string' || text.length > MAX_TEXT)) fail(400, 'text is needed, at most 1 MB');
    const c = await config();
    const reply = await alone(async () => {
      const state = await readJson(stateFile(sid));
      const hash = at(state?.seen, rel);
      if (hash === null) fail(404, 'there is no such conflict now');
      if (choice !== 'mine') {
        const item = (await snapshotItems()).find((i) => i.id === state.origin.id);
        if (!item) fail(409, 'the exercise is not on this host now');
        const refused = await exercises.blockedWrite(item.path);
        if (refused) fail(409, refused.message);
        const now = await lookClean(sid, item.path, rel);
        if (now.problem) fail(409, `${rel} cannot be written: ${now.problem}`);
        if (ownHash !== undefined && ownHash !== now.hash) fail(409, 'the file changed since you opened it');
        if ((await unsavedFiles()).has(now.abs)) fail(409, 'the file has unsaved changes in an open page');
        const wanted = choice === 'merged' ? text : await fs.readFile(kept(sid, 'theirs', hash, rel), 'utf8');
        const end = await exercises.beginGrade(item.path);
        if (!end) fail(409, 'the exercise is being deleted');
        try {
          await backUp(sid, rel, now);
          if (fileHash(wanted) !== now.hash) await replaceFile(item.path, rel, wanted, now.hash, keeper(sid, rel));
        } catch (e) {
          if (e instanceof Changed) fail(409, 'the file changed since you opened it');
          throw e;
        } finally {
          end();
        }
      }
      const next = { ...state, ...resolveConflict(state, rel), needsAck: true };
      await writeWhole(stateFile(sid), JSON.stringify(next, null, 2));
      const acknowledged = c.enabled && !c.problem && c.host === state.origin.host && await acknowledge(c, next);
      return { ok: true, acknowledged, left: Object.keys(next.seen) };
    });
    broadcast?.({ t: 'exercises' });
    changed();
    return reply;
  }

  // A stand-in that fails must never stop the push it runs in.
  const bringAllHome = (c) => run(c).catch((e) => { note(`could not ask for work done elsewhere: ${e?.message ?? e}`); return false; });
  return {
    bringAllHome,
    unsavedIn,
    routes: {
      'GET /api/sync/stand-in-conflicts': apiList,
      'POST /api/sync/stand-in-conflicts/resolve': apiResolve,
      'POST /api/sync/unsaved': apiUnsaved,
    },
  };
}
