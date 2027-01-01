// Fleet progress sync service. Plain node:http + Firestore. API contract: see README.md.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Firestore, FieldValue } from '@google-cloud/firestore';
import { authenticate } from './auth.mjs';
import { roadmapRoutes, linksFor } from './roadmaps.mjs';
import { learnerRoutes } from './learner.mjs';
import { standInRoutes } from './stand-ins.mjs';
import { vectorRoutes } from './vectors.mjs';

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const MAX_BODY = 5 * 1024 * 1024;
const MAX_BLUEPRINT = 32 * 1024;
const MAX_EXERCISES = 2000;
const HOST_RE = /^[a-z0-9-]{1,40}$/;
const ID_RE = /^[a-f0-9]{16}$/;
const STATES = new Set(['new', 'attempted', 'done']);
const RESTORED_FROM_RE = /^[a-z0-9-]{1,40}~[a-f0-9]{16}$/;
const SHA1_RE = /^[a-f0-9]{40}$/;
// Blueprint caps (bytes of UTF-8 text). The client applies the same caps and lists what it left out.
const BP_MAX_TOTAL = 256 * 1024;
const BP_MAX_FILE = 64 * 1024;
const BP_MAX_FILES = 200;
const BP_MAX_DEPTH = 6;
const BP_MAX_PATH = 300;
const BP_MAX_SKIPPED = 1000;
const BP_MAX_BODY = 2 * 1024 * 1024;
const SKIP_REASONS = new Set(['too-large', 'binary', 'over-cap', 'excluded']);
// Lesson card rules, copied from the npm package's reader (no shared code between the two).
const LESSON_MAX = 8 * 1024;
const DIFFICULTIES = new Set(['intro', 'core', 'stretch']);
const TAG_RE = /^[a-z0-9-]{1,32}$/;
const SKILL_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const NODE_RE = /^[a-z0-9-]{1,40}(\.[a-z0-9-]{1,40}){1,7}$/;
const LINK_FIELDS = ['nodes', 'buildsOn', 'introduces'];
const LINKS_SINCE = [0, 136, 0]; // first client version that sends LINK_FIELDS
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// GMD_USERS is mounted from Secret Manager: { "<user>": "<scrypt hash>" }
const USERS = JSON.parse(process.env.GMD_USERS || '{}');
// Per-user cap on Firestore document writes per Pacific day (the free tier resets at midnight Pacific).
const WRITE_CAP = Number(process.env.GMD_WRITE_CAP) || 5000;
const USAGE_FLUSH_EVERY = 25;
const USAGE_FLUSH_MS = 60 * 1000;

const db = new Firestore();

class HttpError extends Error {
  // `extra` joins `error` in the reply.
  constructor(status, message, headers = {}, extra = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
    this.extra = extra;
  }
}
const bad = (message) => new HttpError(400, message);

// ---------- helpers ----------

function send(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(payload);
}

async function readJson(req, max = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, `body too large (${max} byte cap)`);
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
  // Older clients (before lessons) send neither key; leaving the fields out keeps their content
  // hash, so the deploy rewrites nothing for them. A key that is sent is always written, null
  // included, so a removed lesson clears the stored one (the write merges).
  if ('lesson' in raw) doc.lesson = cleanLesson(raw.lesson);
  if ('byHand' in raw) {
    if (raw.byHand !== null && typeof raw.byHand !== 'boolean') throw bad('exercise.byHand must be true, false or null');
    doc.byHand = raw.byHand; // done without a grader pass; null when not done
  }
  // Left out by older clients: a missing field means unknown, never zero passes.
  if ('passes' in raw) {
    if (!Array.isArray(raw.passes) || raw.passes.length > 5000 || raw.passes.some((d) => typeof d !== 'string' || d.length > 40)) {
      throw bad('exercise.passes must be an array of date strings');
    }
    doc.passes = raw.passes;
  }
  if ('firstTry' in raw) {
    if (typeof raw.firstTry !== 'boolean') throw bad('exercise.firstTry must be true or false');
    doc.firstTry = raw.firstTry;
  }
  if ('restoredFrom' in raw) {
    const from = raw.restoredFrom;
    if (from != null && (typeof from !== 'string' || !RESTORED_FROM_RE.test(from))) {
      throw bad('exercise.restoredFrom must be null or "<host>~<16 hex id>"');
    }
    doc.restoredFrom = from ?? null;
  }
  // Inline blueprint from clients before the blueprint collection; still accepted.
  if (raw.blueprint != null) {
    doc.blueprint = {
      readme: str(raw.blueprint.readme ?? '', 'blueprint.readme', MAX_BLUEPRINT),
      task: str(raw.blueprint.task ?? '', 'blueprint.task', MAX_BLUEPRINT),
    };
  }
  return doc;
}

