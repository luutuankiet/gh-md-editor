// Doing an exercise on another computer while its own host is down.
// Two records: the attempt log of each exercise, and the stand-in, the temporary copy on the
// other computer. Only the substitute (`by`) uploads to a stand-in and only the original
// (`origin.host`) acknowledges it. All hosts share one login, so the service checks the host a
// request names; it cannot prove it. Routes and shapes: README.md, "Stand-ins".
//
// Firestore: users/{user}/attemptLogs/{host}~{id} = { host, id, hash, savedAt, data }
//            users/{user}/standIns/{sid} = { light fields, baseData, data }
// data and baseData are gzipped JSON, so the texts cost no index entries.
// Every query filters on one field only, which Firestore indexes by itself.
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const STATES = new Set(['new', 'attempted', 'done']);
const MAX_BODY = 2 * 1024 * 1024;
const MAX_LOG = 256 * 1024; // gzipped
const MAX_STORED = 1_000_000; // a Firestore document holds 1 MiB
const MAX_PATHS = 200;
const MAX_IDS = 2000;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const LIGHT = ['sid', 'origin', 'by', 'version', 'filesHash', 'state', 'finished', 'updatedAt', 'ack'];

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const pack = (value) => promisify(gzip)(JSON.stringify(value));
const unpack = async (data) => JSON.parse(String(await promisify(gunzip)(data)));
const pick = (snap, fields) => Object.fromEntries(fields.map((f) => [f, snap.get(f) ?? null]));

// True until the newest upload is acknowledged with no conflict left open. Version 1 is the
// registration and holds no work, so it needs no acknowledgement.
function isWaiting(snap) {
  const version = snap.get('version');
  const ack = snap.get('ack');
  return version > 1 && !(ack?.version === version && ack.conflicts.length === 0);
}

// Finished and acknowledged, both 30 days ago or more.
function isExpired(snap, now) {
  const ack = snap.get('ack');
  if (snap.get('finished') !== true || !ack || isWaiting(snap)) return false;
  return now - Math.max(Date.parse(snap.get('closedAt')), Date.parse(ack.at)) >= KEEP_MS;
}

