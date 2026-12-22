// Personal roadmaps: the local routes the page and agents call, over a store
// that is a folder of JSON files when sync is off and the sync service's
// /v1 roadmap routes when sync is on.
//
//   GET  /api/roadmaps                    → {roadmaps: [{id, title, source, version, nodes, progress: {done, learning, skip}}]}
//   GET  /api/roadmaps/:id                → {roadmap, progress, nodes: [{id, state, readiness, review, links}]}
//   PUT  /api/roadmaps/:id                {…Roadmap, version} → {roadmap}; 409 when version is not the stored one
//   POST /api/roadmaps/:id/progress       {node, state, source} → {node, entry}
//   GET  /api/nodes/:nodeId/exercises     → {node, exercises: [ExerciseLink]} oldest first
//   POST /api/links                       {nodes, host?, exId, result, tries?} → {links, done: [node ids moved to done]}
//   GET  /api/checkins/:date              → {date, checkin | null}
//   PUT  /api/checkins/:date              {energy, minutesPlanned, minutesDone?, note?, plan?, summary?} → {date, checkin}
//   GET  /api/today[?roadmap=]            → {date, checkin, streak, suggested: [{roadmap, id, why, open: [ExerciseLink]}]}
//   GET  /api/learner?roadmap=[&near=][&include=origin] → the learner view (src/lib/roadmap-fill.ts)
//
// Local store: <config>/roadmaps/ with roadmap-<id>.json, progress-<id>.json,
// links.json (key `node~host~exId` → link) and checkins.json (date → check-in).
// Cloud: GET /v1/roadmaps first; a 404 there means an older service with no
// roadmap routes, and the local store serves until restart.
//
// The computation below is a twin of src/lib/roadmap-fill.ts (the server
// ships unbundled and cannot import TypeScript): change both.
// index.mjs passes in what it owns; this file never imports it.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TIMEOUT = 10_000;
const ID_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const ROADMAP_ID_RE = /^[a-z0-9-]{1,40}$/;
const HOST_RE = /^[a-z0-9-]{1,40}$/;
const EX_ID_RE = /^[a-f0-9]{16}$/; // exercise ids, same rule as the sync service
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ROADMAP_BYTES = 512 * 1024;
const KINDS = ['milestone', 'topic', 'skill'];
const STATES = ['done', 'learning', 'skip'];
const SOURCES = ['exercise', 'manual', 'agent'];
const RESULTS = ['pass', 'fail', 'open'];
const STRUGGLE_TRIES = 3;
const STRUGGLE_BREAK_MS = 86_400_000;
const REVIEW_AFTER_MS = 60 * 86_400_000;

class HttpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const defaultHost = () => os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'host';
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayOf = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : localDay(d); };
const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
const rootOf = (nodeId) => String(nodeId).split('.')[0];

// ---------- validation ----------

