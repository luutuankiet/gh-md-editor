// Fleet progress sync service. Plain node:http + Firestore. API contract: see README.md.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Firestore, FieldValue } from '@google-cloud/firestore';
import { authenticate } from './auth.mjs';

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const MAX_BODY = 5 * 1024 * 1024;
const MAX_BLUEPRINT = 32 * 1024;
const MAX_EXERCISES = 2000;
const HOST_RE = /^[a-z0-9-]{1,40}$/;
const ID_RE = /^[a-f0-9]{16}$/;
const STATES = new Set(['new', 'attempted', 'done']);
// GMD_USERS is mounted from Secret Manager: { "<user>": "<scrypt hash>" }
const USERS = JSON.parse(process.env.GMD_USERS || '{}');

const db = new Firestore();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (message) => new HttpError(400, message);

// ---------- helpers ----------

function send(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large (5 MB cap)');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw bad('body is not valid JSON');
  }
}

const str = (v, name, max = 2000) => {
  if (typeof v !== 'string' || v.length > max) throw bad(`${name} must be a string up to ${max} chars`);
  return v;
};
const optStr = (v, name, max) => (v == null ? null : str(v, name, max));

function checkOpenUrl(value) {
  const raw = str(value, 'openUrl', 500);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw bad('openUrl is not a valid URL');
  }
  if (!/^https?:$/.test(url.protocol)) throw bad('openUrl must be http or https');
  if (url.username || url.password || url.search || url.hash) {
    throw bad('openUrl must not carry credentials, a query string or a token');
  }
  return raw;
}

function cleanExercise(raw, host) {
  if (!raw || typeof raw !== 'object') throw bad('exercise must be an object');
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) throw bad('exercise.id must be 16 hex chars');
  if (!STATES.has(raw.state)) throw bad('exercise.state must be new, attempted or done');
  const dates = raw.finishedDates ?? [];
  if (!Array.isArray(dates) || dates.length > 5000 || dates.some((d) => typeof d !== 'string' || d.length > 40)) {
    throw bad('exercise.finishedDates must be an array of date strings');
  }
  const attempts = raw.attempts ?? 0;
  if (!Number.isInteger(attempts) || attempts < 0) throw bad('exercise.attempts must be a non-negative integer');

  const doc = {
    host,
    id: raw.id,
    path: str(raw.path, 'exercise.path', 1000),
    topic: str(raw.topic ?? '', 'exercise.topic', 200),
    name: str(raw.name, 'exercise.name', 200),
    summary: str(raw.summary ?? '', 'exercise.summary', 500),
    state: raw.state,
    createdAt: optStr(raw.createdAt, 'exercise.createdAt', 40),
    updatedAt: optStr(raw.updatedAt, 'exercise.updatedAt', 40),
    lastOpenedAt: optStr(raw.lastOpenedAt, 'exercise.lastOpenedAt', 40),
    finishedDates: dates,
    attempts,
    localDeleted: false,
    seenAt: FieldValue.serverTimestamp(),
  };
  if (raw.blueprint != null) {
    doc.blueprint = {
      readme: str(raw.blueprint.readme ?? '', 'blueprint.readme', MAX_BLUEPRINT),
      task: str(raw.blueprint.task ?? '', 'blueprint.task', MAX_BLUEPRINT),
    };
  }
  return doc;
}

// Timestamps leave as ISO strings; Firestore Timestamp objects are not JSON friendly.
function plain(data) {
  const out = { ...data };
  for (const key of ['seenAt', 'lastSeenAt']) {
    if (out[key]?.toDate) out[key] = out[key].toDate().toISOString();
  }
  return out;
}

const contentHash = (value) => {
  const { seenAt, localDeleted, hash, ...rest } = value;
  return createHash('sha1').update(JSON.stringify(rest)).digest('hex');
};

// Only this service writes, and max-instances is 1, so a per-user cache is safe:
// writes clear it, the TTL is a backstop. Page polling then costs no Firestore reads.
const FLEET_TTL_MS = 5 * 60 * 1000;
const fleetCache = new Map();

const userRef = (user) => db.collection('users').doc(user);
const exerciseKey = (host, id) => `${host}~${id}`;

function pathHost(value) {
  if (!HOST_RE.test(value)) throw bad('host must match [a-z0-9-]{1,40}');
  return value;
}

// ---------- routes ----------

