// Embedding vectors of each host's exercises, so another host can search them by
// meaning. Never their text: an upload with any field not listed here is refused.
// One number is one signed byte. Only the direction of a vector matters, so the
// client scales each one to -127..127 and brings it back to length 1 on reading.
//
// users/{user}/vectors/{host}~{n} holds up to CHUNK_BYTES of vectors, so 300
// exercises at 768 numbers are one document.
import { createHash } from 'node:crypto';

const CHUNK_BYTES = 900 * 1024; // Firestore allows 1 MiB for a whole document
const MAX_BYTES = 2 * CHUNK_BYTES; // 2000 exercises at 768 numbers fit
const MAX_BODY = 3 * 1024 * 1024;
const MAX_ITEMS = 2000;
const MAX_SIZE = 4096;
const INDEX_TTL_MS = 5 * 60 * 1000;
const ID_RE = /^[a-f0-9]{16}$/;
const HASH_RE = /^[a-f0-9]{32}$/;
const MODEL_RE = /^[\x21-\x7e]{1,200}$/;
const FORMAT_RE = /^[a-z0-9-]{1,40}$/;
const BODY_FIELDS = new Set(['model', 'size', 'format', 'items']);
const ITEM_FIELDS = new Set(['id', 'hash', 'v']);

export function vectorRoutes({ db, HttpError, readJson, send, userRef, charge, pathHost }) {
  const bad = (message) => new HttpError(400, message);
  const indexes = new Map(); // user → { at, value }; holds no vectors, so it stays small
  let writes = 0; // a list read while a write ran is not kept
  // One at a time, because many hosts at once would not fit in 256 MiB.
  let last = Promise.resolve();
  const alone = (work) => {
    const mine = last.then(work);
    last = mine.catch(() => {});
    return mine;
  };
  const rows = (user) => userRef(user).collection('vectors');

  function onlyFields(value, allowed, name) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad(`${name} must be an object`);
    const extra = Object.keys(value).find((key) => !allowed.has(key));
    if (extra) throw bad(`${name} has an unknown field`);
  }

  function clean(body) {
    onlyFields(body, BODY_FIELDS, 'body');
    const { model, size, format, items } = body;
    if (typeof model !== 'string' || !MODEL_RE.test(model)) throw bad('model must be 1 to 200 visible characters');
    if (typeof format !== 'string' || !FORMAT_RE.test(format)) throw bad('format must be lowercase letters, digits and dashes');
    if (!Number.isInteger(size) || size < 1 || size > MAX_SIZE) throw bad(`size must be a whole number from 1 to ${MAX_SIZE}`);
    if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) throw bad(`items must be a list of 1 to ${MAX_ITEMS}`);
    if (items.length * size > MAX_BYTES) throw new HttpError(413, `vectors too large (${MAX_BYTES} byte cap per host)`);
    const seen = new Set();
    const cleaned = items.map((item, i) => {
      onlyFields(item, ITEM_FIELDS, `items[${i}]`);
      if (!ID_RE.test(item.id) || seen.has(item.id)) throw bad(`items[${i}].id must be 16 hex chars, each id once`);
      if (!HASH_RE.test(item.hash)) throw bad(`items[${i}].hash must be 32 hex chars`);
      seen.add(item.id);
      const bytes = typeof item.v === 'string' ? Buffer.from(item.v, 'base64') : null;
      if (bytes?.length !== size || bytes.toString('base64') !== item.v) throw bad(`items[${i}].v must be base64 of exactly ${size} bytes`);
      if (bytes.every((n) => n === 0)) throw bad(`items[${i}].v is all zeros`);
      return { id: item.id, hash: item.hash, bytes };
    });
    return { model, size, format, items: cleaned };
  }

  function revOf({ model, size, format, items }) {
    const hash = createHash('sha256').update(JSON.stringify([model, size, format]));
    for (const { id, hash: text, bytes } of items) hash.update(`${id}${text}`).update(bytes);
    return hash.digest('hex').slice(0, 32);
  }

  function chunksOf(host, set) {
    const rev = revOf(set);
    const perChunk = Math.floor(CHUNK_BYTES / set.size);
    const of = Math.ceil(set.items.length / perChunk);
    return Array.from({ length: of }, (_, n) => {
      const part = set.items.slice(n * perChunk, (n + 1) * perChunk);
      return {
        host, n, of, rev, model: set.model, size: set.size, format: set.format, count: part.length,
        // One string, because a list would add an index entry per exercise.
        keys: part.map(({ id, hash }) => `${id}${hash}`).join(''),
        bytes: Buffer.concat(part.map(({ bytes }) => bytes)),
      };
    });
  }

  function itemsOf(docs) {
    return docs.flatMap((d) => {
      const keys = d.get('keys');
      const bytes = Buffer.from(d.get('bytes'));
      const size = d.get('size');
      return Array.from({ length: d.get('count') }, (_, i) => ({
        id: keys.slice(i * 48, i * 48 + 16), hash: keys.slice(i * 48 + 16, i * 48 + 48), bytes: bytes.subarray(i * size, (i + 1) * size),
      }));
    });
  }

  // What each host holds, without the vectors. Every write here clears it.
  async function index(user) {
    const hit = indexes.get(user);
    if (hit && Date.now() - hit.at < INDEX_TTL_MS) return hit.value;
    const before = writes;
    const found = await rows(user).select('host', 'n', 'rev', 'model', 'size', 'format', 'count').get();
    const hosts = new Map();
    for (const d of found.docs) {
      const row = hosts.get(d.get('host')) ?? { host: d.get('host'), rev: d.get('rev'), model: d.get('model'), size: d.get('size'), format: d.get('format'), count: 0, chunks: 0 };
      row.count += d.get('count');
      row.chunks += 1;
      hosts.set(row.host, row);
    }
    const value = [...hosts.values()];
    if (before === writes) indexes.set(user, { at: Date.now(), value });
    return value;
  }

  async function read(user, host) {
    const { docs } = await rows(user).where('host', '==', host).get();
    return docs.sort((a, b) => a.get('n') - b.get('n'));
  }

  async function write(user, host, set, had) {
    const chunks = set.items.length ? chunksOf(host, set) : [];
    const batch = db.batch();
    for (const chunk of chunks) batch.set(rows(user).doc(`${host}~${chunk.n}`), chunk);
    for (let n = chunks.length; n < had; n++) batch.delete(rows(user).doc(`${host}~${n}`));
    try { await batch.commit(); } finally { writes += 1; indexes.delete(user); }
    await charge(user, Math.max(chunks.length, had));
    return chunks[0]?.rev ?? null;
  }

  async function put(user, host, body) {
    const set = clean(body);
    // A host that was removed must not leave vectors behind.
    if (!(await userRef(user).collection('hosts').doc(host).get()).exists) throw new HttpError(409, 'unknown host; push its snapshot first');
    const had = (await index(user)).find((row) => row.host === host);
    if (had?.rev === revOf(set)) return { ok: true, rev: had.rev, unchanged: true };
    return { ok: true, rev: await write(user, host, set, had?.chunks ?? 0) };
  }

  async function get(user, host) {
    const docs = await read(user, host);
    if (!docs.length) throw new HttpError(404, 'no vectors for this host');
    const [first] = docs;
    return {
      host, rev: first.get('rev'), model: first.get('model'), size: first.get('size'), format: first.get('format'),
      items: itemsOf(docs).map(({ id, hash, bytes }) => ({ id, hash, v: bytes.toString('base64') })),
    };
  }

  async function dropHost(user, host) {
    const had = (await index(user)).find((row) => row.host === host);
    if (had) await write(user, host, { items: [] }, had.chunks);
    return { ok: true, deletedVectors: had?.count ?? 0 };
  }

  async function dropExercise(user, host, id) {
    if (!(await index(user)).some((row) => row.host === host)) return;
    const docs = await read(user, host);
    const items = itemsOf(docs);
    const kept = items.filter((item) => item.id !== id);
    if (kept.length === items.length) return;
    const [first] = docs;
    await write(user, host, { model: first.get('model'), size: first.get('size'), format: first.get('format'), items: kept }, docs.length);
  }

  // GET /v1/vectors, GET|PUT|DELETE /v1/vectors/:host
  async function handle(req, res, parts, user) {
    if (parts[1] !== 'vectors' || parts.length > 3) return false;
    if (parts.length === 2) {
      if (req.method !== 'GET') return false;
      send(res, 200, { hosts: (await index(user)).map(({ chunks, ...row }) => row) });
      return true;
    }
    const host = pathHost(parts[2]);
    if (req.method === 'GET') await alone(async () => send(res, 200, await get(user, host)));
    else if (req.method === 'PUT') {
      const body = await readJson(req, MAX_BODY);
      send(res, 200, await alone(() => put(user, host, body)));
    }
    else if (req.method === 'DELETE') send(res, 200, await alone(() => dropHost(user, host)));
    else return false;
    return true;
  }

  return {
    handle,
    dropHost: (user, host) => alone(() => dropHost(user, host)),
    dropExercise: (user, host, id) => alone(() => dropExercise(user, host, id)),
  };
}
