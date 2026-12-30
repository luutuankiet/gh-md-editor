// What the Map keeps on this host, in <config>/map/:
//   guesses.json  links and principles an agent guessed; replaced only by `gh-md-editor guesses <file>`
//   state.json    the reader's pins, settings and corrections (MapState in src/lib/map-types.ts)
//
//   GET   /api/map        → {guesses, guessesProblem, state, stateProblem}
//   PATCH /api/map/state  {pins: {id: Pin|null}, settings: {key: value|null}, main: {id: parent|null},
//                          remove: [{from, to, kind?, on}]} → {state}
//
// A missing file is normal. A broken one is reported and never written over.
// Changes come by key, never as a whole state, so two windows that save at once
// keep each other's pins. index.mjs passes in what it owns; this file never imports it.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_PATCH = 1024 * 1024;
const MAX_GUESSES = 10 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_ID = 500;
const MAX_OFFSET = 1e6;
const EDGE_KINDS = ['in', 'trains', 'shows', 'needs', 'route'];
const NUMBER_SETTINGS = ['hold', 'center', 'repel', 'link', 'linkDistance', 'nodeSize', 'linkThickness', 'labelZoom'];
const SWITCH_SETTINGS = ['showPrinciples', 'showGuesses', 'onlyMatches', 'practiceColours'];
const LOCK_STALE_MS = 3000;
const LOCK_WAIT_MS = 6000; // longer than LOCK_STALE_MS, so a save outlives the lock of a killed process

class HttpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
class LockLost extends Error {}

const emptyState = () => ({ version: 1, pins: {}, settings: {}, overrides: { version: 1, remove: [], main: {} } });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID && v !== '__proto__';
const isOffset = (v) => Number.isFinite(v) && Math.abs(v) <= MAX_OFFSET;

// ---------- one writer at a time, across processes

// Every workspace has its own server process and all share this folder, so an
// in-process queue is not enough. The lock goes stale by age, not by pid: a pid
// says nothing across containers that share a home.
async function takeLock(lock) {
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await fs.writeFile(lock, token, { flag: 'wx', mode: 0o600 });
      return token;
    } catch (e) { if (e?.code !== 'EEXIST') throw e; }
    const seen = await fs.stat(lock).catch(() => null);
    // Math.abs: a clock set back must not make a lock last for hours.
    if (seen && Math.abs(Date.now() - seen.mtimeMs) > LOCK_STALE_MS) await removeStale(lock, seen, token);
    if (Date.now() > deadline) throw new HttpError(503, 'another gh-md-editor is saving the Map; try again');
    await sleep(15 + Math.random() * 25);
  }
}

// Two processes can both see the same stale lock, and the slower one would then
// remove the faster one's new lock. So move it aside, look, and put it back.
async function removeStale(lock, seen, token) {
  const aside = `${lock}.${token}.tmp`;
  try { await fs.rename(lock, aside); } catch { return; }
  const got = await fs.stat(aside).catch(() => null);
  if (got && (got.ino !== seen.ino || got.mtimeMs !== seen.mtimeMs)) await fs.link(aside, lock).catch(() => {});
  await fs.unlink(aside).catch(() => {});
}

const holds = async (lock, token) => (await fs.readFile(lock, 'utf8').catch(() => null)) === token;

// Runs `work(save)` under the lock of `file`. `save(target, text)` replaces a
// file in one step, or throws LockLost when the lock was taken over (a laptop
// that slept, a very slow disk); then `work` runs again from a fresh read.
export async function locked(file, work) {
  const lock = `${file}.lock`;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let tries = 0; tries < 3; tries++) {
    const token = await takeLock(lock);
    const save = async (target, text) => {
      const tmp = `${target}.${token}.tmp`;
      try {
        const handle = await fs.open(tmp, 'w', 0o600);
        try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
        if (!(await holds(lock, token))) throw new LockLost();
        await fs.rename(tmp, target);
      } catch (e) { await fs.unlink(tmp).catch(() => {}); throw e; }
    };
    try {
      await dropLeftovers(file);
      return await work(save);
    } catch (e) {
      if (!(e instanceof LockLost)) throw e;
    } finally {
      if (await holds(lock, token)) await fs.unlink(lock).catch(() => {});
    }
  }
  throw new HttpError(503, 'could not keep the lock on the Map files; try again');
}

