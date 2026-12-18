// Fleet progress sync: an opt-in copy of this host's exercise progress in a
// small cloud service, so the home tab of every host can show them all.
//
//   GET  /api/sync/settings  → the sync.* settings, the password only as passwordSet
//   POST /api/sync/settings  {enabled, endpoint, username, password?, host, openUrl}
//   POST /api/sync/test      → {health, auth}: the service answers, and takes the login
//   GET  /api/sync/fleet     → {enabled, host, hosts, exercises, local, error}
//
// The page never holds the login: this file pushes this host's snapshot
// (PUT /v1/hosts/{host}/snapshot) and reads the fleet (GET /v1/fleet) for it.
// Nothing here may throw into a request or stop the server: a failed push is
// logged once per change of state and tried again on the next timer.
// index.mjs passes in what it owns; this file never imports it.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PUSH_DELAY = 10_000;       // after a change, so a burst of changes sends one snapshot
const FIRST_PUSH = 5_000;        // after start
const EVERY = 15 * 60_000;
const FLEET_TTL = 30_000;
const TIMEOUT = 10_000;
const BLUEPRINT_MAX = 32 * 1024;
const HOST_RE = /^[a-z0-9-]{1,40}$/;

class HttpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// os.hostname() as a host name the service accepts: `MacBook-Pro.local` → `macbook-pro`.
export const defaultHost = () => os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'host';

