// The learner's own documents: Map pins and corrections, guesses, focus sessions.
// Storage only. The client merges entry by entry and sends the whole document back
// with the version it read; a newer stored version is a 409 and the client merges again.
//
//   GET /v1/learner          -> { docs: [{ name, version, updatedAt }] }
//   GET /v1/learner/{name}   -> { name, version, updatedAt, entries }; version 0 when never saved
//   PUT /v1/learner/{name}   { version, entries } -> { ok, name, version, updatedAt }
//
// entries: { <key>: { t: <ms>, v: <any JSON> } | { t, gone: true } }
// Firestore: users/{user}/learner/{name} = { name, version, updatedAt, data }, data = gzipped
// JSON, because a map of thousands of entries would hit the index limit of a document.
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

const NAME_RE = /^[a-z0-9-]{1,40}$/;
const MAX_LEARNER_BODY = 8 * 1024 * 1024;
const MAX_STORED = 1_000_000; // a Firestore document holds 1 MiB
const MAX_KEY = 2000;

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const isEntry = (e) => isObject(e) && Number.isFinite(e.t) && e.t >= 0 && (e.gone === true ? e.v === undefined : e.v !== undefined);

export function learnerRoutes({ db, HttpError, readJson, send, userRef, charge }) {
  const learnerCol = (user) => userRef(user).collection('learner');

  async function list(user) {
    const snap = await learnerCol(user).select('name', 'version', 'updatedAt').get();
    return { docs: snap.docs.map((d) => d.data()) };
  }

  async function read(user, name) {
    const snap = await learnerCol(user).doc(name).get();
    if (!snap.exists) return { name, version: 0, updatedAt: null, entries: {} };
    const { version, updatedAt, data } = snap.data();
    return { name, version, updatedAt, entries: JSON.parse(String(await promisify(gunzip)(data))) };
  }

  async function write(user, name, body) {
    if (!isObject(body) || !Number.isInteger(body.version) || body.version < 0) throw new HttpError(400, 'version must be the integer version you read (0 to create)');
    if (!isObject(body.entries)) throw new HttpError(400, 'entries must be an object');
    for (const [key, entry] of Object.entries(body.entries)) {
      if (!key || key.length > MAX_KEY || !isEntry(entry)) throw new HttpError(400, 'each entry needs a key and {t, v} or {t, gone: true}');
    }
    const data = await promisify(gzip)(JSON.stringify(body.entries));
    if (data.length > MAX_STORED) throw new HttpError(413, `${name} is ${data.length} bytes compressed, over the ${MAX_STORED} byte cap`);
    const ref = learnerCol(user).doc(name);
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? snap.get('version') : 0;
      if (current !== body.version) return { conflict: current };
      const stored = { name, version: current + 1, updatedAt: new Date().toISOString(), data };
      tx.set(ref, stored);
      return { version: stored.version, updatedAt: stored.updatedAt };
    });
    if (result.conflict !== undefined) return { status: 409, body: { error: `stale version: you sent ${body.version}, stored is ${result.conflict}`, version: result.conflict } };
    await charge(user, 1);
    return { status: 200, body: { ok: true, name, ...result } };
  }

  // -> true when it answered the request.
  return async function handle(req, res, parts, user) {
    if (parts[1] !== 'learner' || parts.length > 3) return false;
    const name = parts[2];
    if (name !== undefined && !NAME_RE.test(name)) throw new HttpError(400, 'document name must match [a-z0-9-]{1,40}');
    if (req.method === 'GET') return (send(res, 200, name === undefined ? await list(user) : await read(user, name)), true);
    if (req.method !== 'PUT' || name === undefined) return false;
    const out = await write(user, name, await readJson(req, MAX_LEARNER_BODY));
    send(res, out.status, out.body);
    return true;
  };
}