// Every problem with a roadmap a writer sent; the twin of roadmapProblems().
export function roadmapProblems(r) {
  const out = [];
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['not an object'];
  if (!ROADMAP_ID_RE.test(String(r.id))) out.push('id must be 1 to 40 lowercase letters, digits or dashes');
  if (typeof r.title !== 'string' || !r.title.trim()) out.push('title is empty');
  if (typeof r.summary === 'string' && r.summary.length > 500) out.push('summary is over 500 chars');
  if (!Array.isArray(r.nodes)) return [...out, 'nodes is not a list'];
  const ids = new Set();
  for (const n of r.nodes) {
    if (!n || typeof n.id !== 'string' || !ID_RE.test(n.id)) { out.push(`bad node id ${JSON.stringify(n?.id)}`); continue; }
    if (ids.has(n.id)) out.push(`${n.id} appears twice`);
    ids.add(n.id);
    if (!n.id.startsWith(`${r.id}.`)) out.push(`${n.id} does not start with ${r.id}.`);
    if (typeof n.order !== 'number' || !Number.isFinite(n.order)) out.push(`${n.id} order must be a number`);
    if ((n.prereqs ?? []).length > 20 || (n.aliases ?? []).length > 20) out.push(`${n.id} has over 20 prereqs or aliases`);
    if (typeof n.title !== 'string' || !n.title.trim()) out.push(`${n.id} has no title`);
    if (!KINDS.includes(n.kind)) out.push(`${n.id} kind must be milestone, topic or skill`);
    if (typeof n.blurb === 'string' && n.blurb.length > 280) out.push(`${n.id} blurb is over 280 chars`);
    for (const a of n.aliases ?? []) if (!ID_RE.test(a)) out.push(`${n.id} alias ${JSON.stringify(a)} is not a skill id`);
  }
  for (const n of r.nodes) {
    if (!n || typeof n.id !== 'string') continue;
    if (n.parent !== undefined && !ids.has(n.parent)) out.push(`${n.id} parent ${n.parent} is not in the roadmap`);
    for (const p of n.prereqs ?? []) if (!ids.has(p)) out.push(`${n.id} prereq ${p} is not in the roadmap`);
  }
  const next = new Map(r.nodes.filter((n) => typeof n?.id === 'string').map((n) => [n.id, n.prereqs ?? []]));
  const mark = new Map();
  const stack = [];
  const visit = (id) => {
    if (mark.get(id) === 2) return null;
    if (mark.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    mark.set(id, 1); stack.push(id);
    for (const p of next.get(id) ?? []) { if (!next.has(p)) continue; const f = visit(p); if (f) return f; }
    stack.pop(); mark.set(id, 2);
    return null;
  };
  for (const id of next.keys()) { const f = visit(id); if (f) { out.push(`prereq cycle: ${f.join(' > ')}`); break; } }
  return out;
}

// ---------- computation (twin of src/lib/roadmap-fill.ts) ----------

export function aliasIndex(roadmap) {
  const out = new Map();
  for (const n of roadmap.nodes) for (const a of n.aliases ?? []) {
    const list = out.get(a) ?? [];
    if (!list.includes(n.id)) list.push(n.id);
    out.set(a, list);
  }
  return out;
}

export function nodesOfLesson(lesson, roadmap, aliases = aliasIndex(roadmap)) {
  if (!lesson) return [];
  const known = new Set(roadmap.nodes.map((n) => n.id));
  const out = new Set();
  for (const id of lesson.nodes ?? []) if (known.has(id)) out.add(id);
  for (const s of lesson.skills ?? []) for (const id of aliases.get(s) ?? []) out.add(id);
  return [...out];
}

export function evidenceByNode(roadmap, exercises, links) {
  const known = new Set(roadmap.nodes.map((n) => n.id));
  const aliases = aliasIndex(roadmap);
  const seen = new Map();
  const rank = { new: 0, attempted: 1, done: 2 };
  const add = (node, key, state, tries, at) => {
    const per = seen.get(node) ?? new Map();
    const prev = per.get(key);
    per.set(key, { state: prev && rank[prev.state] > rank[state] ? prev.state : state, tries: Math.max(prev?.tries ?? 0, tries), at: later(prev?.at ?? null, at) });
    seen.set(node, per);
  };
  for (const ex of exercises) for (const node of nodesOfLesson(ex.lesson, roadmap, aliases)) add(node, ex.key, ex.state, ex.tries, ex.at);
  for (const l of links) {
    if (!known.has(l.node)) continue;
    const state = l.result === 'pass' ? 'done' : l.result === 'fail' || l.tries > 0 ? 'attempted' : 'new';
    add(l.node, `${l.host}~${l.exId}`, state, l.tries, l.at);
  }
  const out = new Map();
  for (const [node, per] of seen) {
    const e = { done: 0, attempted: 0, tries: 0, lastAt: null };
    for (const x of per.values()) {
      if (x.state === 'done') e.done++;
      if (x.state !== 'new') e.attempted++;
      e.tries += x.tries;
      e.lastAt = later(e.lastAt, x.at);
    }
    out.set(node, e);
  }
  return out;
}

export function treeOrder(roadmap) {
  const kids = new Map();
  const known = new Set(roadmap.nodes.map((n) => n.id));
  for (const n of roadmap.nodes) {
    const p = n.parent && known.has(n.parent) ? n.parent : undefined;
    kids.set(p, [...(kids.get(p) ?? []), n]);
  }
  const out = [];
  const done = new Set();
  const walk = (p) => {
    for (const n of [...(kids.get(p) ?? [])].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1))) {
      if (done.has(n.id)) continue;
      done.add(n.id); out.push(n); walk(n.id);
    }
  };
  walk(undefined);
  for (const n of roadmap.nodes) if (!done.has(n.id)) out.push(n);
  return out;
}