const dayOf = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function capped(file) {
  const buf = await fs.readFile(file).catch(() => null);
  return buf ? buf.subarray(0, BLUEPRINT_MAX).toString('utf8') : '';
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
  const { root, exercises, settings, saveSettings, offReason, sendJson, readBody, version } = deps;
  let pushTimer = null;
  let pushing = null;
  let again = false;
  let lastState = '';
  let lastPush = null; // { at, ok, error, upserted, markedDeleted }
  let fleetCache = null; // { key, at, value }

  // One line in the server log each time the outcome changes, never one per try.
  function note(state, line) {
    if (state === lastState) return;
    lastState = state;
    console.log(`[progress-sync] ${line}`);
  }

  async function call(c, method, route, body, auth = true) {
    const headers = { accept: 'application/json' };
    if (auth) headers.authorization = `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetch(`${c.endpoint}${route}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT), redirect: 'error',
      });
    } catch (e) {
      throw new Error(e?.name === 'TimeoutError' ? `no answer in ${TIMEOUT / 1000} s` : `cannot reach the service: ${e?.cause?.code ?? e?.message ?? e}`);
    }
    const data = await res.json().catch(() => null);
    if (res.status === 401) throw new Error('the service refused the username or password');
    if (!res.ok) throw new Error(`the service answered ${res.status}${data?.error ? `: ${data.error}` : ''}`);
    return data;
  }

  // This host's exercises in the shape of API v1. Each also carries the
  // `clientPath` the page opens it by; that one is never sent.
  async function snapshotItems() {
    const [{ items }, recs] = await Promise.all([exercises.listAll('.', false), exercises.records.all()]);
    const out = [];
    for (const i of items) {
      if (i.missing) continue;
      const real = await fs.realpath(path.resolve(root, i.path)).catch(() => null);
      if (!real) continue;
      const stat = await fs.stat(real).catch(() => null);
      const created = stat ? (stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs) : null;
      const day = i.doneAt ? dayOf(i.doneAt) : null;
      out.push({
        id: createHash('sha1').update(real).digest('hex').slice(0, 16),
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
        clientPath: i.path,
        firstTry: i.firstTry === true,
      });
    }
    return out;
  }

  async function push() {
    const c = configOf(await settings());
    if (!c.enabled) return;
    const problem = configProblem(c);
    if (problem) {
      note(`config:${problem}`, `not syncing: ${problem}`);
      return;
    }
    try {
      const items = await snapshotItems();
      const exercisesOut = await Promise.all(items.map(async ({ clientPath, firstTry, ...e }) => ({
        ...e,
        blueprint: { readme: await capped(path.join(e.path, 'README.md')), task: await capped(path.join(e.path, '.grade', 'task.md')) },
      })));
      const body = { host: c.host, openUrl: c.openUrl, serverVersion: version, sentAt: new Date().toISOString(), exercises: exercisesOut };
      const reply = await call(c, 'PUT', `/v1/hosts/${encodeURIComponent(c.host)}/snapshot`, body);
      lastPush = { at: body.sentAt, ok: true, error: null, upserted: reply?.upserted ?? null, markedDeleted: reply?.markedDeleted ?? null };
      fleetCache = null;
      note('ok', `pushed ${exercisesOut.length} exercises of ${c.host} to ${new URL(c.endpoint).host}`);
    } catch (e) {
      const error = String(e?.message ?? e);
      lastPush = { at: new Date().toISOString(), ok: false, error, upserted: null, markedDeleted: null };
      note(`fail:${error}`, `push failed: ${error}`);
    }
  }

  // Pushes never overlap; a change during a push sends one more after it.
  function pushNow() {
    if (pushing) { again = true; return pushing; }
    pushing = push().catch(() => {}).finally(() => {
      pushing = null;
      if (again) { again = false; void pushNow(); }
    });
    return pushing;
  }

  function changed() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => void pushNow(), PUSH_DELAY);
    pushTimer.unref?.();
  }

  function start() {
    setTimeout(() => void pushNow(), FIRST_PUSH).unref();
    setInterval(() => void pushNow(), EVERY).unref();
  }

  async function fleet(c) {
    const key = `${c.endpoint}|${c.username}|${c.password}`;
    if (fleetCache?.key === key && Date.now() - fleetCache.at < FLEET_TTL) return fleetCache.value;
    const value = await call(c, 'GET', '/v1/fleet');
    fleetCache = { key, at: Date.now(), value };
    return value;
  }

  async function apiFleet() {
    const c = configOf(await settings());
    if (!c.enabled) return { enabled: false };
    const problem = configProblem(c);
    const local = await snapshotItems().catch(() => []);
    const base = { enabled: true, host: c.host, local, lastPush, hosts: [], exercises: [] };
    if (problem) return { ...base, error: problem };
    try {
      const f = await fleet(c);
      // This host's own rows come back from the cloud too; the local ones are fresher.
      const hosts = (Array.isArray(f?.hosts) ? f.hosts : []).filter((h) => h?.host !== c.host);
      const rows = (Array.isArray(f?.exercises) ? f.exercises : []).filter((e) => e?.host && e.host !== c.host);
      return { ...base, hosts, exercises: rows, error: null };
    } catch (e) {
      return { ...base, error: String(e?.message ?? e) };
    }
  }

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
      out.auth = `ok, ${f?.hosts?.length ?? 0} hosts and ${f?.exercises?.length ?? 0} exercises stored`;
      out.ok = true;
    } catch (e) {
      out.error = String(e?.message ?? e);
    }
    return out;
  }

  async function jsonBody(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'content-type must be application/json');
    let body = null;
    try { body = JSON.parse(String(await readBody(req))); } catch { throw new HttpError(400, 'invalid JSON body'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'expected an object');
    return body;
  }

  const routes = {
    'GET /api/sync/settings': apiSettingsGet,
    'POST /api/sync/settings': apiSettingsSave,
    'POST /api/sync/test': apiTest,
    'GET /api/sync/fleet': apiFleet,
  };

  // → true when the request was one of the routes above. Every route needs
  // exercises.enabled: sync lives on the exercises home tab.
  async function route(req, res, url) {
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return false;
    try {
      const conf = await settings();
      if (!conf['exercises.enabled']) throw new HttpError(403, offReason(conf, 'exercises.enabled'));
      sendJson(res, 200, await handler(req.method === 'GET' ? url.searchParams : await jsonBody(req)));
    } catch (e) {
      sendJson(res, e instanceof HttpError ? e.code : 500, { error: String(e?.message ?? e) });
    }
    return true;
  }

  return { route, changed, start, pushNow, snapshotItems };
}
