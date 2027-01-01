// Fleet progress sync: an opt-in copy of this host's exercise progress in a
// small cloud service, so the home tab of every host can show them all.
//
//   GET  /api/sync/settings  → the sync.* settings, the password only as passwordSet
//   POST /api/sync/settings  {enabled, endpoint, username, password?, host, openUrl}
//   POST /api/sync/test      → {health, auth}: the service answers, and takes the login
//   GET  /api/sync/fleet     → {enabled, host, hosts, exercises, local, error}
//   GET  /api/sync/blueprint?host=&id= → {host, id, name, topic, path, files, skipped, legacy, partial, canStartFresh}
//   POST /api/sync/restore   {host, id, mode?: 'last' | 'fresh'} → {path}: the copy re-created in the exercise home (also takes workspace)
//   POST /api/sync/forget    {host, id} → {ok}: an archived exercise removed from the cloud
//
// The page never holds the login: this file pushes this host's snapshot
// (PUT /v1/hosts/{host}/snapshot) and reads the fleet (GET /v1/fleet) for it.
// Nothing here may throw into a request or stop the server: a failed push is
// logged once per change of state and tried again on the next timer.
// After each snapshot, the full text copy (blueprint) of every exercise whose
// copy changed is uploaded on its own (PUT /v1/blueprints/{host}/{id}).
// Then the attempts log of every exercise whose log changed goes the same way
// (PUT /v1/attempt-logs/{host}/{id}), so another host can take the work over.
// index.mjs passes in what it owns; this file never imports it.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectBlueprint, freshFiles, isPartial, readRestored, restoreBlueprint } from './exercise-blueprint.mjs';
import { attemptLogOf } from './exercises.mjs';
import { entryIn } from './exercise-entry.mjs';
import { createHostData } from './exercise-host-data.mjs';
import { createStandIns } from './stand-ins.mjs';
import { IS_DEMO, pool } from './exercise-scan.mjs';
import { folderForNew, homeFolder, linkPackages, loadMoves, placeOf, projectFromPath, repoOf, writeRoot } from './exercise-place.mjs';
import { createStandInReturn } from './stand-in-return.mjs';
import { remoteHref } from './exercise-address.mjs';
import { createFleetEvidence } from './fleet-evidence.mjs';

const PUSH_DELAY = 10_000;       // after a change, so a burst of changes sends one snapshot
const SAVE_DELAY = 60_000;       // after the last save of a file inside an exercise
const FIRST_PUSH = 5_000;        // after start
const EVERY = 15 * 60_000;
const LOOK_EVERY = 60_000;       // for exercise folders made or removed straight on disk
const SETTLE = 10 * 60_000;      // how long a new folder is watched for its later files
const FLEET_TTL = 30_000;
const TIMEOUT = 10_000;
const REMOVE_TIMEOUT = 60_000;    // one request deletes every row of the host
const REMOVE_CHECK_DELAY = 1_500;
const UPLOADS = 4;               // copies or attempts logs at a time
const HOST_RE = /^[a-z0-9-]{1,40}$/;
const ID_RE = /^[a-f0-9]{16}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

class HttpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// An error from the service, with its HTTP status (0 when it did not answer).
class ServiceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// os.hostname() as a host name the service accepts: `MacBook-Pro.local` → `macbook-pro`.
export const defaultHost = () => os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'host';

const dayOf = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// A topic or exercise name safe to use as one folder name.
function folderName(v, fallback) {
  const s = String(v ?? '');
  if (NAME_RE.test(s)) return s;
  const clean = s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 81);
  return clean || fallback;
}

// At most `n` of fn at a time over items, in order.
async function limited(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// The login leaves this host only over HTTPS; plain HTTP is allowed to this
// machine itself, for a local test service.
function endpointProblem(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return 'the endpoint is not a URL'; }
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null;
  return 'the endpoint must use https://';
}

function configOf(s) {
  return {
    enabled: s['sync.enabled'] === true,
    endpoint: String(s['sync.endpoint'] ?? '').replace(/\/+$/, ''),
    username: String(s['sync.username'] ?? ''),
    password: String(s['sync.password'] ?? ''),
    host: String(s['sync.host'] ?? '') || defaultHost(),
    openUrl: String(s['sync.openUrl'] ?? '').replace(/\/+$/, ''),
  };
}

// Why sync cannot run with these settings, or null.
function configProblem(c) {
  if (!c.endpoint) return 'sync.endpoint is empty';
  const bad = endpointProblem(c.endpoint);
  if (bad) return bad;
  if (!c.username || !c.password) return 'sync.username and sync.password are needed';
  if (!HOST_RE.test(c.host)) return 'sync.host must be lowercase letters, digits and dashes, at most 40';
  return null;
}