export function fillRoadmap({ roadmap, progress, exercises, links, checkin, now = Date.now() }) {
  const ordered = treeOrder(roadmap);
  const byId = new Map(roadmap.nodes.map((n) => [n.id, n]));
  const children = new Map();
  for (const n of ordered) if (n.parent && byId.has(n.parent)) children.set(n.parent, [...(children.get(n.parent) ?? []), n.id]);
  const evidence = evidenceByNode(roadmap, exercises, links);
  const empty = () => ({ done: 0, attempted: 0, tries: 0, lastAt: null });

  const state = new Map();
  for (const n of [...ordered].reverse()) {
    const p = progress[n.id];
    const kids = children.get(n.id) ?? [];
    const ev = evidence.get(n.id) ?? empty();
    let s;
    if (n.tailoring?.priority === 'skip' || p?.state === 'skip') s = 'skip';
    else if (p?.state === 'done') s = 'done';
    else if (kids.length) {
      const open = kids.filter((k) => state.get(k) !== 'skip');
      s = open.length && open.every((k) => state.get(k) === 'done') ? 'done'
        : p?.state === 'learning' || kids.some((k) => state.get(k) === 'done' || state.get(k) === 'learning') ? 'learning' : 'new';
    } else if (ev.done > 0) s = 'done';
    else if (p?.state === 'learning' || ev.attempted > 0) s = 'learning';
    else s = 'new';
    state.set(n.id, s);
  }
  const settled = (id) => !byId.has(id) || state.get(id) === 'done' || state.get(id) === 'skip';
  const allPrereqs = (n) => {
    const out = [];
    const seen = new Set();
    let cur = n;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      for (const p of cur.prereqs ?? []) if (!out.includes(p)) out.push(p);
      cur = cur.parent ? byId.get(cur.parent) : undefined;
    }
    return out;
  };

  const nodes = ordered.map((n) => {
    const ev = evidence.get(n.id) ?? empty();
    const s = state.get(n.id) ?? 'new';
    const pre = allPrereqs(n);
    const share = pre.length ? pre.filter(settled).length / pre.length : 1;
    const passRate = ev.attempted ? ev.done / ev.attempted : 0.5;
    const readiness = s === 'done' ? 1 : Math.round((0.6 * share + 0.4 * passRate) * 100) / 100;
    const doneAt = progress[n.id]?.state === 'done' ? progress[n.id].at : null;
    const since = later(doneAt, ev.done ? ev.lastAt : null);
    const review = s === 'done' && !(children.get(n.id)?.length) && !!since && now - Date.parse(since) > REVIEW_AFTER_MS;
    return { id: n.id, state: s, evidence: ev, readiness, review };
  });

  const frontier = ordered
    .filter((n) => !(children.get(n.id)?.length))
    .filter((n) => state.get(n.id) !== 'done' && state.get(n.id) !== 'skip')
    .filter((n) => allPrereqs(n).every(settled))
    .map((n) => n.id);

  const struggles = [];
  for (const l of links) {
    if (l.result !== 'pass' && l.tries >= STRUGGLE_TRIES && byId.has(l.node)) struggles.push({ exercise: `${l.host}~${l.exId}`, node: l.node, tries: l.tries, at: l.at });
  }
  const aliases = aliasIndex(roadmap);
  for (const ex of exercises) {
    if (ex.state === 'done' || ex.tries < STRUGGLE_TRIES) continue;
    for (const node of nodesOfLesson(ex.lesson, roadmap, aliases)) {
      if (!struggles.some((s) => s.exercise === ex.key && s.node === node)) struggles.push({ exercise: ex.key, node, tries: ex.tries, at: ex.at });
    }
  }
  struggles.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  const recentStruggles = struggles.slice(0, 5).map(({ exercise, node, tries }) => ({ exercise, node, tries }));
  const struggledRecently = new Set(struggles.filter((s) => s.at && now - Date.parse(s.at) < STRUGGLE_BREAK_MS).map((s) => s.node));

  const plan = new Set(checkin?.plan ?? []);
  const position = new Map(ordered.map((n, i) => [n.id, i]));
  const rankOf = (id) => [plan.has(id) ? 0 : 1, struggledRecently.has(id) ? 1 : 0, byId.get(id).tailoring?.priority === 'optional' ? 1 : 0, position.get(id) ?? 0];
  const cmp = (a, b) => {
    const ra = rankOf(a), rb = rankOf(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return 0;
  };
  const why = (id) => [plan.has(id) ? "in today's plan" : null, 'prereqs done', state.get(id) === 'learning' ? 'in progress' : 'not started',
    byId.get(id).tailoring?.priority === 'optional' ? 'optional' : 'core', struggledRecently.has(id) ? 'struggled recently, after a break' : null].filter(Boolean).join(', ');
  const suggestedNext = [...frontier].sort(cmp).map((id) => ({ id, why: why(id) }));
  for (const n of nodes) if (n.review) suggestedNext.push({ id: n.id, why: 'review' });

  return { roadmap: roadmap.id, nodes, frontier, recentStruggles, suggestedNext };
}

