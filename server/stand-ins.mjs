// Doing an exercise here while its own host is down. The folder made here is a
// "stand-in": it counts as the original everywhere, its work goes to the sync
// service, and it moves away once the original has taken the work over.
//
//   GET  /api/sync/stand-ins         → {enabled, supported, host, standIns, hosts}
//   POST /api/sync/stand-in          {host, id, mode?: 'copy'} → {sid, path, existing, ...}
//   POST /api/sync/stand-in/finish   {sid, finished?: false} → {ok, uploaded, error, leftOut?}
//   POST /api/sync/stand-in/keep     {sid} → {ok, path}
//
// `.grade/stand-in.json` marks the folder, and counts only while
// `<config home>/stand-ins/<sid>/local.json` knows it: a copy of the folder is
// an ordinary exercise. The part on the original's host is not in this file.
import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attemptLogOf } from './exercises.mjs';
import { collectBlueprint, restoreBlueprint } from './exercise-blueprint.mjs';
import { folderForNew, homeFolder, linkPackages, loadMoves, placeOf, writeRoot } from './exercise-place.mjs';
import { attemptLines, hashesOf } from './stand-in-merge.mjs';

const MARKER = path.join('.grade', 'stand-in.json');
const PROBE_TIMEOUT = 2_000;
const PROBE_KEPT = 20_000;
const SEEN_RECENTLY = 20 * 60_000; // hosts push every 15 minutes
const RETRY = 120_000;             // while work or an answer is outstanding
const DONE_KEPT = 30 * 86_400_000;
const LOCK_STALE = 5 * 60_000;
const SID_RE = /^[A-Za-z0-9-]{8,64}$/;
const OPEN = ['active', 'returned'];
// Tools make these again, so they never hold a folder. Anything not named here
// counts as work, build/ and dist/ too.
const TOOL_MADE = new Set(['node_modules', '__pycache__', '.venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox', '.cache', '.DS_Store']);
const VENV_PARTS = new Set(['bin', 'include', 'lib', 'lib64', 'share', 'Scripts', 'Include', 'Lib', 'pyvenv.cfg', '.gitignore', '.lock']);
const OWN_FILES = new Set(['.grade/attempts.jsonl', '.grade/root.json', '.grade/stand-in.json']); // the attempts travel as rows
const LEFT_WALK = 5000; // entries looked at in one scan
const LEFT_NAMED = 20;

const readJson = async (file) => { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; } };
const exists = async (p) => !!(await fs.lstat(p).catch(() => null));
const plainName = (n) => n !== '' && n.length <= 200 && !n.startsWith('.') && !/[/\\\u0000-\u001f]/.test(n);
const isCurrent = (row) => !!row.ack && row.ack.version === row.version && (row.ack.conflicts ?? []).length === 0;
const newest = (rows) => [...rows].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0];
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(data, null, 2) + '\n');
  await fs.rename(temp, file);
}

// Every `git add`, commit and stash writes an object; a bare `git init` has none.
async function gitHasWork(dir) {
  const names = await fs.readdir(path.join(dir, 'objects')).catch(() => null);
  if (!names) return true;
  if (names.some((n) => n !== 'info' && n !== 'pack')) return true;
  const inside = await Promise.all(['info', 'pack'].map((n) => fs.readdir(path.join(dir, 'objects', n)).catch(() => [])));
  return inside.flat().length > 0;
}

// What is in the folder and not among the uploaded files. The folder was made
// from uploaded text only, so all of it was made here since the start.
// → {total, files, atLeast, stamp}: `files` are the first names, `atLeast` is
// true when the scan stopped early, `stamp` changes when one of them does.
async function scanLeftOut(root, uploaded) {
  const home = new Set(uploaded.map((f) => f.path));
  const found = [];
  const stamps = [];
  let seen = 0;
  let atLeast = false;
  async function add(rel, abs) {
    const st = await fs.lstat(abs).catch(() => null);
    found.push(rel);
    stamps.push(`${rel} ${st?.size} ${st?.mtimeMs}`);
  }
  async function visit(abs, rel) {
    let entries;
    try { entries = await fs.readdir(abs, { withFileTypes: true }); } catch { return add(rel || '.', abs); } // unreadable: unsure
    const names = new Set(entries.map((e) => e.name));
    if (rel && names.has('CACHEDIR.TAG') && !names.has('pyvenv.cfg')) return;
    const isVenv = rel !== '' && names.has('pyvenv.cfg');
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      if (atLeast) return;
      const p = rel ? `${rel}/${e.name}` : e.name;
      const at = path.join(abs, e.name);
      // The entry it stops at is named, so an unfinished scan never says "nothing".
      if (++seen > LEFT_WALK) { atLeast = true; await add(p, at); return; }
      if (TOOL_MADE.has(e.name) || (isVenv && (VENV_PARTS.has(e.name) || e.name === 'CACHEDIR.TAG')) || OWN_FILES.has(p) || home.has(p)) continue;
      if (!e.isDirectory()) await add(p, at);
      else if (e.name !== '.git') await visit(at, p);
      else if (await gitHasWork(at)) await add(p, at);
    }
  }
  await visit(root, '');
  return { total: found.length, files: found.slice(0, LEFT_NAMED), atLeast, stamp: stamps.join('\n') };
}