// ---------- lesson card ----------

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const shortText = (v, max) => (typeof v === 'string' && v.trim() !== '' && v.length <= max ? v : undefined);

function cleanList(value, max, keep) {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter(keep).slice(0, max);
  return items.length ? items : undefined;
}

function cleanOrigin(raw) {
  if (!isObject(raw)) return undefined;
  const origin = {
    project: shortText(raw.project, 120),
    repo: shortText(raw.repo, 200),
    client: shortText(raw.client, 120),
    createdAt: typeof raw.createdAt === 'string' && DATE_RE.test(raw.createdAt) ? raw.createdAt : undefined,
    story: shortText(raw.story, 500),
  };
  return dropUndefined(origin);
}

function dropUndefined(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) if (value !== undefined) out[key] = value;
  return Object.keys(out).length ? out : undefined;
}

// Roadmap node ids, each once.
const cleanNodeIds = (value) =>
  cleanList(value, 8, (n, i, all) => typeof n === 'string' && n.length <= 160 && NODE_RE.test(n) && all.indexOf(n) === i);

// Whole-value problems (not an object, over 8 KB) are a 400; a single bad field is dropped alone.
function cleanLesson(raw) {
  if (raw == null) return null;
  if (!isObject(raw)) throw bad('exercise.lesson must be an object or null');
  if (JSON.stringify(raw).length > LESSON_MAX) throw bad(`exercise.lesson must be at most ${LESSON_MAX} bytes as JSON`);
  const minutes = raw.minutes;
  const lesson = {
    principle: shortText(raw.principle, 280),
    pattern: shortText(raw.pattern, 280),
    origin: cleanOrigin(raw.origin),
    prerequisites: cleanList(raw.prerequisites, 6, (p) => shortText(p, 120) !== undefined),
    difficulty: DIFFICULTIES.has(raw.difficulty) ? raw.difficulty : undefined,
    minutes: Number.isInteger(minutes) && minutes >= 1 && minutes <= 240 ? minutes : undefined,
    tags: cleanList(raw.tags, 8, (t) => typeof t === 'string' && TAG_RE.test(t)),
    skills: cleanList(raw.skills, 4, (s) => typeof s === 'string' && s.length <= 200 && SKILL_RE.test(s)),
    nodes: cleanNodeIds(raw.nodes),
    buildsOn: cleanNodeIds(raw.buildsOn),
    introduces: cleanNodeIds(raw.introduces),
  };
  return dropUndefined(lesson) ?? null;
}

// A client older than LINKS_SINCE (or one that names no version) cannot send the link fields, so
// their absence says nothing. From a newer client it means the author removed them.
function sendsLinks(version) {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  if (!parts) return false;
  const i = parts.findIndex((n, at) => n !== LINKS_SINCE[at]);
  return i === -1 || parts[i] > LINKS_SINCE[i];
}

// `lesson` plus the link fields only `source` has; the same object when there are none to add.
function withLinksFrom(lesson, source) {
  const missing = LINK_FIELDS.filter((f) => source?.[f] && !lesson?.[f]);
  return missing.length ? { ...lesson, ...Object.fromEntries(missing.map((f) => [f, source[f]])) } : lesson;
}

// Services before 1.4.0 dropped the link fields. A live exercise gets them back with its next
// snapshot; an archived one is never sent again, so they are read from its blueprint's lesson.json.
// -> Map of exercise doc id -> repaired lesson, only for rows that gain something.
async function repairedLessons(user$, rows) {
  const out = new Map();
  for (let at = 0; at < rows.length; at += 20) {
    const batch = rows.slice(at, at + 20);
    const blueprints = await db.getAll(...batch.map((row) => user$.collection('blueprints').doc(row.id)), { fieldMask: ['files'] });
    batch.forEach((row, i) => {
      const text = (blueprints[i].get('files') ?? []).find((f) => f.path === '.grade/lesson.json')?.text;
      if (!text) return;
      let saved;
      try {
        saved = cleanLesson(JSON.parse(text));
      } catch {
        return; // not a readable lesson card
      }
      const stored = row.get('lesson') ?? null;
      const lesson = withLinksFrom(stored, saved);
      if (lesson !== stored) out.set(row.id, lesson);
    });
  }
  return out;
}