// Half-written files of a process that was killed while saving.
async function dropLeftovers(file) {
  const dir = path.dirname(file);
  for (const name of await fs.readdir(dir)) {
    if (!name.startsWith(`${path.basename(file)}.`) || !name.endsWith('.tmp')) continue;
    const st = await fs.stat(path.join(dir, name)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) await fs.unlink(path.join(dir, name)).catch(() => {});
  }
}

// ---------- reading and checking

// → {value, problem}; both null when there is no file.
export async function readChecked(file, problemOf) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); } catch (e) {
    return e?.code === 'ENOENT' ? { value: null, problem: null } : { value: null, problem: `${file} cannot be read: ${e?.code ?? e}` };
  }
  let value;
  // The parser's own message quotes the file, and the file holds private titles.
  try { value = JSON.parse(text); } catch { return { value: null, problem: `${file} is not valid JSON` }; }
  const problem = problemOf(value);
  return problem ? { value: null, problem: `${file}: ${problem}` } : { value, problem: null };
}

const pinProblem = (p) => (isObject(p) && isId(p.parent) && isOffset(p.dx) && isOffset(p.dy) ? null : 'needs {parent, dx, dy}');

function settingProblem(key, value) {
  if (NUMBER_SETTINGS.includes(key)) return Number.isFinite(value) ? null : 'must be a number';
  if (SWITCH_SETTINGS.includes(key)) return typeof value === 'boolean' ? null : 'must be true or false';
  return 'is not a Map setting';
}

const removeProblem = (r) => (isObject(r) && isId(r.from) && isId(r.to) && (r.kind === undefined || EDGE_KINDS.includes(r.kind)) ? null : 'needs {from, to} and a known kind');

export function stateProblemOf(s) {
  if (!isObject(s)) return 'is not an object';
  if (s.version !== 1) return 'has a version this gh-md-editor does not know';
  if (!isObject(s.pins) || Object.values(s.pins).some(pinProblem)) return 'has a bad pin';
  // Unknown keys pass: a newer gh-md-editor may have saved them.
  if (!isObject(s.settings) || Object.entries(s.settings).some(([k, v]) => [...NUMBER_SETTINGS, ...SWITCH_SETTINGS].includes(k) && settingProblem(k, v))) return 'has a bad setting';
  const o = s.overrides;
  if (!isObject(o) || o.version !== 1 || !Array.isArray(o.remove) || o.remove.some(removeProblem) || !isObject(o.main) || !Object.values(o.main).every(isId)) return 'has a bad correction';
  return null;
}