// The field of a reply; no field when nothing was left out.
const leftField = (left, folder) => (left?.total > 0 ? { leftOut: { total: left.total, atLeast: left.atLeast === true, files: left.files, folder } } : {});

// Paths in someone's home folder that the text names and this host lacks.
async function missingPaths(files) {
  const named = new Set();
  for (const f of files) {
    for (const m of f.text.matchAll(/(?<![\w.:/])(?:~|\/home\/[\w.-]+|\/Users\/[\w.-]+)\/[\w./-]*[\w-]/g)) named.add(m[0]);
  }
  const gone = [];
  for (const p of [...named].slice(0, 200)) {
    if (!await exists(p.replace(/^~/, os.homedir()))) gone.push(p);
  }
  return gone.slice(0, 20);
}

async function canRun(command) {
  const name = Array.isArray(command) ? command[0] : null;
  if (typeof name !== 'string' || !name) return false;
  const places = name.includes('/') ? [name] : String(process.env.PATH ?? '').split(path.delimiter).map((d) => path.join(d, name));
  for (const p of places) if (await fs.access(p, constants.X_OK).then(() => true, () => false)) return true;
  return false;
}

// deps, from progress-sync.mjs: root, configHome(), exercises, settings, config()
// (the sync settings, `problem` when unusable), ready(), call, fleet(c, fresh?),
// copyOf(c, host, id), target(get), relay(e), HttpError, changed(), broadcastEvent, and
// unsavedIn(dir) → truthy while an open page holds unsaved text for a file in it.
export function createStandIns(deps) {
  const { root, configHome, exercises, settings, call, fleet, HttpError, broadcastEvent, unsavedIn = async () => false } = deps;
  const base = () => path.join(configHome(), 'stand-ins');
  const recordFile = (sid) => path.join(base(), sid, 'local.json');
  const save = (r) => writeJson(recordFile(r.sid), r);
  const route = (sid) => `/v1/stand-ins/${encodeURIComponent(sid)}`;
  const probes = new Map();  // openUrl → {at, up, running}
  let lightRows = [];        // the last ones the service gave
  let queue = Promise.resolve();
  let timer = null;
  let lastError = null;

  const announce = () => { exercises.scanner?.clear?.(); broadcastEvent?.({ t: 'exercises' }); };

  async function records() {
    const names = await fs.readdir(base()).catch(() => []);
    return (await Promise.all(names.filter((n) => SID_RE.test(n)).map((n) => readJson(recordFile(n))))).filter((r) => r?.sid && r.origin);
  }

  // One change at a time, also between server processes that share a config home.
  function locked(work) {
    const run = queue.then(async () => {
      const file = path.join(base(), 'substitute.lock');
      await fs.mkdir(base(), { recursive: true });
      for (const end = Date.now() + 60_000; ;) {
        try { await fs.writeFile(file, String(process.pid), { flag: 'wx' }); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
        const pid = Number(await fs.readFile(file, 'utf8').catch(() => ''));
        const age = Date.now() - ((await fs.stat(file).catch(() => null))?.mtimeMs ?? Date.now());
        // An empty file is one being written now. This process holds none here.
        const left = pid ? pid === process.pid || !isAlive(pid) : age > 5_000;
        if (left || age > LOCK_STALE) { await fs.rm(file, { force: true }); continue; }
        if (Date.now() > end) throw new HttpError(409, 'another server is working on this; try again in a moment');
        await new Promise((r) => setTimeout(r, 200));
      }
      try { return await work(); } finally { await fs.rm(file, { force: true }); }
    });
    queue = run.catch(() => {});
    return run;
  }

  // ── who an exercise folder really is ──────────────────────────────────────
  // The record of the stand-in in this folder, or null for an ordinary exercise.
  async function of(dir) {
    const marker = await readJson(path.join(dir, MARKER));
    if (!SID_RE.test(marker?.sid ?? '')) return null;
    const r = await readJson(recordFile(marker.sid));
    if (!r || !OPEN.includes(r.state)) return null;
    if (r.path === dir) return r;
    // Moved by hand, or a copy beside the real one.
    return (await readJson(path.join(r.path, MARKER)))?.sid === r.sid ? null : { ...r, path: dir };
  }

  async function folderOf(r) {
    if ((await readJson(path.join(r.path, MARKER)))?.sid === r.sid) return r.path;
    const { items } = await exercises.listAll('.', false);
    for (const i of items) if (!i.missing && (await of(i.dir))?.sid === r.sid) return i.dir;
    return null;
  }

  // A row of this host as the original's: its id, and `host`, which ordinary rows lack.
  async function identify(row, dir) {
    const r = await of(dir);
    return r ? Object.assign(row, { id: r.origin.id, host: r.origin.host, restoredFrom: null, standIn: r.sid }) : row;
  }

  // The same three fields for a row that has no id of its own; {} when ordinary.
  async function marksOf(dir) {
    const r = await of(dir);
    return r ? { host: r.origin.host, id: r.origin.id, standIn: r.sid } : {};
  }

  // The original's {host, id} for an exercise id seen here, which is the id of
  // the folder on this host or already the original's. Null for an ordinary one.
  async function originOf(id) {
    const open = (await records()).filter((r) => OPEN.includes(r.state));
    if (open.length === 0) return null;
    const { ids } = await exercises.listAll('.', false);
    const dirs = [...ids].filter(([, i]) => i === id).map(([dir]) => dir);
    if (dirs.length > 0) return (await of(dirs[0]))?.origin ?? null;
    return open.find((r) => r.origin.id === id)?.origin ?? null;
  }

  // Extra fields of a new attempts row.
  async function stamp(dir) {
    if (!await of(await fs.realpath(dir).catch(() => dir))) return {};
    schedule(1_000);
    return { doneOn: (await deps.config()).host };
  }

  // ── start ─────────────────────────────────────────────────────────────────
  // Undoes a start that was cut short. Kept for later while the service is away.
  async function clearHalf(c, r) {
    if ((await readJson(path.join(r.path, MARKER)))?.sid === r.sid) { await save({ ...r, state: 'active' }); return; }
    await fs.rm(r.staging, { recursive: true, force: true });
    try { await call(c, 'DELETE', route(r.sid), { by: r.by }); } catch (e) { if (e.status !== 404) throw e; }
    await fs.rm(path.dirname(recordFile(r.sid)), { recursive: true, force: true });
  }

  async function clearHalves(c) {
    for (const r of await records()) if (r.state === 'starting') await clearHalf(c, r);
  }

  const reply = async (r, dir, existing) => {
    const rel = path.relative(await fs.realpath(root), dir);
    const { sid, origin, copiedAt, continuedFrom, notBrought } = r;
    return { sid, origin, path: rel.startsWith('..') ? dir : rel.split(path.sep).join('/'), existing, copiedAt, continuedFrom, notBrought };
  };

  async function apiStart(body) {
    const origin = deps.target((k) => body[k]);
    if (body.mode !== undefined && body.mode !== 'copy') throw new HttpError(400, "mode must be 'copy' or left out");
    const c = await deps.ready();
    if (origin.host === c.host) throw new HttpError(400, 'this exercise belongs to this host; open it here');
    return locked(async () => {
      for (const r of await records()) {
        if (!OPEN.includes(r.state) || r.origin.host !== origin.host || r.origin.id !== origin.id) continue;
        const dir = await folderOf(r);
        if (dir) return reply(r, dir, true);
      }
      try {
        const f = await fleet(c, true);
        if (!Array.isArray(f?.standIns)) throw new HttpError(409, 'the sync service is an older version and cannot do this yet');
        await clearHalves(c);
        return await startNew(c, origin, body.mode, f);
      } catch (e) { throw deps.relay(e); }
    });
  }

  async function startNew(c, origin, mode, f) {
    const conf = await settings();
    const copy = await deps.copyOf(c, origin.host, origin.id);
    const waiting = f.standIns.filter((s) => s.origin?.host === origin.host && s.origin?.id === origin.id && s.version > 1 && !isCurrent(s));
    const parent = mode === 'copy' ? null : newest(waiting);
    const from = parent ? await call(c, 'GET', route(parent.sid)) : null;
    const files = Array.isArray(from?.files) ? from.files : copy.files;
    if (files.length === 0) throw new HttpError(404, 'nothing was saved for this exercise');
    if (!plainName(copy.topic) || !plainName(copy.name)) throw new HttpError(400, 'the names of this exercise cannot be used as folders here');
    let rows = from?.attempts ?? null;
    if (!rows) {
      rows = await call(c, 'GET', `/v1/attempt-logs/${encodeURIComponent(origin.host)}/${origin.id}`).then((l) => l.rows, (e) => { if (e.status === 404) return null; throw e; });
    }
    let folder;
    try { folder = await folderForNew({ project: null, settings: conf }); } catch (e) { throw new HttpError(400, e.message); }
    const within = homeFolder(conf) ?? root;
    await fs.mkdir(within, { recursive: true });
    const sid = randomUUID();
    const topicDir = path.join(folder, copy.topic);
    await fs.mkdir(topicDir, { recursive: true });
    const real = await fs.realpath(topicDir);
    const target = path.join(real, copy.name);
    if (await exists(target)) throw new HttpError(409, `${target} already exists; delete or rename it first`);
    const startBase = hashesOf(files);
    const record = {
      sid, origin, by: c.host, state: 'starting', path: target, staging: path.join(real, `.stand-in-${sid}`), topic: copy.topic, name: copy.name,
      version: 0, uploaded: null, finished: false, startedAt: new Date().toISOString(), copiedAt: from?.updatedAt ?? copy.savedAt ?? null,
      base: startBase, baseHash: copy.hash ?? null, parent: parent?.sid ?? null,
      continuedFrom: parent ? { sid: parent.sid, by: parent.by, updatedAt: parent.updatedAt ?? null } : null,
      notBrought: {
        repo: true, grader: !await canRun(conf['exercises.graderCommand']), attempts: rows === null,
        paths: await missingPaths(files), files: (copy.skipped ?? []).filter((s) => s.reason !== 'excluded'),
      },
    };
    await save(record);
    try {
      record.version = (await register(c, record)).version;
      // Built under a hidden name and renamed whole, so a half exercise is never listed.
      await restoreBlueprint(record.staging, { files, skipped: copy.skipped, legacy: copy.legacy }, { ...origin, path: copy.path }, within);
      await fs.rm(path.join(record.staging, '.grade', 'restored.json'), { force: true });
      await fs.writeFile(path.join(record.staging, '.grade', 'attempts.jsonl'), attemptLines('', rows ?? []));
      await writeRoot(record.staging, { root: '', within: '' });
      await writeJson(path.join(record.staging, MARKER), { sid, origin, baseHash: record.baseHash, base: startBase });
      if (await exists(target)) throw new HttpError(409, `${target} already exists; delete or rename it first`);
      await fs.rename(record.staging, target);
    } catch (e) {
      await clearHalf(c, record).catch(() => {}); // else at the next start or push
      throw e;
    }
    record.state = 'active';
    await save(record);
    await linkPackages(await placeOf(target, conf, await loadMoves(configHome())), conf)
      .catch((e) => console.error(`stand-ins: could not link the packages for ${target}: ${e.message}`));
    await fleet(c, true).catch(() => {});
    announce();
    return reply(record, target, false);
  }

  const register = (c, r) => call(c, 'POST', '/v1/stand-ins', {
    sid: r.sid, origin: r.origin, by: r.by, baseHash: r.baseHash, base: r.base, ...(r.parent ? { parent: r.parent } : {}),
  });

  // ── upload and the move away ──────────────────────────────────────────────
  async function contentOf(r, dir) {
    const { items } = await exercises.listAll('.', false);
    const item = items.find((i) => i.dir === dir);
    const [copy, log] = await Promise.all([collectBlueprint(dir, item?.exFile ? path.relative(item.path, item.exFile) : null), attemptLogOf(dir)]);
    if (!log || copy.gone) throw new Error('its files cannot all be read now');
    const state = { state: item?.state ?? 'new', tries: item?.tries ?? 0, finishedAt: item?.doneAt ?? null, lastActivity: item?.lastActivity ?? null };
    return { files: copy.files, filesHash: copy.hash, attempts: log.rows, state, key: `${copy.hash}|${log.hash}|${r.finished}` };
  }

  // → the content as it is now in the service.
  async function upload(c, r, dir) {
    const now = await contentOf(r, dir);
    if (r.uploaded === now.key) return now;
    const { files, filesHash, attempts, state } = now;
    const put = () => call(c, 'PUT', route(r.sid), { by: r.by, version: r.version, files, filesHash, attempts, state, finished: r.finished });
    let answer;
    try { answer = await put(); } catch (e) {
      // 409: an upload arrived and its answer was lost. 404: the record is gone.
      if (e.status === 409) r.version = (await call(c, 'GET', route(r.sid))).version;
      else if (e.status === 404) r.version = (await register(c, r)).version;
      else throw e;
      answer = await put();
    }
    Object.assign(r, { version: answer.version, uploaded: now.key, uploadedAt: new Date().toISOString() });
    await save(r);
    return now;
  }

  async function moveAway(r, dir, now) {
    const done = path.join(base(), r.sid, 'done');
    const target = path.join(done, r.name);
    await fs.mkdir(done, { recursive: true });
    if (await exists(target)) return false;
    // Work in the last moment changes the key, and the folder then stays.
    if ((await contentOf(r, dir)).key !== now.key || await unsavedIn(dir) || await exercises.inUse(dir)) return false;
    let left = null;
    try { await fs.rename(dir, target); } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      const temp = `${target}.part`;
      await fs.rm(temp, { recursive: true, force: true });
      left = await scanLeftOut(dir, now.files);
      await fs.cp(dir, temp, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      if ((await contentOf(r, dir)).key !== now.key || (await scanLeftOut(dir, now.files)).stamp !== left.stamp) return false;
      await fs.rename(temp, target);
      await fs.rm(dir, { recursive: true, force: true });
    }
    left ??= await scanLeftOut(target, now.files);
    // These files exist only here, so this copy is never removed.
    await save({ ...r, state: 'done', doneAt: new Date().toISOString(), keepFor: left.files, keepTotal: left.total, keepAtLeast: left.atLeast });
    await exercises.records.remove(dir);
    for (let p = path.dirname(dir), n = 0; n < 4; n += 1, p = path.dirname(p)) if (!await fs.rmdir(p).then(() => true, () => false)) break;
    return true;
  }

  async function removeOld() {
    for (const r of await records()) {
      if (r.state !== 'done' || (r.keepFor ?? []).length > 0 || !(Date.now() - Date.parse(r.doneAt) > DONE_KEPT)) continue;
      await fs.rm(path.dirname(recordFile(r.sid)), { recursive: true, force: true });
    }
  }

  // Everything outstanding here. Never throws: a failure is tried again.
  async function sync() {
    const all = await records();
    if (all.length === 0) return;
    let again = false;
    try {
      const c = await deps.config();
      if (!c.enabled || c.problem) return;
      await locked(async () => {
        await removeOld();
        const open = (await records()).filter((r) => r.state === 'starting' || OPEN.includes(r.state));
        if (open.length === 0) return;
        again = true;
        await clearHalves(c);
        const rows = (await call(c, 'GET', `/v1/stand-ins?host=${encodeURIComponent(c.host)}`)).standIns ?? [];
        lightRows = rows;
        again = false;
        for (const r of open.filter((o) => OPEN.includes(o.state))) {
          const dir = await folderOf(r);
          if (!dir) continue;
          const before = r.version;
          const now = await upload(c, r, dir);
          if (before !== r.version) announce();
          if (!r.finished) continue;
          const row = rows.find((s) => s.sid === r.sid);
          const home = row && row.version === r.version && isCurrent(row) && row.ack.mergedHash === now.filesHash;
          if (home && !await unsavedIn(dir) && !await exercises.inUse(dir) && await moveAway(r, dir, now)) announce();
          else again = true;
        }
      });
      lastError = null;
    } catch (e) {
      again = true;
      if (lastError !== e.message) console.log(`[stand-ins] not uploaded yet: ${e.message}`);
      lastError = String(e.message);
    }
    if (again) schedule(RETRY);
  }

  let due = 0;
  function schedule(ms) {
    const at = Date.now() + ms;
    if (timer && due <= at) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(() => { timer = null; void sync(); }, ms);
    timer.unref?.();
  }

  // ── finish and keep ───────────────────────────────────────────────────────
  async function openRecord(sid) {
    const r = SID_RE.test(sid ?? '') ? await readJson(recordFile(sid)) : null;
    const dir = r && OPEN.includes(r.state) ? await folderOf(r) : null;
    if (!dir) throw new HttpError(404, 'this exercise is no longer here');
    return { r, dir };
  }

  async function apiFinish(body) {
    const c = await deps.ready();
    return locked(async () => {
      const { r, dir } = await openRecord(body.sid);
      r.finished = body.finished !== false;
      await save(r); // kept even when the service is away now
      let error = null;
      try { await upload(c, r, dir); } catch (e) { error = String(e.message); }
      schedule(RETRY);
      announce();
      const now = await contentOf(r, dir).catch(() => null);
      return { ok: true, finished: r.finished, uploaded: error === null, error, ...(now ? leftField(await scanLeftOut(dir, now.files), dir) : {}) };
    });
  }

  async function apiKeep(body) {
    const c = await deps.ready();
    return locked(async () => {
      const { r, dir } = await openRecord(body.sid);
      try { await call(c, 'DELETE', route(r.sid), { by: r.by }); } catch (e) { if (e.status !== 404) throw deps.relay(e); }
      await save({ ...r, state: 'kept' });
      await fs.rm(path.join(dir, MARKER), { force: true });
      await fleet(c, true).catch(() => {});
      deps.changed();
      announce();
      return { ok: true, path: (await reply(r, dir, true)).path };
    });
  }

  // Before a stand-in's folder is deleted: its last work must be in the service,
  // and nothing in it may exist only here.
  async function beforeDelete(dir) {
    const r = await of(dir);
    if (!r) return;
    const c = await deps.config();
    if (!c.enabled || c.problem) throw new Error('its work is not uploaded, because sync is off');
    const now = await locked(() => upload(c, r, dir)).catch((e) => { throw new Error(`its last work could not be uploaded: ${e.message}`); });
    const left = await scanLeftOut(dir, now.files);
    if (left.total === 0) return;
    const more = left.total > 3 ? ` and ${left.atLeast ? 'at least ' : ''}${left.total - 3} more` : '';
    throw new Error(`some files in it were never uploaded and exist only here: ${left.files.slice(0, 3).join(', ')}${more}. Move or delete them first`);
  }

  // ── what the page shows ───────────────────────────────────────────────────
  async function probe(url) {
    const p = probes.get(url) ?? { at: 0, up: null, running: null };
    probes.set(url, p);
    if (Date.now() - p.at > PROBE_KEPT) {
      // A proxy in front of a dead host answers 502 or 504.
      p.running ??= fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT), redirect: 'manual' })
        .then((r) => { void r.body?.cancel(); return r.status < 500; }, () => false)
        .then((up) => { Object.assign(p, { up, at: Date.now(), running: null }); });
      if (p.up === null) await p.running;
    }
    return p.up;
  }

  async function reach(h) {
    const seen = Date.now() - Date.parse(h.lastSeenAt) < SEEN_RECENTLY;
    const probed = /^https?:\/\//.test(h.openUrl ?? '') ? await probe(h.openUrl) : null;
    return { host: h.host, up: probed ?? seen, probed: probed !== null, lastSeenAt: h.lastSeenAt ?? null, serverVersion: h.serverVersion ?? null };
  }

  async function apiList() {
    const c = await deps.config();
    if (!c.enabled || c.problem) return { enabled: false, supported: false, host: c.host, standIns: [], hosts: [], error: c.problem ?? null };
    const f = await fleet(c).catch((e) => ({ error: e.message }));
    const mine = new Map();
    const moved = new Map(); // finished and moved away, with files that exist only here
    for (const r of await records()) {
      if (r.state === 'done' && r.keepFor?.length > 0) {
        const left = { total: r.keepTotal ?? r.keepFor.length, atLeast: r.keepAtLeast, files: r.keepFor };
        moved.set(r.sid, { sid: r.sid, origin: r.origin, by: r.by, finished: true, version: r.version, updatedAt: r.doneAt, acknowledged: true, ...leftField(left, path.join(base(), r.sid, 'done', r.name)) });
      }
      const dir = OPEN.includes(r.state) ? await folderOf(r) : null;
      if (!dir) continue;
      const row = { ...await reply(r, dir, true), by: r.by, finished: r.finished, version: r.version, uploadedAt: r.uploadedAt ?? null, here: true };
      const now = await contentOf(r, dir).catch(() => null);
      row.uploaded = !!now && r.uploaded === now.key;
      if (now) Object.assign(row, leftField(await scanLeftOut(dir, now.files), dir));
      mine.set(r.sid, row);
    }
    if (Array.isArray(f.standIns)) lightRows = f.standIns;
    const others = lightRows.filter((s) => !mine.has(s.sid)).map((s) => ({ ...s, here: false, acknowledged: isCurrent(s), ...(moved.has(s.sid) ? { leftOut: moved.get(s.sid).leftOut } : {}) }));
    // The service forgets old rows; the files are still here.
    for (const m of moved.values()) if (!lightRows.some((s) => s.sid === m.sid)) others.push({ ...m, here: false });
    const own = [...mine.values()].map((m) => { const s = lightRows.find((x) => x.sid === m.sid); return { ...s, ...m, acknowledged: !!s && isCurrent(s) }; });
    const hosts = await Promise.all((f.hosts ?? []).filter((h) => h?.host && h.host !== c.host).map(reach));
    return { enabled: true, supported: Array.isArray(f.standIns), host: c.host, standIns: [...own, ...others], hosts, error: f.error ?? lastError };
  }

  // The fleet reply with one row per exercise. `local` holds this host's rows,
  // stand-ins included; those leave it and show on the original's row instead.
  function overlay(answer, standIns) {
    if (Array.isArray(standIns)) lightRows = standIns;
    const here = answer.local.filter((i) => i.standIn);
    if (here.length === 0 && lightRows.length === 0) return answer;
    const about = (host, id) => {
      const item = here.find((i) => i.host === host && i.id === id);
      const s = lightRows.find((x) => x.sid === item?.standIn) ?? (item ? null : newest(lightRows.filter((x) => x.origin?.host === host && x.origin?.id === id && x.version > 1)));
      return item || s ? { item, s, standIn: { sid: item?.standIn ?? s.sid, by: s?.by ?? answer.host, here: !!item, finished: s?.finished === true, updatedAt: s?.updatedAt ?? null, acknowledged: !!s && isCurrent(s), conflicts: s?.ack?.conflicts ?? [], ...(item ? { clientPath: item.clientPath, entry: item.entry } : {}) } } : null;
    };
    const fresh = (row) => {
      const a = about(row.host, row.id);
      if (!a) return row;
      const out = { ...row, standIn: a.standIn };
      if (a.item) {
        const { state, attempts, finishedDates, updatedAt, byHand, firstTry, passes } = a.item;
        return { ...out, state, attempts, finishedDates, updatedAt, byHand, firstTry, passes };
      }
      const st = a.s.state;
      if (!st || a.standIn.acknowledged) return out; // the original's own row is right again
      return { ...out, state: st.state ?? row.state, attempts: st.tries ?? row.attempts, finishedDates: st.finishedAt ? [deps.dayOf(st.finishedAt)] : [], updatedAt: st.lastActivity ?? row.updatedAt };
    };
    const rows = answer.exercises.map(fresh);
    // The original's row is unknown while the service is away, or was removed.
    for (const { clientPath, entry, path: p, ...i } of here) if (!rows.some((r) => r.host === i.host && r.id === i.id)) rows.push(fresh({ ...i }));
    const local = answer.local.filter((i) => !i.standIn).map((i) => { const a = about(answer.host, i.id); return a ? { ...i, standIn: a.standIn } : i; });
    return { ...answer, local, exercises: rows };
  }

  const routes = {
    'GET /api/sync/stand-ins': apiList,
    'POST /api/sync/stand-in': apiStart,
    'POST /api/sync/stand-in/finish': apiFinish,
    'POST /api/sync/stand-in/keep': apiKeep,
  };
  return { routes, identify, marksOf, originOf, of, stamp, sync, overlay, beforeDelete };
}