export function createProgressSync(deps) {
  const { root, configHome, exercises, settings, saveSettings, offReason, sendJson, readBody, version, broadcastEvent, onFleet, onPushed } = deps;
  let pushTimer = null;
  let saveTimer = null;
  let pushing = null;
  let again = false;
  let lastPush = null; // { at, ok, error, upserted, markedDeleted }
  let fleetCache = null; // { key, at, value }
  // What the service holds for one endpoint/user/host, id → hash: `copies` are
  // the blueprints, `logs` the attempts logs. The first push of the process
  // asks the service; later ones compare here.
  const nothingUploaded = (key) => ({ key, copies: { asked: false, hashes: new Map() }, logs: { asked: false, hashes: new Map() } });
  let uploaded = nothingUploaded('');
  let epoch = null; // the last removal of this host's data that `uploaded` knows of
  let cleaned = ''; // the ignored rows already looked for in the service
  let blueprintsOff = false; // the service has no blueprint routes; until restart

  // One line in the server log each time the outcome changes, never one per try.
  function noter() {
    let last = '';
    return (state, line) => {
      if (state === last) return;
      last = state;
      console.log(`[progress-sync] ${line}`);
    };
  }
  const note = noter();
  const noteBlueprints = noter();
  const noteLogs = noter();

  // `heard` gets the Date header of any answer, also of a refusal.
  async function call(c, method, route, body, auth = true, timeout = TIMEOUT, heard) {
    const headers = { accept: 'application/json' };
    if (auth) headers.authorization = `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    // The limit rejects by itself: once an answer has begun, garbage collection can cut fetch
    // off from its signal. An abort then never ends a stalled body, and every later push waits.
    const limit = new AbortController();
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const slow = new DOMException('too slow', 'TimeoutError');
        reject(slow);
        limit.abort(slow);
      }, timeout);
      timer.unref();
    });
    let res;
    let data;
    const answer = async () => {
      res = await fetch(`${c.endpoint}${route}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: limit.signal, redirect: 'error',
      });
      heard?.(res.headers.get('date'));
      data = await res.json().catch(() => null);
    };
    try {
      await Promise.race([answer(), late]);
    } catch (e) {
      throw new ServiceError(0, e?.name === 'TimeoutError' ? `no answer in ${timeout / 1000} s` : `cannot reach the service: ${e?.cause?.code ?? e?.message ?? e}`);
    } finally { clearTimeout(timer); }
    if (res.status === 401) throw new ServiceError(401, 'the service refused the username or password');
    if (!res.ok) throw new ServiceError(res.status, `the service answered ${res.status}${data?.error ? `: ${data.error}` : ''}`);
    return data;
  }

  // Every project name the exercise's root file gives, now and before moves.
  function namesOf(place) {
    if (!place?.rooted) return [];
    const { repo, project, projectName, from } = place;
    const folders = [...(repo ? [repo, project] : []), ...from.map(projectFromPath)];
    return [...new Set([...(repo ? [projectName] : []), ...folders.map((f) => path.basename(f))])];
  }

  // This host's exercises in the shape of API v1. Each also carries the
  // `clientPath` the page opens it by and its `entry` file; those are never sent.
  async function snapshotItems() {
    const [{ items, ids, places }, recs] = await Promise.all([exercises.listAll('.', false), exercises.records.all()]);
    const out = await pool(items, 8, async (i) => {
      if (i.missing) return null;
      const real = await fs.realpath(path.resolve(root, i.path)).catch(() => null);
      if (!real) return null;
      const stat = await fs.stat(real).catch(() => null);
      const created = stat ? (stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs) : null;
      const day = i.doneAt ? dayOf(i.doneAt) : null;
      const row = {
        id: ids.get(i.dir),
        path: real,
        topic: i.topic,
        name: i.name,
        summary: i.summary ?? i.task ?? '',
        state: i.state ?? 'new',
        createdAt: created ? new Date(created).toISOString() : null,
        updatedAt: i.lastActivity ?? (created ? new Date(created).toISOString() : null),
        lastOpenedAt: recs.get(real)?.lastOpenedAt ?? null,
        // One date per finished exercise, when it was first finished: the
        // same thing the home tab counts a streak from.
        finishedDates: day ? [day] : [],
        attempts: i.tries ?? 0,
        lesson: i.lesson ?? null,
        restoredFrom: await readRestored(real),
        clientPath: i.path,
        entry: i.exFile ? path.relative(i.path, i.exFile) : null,
        firstTry: i.firstTry === true,
        byHand: i.byHand === true,
        passes: Array.isArray(i.passes) ? i.passes : [],
      };
      // For the search scrubber. Not enumerable, so no copy of the row and no
      // JSON made from it carries these names off this host.
      await standIns.identify(row, real);
      return Object.defineProperty(row, 'projectNames', { value: namesOf(places.get(i.dir)) });
    });
    return out.filter(Boolean);
  }

  // The same rows from the read a page load already started (see `loadOf`), with
  // only the fields a roadmap needs as evidence. Null when there is no such read.
  function loadItems(id) {
    const load = exercises.loadOf(id);
    if (!load) return null;
    load.evidence ??= load.read.then(async ({ own, ids }) => (await pool(own, 8, async (i) => {
      const real = i.missing ? null : await fs.realpath(i.dir).catch(() => null);
      if (!real) return null;
      const stat = i.lastActivity ? null : await fs.stat(real).catch(() => null);
      const created = stat ? new Date(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs).toISOString() : null;
      const day = i.doneAt ? dayOf(i.doneAt) : null;
      return standIns.identify({
        id: ids.get(i.dir), topic: i.topic, name: i.name, state: i.state ?? 'new',
        updatedAt: i.lastActivity ?? created, finishedDates: day ? [day] : [], attempts: i.tries ?? 0, lesson: i.lesson ?? null,
        firstTry: i.firstTry === true, byHand: i.byHand === true, passes: Array.isArray(i.passes) ? i.passes : [], restoredFrom: await readRestored(real),
      }, real);
    })).filter(Boolean));
    return load.evidence;
  }

  // Whether sync is still on for this host name: it can be turned off, by any
  // server process of this user, while a push is under way.
  async function stillOn(c) {
    const now = configOf(await settings());
    return now.enabled && now.host === c.host && now.endpoint === c.endpoint && !hostData.isRemoving();
  }

  const takeBack = (c, removedBefore) => hostData.takeBack(c, removedBefore)
    .catch((e) => note(`back:${e?.message}`, `could not check for a removal of this host's data: ${e?.message ?? e}`));

  async function push() {
    const c = configOf(await settings());
    if (!c.enabled) return;
    const problem = configProblem(c);
    if (problem) {
      note(`config:${problem}`, `not syncing: ${problem}`);
      return;
    }
    await standInReturn.bringAllHome(c);
    let items;
    const removedBefore = await hostData.lastRemoval().catch(() => '');
    try {
      items = (await snapshotItems()).filter((i) => !i.standIn); // work done for another host goes to its own record
      const exercisesOut = items.map(({ clientPath, entry, byHand, ...e }) => (
        // null, not left out: the service merges, so a reset exercise must clear the old answer.
        { ...e, byHand: e.state === 'done' ? byHand : null }));
      const body = { host: c.host, openUrl: c.openUrl, serverVersion: version, sentAt: new Date().toISOString(), exercises: exercisesOut };
      if (!await stillOn(c)) return;
      const reply = await call(c, 'PUT', `/v1/hosts/${encodeURIComponent(c.host)}/snapshot`, body);
      lastPush = { at: body.sentAt, ok: true, error: null, upserted: reply?.upserted ?? null, markedDeleted: reply?.markedDeleted ?? null };
      fleetCache = null;
      note('ok', `pushed ${exercisesOut.length} exercises of ${c.host} to ${new URL(c.endpoint).host}`);
    } catch (e) {
      const error = String(e?.message ?? e);
      lastPush = { at: new Date().toISOString(), ok: false, error, upserted: null, markedDeleted: null };
      note(`fail:${error}`, `push failed: ${error}`);
      await takeBack(c, removedBefore); // it may have arrived without an answer
      return;
    }
    await takeBack(c, removedBefore);
    onPushed?.(c, { epoch: await hostData.epoch(), stillOn: () => stillOn(c) });
    await cleanIgnored(c).catch((e) => note(`clean:${e?.message}`, `could not remove the rows of ignored folders: ${e?.message ?? e}`));
    if (items.length === 0) return;
    await checkUploaded(c);
    await pushBlueprints(c, items).catch((e) => noteBlueprints(`fail:${e?.message}`, `blueprint upload failed: ${e?.message ?? e}`));
    await pushLogs(c, items).catch((e) => noteLogs(`fail:${e?.message}`, `attempts log upload failed: ${e?.message ?? e}`));
  }

  // Rows of ignored folders leave the service once the snapshot has marked them
  // as gone. Looked for again only when the list or the marks changed.
  async function cleanIgnored(c) {
    const key = [c.endpoint, c.host, ...await hostData.cleanupIds()].join('|');
    if (cleaned === key && !lastPush?.markedDeleted) return;
    if (!await stillOn(c)) return;
    cleaned = ''; // a failure is tried again on the next push
    const { removed, waiting } = await hostData.cleanUp(c);
    cleaned = waiting === 0 ? key : '';
    if (removed > 0) {
      console.log(`[progress-sync] removed ${removed} rows of ignored folders`);
      broadcastEvent?.({ t: 'exercises' }); // a page showing this host's row count reads it again
    }
  }

  // Forgets what was uploaded when it went to another service, user or host
  // name, or when this host's data was removed from the service since.
  async function checkUploaded(c) {
    const key = `${c.endpoint}|${c.username}|${c.host}`;
    const seen = await hostData.epoch();
    if (uploaded.key !== key || seen !== epoch) uploaded = nothingUploaded(key);
    epoch = seen;
  }

  // Sends each of `todo` with `put`; → the error of each one that failed.
  async function uploadAll(c, todo, held, put) {
    const failed = [];
    await limited(todo, UPLOADS, async (b) => {
      try {
        if (!await stillOn(c)) return;
        await put(b);
        held.hashes.set(b.id, b.hash);
      } catch (e) {
        failed.push(String(e?.message ?? e));
      }
    });
    return failed;
  }

  function forgetUploaded(id) {
    uploaded.copies.hashes.delete(id);
    uploaded.logs.hashes.delete(id);
  }

  // Uploads the copy of every exercise whose copy the service lacks. A hash
  // is recorded only after its PUT succeeds, so a failure is retried on the
  // next push. Runs after the snapshot: the service needs the exercise first.
  async function pushBlueprints(c, items) {
    if (blueprintsOff) return;
    const held = uploaded.copies;
    const copies = (await limited(items, UPLOADS, async (i) => ({ id: i.id, ...await collectBlueprint(i.path, i.entry) }))).filter((b) => !b.gone);
    if (!held.asked) {
      let reply;
      try {
        reply = await call(c, 'POST', `/v1/hosts/${encodeURIComponent(c.host)}/blueprints/status`, { items: copies.map(({ id, hash }) => ({ id, hash })) });
      } catch (e) {
        if (e?.status === 404) {
          blueprintsOff = true;
          noteBlueprints('off', 'the sync service has no blueprint routes (older version); exercise copies are not uploaded until restart');
          return;
        }
        throw e;
      }
      const need = new Set(Array.isArray(reply?.need) ? reply.need : []);
      for (const b of copies) if (!need.has(b.id)) held.hashes.set(b.id, b.hash);
      held.asked = true;
    }
    const todo = copies.filter((b) => held.hashes.get(b.id) !== b.hash);
    const failed = await uploadAll(c, todo, held, (b) => call(c, 'PUT', `/v1/blueprints/${encodeURIComponent(c.host)}/${b.id}`, { hash: b.hash, files: b.files, skipped: b.skipped }));
    if (lastPush) lastPush = { ...lastPush, blueprints: { uploaded: todo.length - failed.length, failed: failed.length } };
    if (failed.length > 0) noteBlueprints(`fail:${failed[0]}`, `${failed.length} of ${todo.length} exercise copies failed to upload: ${failed[0]}`);
    else if (todo.length > 0) noteBlueprints('ok', `uploaded ${todo.length} exercise copies`);
  }

  // The same for the attempts logs. An exercise never tried sends an empty log,
  // so a host that takes it over can tell that from a log that never arrived.
  async function pushLogs(c, items) {
    const held = uploaded.logs;
    // An older service has no `standIns` in the fleet. Not told from a 404: the
    // log routes also answer that for an exercise the service does not know.
    // Asked again on each push, so a service updated later needs no restart here.
    if (!held.asked && !Array.isArray((await fleet(c))?.standIns)) {
      noteLogs('off', 'the sync service has no attempts log routes (older version); attempts logs are not uploaded until it is updated');
      return;
    }
    const logs = (await limited(items, UPLOADS, async (i) => {
      const log = await attemptLogOf(i.path);
      return log && { id: i.id, ...log };
    })).filter(Boolean);
    if (!held.asked) {
      const reply = await call(c, 'POST', '/v1/attempt-logs/lacks', { host: c.host, hashes: Object.fromEntries(logs.map((l) => [l.id, l.hash])) });
      const lacks = new Set(Array.isArray(reply?.lacks) ? reply.lacks : []);
      for (const l of logs) if (!lacks.has(l.id)) held.hashes.set(l.id, l.hash);
      held.asked = true;
    }
    const todo = logs.filter((l) => held.hashes.get(l.id) !== l.hash);
    const failed = await uploadAll(c, todo, held, (l) => call(c, 'PUT', `/v1/attempt-logs/${encodeURIComponent(c.host)}/${l.id}`, { hash: l.hash, rows: l.rows }));
    if (lastPush) lastPush = { ...lastPush, attemptLogs: { uploaded: todo.length - failed.length, failed: failed.length } };
    if (failed.length > 0) noteLogs(`fail:${failed[0]}`, `${failed.length} of ${todo.length} attempts logs failed to upload: ${failed[0]}`);
    else if (todo.length > 0) noteLogs('ok', `uploaded ${todo.length} attempts logs`);
  }

  // Pushes never overlap; a change during a push sends one more after it.
  function pushNow() {
    if (pushing) { again = true; return pushing; }
    pushing = push().catch(() => {}).finally(() => {
      pushing = null;
      void standIns.sync(); // not waited for: a slow service must not hold the next push
      if (again) { again = false; void pushNow(); }
    });
    return pushing;
  }

  function changed() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => void pushNow(), PUSH_DELAY);
    pushTimer.unref?.();
  }

  // A file inside an exercise was saved. The learner may still be typing, so it
  // waits for a pause; without this a save waits for the 15 minute timer.
  function saved() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void pushNow(), SAVE_DELAY);
    saveTimer.unref?.();
  }

  // An agent writes an exercise straight to disk, so no request tells of it.
  // Only a folder that appeared or went away sends anything, or a new one still being written.
  let foldersSeen = null;
  const settling = new Map(); // new folder → { until, stamp }
  async function stampOf(dir) {
    const stats = await Promise.all([dir, path.join(dir, '.grade')].map(async (at) => {
      const names = await fs.readdir(at).catch(() => []);
      return Promise.all(names.sort().map(async (n) => [n, (await fs.stat(path.join(at, n)).catch(() => null))?.mtimeMs]));
    }));
    return JSON.stringify(stats);
  }
  async function look() {
    if (!configOf(await settings()).enabled) { foldersSeen = null; return; }
    const now = await exercises.folderList();
    if (now === null) return;
    if (foldersSeen !== null && now !== foldersSeen) {
      const before = new Set(foldersSeen.split('\n'));
      for (const dir of now.split('\n')) if (dir && !before.has(dir)) settling.set(dir, { until: Date.now() + SETTLE, stamp: null });
      changed();
    }
    foldersSeen = now;
    for (const [dir, seen] of settling) {
      const stamp = await stampOf(dir);
      if (seen.stamp !== null && stamp !== seen.stamp) changed();
      seen.stamp = stamp;
      if (Date.now() > seen.until) settling.delete(dir);
    }
  }

  function start() {
    // The first look comes before the first push, so nothing falls between them.
    setTimeout(() => void look().catch(() => {}).then(pushNow), FIRST_PUSH).unref();
    setInterval(() => void look().catch(() => {}), LOOK_EVERY).unref();
    setInterval(() => void pushNow(), EVERY).unref();
  }

  async function fleet(c, fresh = false) {
    const key = `${c.endpoint}|${c.username}|${c.password}`;
    if (!fresh && fleetCache?.key === key && Date.now() - fleetCache.at < FLEET_TTL) return fleetCache.value;
    const value = await call(c, 'GET', '/v1/fleet');
    // Null when the answer stopped half way: not a list without hosts, which would replace a good copy.
    if (!Array.isArray(value?.hosts)) throw new ServiceError(0, 'the service sent an incomplete answer');
    fleetCache = { key, at: Date.now(), value };
    onFleet?.(c, value);
    return value;
  }

  async function apiFleet() {
    const c = configOf(await settings());
    if (!c.enabled) return { enabled: false };
    const problem = configProblem(c);
    const local = await snapshotItems().catch(() => []);
    const leaving = await hostData.cleanupIds().catch(() => new Set());
    const base = { enabled: true, host: c.host, local, lastPush, hosts: [], exercises: [] };
    if (problem) return standIns.overlay({ ...base, error: problem });
    try {
      const f = await fleet(c);
      // This host's own rows come back from the cloud too; the local ones are
      // fresher. Its deleted ones (localDeleted) exist only in the cloud, and
      // the Archived list needs them.
      const hosts = (Array.isArray(f?.hosts) ? f.hosts : []).filter((h) => h?.host !== c.host);
      const rows = (Array.isArray(f?.exercises) ? f.exercises : []).filter((e) => e?.host && (e.host !== c.host || (e.localDeleted === true && !leaving.has(e.id))))
        .map(({ byHand, ...e }) => (typeof byHand === 'boolean' ? { ...e, byHand } : e)); // unknown stays missing, never false
      return standIns.overlay({ ...base, hosts, exercises: rows, error: null }, f?.standIns ?? []);
    } catch (e) {
      return standIns.overlay({ ...base, error: String(e?.message ?? e) });
    }
  }

  // For the learner search: how to load the other hosts' exercises; null with sync off.
  async function fleetSource() {
    const c = configOf(await settings());
    if (!c.enabled || configProblem(c)) return null;
    return {
      host: c.host,
      key: `exercises|${c.host}|${c.endpoint}|${c.username}|${c.password}`,
      load: async () => {
        const f = await fleet(c);
        const addresses = new Map((Array.isArray(f?.hosts) ? f.hosts : []).map((h) => [h?.host, h?.openUrl]));
        const hosts = (Array.isArray(f?.hosts) ? f.hosts : []).filter((h) => h?.host).map(({ host, lastSeenAt }) => ({ host, lastSeenAt: lastSeenAt ?? null }));
        const rows = (Array.isArray(f?.exercises) ? f.exercises : [])
          .filter((e) => e?.host && e.host !== c.host && e.localDeleted !== true)
          .map(({ id, host, path: at, project, topic, name, summary, lesson, state }) => ({ id, host, topic, name, summary, lesson, state, url: addresses.get(host) ? remoteHref({ path: at, project }, addresses.get(host)) : null }));
        return { hosts, rows };
      },
    };
  }

  // For the learner judgements: the other hosts' exercises with their grader passes.
  const fleetEvidence = createFleetEvidence({
    configHome, fleet, leaving: () => hostData.cleanupIds(),
    config: async () => { const c = configOf(await settings()); return c.enabled && !configProblem(c) ? c : null; },
  });

  async function apiSettingsGet() {
    const c = configOf(await settings());
    const { password, ...rest } = c;
    return { ...rest, passwordSet: !!password, defaultHost: defaultHost(), lastPush };
  }

  async function apiSettingsSave(body) {
    const str = (k) => (body[k] === undefined ? undefined : String(body[k] ?? '').trim());
    const next = {
      'sync.enabled': body.enabled === true,
      'sync.endpoint': str('endpoint')?.replace(/\/+$/, ''),
      'sync.username': str('username'),
      'sync.host': str('host'),
      'sync.openUrl': str('openUrl')?.replace(/\/+$/, ''),
    };
    // An empty password field keeps the saved one; the page never has it.
    if (typeof body.password === 'string' && body.password) next['sync.password'] = body.password;
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    if (next['sync.endpoint']) {
      const bad = endpointProblem(next['sync.endpoint']);
      if (bad) throw new HttpError(400, bad);
    }
    if (next['sync.host'] && !HOST_RE.test(next['sync.host'])) throw new HttpError(400, 'host name: lowercase letters, digits and dashes, at most 40');
    if (next['sync.openUrl']) {
      let u = null;
      try { u = new URL(next['sync.openUrl']); } catch { /* reported below */ }
      if (!u || !/^https?:$/.test(u.protocol)) throw new HttpError(400, 'open URL must be an http:// or https:// address');
      if (u.search || u.hash) throw new HttpError(400, 'open URL must be the bare address, with no ?token= or other query');
    }
    if (next['sync.enabled']) {
      if (hostData.isRemoving()) throw new HttpError(409, 'this host\'s data is being removed from the cloud; turn sync on when that has finished');
      await hostData.dropRemoval();
    }
    await saveSettings(next);
    fleetCache = null;
    if (next['sync.enabled']) changed();
    return apiSettingsGet();
  }

  async function apiTest() {
    const c = configOf(await settings());
    const problem = configProblem(c);
    if (problem) return { ok: false, health: null, auth: null, error: problem };
    const out = { ok: false, health: null, auth: null, error: null };
    try {
      const h = await call(c, 'GET', '/v1/health', undefined, false);
      out.health = `ok${h?.version ? `, version ${h.version}` : ''}`;
      const f = await call(c, 'GET', '/v1/fleet');
      onFleet?.(c, f);
      out.auth = `ok, ${f?.hosts?.length ?? 0} hosts and ${f?.exercises?.length ?? 0} exercises stored`;
      out.ok = true;
    } catch (e) {
      out.error = String(e?.message ?? e);
    }
    return out;
  }

  // The settings a route that talks to the service needs, or a 409 why not.
  async function ready() {
    const c = configOf(await settings());
    if (!c.enabled) throw new HttpError(409, 'sync is off');
    const problem = configProblem(c);
    if (problem) throw new HttpError(409, problem);
    return c;
  }

  // {host, id} of one cloud exercise, checked.
  function target(get) {
    const host = String(get('host') ?? '');
    const id = String(get('id') ?? '');
    if (!HOST_RE.test(host)) throw new HttpError(400, 'host must be lowercase letters, digits and dashes, at most 40');
    if (!ID_RE.test(id)) throw new HttpError(400, 'id must be 16 hex characters');
    return { host, id };
  }

  // A service failure as this server's reply: its 400, 404 and 409 pass
  // through; anything else is a bad gateway.
  function relay(e) {
    if (e instanceof ServiceError) return new HttpError([400, 404, 409].includes(e.status) ? e.status : 502, e.message);
    return e;
  }

  // One archived exercise with its full copy. An exercise synced before
  // blueprints existed has only {readme, task}; it becomes those two files.
  async function blueprintOf(c, host, id, timeout = TIMEOUT) {
    let ex;
    try {
      ex = await call(c, 'GET', `/v1/exercises/${encodeURIComponent(host)}/${id}`, undefined, true, timeout);
    } catch (e) {
      throw relay(e);
    }
    if (!ex) throw new HttpError(502, 'the sync service stopped before the end of its answer; try again'); // never shown as an empty exercise
    const good = (f) => f && typeof f.path === 'string' && typeof f.text === 'string';
    let files = Array.isArray(ex?.files) ? ex.files.filter(good).map((f) => ({ path: f.path, text: f.text })) : null;
    const skipped = Array.isArray(ex?.skipped) ? ex.skipped.filter((s) => typeof s?.path === 'string').map((s) => ({ path: s.path, reason: String(s.reason ?? '') })) : [];
    let legacy = ex?.legacy === true;
    if (!files) {
      legacy = true;
      files = [];
      if (typeof ex?.blueprint?.readme === 'string' && ex.blueprint.readme) files.push({ path: 'README.md', text: ex.blueprint.readme });
      if (typeof ex?.blueprint?.task === 'string' && ex.blueprint.task) files.push({ path: '.grade/task.md', text: ex.blueprint.task });
    }
    return {
      host, id,
      name: String(ex?.name ?? id), topic: String(ex?.topic ?? ''), path: String(ex?.path ?? ''),
      files, entry: await entryIn(files), skipped, legacy, partial: isPartial(skipped, legacy),
      // An older service does not say when the copy was saved; the last activity is the nearest it has.
      savedAt: ex?.blueprintSavedAt ?? ex?.updatedAt ?? null, hash: ex?.blueprintHash ?? null,
    };
  }

  async function apiBlueprint(params) {
    const { host, id } = target((k) => params.get(k));
    const bp = await blueprintOf(await ready(), host, id);
    let canStartFresh = false;
    try { canStartFresh = freshFiles(bp.files, bp.skipped) !== null; } catch { /* unsafe starting files: still readable */ }
    return { ...bp, canStartFresh };
  }

  // Re-creates an archived exercise in the exercise home, at
  // <project>/<today>/teaching-exercises/<topic>/<name>/, never at its old path:
  // that project may be gone or on another host. It gets a new id there;
  // `.grade/restored.json` links it back to the archived row. `mode` is 'last'
  // (the default, the folder as the learner left it) or 'fresh' (its starting
  // files put back in place).
  async function apiRestore(body) {
    const { host, id } = target((k) => body[k]);
    const mode = body.mode ?? 'last';
    if (mode !== 'last' && mode !== 'fresh') throw new HttpError(400, "mode must be 'fresh' or 'last'");
    const bp = await blueprintOf(await ready(), host, id);
    if (bp.files.length === 0) throw new HttpError(404, 'nothing was saved for this exercise');
    // Its project is the open workspace (`workspace`, else the served folder)
    // when that is a git repo, and none otherwise.
    if (body.workspace !== undefined && typeof body.workspace !== 'string') throw new HttpError(400, 'workspace must be a path');
    const conf = await settings();
    // A wrong one is refused: the served folder would record the wrong project.
    const project = await fs.realpath(path.resolve(root, body.workspace || '.')).catch(() => null);
    if (!project || !(await fs.stat(project)).isDirectory()) throw new HttpError(400, `workspace is not a folder on this host: ${body.workspace || root}`);
    const repo = await repoOf(project);
    const inRepo = !!(await fs.lstat(path.join(repo.root, '.git')).catch(() => null));
    let folder;
    try { folder = await folderForNew({ project: IS_DEMO ? root : inRepo ? project : null, settings: conf }); } catch (e) { throw new HttpError(400, e.message); }
    const within = homeFolder(conf) ?? root;
    const abs = path.join(folder, folderName(bp.topic, 'restored'), folderName(bp.name, id));
    const rootReal = await fs.realpath(root);
    const rel = [root, rootReal].filter((r) => abs.startsWith(r + path.sep)).map((r) => path.relative(r, abs))[0] ?? abs;
    if (await fs.lstat(abs).catch(() => null)) throw new HttpError(409, `${rel} already exists; delete or rename it first`);
    try {
      if (mode === 'fresh') {
        const files = freshFiles(bp.files, bp.skipped);
        if (!files) throw new HttpError(400, 'this copy has no complete set of starting files; restore it as you left it');
        bp.files = files;
      }
      await fs.mkdir(within, { recursive: true });
      await restoreBlueprint(abs, bp, { host, id, path: bp.path }, within);
      if (!IS_DEMO) {
        await writeRoot(abs, inRepo ? repo : { root: '', within: '' });
        await linkPackages(await placeOf(abs, conf, await loadMoves(configHome())), conf)
          .catch((e) => console.error(`exercises: could not link the packages for ${abs}: ${e.message}`));
      }
    } catch (e) {
      if (e?.code === 'EEXIST') throw new HttpError(409, `${rel} already exists; delete or rename it first`);
      if (e?.code === 'EUNSAFE') throw new HttpError(400, e.message);
      throw e;
    }
    exercises.scanner?.clear?.();
    fleetCache = null;
    changed();
    broadcastEvent?.({ t: 'exercises' });
    return { path: rel.split(path.sep).join('/') };
  }

  async function apiForget(body) {
    const { host, id } = target((k) => body[k]);
    const c = await ready();
    try {
      await call(c, 'DELETE', `/v1/exercises/${encodeURIComponent(host)}/${id}`);
    } catch (e) {
      throw relay(e);
    }
    fleetCache = null;
    if (host === c.host) forgetUploaded(id);
    return { ok: true };
  }

  async function jsonBody(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'content-type must be application/json');
    let body = null;
    try { body = JSON.parse(String(await readBody(req))); } catch { throw new HttpError(400, 'invalid JSON body'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'expected an object');
    return body;
  }

  // What exercise-host-data.mjs may do with the service.
  const hostData = createHostData({
    root, configHome, settings, saveSettings, exercises, offReason, sendJson, jsonBody, HttpError, broadcastEvent,
    sync: {
      config: configOf, problem: configProblem, fleet, changed,
      async forgetRow(c, id) {
        try {
          await call(c, 'DELETE', `/v1/exercises/${encodeURIComponent(c.host)}/${id}`);
        } catch (e) {
          if (e?.status === 409) return false; // live again: an older server uploaded it
          if (e?.status !== 404) throw e;
        }
        fleetCache = null;
        forgetUploaded(id);
        return true;
      },
      // Returns once no push of this process is running or waiting.
      async stop() {
        clearTimeout(pushTimer);
        clearTimeout(saveTimer);
        again = false;
        while (pushing) { await pushing; again = false; }
      },
      // The second request finds what a push of another process, already under
      // way when sync went off, wrote meanwhile; it must find nothing.
      async deleteHost(c) {
        const total = { exercises: 0, copies: 0, links: 0 };
        for (let i = 0; i < 4; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, REMOVE_CHECK_DELAY));
          const d = await call(c, 'DELETE', `/v1/hosts/${encodeURIComponent(c.host)}`, undefined, true, REMOVE_TIMEOUT);
          total.exercises += d?.deletedExercises ?? 0;
          total.copies += d?.deletedBlueprints ?? 0;
          total.links += d?.deletedLinks ?? 0;
          fleetCache = null;
          if (i > 0 && !d?.deletedExercises && !d?.deletedBlueprints) return total;
        }
        throw new ServiceError(0, `rows of ${c.host} keep coming back: another server still syncs under this name`);
      },
    },
  });

  const standIns = createStandIns({
    root, configHome, exercises, settings, call, fleet, ready, target, relay, HttpError, dayOf, changed, broadcastEvent, copyOf: blueprintOf,
    unsavedIn: (dir) => standInReturn.unsavedIn(dir),
    config: () => service.config(),
  });

  const standInReturn = createStandInReturn({
    root, configHome, exercises, snapshotItems, call, fleet, config: () => service.config(), stillOn, changed, broadcast: broadcastEvent,
    fail: (code, message) => { throw new HttpError(code, message); },
  });

  const routes = {
    ...standIns.routes,
    ...standInReturn.routes,
    'GET /api/sync/settings': apiSettingsGet,
    'POST /api/sync/settings': apiSettingsSave,
    'POST /api/sync/test': apiTest,
    'GET /api/sync/fleet': apiFleet,
    'GET /api/sync/blueprint': apiBlueprint,
    'POST /api/sync/restore': apiRestore,
    'POST /api/sync/forget': apiForget,
  };

  // → true when the request was one of the routes above. Every route needs
  // exercises.enabled: sync lives on the exercises home tab.
  async function route(req, res, url) {
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return hostData.route(req, res, url);
    try {
      const conf = await settings();
      if (!conf['exercises.enabled']) throw new HttpError(403, offReason(conf, 'exercises.enabled'));
      sendJson(res, 200, await handler(req.method === 'GET' ? url.searchParams : await jsonBody(req)));
    } catch (e) {
      sendJson(res, e instanceof HttpError ? e.code : 500, { error: String(e?.message ?? e) });
    }
    return true;
  }

  // For `exercises show`: a stored copy, asked for within `timeout` ms.
  const storedCopy = async (host, id, timeout) => blueprintOf(configOf(await settings()), host, id, timeout);

  // The service as learner-sync.mjs uses it, so the login and its checks live here only.
  const service = { call, async config() { const c = configOf(await settings()); return { ...c, problem: c.enabled ? configProblem(c) : null }; } };

  return { route, changed, saved, start, pushNow, snapshotItems, fleetSource, fleetEvidence, loadItems, service, standIns, storedCopy };
}