export function nearNodes(view, near) {
  if (!near) return view;
  const inside = (id) => id === near || id.startsWith(`${near}.`);
  return { ...view, nodes: view.nodes.filter((n) => inside(n.id)), frontier: view.frontier.filter(inside), recentStruggles: view.recentStruggles.filter((s) => inside(s.node)), suggestedNext: view.suggestedNext.filter((s) => inside(s.id)) };
}

export function streak(days, today) {
  const set = new Set(days);
  const step = (d) => { const t = new Date(`${d}T12:00:00Z`); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10); };
  let d = set.has(today) ? today : step(today);
  let n = 0;
  while (set.has(d)) { n++; d = step(d); }
  return n;
}

// ---------- stores ----------

// A folder of JSON files. Writes go through one queue and land by rename, so
// a reader never sees half a file and two writes never interleave.
function localStore(dir) {
  let queue = Promise.resolve();
  const serial = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };
  const file = (name) => path.join(dir, name);
  const read = async (name, fallback) => {
    try { return JSON.parse(await fs.readFile(file(name), 'utf8')); } catch (e) {
      if (e?.code === 'ENOENT') return fallback;
      throw new HttpError(500, `${file(name)} does not parse: ${e?.message ?? e}`);
    }
  };
  const write = async (name, value) => {
    await fs.mkdir(dir, { recursive: true });
    const tmp = file(`.${name}.${process.pid}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
    await fs.rename(tmp, file(name));
  };
  return {
    kind: 'local',
    async listRoadmaps() {
      const names = await fs.readdir(dir).catch(() => []);
      const out = [];
      for (const n of names.sort()) {
        const m = /^roadmap-([a-z0-9-]{1,40})\.json$/.exec(n);
        if (m) { const r = await read(n, null); if (r) out.push(r); }
      }
      return out;
    },
    getRoadmap: (id) => read(`roadmap-${id}.json`, null),
    putRoadmap: (r, expected) => serial(async () => {
      const cur = await read(`roadmap-${r.id}.json`, null);
      const have = cur?.version ?? 0;
      if (expected !== have) throw new HttpError(409, `stale version: sent ${expected}, stored ${have}`);
      const next = { ...r, version: have + 1, updatedAt: new Date().toISOString() };
      await write(`roadmap-${r.id}.json`, next);
      return next;
    }),
    getProgress: (rid) => read(`progress-${rid}.json`, {}),
    setProgress: (rid, node, entry) => serial(async () => {
      const p = await read(`progress-${rid}.json`, {});
      p[node] = entry;
      await write(`progress-${rid}.json`, p);
      return entry;
    }),
    listLinks: async (filter = {}) => Object.values(await read('links.json', {})).filter((l) => linkMatches(l, filter)),
    upsertLinks: (links) => serial(async () => {
      const all = await read('links.json', {});
      for (const l of links) all[`${l.node}~${l.host}~${l.exId}`] = l;
      await write('links.json', all);
      return links;
    }),
    listCheckins: () => read('checkins.json', {}),
    getCheckin: async (date) => (await read('checkins.json', {}))[date] ?? null,
    putCheckin: (date, c) => serial(async () => {
      const all = await read('checkins.json', {});
      all[date] = c;
      await write('checkins.json', all);
      return c;
    }),
  };
}

// filter: {node} | {roadmap} (every node under "<rid>.") | {exercise: "<host>~<exId>"} | {} (all, local only).
function linkMatches(l, f) {
  if (f.node) return l.node === f.node;
  if (f.roadmap) return String(l.node).startsWith(`${f.roadmap}.`);
  if (f.exercise) return `${l.host}~${l.exId}` === f.exercise;
  return true;
}

// The sync service's /v1 routes, same calls as the local store.
function cloudStore(c) {
  async function call(method, route, body) {
    const headers = { accept: 'application/json', authorization: `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetch(`${c.endpoint}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT), redirect: 'error' });
    } catch (e) {
      throw new HttpError(502, e?.name === 'TimeoutError' ? `the sync service gave no answer in ${TIMEOUT / 1000} s` : `cannot reach the sync service: ${e?.cause?.code ?? e?.message ?? e}`);
    }
    const data = await res.json().catch(() => null);
    if (res.ok) return data;
    if (res.status === 401) throw new HttpError(502, 'the sync service refused the username or password');
    if ([400, 404, 409, 413, 429].includes(res.status)) throw new HttpError(res.status, data?.error ?? `the sync service answered ${res.status}`);
    throw new HttpError(502, `the sync service answered ${res.status}${data?.error ? `: ${data.error}` : ''}`);
  }
  const orNull = (p) => p.catch((e) => { if (e?.code === 404) return null; throw e; });
  const enc = encodeURIComponent;
  // GET /v1/links needs exactly one filter and pages by key.
  async function links(filter) {
    const q = new URLSearchParams();
    if (filter.exercise) q.set('exercise', filter.exercise);
    else if (filter.node) q.set('node', filter.node);
    else if (filter.roadmap) q.set('roadmap', filter.roadmap);
    else throw new Error('links: pass node, roadmap or exercise');
    q.set('limit', '1000');
    const out = [];
    for (let page = 0; page < 20; page++) {
      const d = await call('GET', `/v1/links?${q}`);
      out.push(...(d?.links ?? []));
      if (!d?.next) break;
      q.set('after', d.next);
    }
    return out;
  }
  return {
    kind: 'cloud',
    call,
    // The list carries no nodes (id, title, summary, version, updatedAt, source, nodeCount).
    listRoadmaps: async () => (await call('GET', '/v1/roadmaps'))?.roadmaps ?? [],
    getRoadmap: (id) => orNull(call('GET', `/v1/roadmaps/${enc(id)}`)),
    // The service answers {ok, id, nodeCount, version, updatedAt}, not the roadmap.
    putRoadmap: async (r, expected) => {
      const d = await call('PUT', `/v1/roadmaps/${enc(r.id)}`, { ...r, version: expected });
      return { ...r, nodeCount: d.nodeCount, version: d.version, updatedAt: d.updatedAt };
    },
    getProgress: async (rid) => (await call('GET', `/v1/progress/${enc(rid)}`))?.nodes ?? {},
    setProgress: async (rid, node, entry) => { await call('POST', `/v1/progress/${enc(rid)}`, { node, ...entry }); return entry; },
    listLinks: (filter = {}) => links(filter),
    // One exercise per call: every link here shares host, exId, result, tries and at.
    upsertLinks: async (list) => {
      if (!list.length) return list;
      const [{ host, exId, result, tries, at }] = list;
      const d = await call('POST', '/v1/links', { nodes: list.map((l) => l.node), host, exId, result, tries, at });
      return d?.links ?? list;
    },
    // Newest first, one page of at most 400 days; keyed by date like the local file.
    listCheckins: async () => {
      const to = localDay();
      const from = localDay(new Date(Date.now() - 399 * 86_400_000));
      const d = await call('GET', `/v1/checkins?from=${from}&to=${to}`);
      return Object.fromEntries((d?.checkins ?? []).map((c) => [c.date, c]));
    },
    getCheckin: (date) => orNull(call('GET', `/v1/checkins/${enc(date)}`)),
    putCheckin: async (date, ch) => (await call('PUT', `/v1/checkins/${enc(date)}`, ch))?.checkin ?? ch,
  };
}

function syncConfig(s) {
  return {
    enabled: s['sync.enabled'] === true,
    endpoint: String(s['sync.endpoint'] ?? '').replace(/\/+$/, ''),
    username: String(s['sync.username'] ?? ''),
    password: String(s['sync.password'] ?? ''),
    host: String(s['sync.host'] ?? '') || defaultHost(),
  };
}

// The login leaves this host only over HTTPS; plain HTTP only to this machine.
function usableEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname));
  } catch { return false; }
}

// ---------- routes ----------

export function createRoadmaps(deps) {
  const { configHome, settings, offReason, sendJson, readBody, snapshotItems } = deps;
  // configHome is a getter: index.mjs declares its config folder further down
  // the module than this call, so reading it here would throw.
  let localCache = null;
  const local = () => (localCache ??= localStore(path.join(configHome(), 'roadmaps')));
  // endpoint|user → 'ok' | 'off' (no roadmap routes on that service, until restart)
  const probed = new Map();
  let lastNote = '';
  const note = (line) => { if (line !== lastNote) { lastNote = line; console.log(`[roadmaps] ${line}`); } };

  // The store for these settings: the cloud when sync is on and usable and
  // the service has roadmap routes; the local folder otherwise.
  async function storeFor(conf) {
    const c = syncConfig(conf);
    if (!c.enabled || !c.endpoint || !c.username || !c.password || !usableEndpoint(c.endpoint)) return { store: local(), host: HOST_RE.test(c.host) ? c.host : defaultHost() };
    const key = `${c.endpoint}|${c.username}`;
    const cloud = cloudStore(c);
    if (!probed.has(key)) {
      try {
        await cloud.call('GET', '/v1/roadmaps');
        probed.set(key, 'ok');
        note('roadmaps are read from and written to the sync service');
      } catch (e) {
        if (e?.code !== 404) throw e;
        probed.set(key, 'off');
        note('the sync service has no roadmap routes (older version); the local store serves roadmaps until restart');
      }
    }
    return { store: probed.get(key) === 'ok' ? cloud : local(), host: c.host };
  }

  // This host's exercises as evidence: key, state, tries, last activity and
  // the lesson card, with `nodes` read from lesson.json (the cleaned card
  // keeps `skills` only).
  async function localEvidence(host) {
    const items = await snapshotItems().catch(() => []);
    const out = [];
    for (const i of items) {
      const lesson = i.lesson ? { ...i.lesson } : null;
      const nodes = await lessonNodes(i.path);
      const merged = nodes.length ? { ...(lesson ?? {}), nodes } : lesson;
      out.push({
        key: `${host}~${i.id}`, state: i.state ?? 'new', tries: i.attempts ?? 0, at: i.updatedAt ?? null, lesson: merged,
        finishedDates: i.finishedDates ?? [],
      });
    }
    return out;
  }

  async function lessonNodes(exAbs) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(exAbs, '.grade', 'lesson.json'), 'utf8'));
      return Array.isArray(raw?.nodes) ? raw.nodes.filter((n) => typeof n === 'string' && ID_RE.test(n)).slice(0, 8) : [];
    } catch { return []; }
  }

  async function viewOf(store, host, roadmap, checkin) {
    const [progress, links, exercises] = await Promise.all([store.getProgress(roadmap.id), store.listLinks({ roadmap: roadmap.id }), localEvidence(host)]);
    return { progress, links, view: fillRoadmap({ roadmap, progress, exercises, links, checkin }) };
  }

  const need = (cond, msg) => { if (!cond) throw new HttpError(400, msg); };

  async function apiList({ store }) {
    const roadmaps = await store.listRoadmaps();
    const out = [];
    for (const r of roadmaps) {
      const p = await store.getProgress(r.id);
      // The cloud list carries nodeCount but no nodes: count every progress entry then.
      const ids = r.nodes ? new Set(r.nodes.map((n) => n.id)) : null;
      const counts = { done: 0, learning: 0, skip: 0 };
      for (const [id, e] of Object.entries(p)) if ((!ids || ids.has(id)) && e?.state in counts) counts[e.state]++;
      out.push({ id: r.id, title: r.title, source: r.source, version: r.version, updatedAt: r.updatedAt, nodes: ids ? ids.size : r.nodeCount ?? 0, progress: counts });
    }
    return { roadmaps: out };
  }

  async function getOr404(store, id) {
    need(ROADMAP_ID_RE.test(id), 'bad roadmap id');
    const r = await store.getRoadmap(id);
    if (!r) throw new HttpError(404, `no roadmap ${id}`);
    return r;
  }

  async function apiGet({ store, host }, id) {
    const roadmap = await getOr404(store, id);
    const { progress, links, view } = await viewOf(store, host, roadmap, null);
    const linkCount = new Map();
    for (const l of links) linkCount.set(l.node, (linkCount.get(l.node) ?? 0) + 1);
    return { roadmap, progress, nodes: view.nodes.map((n) => ({ id: n.id, state: n.state, readiness: n.readiness, review: n.review, links: linkCount.get(n.id) ?? 0 })) };
  }

  async function apiPut({ store }, id, body) {
    need(ROADMAP_ID_RE.test(id), 'bad roadmap id');
    need(body && typeof body === 'object', 'body must be a roadmap');
    const expected = body.version ?? 0;
    need(Number.isInteger(expected) && expected >= 0, 'version must be the version you read (0 for a new roadmap)');
    const r = { id, title: body.title, summary: String(body.summary ?? ''), source: ['builtin', 'agent', 'owner'].includes(body.source) ? body.source : 'agent', nodes: body.nodes };
    need(r.source !== 'builtin' && id !== 'skills', 'builtin roadmaps (and the id skills) are read-only');
    if (body.id !== undefined && body.id !== id) throw new HttpError(400, `body id ${body.id} is not ${id}`);
    const problems = roadmapProblems(r);
    if (problems.length) throw new HttpError(400, problems.slice(0, 20).join('; '));
    if (Buffer.byteLength(JSON.stringify(r)) > MAX_ROADMAP_BYTES) throw new HttpError(413, 'a roadmap is capped at 512 KB');
    return { roadmap: await store.putRoadmap(r, expected) };
  }

  async function apiProgress({ store }, id, body) {
    const roadmap = await getOr404(store, id);
    need(typeof body?.node === 'string' && roadmap.nodes.some((n) => n.id === body.node), `node must be a node of ${id}`);
    need(STATES.includes(body.state), 'state must be done, learning or skip');
    const source = body.source ?? 'manual';
    need(SOURCES.includes(source), 'source must be exercise, manual or agent');
    const entry = { state: body.state, at: new Date().toISOString(), source };
    await store.setProgress(id, body.node, entry);
    return { node: body.node, entry };
  }

  async function apiNodeExercises({ store }, nodeId) {
    need(ID_RE.test(nodeId), 'bad node id');
    const links = await store.listLinks({ node: nodeId });
    links.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    return { node: nodeId, exercises: links };
  }

  // Link one exercise to nodes. A pass on a node with no other open linked
  // exercise moves it to done, source exercise, unless it is already done.
  async function apiLink({ store, host: ownHost }, body) {
    const nodes = Array.isArray(body?.nodes) ? body.nodes : typeof body?.node === 'string' ? [body.node] : [];
    need(nodes.length > 0 && nodes.length <= 20 && nodes.every((n) => typeof n === 'string' && ID_RE.test(n)), 'nodes must be 1 to 20 node ids');
    const host = body.host ?? ownHost;
    need(HOST_RE.test(host), 'host must be lowercase letters, digits and dashes, at most 40');
    need(typeof body.exId === 'string' && EX_ID_RE.test(body.exId), 'exId must be 16 lowercase hex characters');
    const result = body.result ?? 'open';
    need(RESULTS.includes(result), 'result must be pass, fail or open');
    const tries = body.tries ?? 0;
    need(Number.isInteger(tries) && tries >= 0, 'tries must be a whole number');
    const at = new Date().toISOString();
    // Tries never go down; one value for every node so the cloud takes it in one call.
    const prev = await store.listLinks({ exercise: `${host}~${body.exId}` });
    const most = Math.max(tries, ...prev.map((l) => l.tries ?? 0));
    const links = [...new Set(nodes)].map((node) => ({ node, host, exId: body.exId, blueprint: `${host}~${body.exId}`, result, tries: most, at }));
    await store.upsertLinks(links);
    const done = [];
    if (result === 'pass') {
      for (const node of nodes) {
        const onNode = await store.listLinks({ node });
        const otherOpen = onNode.some((l) => !(l.host === host && l.exId === body.exId) && l.result === 'open');
        if (otherOpen) continue;
        const rid = rootOf(node);
        if (!ROADMAP_ID_RE.test(rid)) continue;
        const roadmap = await store.getRoadmap(rid);
        if (!roadmap?.nodes?.some((n) => n.id === node)) continue;
        const progress = await store.getProgress(rid);
        if (progress[node]?.state === 'done') continue;
        await store.setProgress(rid, node, { state: 'done', at, source: 'exercise' });
        done.push(node);
      }
    }
    return { links, done };
  }

  function cleanCheckin(body) {
    need(body && typeof body === 'object', 'body must be a check-in');
    need(Number.isInteger(body.energy) && body.energy >= 1 && body.energy <= 5, 'energy must be 1 to 5');
    const minutes = (v, name) => { const n = v ?? 0; need(Number.isInteger(n) && n >= 0 && n <= 1440, `${name} must be 0 to 1440`); return n; };
    const plan = body.plan ?? [];
    need(Array.isArray(plan) && plan.length <= 10 && plan.every((n) => typeof n === 'string' && ID_RE.test(n)), 'plan must be up to 10 node ids');
    const out = { energy: body.energy, minutesPlanned: minutes(body.minutesPlanned, 'minutesPlanned'), minutesDone: minutes(body.minutesDone, 'minutesDone'), note: String(body.note ?? '').slice(0, 2000), plan };
    if (typeof body.summary === 'string' && body.summary) out.summary = body.summary.slice(0, 2000);
    return out;
  }

  async function apiCheckinGet({ store }, date) {
    need(DATE_RE.test(date), 'date must be YYYY-MM-DD');
    return { date, checkin: await store.getCheckin(date) };
  }

  async function apiCheckinPut({ store }, date, body) {
    need(DATE_RE.test(date), 'date must be YYYY-MM-DD');
    return { date, checkin: await store.putCheckin(date, cleanCheckin(body)) };
  }

  async function apiToday({ store, host }, q) {
    const date = localDay();
    const only = q.get('roadmap');
    const [checkins, exercises, listed] = await Promise.all([store.listCheckins(), localEvidence(host), store.listRoadmaps()]);
    // The cloud list has no nodes and links are read per roadmap.
    const roadmaps = [];
    const links = [];
    for (const r of listed) {
      if (only && r.id !== only) continue;
      const full = r.nodes ? r : await store.getRoadmap(r.id);
      if (!full) continue;
      roadmaps.push(full);
      links.push(...(await store.listLinks({ roadmap: r.id })));
    }
    const checkin = checkins[date] ?? null;
    const days = new Set(Object.keys(checkins));
    for (const l of links) if (l.result === 'pass') { const d = dayOf(l.at); if (d) days.add(d); }
    for (const ex of exercises) for (const d of ex.finishedDates) days.add(d);
    const lists = [];
    for (const roadmap of roadmaps) {
      const progress = await store.getProgress(roadmap.id);
      const view = fillRoadmap({ roadmap, progress, exercises, links, checkin });
      lists.push(view.suggestedNext.map((s) => ({ roadmap: roadmap.id, ...s })));
    }
    // Planned nodes first, then one from each roadmap in turn.
    const plan = new Set(checkin?.plan ?? []);
    const picked = [];
    const take = (s) => { if (picked.length < 3 && !picked.some((p) => p.id === s.id)) picked.push(s); };
    for (const list of lists) for (const s of list) if (plan.has(s.id)) take(s);
    for (let i = 0; picked.length < 3 && lists.some((l) => l.length > i); i++) for (const list of lists) if (list[i]) take(list[i]);
    const suggested = picked.map((s) => ({ ...s, open: links.filter((l) => l.node === s.id && l.result === 'open') }));
    return { date, checkin, streak: streak(days, date), suggested };
  }

  async function apiLearner({ store, host }, q) {
    const rid = q.get('roadmap') ?? '';
    const roadmap = await getOr404(store, rid);
    const checkin = await store.getCheckin(localDay());
    const { view } = await viewOf(store, host, roadmap, checkin);
    return nearNodes(view, q.get('near'));
  }

  const json = async (req) => {
    const raw = (await readBody(req)).toString('utf8');
    if (!raw.trim()) return {};
    try { return JSON.parse(raw); } catch { throw new HttpError(400, 'the body is not JSON'); }
  };

  // → true when the request was one of the routes above. Like sync, every
  // route needs exercises.enabled: roadmaps live on the exercises home tab.
  async function route(req, res, url) {
    const p = url.pathname;
    const m = req.method;
    let handler = null;
    let seg;
    if (p === '/api/roadmaps' && m === 'GET') handler = (ctx) => apiList(ctx);
    else if ((seg = /^\/api\/roadmaps\/([^/]+)$/.exec(p)) && m === 'GET') handler = (ctx) => apiGet(ctx, decodeURIComponent(seg[1]));
    else if (seg && m === 'PUT') handler = async (ctx) => apiPut(ctx, decodeURIComponent(seg[1]), await json(req));
    else if ((seg = /^\/api\/roadmaps\/([^/]+)\/progress$/.exec(p)) && m === 'POST') handler = async (ctx) => apiProgress(ctx, decodeURIComponent(seg[1]), await json(req));
    else if ((seg = /^\/api\/nodes\/([^/]+)\/exercises$/.exec(p)) && m === 'GET') handler = (ctx) => apiNodeExercises(ctx, decodeURIComponent(seg[1]));
    else if (p === '/api/links' && m === 'POST') handler = async (ctx) => apiLink(ctx, await json(req));
    else if ((seg = /^\/api\/checkins\/([^/]+)$/.exec(p)) && m === 'GET') handler = (ctx) => apiCheckinGet(ctx, decodeURIComponent(seg[1]));
    else if (seg && m === 'PUT') handler = async (ctx) => apiCheckinPut(ctx, decodeURIComponent(seg[1]), await json(req));
    else if (p === '/api/today' && m === 'GET') handler = (ctx) => apiToday(ctx, url.searchParams);
    else if (p === '/api/learner' && m === 'GET') handler = (ctx) => apiLearner(ctx, url.searchParams);
    if (!handler) return false;
    try {
      const conf = await settings();
      if (!conf['exercises.enabled']) throw new HttpError(403, offReason(conf, 'exercises.enabled'));
      sendJson(res, 200, await handler(await storeFor(conf)));
    } catch (e) {
      sendJson(res, e instanceof HttpError ? e.code : 500, { error: String(e?.message ?? e) });
    }
    return true;
  }

  return { route };
}