// → the first thing wrong, by position and never by title, or null.
export function guessesProblemOf(g) {
  if (!isObject(g)) return 'is not an object';
  if (g.version !== 1) return '`version` must be 1';
  if (!Array.isArray(g.links)) return '`links` must be a list';
  const text = (v) => v === undefined || typeof v === 'string';
  const pair = (l) => isId(l.from) && isId(l.to) && l.from !== l.to;
  const checks = {
    links: (l) => (!pair(l) ? 'needs two different ids in `from` and `to`'
      : !EDGE_KINDS.includes(l.kind) ? `\`kind\` must be one of ${EDGE_KINDS.join(', ')}`
        : l.main !== undefined && typeof l.main !== 'boolean' ? '`main` must be true or false'
          : l.confidence !== undefined && !Number.isFinite(l.confidence) && !['high', 'medium', 'low'].includes(l.confidence) ? '`confidence` must be high, medium, low or a number'
            : text(l.reason) ? null : '`reason` must be text'),
    writtenMain: (l) => (pair(l) ? null : 'needs two different ids in `from` and `to`'),
    proposedSkills: (s) => (!isId(s.id) || typeof s.title !== 'string' ? 'needs `id` and `title`'
      : s.role !== undefined && !['area', 'skill'].includes(s.role) ? '`role` must be area or skill'
        : s.parent !== undefined && !isId(s.parent) ? '`parent` must be an id'
          : text(s.blurb) && text(s.why) ? null : '`blurb` and `why` must be text'),
    principles: (p) => (isId(p.id) && typeof p.title === 'string' && text(p.blurb) ? null : 'needs `id` and `title`'),
    unplaced: (u) => (isId(u.id) && text(u.why) ? null : 'needs `id`'),
  };
  for (const [name, check] of Object.entries(checks)) {
    const list = g[name];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > MAX_ENTRIES) return `\`${name}\` must be a list of at most ${MAX_ENTRIES}`;
    for (const [i, entry] of list.entries()) {
      const wrong = isObject(entry) ? check(entry) : 'is not an object';
      if (wrong) return `\`${name}\` entry ${i + 1}: ${wrong}`;
    }
  }
  for (const name of ['proposedSkills', 'principles']) {
    const ids = (g[name] ?? []).map((x) => x.id);
    const twice = ids.findIndex((id, i) => ids.indexOf(id) !== i);
    if (twice >= 0) return `\`${name}\` entry ${twice + 1}: its id is already used in the list`;
  }
  return null;
}

// ---------- changing the state

const need = (ok, message) => { if (!ok) throw new HttpError(400, message); };

function checkPatch(patch) {
  need(isObject(patch), 'the change must be an object');
  for (const key of Object.keys(patch)) need(['pins', 'settings', 'main', 'remove'].includes(key), `unknown change \`${key.slice(0, 40)}\``);
  const { pins = {}, settings = {}, main = {}, remove = [] } = patch;
  need(isObject(pins) && isObject(settings) && isObject(main), '`pins`, `settings` and `main` must be objects');
  need(Array.isArray(remove), '`remove` must be a list');
  for (const [id, pin] of Object.entries(pins)) need(isId(id) && (pin === null || !pinProblem(pin)), `pin ${id.slice(0, 80)} needs {parent, dx, dy} with finite numbers, or null`);
  for (const [key, value] of Object.entries(settings)) {
    const wrong = settingProblem(key, value === null && NUMBER_SETTINGS.includes(key) ? 0 : value === null ? false : value);
    need(!wrong, `setting ${key.slice(0, 40)} ${wrong}`);
  }
  for (const [id, parent] of Object.entries(main)) need(isId(id) && (parent === null || (isId(parent) && parent !== id)), `main ${id.slice(0, 80)} needs another item's id, or null`);
  for (const r of remove) need(!removeProblem(r) && typeof r.on === 'boolean', 'each `remove` entry needs {from, to, on} and a known kind');
  return { pins, settings, main, remove };
}

function merged(base, changes) {
  const entries = Object.fromEntries;
  const withChanges = (have, change) => entries(Object.entries({ ...have, ...change }).filter(([, v]) => v !== null));
  const pins = entries(Object.entries(changes.pins).map(([id, p]) => [id, p && { parent: p.parent, dx: p.dx, dy: p.dy }]));
  let remove = base.overrides.remove;
  for (const { from, to, kind, on } of changes.remove) {
    const same = (r) => r.from === from && r.to === to && r.kind === kind;
    if (!on) remove = remove.filter((r) => !same(r));
    else if (!remove.some(same)) remove = [...remove, kind === undefined ? { from, to } : { from, to, kind }];
  }
  return {
    ...base,
    pins: withChanges(base.pins, pins),
    settings: withChanges(base.settings, changes.settings),
    overrides: { ...base.overrides, remove, main: withChanges(base.overrides.main, changes.main) },
  };
}