async function putSnapshot(user, host, body) {
  if (!body || typeof body !== 'object') throw bad('body must be an object');
  if (body.host !== host) throw bad('body.host must equal the host in the URL');
  const exercises = body.exercises;
  if (!Array.isArray(exercises) || exercises.length > MAX_EXERCISES) {
    throw bad(`exercises must be an array of at most ${MAX_EXERCISES}`);
  }
  const hostDoc = {
    host,
    openUrl: checkOpenUrl(body.openUrl),
    serverVersion: str(body.serverVersion ?? '', 'serverVersion', 40),
    sentAt: optStr(body.sentAt, 'sentAt', 40),
    lastSeenAt: FieldValue.serverTimestamp(),
  };
  const docs = exercises.map((e) => cleanExercise(e, host));
  const incoming = new Set(docs.map((d) => d.id));
  if (incoming.size !== docs.length) throw bad('duplicate exercise ids');

  // Content hashes keep the 15-minute heartbeat cheap: an unchanged snapshot costs 1 read + 1 write.
  for (const doc of docs) doc.hash = contentHash(doc);
  hostDoc.snapshotHash = contentHash({ openUrl: hostDoc.openUrl, serverVersion: hostDoc.serverVersion, hashes: docs.map((d) => d.id + d.hash).sort() });

  const user$ = userRef(user);
  const hostRef = user$.collection('hosts').doc(host);
  const previous = await hostRef.get();
  if (previous.exists && previous.get('snapshotHash') === hostDoc.snapshotHash) {
    await hostRef.update({ lastSeenAt: FieldValue.serverTimestamp(), sentAt: hostDoc.sentAt });
    return { ok: true, upserted: 0, markedDeleted: 0, unchanged: true };
  }

  const existing = await user$.collection('exercises').where('host', '==', host).select('localDeleted', 'hash').get();
  const stored = new Map(existing.docs.map((d) => [d.id.slice(host.length + 1), d]));
  const toWrite = docs.filter((doc) => {
    const snap = stored.get(doc.id);
    return !snap || snap.get('hash') !== doc.hash || snap.get('localDeleted') === true;
  });
  const toMark = existing.docs.filter((d) => !incoming.has(d.id.slice(host.length + 1)) && d.get('localDeleted') !== true);

  const writer = db.bulkWriter();
  writer.set(hostRef, hostDoc, { merge: true });
  // merge: a snapshot without a blueprint keeps the stored one
  for (const doc of toWrite) writer.set(user$.collection('exercises').doc(exerciseKey(host, doc.id)), doc, { merge: true });
  for (const snap of toMark) writer.update(snap.ref, { localDeleted: true });
  await writer.close();
  fleetCache.delete(user);

  return { ok: true, upserted: toWrite.length, markedDeleted: toMark.length };
}

async function getFleet(user) {
  const hit = fleetCache.get(user);
  if (hit && Date.now() - hit.at < FLEET_TTL_MS) return hit.value;
  const value = await loadFleet(user);
  fleetCache.set(user, { at: Date.now(), value });
  return value;
}

async function loadFleet(user) {
  const user$ = userRef(user);
  const [hosts, exercises] = await Promise.all([
    user$.collection('hosts').get(),
    user$
      .collection('exercises')
      .select('host', 'id', 'path', 'topic', 'name', 'summary', 'state', 'createdAt', 'updatedAt',
        'lastOpenedAt', 'finishedDates', 'attempts', 'seenAt', 'localDeleted')
      .get(),
  ]);
  return {
    hosts: hosts.docs.map((d) => {
      const { host, openUrl, serverVersion, lastSeenAt } = plain(d.data());
      return { host, openUrl, serverVersion, lastSeenAt };
    }),
    exercises: exercises.docs.map((d) => plain(d.data())),
  };
}

async function getExercise(user, host, id) {
  if (!ID_RE.test(id)) throw bad('id must be 16 hex chars');
  const snap = await userRef(user).collection('exercises').doc(exerciseKey(host, id)).get();
  if (!snap.exists) throw new HttpError(404, 'exercise not found');
  return plain(snap.data());
}

async function deleteHost(user, host) {
  const user$ = userRef(user);
  const exercises = await user$.collection('exercises').where('host', '==', host).select().get();
  const writer = db.bulkWriter();
  for (const snap of exercises.docs) writer.delete(snap.ref);
  writer.delete(user$.collection('hosts').doc(host));
  await writer.close();
  fleetCache.delete(user);
  return { ok: true, deletedExercises: exercises.size };
}

async function route(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);

  if (req.method === 'GET' && pathname === '/v1/health') return send(res, 200, { ok: true, version: VERSION });

  const user = authenticate(req.headers.authorization, USERS);
  if (!user) return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Basic realm="gmd-progress"' });

  if (parts[0] !== 'v1') throw new HttpError(404, 'not found');
  if (req.method === 'GET' && parts.length === 2 && parts[1] === 'fleet') return send(res, 200, await getFleet(user));
  if (req.method === 'GET' && parts.length === 4 && parts[1] === 'exercises') {
    return send(res, 200, await getExercise(user, pathHost(parts[2]), parts[3]));
  }
  if (req.method === 'PUT' && parts.length === 4 && parts[1] === 'hosts' && parts[3] === 'snapshot') {
    const host = pathHost(parts[2]);
    return send(res, 200, await putSnapshot(user, host, await readJson(req)));
  }
  if (req.method === 'DELETE' && parts.length === 3 && parts[1] === 'hosts') {
    return send(res, 200, await deleteHost(user, pathHost(parts[2])));
  }
  throw new HttpError(404, 'not found');
}

createServer((req, res) => {
  route(req, res).catch((err) => {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    console.error('unhandled error:', err); // stack stays in the logs, never in the reply
    send(res, 500, { error: 'internal error' });
  });
}).listen(Number(process.env.PORT) || 8080, () => console.log(`gmd-progress ${VERSION} listening`));