// ---------- blueprint ----------

function checkBlueprintPath(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.length > BP_MAX_PATH) {
    throw bad(`${name} must be a string of 1 to ${BP_MAX_PATH} chars`);
  }
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    throw bad(`${name} must be relative, use "/" and contain no "\\" or NUL`);
  }
  const segments = value.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) throw bad(`${name} has an empty, "." or ".." segment`);
  if (segments.length > BP_MAX_DEPTH) throw bad(`${name} is deeper than ${BP_MAX_DEPTH} levels`);
  return value;
}

// sha1 over the files sorted by path (JS default string order), each as `path\0text\0`.
function blueprintHash(files) {
  const hash = createHash('sha1');
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(file.path + '\0' + file.text + '\0', 'utf8');
  }
  return hash.digest('hex');
}

function cleanBlueprint(body) {
  if (!isObject(body)) throw bad('body must be an object');
  if (typeof body.hash !== 'string' || !SHA1_RE.test(body.hash)) throw bad('hash must be 40 lowercase hex chars');
  if (!Array.isArray(body.files) || body.files.length > BP_MAX_FILES) throw bad(`files must be an array of at most ${BP_MAX_FILES}`);

  const seen = new Set();
  let bytes = 0;
  const files = body.files.map((file, i) => {
    if (!isObject(file)) throw bad(`files[${i}] must be an object`);
    const path = checkBlueprintPath(file.path, `files[${i}].path`);
    if (seen.has(path)) throw bad(`files[${i}].path is a duplicate`);
    seen.add(path);
    if (typeof file.text !== 'string') throw bad(`files[${i}].text must be a string`);
    const size = Buffer.byteLength(file.text, 'utf8');
    if (size > BP_MAX_FILE) throw bad(`files[${i}] is over the ${BP_MAX_FILE} byte file cap`);
    bytes += size;
    return { path, text: file.text };
  });
  if (bytes > BP_MAX_TOTAL) throw bad(`files total ${bytes} bytes, over the ${BP_MAX_TOTAL} byte cap`);

  const skippedRaw = body.skipped ?? [];
  if (!Array.isArray(skippedRaw)) throw bad('skipped must be an array');
  // Not covered by the hash and informational only, so an over-long list is cut, not refused.
  const skipped = skippedRaw.slice(0, BP_MAX_SKIPPED).map((item, i) => {
    if (!isObject(item)) throw bad(`skipped[${i}] must be an object`);
    if (!SKIP_REASONS.has(item.reason)) throw bad(`skipped[${i}].reason must be too-large, binary, over-cap or excluded`);
    return { path: str(item.path, `skipped[${i}].path`, 1000), reason: item.reason };
  });

  if (blueprintHash(files) !== body.hash) throw bad('hash does not match the files');
  return { hash: body.hash, files, skipped, bytes };
}