// `changed(user)` drops the cached fleet reply. `cleanBlueprint`, `checkPath`, `pathHost` and
// `pathId` are the rules the exercise copies follow.
export function standInRoutes({ db, HttpError, readJson, send, userRef, charge, changed, cleanBlueprint, checkPath, pathHost, pathId }) {
  const logs = (user) => userRef(user).collection('attemptLogs');
  const standIns = (user) => userRef(user).collection('standIns');
  const bad = (message) => new HttpError(400, message);

  const checkBody = (body) => { if (!isObject(body)) throw bad('body must be an object'); };
  const checkHost = (value, name) => {
    if (typeof value !== 'string') throw bad(`${name} must be a host name`);
    return pathHost(value);
  };
  function checkHash(value, name) {
    if (typeof value !== 'string' || !value || value.length > 64) throw bad(`${name} must be a string of 1 to 64 chars`);
    return value;
  }
  function checkSid(value, name = 'sid') {
    if (typeof value !== 'string' || !SID_RE.test(value)) throw bad(`${name} must match [A-Za-z0-9_-]{8,64}`);
    return value;
  }
  function checkVersion(value) {
    if (!Number.isInteger(value) || value < 1) throw bad('version must be the integer version you read');
    return value;
  }
  function checkFits(size, max, what) {
    if (size > max) throw new HttpError(413, `${what} is ${size} bytes compressed, over the ${max} byte cap`);
  }

  // What the original's row shows while the work is elsewhere.
  function cleanState(raw) {
    if (!isObject(raw) || !STATES.has(raw.state)) throw bad('state must be { state, tries, finishedAt, lastActivity }, its state new, attempted or done');
    const tries = raw.tries ?? 0;
    if (!Number.isInteger(tries) || tries < 0) throw bad('state.tries must be a non-negative integer');
    const [finishedAt, lastActivity] = ['finishedAt', 'lastActivity'].map((name) => {
      const value = raw[name] ?? null;
      if (value !== null && (typeof value !== 'string' || value.length > 40)) throw bad(`state.${name} must be a date string or null`);
      return value;
    });
    return { state: raw.state, tries, finishedAt, lastActivity };
  }

  // Chat ids mean nothing on another computer, so they are never stored.
  function cleanRows(rows, name) {
    if (!Array.isArray(rows)) throw bad(`${name} must be an array`);
    return rows.map((row, i) => {
      if (!isObject(row)) throw bad(`${name}[${i}] must be an object`);
      if (typeof row.eid !== 'string' || !row.eid || row.eid.length > 100) throw bad(`${name}[${i}].eid must be a string of 1 to 100 chars`);
      const { session_id, ...kept } = row;
      return kept;
    });
  }

  // ---------- attempt logs ----------

  async function putLog(user, host, id, body) {
    checkBody(body);
    const hash = checkHash(body.hash, 'hash');
    const data = await pack(cleanRows(body.rows, 'rows'));
    checkFits(data.length, MAX_LOG, 'the attempt log');
    // As for the copies: the snapshot goes first, so a log never exists without its exercise.
    const exercise = await userRef(user).collection('exercises').doc(`${host}~${id}`).get();
    if (!exercise.exists) throw new HttpError(404, 'exercise not found; push the snapshot first');
    await logs(user).doc(`${host}~${id}`).set({ host, id, hash, savedAt: new Date().toISOString(), data });
    await charge(user, 1);
    return { ok: true, hash };
  }

  async function lacks(user, body) {
    checkBody(body);
    const host = checkHost(body.host, 'host');
    if (!isObject(body.hashes) || Object.keys(body.hashes).length > MAX_IDS) throw bad(`hashes must be an object of at most ${MAX_IDS} ids`);
    const wanted = Object.entries(body.hashes).map(([id, hash]) => [pathId(id), checkHash(hash, `hashes.${id}`)]);
    const stored = await logs(user).where('host', '==', host).select('id', 'hash').get();
    const hashes = new Map(stored.docs.map((d) => [d.get('id'), d.get('hash')]));
    return { lacks: wanted.filter(([id, hash]) => hashes.get(id) !== hash).map(([id]) => id) };
  }

  async function getLog(user, host, id) {
    const snap = await logs(user).doc(`${host}~${id}`).get();
    if (!snap.exists) throw new HttpError(404, 'attempt log not found');
    return { hash: snap.get('hash'), rows: await unpack(snap.get('data')) };
  }

  // ---------- stand-ins ----------

  // Runs `change(snap)` on the stored stand-in in a transaction. It returns { write?, reply }.
  async function update(user, sid, change) {
    const ref = standIns(user).doc(sid);
    const out = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const result = change(snap);
      if (result.write) tx.set(ref, result.write, { merge: true });
      if (result.remove) tx.delete(ref);
      return result;
    });
    if (out.write || out.remove) {
      await charge(user, 1);
      changed(user);
    }
    return out.reply;
  }
  const mustExist = (snap) => { if (!snap.exists) throw new HttpError(404, 'stand-in not found'); };

  async function register(user, body) {
    checkBody(body);
    const sid = checkSid(body.sid);
    if (!isObject(body.origin)) throw bad('origin must be { host, id }');
    const origin = { host: checkHost(body.origin.host, 'origin.host'), id: pathId(String(body.origin.id)) };
    const by = checkHost(body.by, 'by');
    if (by === origin.host) throw bad('by must be another host than origin.host');
    const baseHash = checkHash(body.baseHash, 'baseHash');
    const parent = body.parent == null ? null : checkSid(body.parent, 'parent');
    if (!isObject(body.base) || Object.keys(body.base).length > MAX_PATHS) throw bad(`base must be an object of at most ${MAX_PATHS} paths`);
    for (const [path, hash] of Object.entries(body.base)) checkHash(hash, `base["${checkPath(path, 'a path of base')}"]`);
    const baseData = await pack(body.base);

    return update(user, sid, (snap) => {
      if (snap.exists) {
        const same = snap.get('origin.host') === origin.host && snap.get('origin.id') === origin.id
          && snap.get('by') === by && snap.get('baseHash') === baseHash;
        if (!same) throw new HttpError(409, 'this sid already names another stand-in');
        return { reply: { sid, version: snap.get('version') } }; // the same request sent twice
      }
      const now = new Date().toISOString();
      const write = {
        sid, origin, by, hosts: [origin.host, by], baseHash, parent, version: 1,
        filesHash: null, state: null, finished: false, closedAt: null, ack: null,
        createdAt: now, updatedAt: now, baseData, data: null,
      };
      return { write, reply: { sid, version: 1 } };
    });
  }

  async function upload(user, sid, body) {
    checkBody(body);
    const by = checkHost(body.by, 'by');
    const version = checkVersion(body.version);
    const { files, hash: filesHash } = cleanBlueprint({ hash: body.filesHash, files: body.files });
    const attempts = cleanRows(body.attempts, 'attempts');
    const state = cleanState(body.state);
    if (typeof body.finished !== 'boolean') throw bad('finished must be true or false');
    const { finished } = body;
    checkFits((await pack(attempts)).length, MAX_LOG, 'the attempt log');
    const data = await pack({ files, attempts });

    return update(user, sid, (snap) => {
      mustExist(snap);
      if (snap.get('by') !== by) throw new HttpError(403, 'only the computer that started this stand-in may upload to it');
      const current = snap.get('version');
      if (current !== version) throw new HttpError(409, `stale version: you sent ${version}, stored is ${current}`, {}, { version: current });
      checkFits(data.length + snap.get('baseData').length, MAX_STORED, 'the stand-in');
      const now = new Date().toISOString();
      const closedAt = finished ? snap.get('closedAt') ?? now : null;
      const write = { version: current + 1, filesHash, state, finished, closedAt, updatedAt: now, data };
      return { write, reply: { version: current + 1 } };
    });
  }

  async function read(user, sid) {
    const snap = await standIns(user).doc(sid).get();
    mustExist(snap);
    const work = snap.get('data') ? await unpack(snap.get('data')) : { files: null, attempts: [] };
    return { ...pick(snap, [...LIGHT, 'baseHash', 'parent', 'createdAt']), base: await unpack(snap.get('baseData')), ...work };
  }

  async function acknowledge(user, sid, body) {
    checkBody(body);
    const host = checkHost(body.host, 'host');
    const version = checkVersion(body.version);
    const mergedHash = checkHash(body.mergedHash, 'mergedHash');
    if (!Array.isArray(body.conflicts) || body.conflicts.length > MAX_PATHS) throw bad(`conflicts must be an array of at most ${MAX_PATHS} paths`);
    const conflicts = body.conflicts.map((path, i) => checkPath(path, `conflicts[${i}]`));
    const note = body.note ?? null;
    if (note !== null && (typeof note !== 'string' || note.length > 2000)) throw bad('note must be a string up to 2000 chars');

    return update(user, sid, (snap) => {
      mustExist(snap);
      if (snap.get('origin.host') !== host) throw new HttpError(403, 'only the host that owns the exercise may acknowledge this stand-in');
      const current = snap.get('version');
      if (version > current) throw new HttpError(409, `version ${version} was never uploaded, stored is ${current}`, {}, { version: current });
      const last = snap.get('ack')?.version ?? 0;
      if (version < last) throw new HttpError(409, `version ${last} is already acknowledged`, {}, { version: current });
      // The substitute puts its folder away on this hash, so it must be the hash of that upload.
      if (version === current && mergedHash !== snap.get('filesHash')) throw bad('mergedHash must be the filesHash of the upload you merged');
      return { write: { ack: { version, mergedHash, conflicts, note, at: new Date().toISOString() } }, reply: { ok: true } };
    });
  }

  async function remove(user, sid, by) {
    checkHost(by, 'by');
    return update(user, sid, (snap) => {
      mustExist(snap);
      if (snap.get('by') !== by) throw new HttpError(403, 'only the computer that started this stand-in may remove it');
      return { remove: true, reply: { ok: true } };
    });
  }

  // There is no timer: a record past its 30 days goes when a list or the fleet is read. The
  // precondition keeps one that changed since it was read. A failure never fails the read.
  async function removeExpired(user, expired) {
    const results = await Promise.allSettled(expired.map((d) => d.ref.delete({ lastUpdateTime: d.updateTime })));
    for (const r of results) if (r.status === 'rejected') console.error('stand-in removal failed:', r.reason);
    await charge(user, results.filter((r) => r.status === 'fulfilled').length);
  }

  // Light rows of every stand-in, or of those `host` owns or works on.
  async function list(user, host) {
    const all = standIns(user);
    const found = await (host ? all.where('hosts', 'array-contains', host) : all).select(...LIGHT, 'closedAt').get();
    const now = Date.now();
    const expired = found.docs.filter((d) => isExpired(d, now));
    if (expired.length) await removeExpired(user, expired);
    return found.docs.filter((d) => !expired.includes(d)).map((d) => pick(d, LIGHT));
  }

  // Throws while work done elsewhere on this host's exercise (or on any of them) has not come home.
  async function refuseWhileWaiting(user, host, id) {
    const own = await standIns(user).where('origin.host', '==', host).select('origin', 'version', 'ack').get();
    const waiting = own.docs.filter((d) => (id === undefined || d.get('origin.id') === id) && isWaiting(d));
    if (waiting.length === 0) return;
    throw new HttpError(409, 'stand-in-active: work done on another computer has not come back yet', {}, { code: 'stand-in-active' });
  }

  // -> true when it answered the request.
  async function handle(req, res, parts, url, user) {
    const [, area, a, b] = parts;
    const { method } = req;
    const reply = (body) => (send(res, 200, body), true);
    const body = () => readJson(req, MAX_BODY);

    if (area === 'attempt-logs') {
      if (method === 'POST' && parts.length === 3 && a === 'lacks') return reply(await lacks(user, await body()));
      if (parts.length !== 4) return false;
      if (method === 'PUT') return reply(await putLog(user, pathHost(a), pathId(b), await body()));
      if (method === 'GET') return reply(await getLog(user, pathHost(a), pathId(b)));
      return false;
    }
    if (area !== 'stand-ins') return false;
    if (parts.length === 2 && method === 'POST') return reply(await register(user, await body()));
    if (parts.length === 2 && method === 'GET') {
      const host = url.searchParams.get('host');
      return reply({ standIns: await list(user, host === null ? undefined : pathHost(host)) });
    }
    if (parts.length === 4 && b === 'ack' && method === 'POST') return reply(await acknowledge(user, checkSid(a), await body()));
    if (parts.length !== 3) return false;
    if (method === 'PUT') return reply(await upload(user, checkSid(a), await body()));
    if (method === 'GET') return reply(await read(user, checkSid(a)));
    if (method === 'DELETE') return reply(await remove(user, checkSid(a), (await body())?.by));
    return false;
  }

  return { handle, list, refuseWhileWaiting, logs };
}