export function createMapData({ configHome, settings, offReason, sendJson, readBody, sync = null }) {
  const guessesFile = () => path.join(configHome(), 'map', 'guesses.json');
  const stateFile = () => path.join(configHome(), 'map', 'state.json');
  let queue = Promise.resolve(); // this process's own saves wait here, not on the lock file

  async function apiGet() {
    const [guesses, state] = await Promise.all([readChecked(guessesFile(), guessesProblemOf), readChecked(stateFile(), stateProblemOf)]);
    return { guesses: guesses.value, guessesProblem: guesses.problem, state: state.value ?? emptyState(), stateProblem: state.problem };
  }

  async function apiPatch(req) {
    const raw = await readBody(req);
    if (raw.length > MAX_PATCH) throw new HttpError(413, 'the change is larger than 1 MB');
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'the body is not JSON'); }
    const changes = checkPatch(body);
    const file = stateFile();
    const run = queue.then(() => sync?.().restoreMissing('map-state')).then(() => locked(file, async (save) => {
      await sync?.().tellOutside('map-state');
      const { value, problem } = await readChecked(file, stateProblemOf);
      if (problem) throw new HttpError(409, `${problem}. Nothing was saved; repair or move the file.`);
      const base = value ?? emptyState();
      const state = merged(base, changes);
      const { pins, overrides } = state;
      if ([pins, overrides.main, overrides.remove].some((all) => Object.keys(all).length > MAX_ENTRIES)) throw new HttpError(413, `the Map keeps at most ${MAX_ENTRIES} pins and corrections`);
      if (JSON.stringify(state) !== JSON.stringify(base)) { await save(file, JSON.stringify(state, null, 2) + '\n'); await sync?.().markOwn('map-state'); }
      return { state };
    }));
    queue = run.catch(() => {});
    return run;
  }

  // → true when the request was one of the routes above.
  async function route(req, res, url) {
    const handler = url.pathname === '/api/map' && req.method === 'GET' ? apiGet
      : url.pathname === '/api/map/state' && req.method === 'PATCH' ? () => apiPatch(req) : null;
    if (!handler) return false;
    try {
      const conf = await settings();
      if (!conf['exercises.enabled']) throw new HttpError(403, offReason(conf, 'exercises.enabled'));
      sendJson(res, 200, await handler());
    } catch (e) {
      sendJson(res, Number.isInteger(e?.code) ? e.code : 500, { error: String(e?.message ?? e) });
    }
    return true;
  }

  return { route };
}

// ---------- installing guesses

// → the file's guesses. Throws when `source` is not valid.
export async function readGuesses(source) {
  const size = (await fs.stat(source)).size;
  if (size > MAX_GUESSES) throw new Error(`${source} is larger than ${MAX_GUESSES / 1024 / 1024} MB`);
  const { value, problem } = await readChecked(source, guessesProblemOf);
  if (problem) throw new Error(problem);
  return value;
}

// → {file, same, previous, broken}: `previous` and `broken` say where the file
// that was there went. Throws, with nothing changed, when `source` is not valid.
export async function installGuesses(configHome, source) {
  const value = await readGuesses(source);
  const file = path.join(configHome, 'map', 'guesses.json');
  const text = JSON.stringify(value, null, 2) + '\n';
  return locked(file, async (save) => {
    const current = await fs.readFile(file, 'utf8').catch((e) => { if (e?.code === 'ENOENT') return null; throw e; });
    if (current === text) return { file, same: true, previous: null, broken: null };
    let previous = null;
    let broken = null;
    if (current !== null) {
      // A broken file must not push out the last good one.
      const good = !(await readChecked(file, guessesProblemOf)).problem;
      const kept = path.join(path.dirname(file), good ? 'guesses.previous.json' : `guesses.broken-${Date.now()}.json`);
      await save(kept, current);
      if (good) previous = kept; else broken = kept;
    }
    await save(file, text);
    return { file, same: false, previous, broken };
  });
}