// Timestamps leave as ISO strings; Firestore Timestamp objects are not JSON friendly.
function plain(data) {
  const out = { ...data };
  for (const key of ['seenAt', 'lastSeenAt', 'blueprintSavedAt']) {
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

// ---------- daily write cap ----------

// Counted in memory and flushed to users/{user}/usage/{day} as an increment every 25 writes,
// every minute and on SIGTERM, so a restart forgets at most a handful and two revisions add up.
// The check runs before a write request; a request that starts under the cap may finish over it.
const usage = new Map(); // user -> Promise<{ day, stored, pending, flushedAt }>

const pacificDay = (now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

function secondsToPacificMidnight(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(now);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return 86400 - (get('hour') * 3600 + get('minute') * 60 + get('second'));
}

const usageRef = (user, day) => userRef(user).collection('usage').doc(day);

async function flushUsage(user, u) {
  if (u.pending === 0) return;
  const pending = u.pending;
  u.pending = 0;
  u.stored += pending;
  u.flushedAt = Date.now();
  await usageRef(user, u.day).set({ day: u.day, writes: FieldValue.increment(pending), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
}

async function usageFor(user) {
  const day = pacificDay();
  const cached = usage.get(user);
  if (cached) {
    const u = await cached;
    if (u.day === day) return u;
    await flushUsage(user, u);
  }
  const loading = usageRef(user, day).get().then((snap) => ({
    day, stored: snap.exists ? snap.get('writes') ?? 0 : 0, pending: 0, flushedAt: Date.now(),
  }));
  usage.set(user, loading);
  return loading;
}

async function checkWriteCap(user) {
  const u = await usageFor(user);
  if (u.stored + u.pending >= WRITE_CAP) {
    const wait = secondsToPacificMidnight();
    throw new HttpError(429, `daily write cap of ${WRITE_CAP} reached; resets at midnight Pacific, in ${wait} s`, { 'retry-after': String(wait) });
  }
}

async function charge(user, writes) {
  if (!writes) return;
  const u = await usageFor(user);
  u.pending += writes;
  if (u.pending >= USAGE_FLUSH_EVERY || Date.now() - u.flushedAt > USAGE_FLUSH_MS) await flushUsage(user, u);
}

async function getUsage(user) {
  const u = await usageFor(user);
  return { day: u.day, writes: u.stored + u.pending, cap: WRITE_CAP, resetsInSeconds: secondsToPacificMidnight() };
}

process.on('SIGTERM', async () => {
  const all = await Promise.allSettled([...usage.entries()].map(async ([user, p]) => flushUsage(user, await p)));
  for (const r of all) if (r.status === 'rejected') console.error('usage flush failed:', r.reason);
  process.exit(0);
});

// ---------- routes ----------

const handleRoadmaps = roadmapRoutes({ db, HttpError, readJson, send, userRef, charge });
const handleLearner = learnerRoutes({ db, HttpError, readJson, send, userRef, charge });
const standIns = standInRoutes({
  db, HttpError, readJson, send, userRef, charge, cleanBlueprint, pathHost, pathId,
  checkPath: checkBlueprintPath, changed: (user) => fleetCache.delete(user),
});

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
  // Set once this host's archived rows were repaired; until then no snapshot takes the short way out.
  const repaired = previous.exists && previous.get('linksRepaired') === true;
  if (repaired && previous.get('snapshotHash') === hostDoc.snapshotHash) {
    await hostRef.update({ lastSeenAt: FieldValue.serverTimestamp(), sentAt: hostDoc.sentAt });
    await charge(user, 1);
    return { ok: true, upserted: 0, markedDeleted: 0, unchanged: true };
  }

  const existing = await user$.collection('exercises').where('host', '==', host).select('localDeleted', 'hash', 'lesson').get();
  const stored = new Map(existing.docs.map((d) => [d.id.slice(host.length + 1), d]));
  if (!sendsLinks(hostDoc.serverVersion)) {
    for (const doc of docs) {
      if (!('lesson' in doc)) continue;
      doc.lesson = withLinksFrom(doc.lesson, stored.get(doc.id)?.get('lesson'));
      doc.hash = contentHash(doc);
    }
  }
  const toWrite = docs.filter((doc) => {
    const snap = stored.get(doc.id);
    return !snap || snap.get('hash') !== doc.hash || snap.get('localDeleted') === true;
  });
  const archived = existing.docs.filter((d) => !incoming.has(d.id.slice(host.length + 1)));
  const toMark = archived.filter((d) => d.get('localDeleted') !== true);
  const lessons = repaired ? new Map() : await repairedLessons(user$, archived);
  hostDoc.linksRepaired = true;

  const writer = db.bulkWriter();
  const writes = [];
  // mergeFields: each sent field is replaced whole (a lesson that lost its tags loses them here
  // too, where merge: true would keep them), and fields not sent are kept: the old inline
  // blueprint, and blueprintHash/Bytes/Files/SavedAt set by the blueprint route.
  for (const doc of toWrite) {
    writes.push(writer.set(user$.collection('exercises').doc(exerciseKey(host, doc.id)), doc, { mergeFields: Object.keys(doc) }));
  }
  for (const snap of toMark) writes.push(writer.update(snap.ref, { localDeleted: true }));
  for (const snap of archived) {
    if (lessons.has(snap.id)) writes.push(writer.update(snap.ref, { lesson: lessons.get(snap.id) }));
  }
  const [results] = await Promise.all([Promise.allSettled(writes), writer.close()]);
  // The host record goes last: its snapshotHash and linksRepaired say "all of this is stored", so
  // after a failed write it must stay as it was, and the host's next push tries again.
  const failed = results.find((r) => r.status === 'rejected');
  if (!failed) await hostRef.set(hostDoc, { merge: true });
  await charge(user, writes.length + (failed ? 0 : 1));
  fleetCache.delete(user);
  if (failed) throw failed.reason;

  return { ok: true, upserted: toWrite.length, markedDeleted: toMark.length };
}
const vectors = vectorRoutes({ db, HttpError, readJson, send, userRef, charge, pathHost });

async function getFleet(user) {
  const hit = fleetCache.get(user);
  if (hit && Date.now() - hit.at < FLEET_TTL_MS) return hit.value;
  const value = await loadFleet(user);
  fleetCache.set(user, { at: Date.now(), value });
  return value;
}

async function loadFleet(user) {
  const user$ = userRef(user);
  const [hosts, exercises, standInRows] = await Promise.all([
    user$.collection('hosts').get(),
    user$
      .collection('exercises')
      .select('host', 'id', 'path', 'topic', 'name', 'summary', 'state', 'createdAt', 'updatedAt',
        'lastOpenedAt', 'finishedDates', 'attempts', 'seenAt', 'localDeleted',
        'lesson', 'restoredFrom', 'byHand', 'passes', 'firstTry', 'blueprintBytes', 'blueprintFiles', 'blueprintSavedAt')
      .get(),
    standIns.list(user),
  ]);
  return {
    hosts: hosts.docs.map((d) => {
      const { host, openUrl, serverVersion, lastSeenAt } = plain(d.data());
      return { host, openUrl, serverVersion, lastSeenAt };
    }),
    exercises: exercises.docs.map((d) => plain(d.data())),
    standIns: standInRows,
  };
}

function pathId(value) {
  if (!ID_RE.test(value)) throw bad('id must be 16 hex chars');
  return value;
}

async function getExercise(user, host, id) {
  const user$ = userRef(user);
  const key = exerciseKey(host, id);
  const [snap, blueprint] = await Promise.all([
    user$.collection('exercises').doc(key).get(),
    user$.collection('blueprints').doc(key).get(),
  ]);
  if (!snap.exists) throw new HttpError(404, 'exercise not found');
  const out = plain(snap.data());
  if (blueprint.exists) {
    out.files = blueprint.get('files') ?? [];
    out.skipped = blueprint.get('skipped') ?? [];
    out.blueprintHash = blueprint.get('hash');
    out.blueprintSavedAt = blueprint.get('savedAt')?.toDate().toISOString() ?? null;
    out.legacy = false;
  } else {
    // Only the old inline { readme, task } (or nothing) was ever saved for this one.
    out.legacy = out.blueprint != null;
  }
  return out;
}

async function blueprintStatus(user, host, body) {
  if (!isObject(body) || !Array.isArray(body.items) || body.items.length > MAX_EXERCISES) {
    throw bad(`items must be an array of at most ${MAX_EXERCISES}`);
  }
  const items = body.items.map((item, i) => {
    if (!isObject(item) || typeof item.id !== 'string' || !ID_RE.test(item.id)) throw bad(`items[${i}].id must be 16 hex chars`);
    if (typeof item.hash !== 'string' || item.hash.length > 64) throw bad(`items[${i}].hash must be a string`);
    return item;
  });
  const stored = await userRef(user).collection('blueprints').where('host', '==', host).select('hash').get();
  const hashes = new Map(stored.docs.map((d) => [d.id.slice(host.length + 1), d.get('hash')]));
  return { need: items.filter((item) => hashes.get(item.id) !== item.hash).map((item) => item.id) };
}

async function putBlueprint(user, host, id, body) {
  const blueprint = cleanBlueprint(body);
  const user$ = userRef(user);
  const key = exerciseKey(host, id);
  const exerciseRef = user$.collection('exercises').doc(key);
  // The snapshot goes first: a blueprint never exists without its exercise row.
  if (!(await exerciseRef.get()).exists) throw new HttpError(404, 'exercise not found; push the snapshot first');
  const batch = db.batch();
  batch.set(user$.collection('blueprints').doc(key), {
    host, id, ...blueprint, savedAt: FieldValue.serverTimestamp(),
  });
  batch.set(exerciseRef, {
    blueprintHash: blueprint.hash, blueprintBytes: blueprint.bytes, blueprintFiles: blueprint.files.length,
    blueprintSavedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  await batch.commit();
  await charge(user, 2);
  fleetCache.delete(user);
  return { ok: true, bytes: blueprint.bytes, files: blueprint.files.length };
}

async function deleteExercise(user, host, id) {
  const user$ = userRef(user);
  const key = exerciseKey(host, id);
  const exerciseRef = user$.collection('exercises').doc(key);
  const snap = await exerciseRef.get();
  if (!snap.exists) throw new HttpError(404, 'exercise not found');
  await standIns.refuseWhileWaiting(user, host, id);
  // A live exercise would come straight back with the next snapshot.
  if (snap.get('localDeleted') !== true) throw new HttpError(409, 'exercise still exists on its host; delete it there first');
  const batch = db.batch();
  batch.delete(exerciseRef);
  batch.delete(user$.collection('blueprints').doc(key));
  batch.delete(standIns.logs(user).doc(key));
  // Links to this exercise would point at nothing.
  const links = await linksFor(userRef, user, { blueprint: key });
  for (const link of links) batch.delete(link.ref);
  await batch.commit();
  await charge(user, 3 + links.length);
  await vectors.dropExercise(user, host, id);
  fleetCache.delete(user);
  return { ok: true };
}

async function deleteHost(user, host) {
  await standIns.refuseWhileWaiting(user, host);
  await vectors.dropHost(user, host);
  const user$ = userRef(user);
  const [exercises, blueprints, logs, links] = await Promise.all([
    user$.collection('exercises').where('host', '==', host).select().get(),
    user$.collection('blueprints').where('host', '==', host).select().get(),
    standIns.logs(user).where('host', '==', host).select().get(),
    linksFor(userRef, user, { host }),
  ]);
  const writer = db.bulkWriter();
  for (const snap of exercises.docs) writer.delete(snap.ref);
  for (const snap of blueprints.docs) writer.delete(snap.ref);
  for (const snap of logs.docs) writer.delete(snap.ref);
  for (const snap of links) writer.delete(snap.ref);
  writer.delete(user$.collection('hosts').doc(host));
  await writer.close();
  await charge(user, 1 + exercises.size + blueprints.size + logs.size + links.length);
  fleetCache.delete(user);
  return { ok: true, deletedExercises: exercises.size, deletedBlueprints: blueprints.size, deletedLinks: links.length };
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;
  const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);

  if (req.method === 'GET' && pathname === '/v1/health') return send(res, 200, { ok: true, version: VERSION });

  const user = authenticate(req.headers.authorization, USERS);
  if (!user) return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Basic realm="gmd-progress"' });

  if (parts[0] !== 'v1') throw new HttpError(404, 'not found');
  if (req.method !== 'GET') await checkWriteCap(user);
  if (req.method === 'GET' && parts.length === 2 && parts[1] === 'usage') return send(res, 200, await getUsage(user));
  if (await handleRoadmaps(req, res, parts, url, user)) return;
  if (await handleLearner(req, res, parts, user)) return;
  if (await standIns.handle(req, res, parts, url, user)) return;
  if (await vectors.handle(req, res, parts, user)) return;
  if (req.method === 'GET' && parts.length === 2 && parts[1] === 'fleet') return send(res, 200, await getFleet(user));
  if (req.method === 'GET' && parts.length === 4 && parts[1] === 'exercises') {
    return send(res, 200, await getExercise(user, pathHost(parts[2]), pathId(parts[3])));
  }
  if (req.method === 'DELETE' && parts.length === 4 && parts[1] === 'exercises') {
    return send(res, 200, await deleteExercise(user, pathHost(parts[2]), pathId(parts[3])));
  }
  if (req.method === 'POST' && parts.length === 5 && parts[1] === 'hosts' && parts[3] === 'blueprints' && parts[4] === 'status') {
    const host = pathHost(parts[2]);
    return send(res, 200, await blueprintStatus(user, host, await readJson(req)));
  }
  if (req.method === 'PUT' && parts.length === 4 && parts[1] === 'blueprints') {
    const host = pathHost(parts[2]);
    const id = pathId(parts[3]);
    return send(res, 200, await putBlueprint(user, host, id, await readJson(req, BP_MAX_BODY)));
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
    if (err instanceof HttpError) return send(res, err.status, { error: err.message, ...err.extra }, err.headers);
    console.error('unhandled error:', err); // stack stays in the logs, never in the reply
    send(res, 500, { error: 'internal error' });
  });
}).listen(Number(process.env.PORT) || 8080, () => console.log(`gmd-progress ${VERSION} listening`));
