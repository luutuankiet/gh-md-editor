// Focus sessions, and the sync of what the learner owns between hosts.
//
//   GET   /api/focus → {sessions: {id: FocusSession}, active: id|null, sync: {state, message, at}}
//         ?was=<id> adds was: 'removed' | 'unknown', for an id that is not in `sessions`
//   PATCH /api/focus {sessions?: {id: FocusSession|null}, active?: id|null, expect?: {id: updatedAt}} → the same shape
//        A saved session may be sent in part ({notes} or {items}); what is left out is kept.
//        `expect`: the `updatedAt` the sender last read. Any other value now is a 409, and nothing is saved.
//        `purpose`, `concepts`, `by`, `query` and `partOf` are optional; null removes one.
//        `updatedAt` and `notesAt` are the server's; notes merge apart from the rest.
//        sync.state: off | waiting | ok | old-service | error
//
// Three files in <config>/map/ sync: state.json (pins and corrections, never settings),
// guesses.json and focus.json. They keep their own format and know nothing of sync.
// sync.json, the ledger, holds for every entry its value and when it changed ({t, v} or
// {t, gone: true}). A pass compares each file with the ledger: what differs was changed on
// this host, by whatever wrote the file (this server, the CLI, an older gh-md-editor).
// Two ledgers merge entry by entry: the later `t` wins.
// Each document in the ledger also names its `account` ([endpoint, username]; none before the
// first sync) and `seen`, the time of the file when it was last compared.
// index.mjs passes in what it owns; this file never imports it.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { guessesProblemOf, locked, readChecked, stateProblemOf } from './map-data.mjs';

const AFTER_SAVE_MS = 1500;
const TELL_EVERY_MS = 3000;     // open pages hear of another program's change this soon
const LOOK_EVERY_MS = 60_000;   // for changes made by the CLI or another server
const FRESH_MS = 20_000;        // a page that reads asks the service at most this often
const PUT_TRIES = 5;
const MAX_BODY = 1024 * 1024;
const MAX_SESSIONS = 5000;
const MAX_ITEMS = 5000;
const MAX_NOTES = 20_000;
const MAX_CONCEPTS = 50;
const MAX_PURPOSE = 1000;
const MAX_QUERY = 1000;
const SOURCE_KINDS = ['node', 'roadmap', 'set', 'custom'];
const GUESS_LISTS = ['links', 'writtenMain', 'proposedSkills', 'principles', 'unplaced'];

class HttpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isExerciseIds = (v) => Array.isArray(v) && v.length <= MAX_ITEMS && v.every((i) => isText(i, 500) && i.startsWith('ex:'));
const isTime = (v) => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));

// The same text for the same value, whatever the order of its keys.
function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? 'null';
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canon(value[k])}`).join(',')}}`;
}

// ---------- focus sessions

export const SESSION_ID = /^[A-Za-z0-9_-]{1,80}$/;

function sessionProblem(id, s) {
  if (!SESSION_ID.test(id)) return 'its id must be 1 to 80 letters, digits, - or _';
  if (!isObject(s) || s.id !== id) return '`id` must equal its key';
  if (!isText(s.title, 300)) return '`title` must be 1 to 300 characters';
  if (!isObject(s.source) || !SOURCE_KINDS.includes(s.source.kind)) return '`source.kind` must be node, roadmap, set or custom';
  if (s.source.id !== null && !isText(s.source.id, 500)) return '`source.id` must be an id or null';
  if (s.source.kind === 'set' && (s.source.id === null || s.source.id.includes('/'))) return 'the `source.id` of a set must be its folder name, as in ex:<folder>/<name>, not a path';
  if (!isExerciseIds(s.items)) return `\`items\` must be at most ${MAX_ITEMS} ids like ex:<folder>/<name>`;
  if (!isTime(s.createdAt) || !isTime(s.updatedAt)) return '`createdAt` and `updatedAt` must be ISO times';
  if (s.endedAt !== null && !isTime(s.endedAt)) return '`endedAt` must be an ISO time or null';
  if (s.pausedAt !== undefined && !isTime(s.pausedAt)) return '`pausedAt` must be an ISO time';
  return planProblem(s) ?? notesProblem(s);
}

// What a planned session may also say. A session made on a page has none of it.
const PLAN_FIELDS = ['purpose', 'concepts', 'by', 'query', 'partOf'];

function planProblem({ id, purpose = null, concepts = null, by = null, query = null, partOf = null }) {
  if (purpose !== null && !isText(purpose, MAX_PURPOSE)) return `\`purpose\` must be 1 to ${MAX_PURPOSE} characters`;
  if (query !== null && !isText(query, MAX_QUERY)) return `\`query\` must be 1 to ${MAX_QUERY} characters`;
  if (partOf !== null && (typeof partOf !== 'string' || !SESSION_ID.test(partOf) || partOf === id)) return '`partOf` must be the id of another session';
  if (by !== null && !isMaker(by)) return '`by` must be {kind: "agent", name}, the name 1 to 80 characters without / or \\';
  if (concepts === null) return null;
  if (!Array.isArray(concepts) || concepts.length > MAX_CONCEPTS) return `\`concepts\` must be a list of at most ${MAX_CONCEPTS}`;
  for (const [n, concept] of concepts.entries()) {
    const wrong = conceptProblem(concept);
    if (wrong) return `concept ${n + 1}: ${wrong}`;
  }
  return null;
}

// No other key: this syncs to every host, and must not carry a chat id, a host or a path.
const isMaker = (by) => isObject(by) && by.kind === 'agent' && isText(by.name, 80) && !/[\\/]/.test(by.name) && Object.keys(by).length === 2;

function conceptProblem(c) {
  if (!isObject(c)) return 'must be {node, title, why, items}';
  if (c.node !== null && !isText(c.node, 500)) return '`node` must be a map id, or null when it is not on the map';
  if (!isText(c.title, 300)) return '`title` must be 1 to 300 characters';
  if (typeof c.why !== 'string' || c.why.length > 300) return '`why` must be text of at most 300 characters';
  return isExerciseIds(c.items) ? null : `\`items\` must be at most ${MAX_ITEMS} ids like ex:<folder>/<name>`;
}

function notesProblem(s) {
  if (typeof s.notes !== 'string') return '`notes` must be text';
  if (s.notes.length > MAX_NOTES) return `\`notes\` holds ${s.notes.length} characters; at most ${MAX_NOTES} are kept`;
  return s.notesAt === null || isTime(s.notesAt) ? null : '`notesAt` must be an ISO time or null';
}

const withoutNotes = ({ notes, notesAt, ...rest }) => rest;
const withoutTime = ({ updatedAt, ...rest }) => rest;

// The saved session after what a page sent. Each half is stamped only when it changed.
function patched(id, had, sent) {
  if (!isObject(sent)) throw new HttpError(400, `session ${id.slice(0, 80)}: must be an object or null`);
  const now = new Date().toISOString();
  const base = had ?? { notes: '', notesAt: null, endedAt: null, createdAt: now };
  const next = { ...base, ...sent, updatedAt: base.updatedAt ?? now, notesAt: base.notesAt };
  for (const field of PLAN_FIELDS) if (next[field] === null) delete next[field];
  if (canon(withoutTime(withoutNotes(next))) !== canon(withoutTime(withoutNotes(base)))) next.updatedAt = now;
  if (next.notes !== base.notes) next.notesAt = now;
  const wrong = sessionProblem(id, next);
  if (wrong) throw new HttpError(400, `session ${id.slice(0, 80)}: ${wrong}`);
  return next;
}

const emptyFocus = () => ({ version: 1, sessions: {}, active: null });

function focusProblemOf(f) {
  if (!isObject(f) || f.version !== 1 || !isObject(f.sessions)) return 'is not a focus file this gh-md-editor knows';
  if (f.active !== null && !SESSION_ID.test(f.active)) return 'has a bad active session';
  return Object.entries(f.sessions).some(([id, s]) => sessionProblem(id, s)) ? 'has a bad session' : null;
}

// The saved sessions, for a reader outside a server: no sync starts.
export async function readFocusFile(configHome) {
  const { value, problem } = await readChecked(path.join(configHome, 'map', 'focus.json'), focusProblemOf);
  return { value: value ?? emptyFocus(), problem };
}

// ---------- files as entries, and back
// `read(value)` → Map of key → {v, n?}; `write(base, entries)` → the file's value.

const keysOf = (entries, prefix) => entries.filter(([key]) => key.startsWith(prefix)).map(([key, e]) => [key.slice(prefix.length), e.v]);

function joinNotes(sessions, notes) {
  const notesOf = new Map(notes);
  return Object.fromEntries(sessions.map(([id, s]) => [id, { ...s, notes: '', notesAt: null, ...notesOf.get(id) }]));
}

const DOCS = {
  'map-state': {
    file: 'state.json',
    problemOf: stateProblemOf,
    empty: () => ({ version: 1, pins: {}, settings: {}, overrides: { version: 1, remove: [], main: {} } }),
    read(state) {
      const out = new Map();
      for (const [id, pin] of Object.entries(state.pins)) out.set(`pin|${id}`, { v: pin });
      for (const [id, parent] of Object.entries(state.overrides.main)) out.set(`main|${id}`, { v: parent });
      for (const cut of state.overrides.remove) out.set(`cut|${JSON.stringify([cut.from, cut.to, cut.kind ?? null])}`, { v: cut });
      return out;
    },
    write: (base, entries) => ({
      ...base,
      pins: Object.fromEntries(keysOf(entries, 'pin|')),
      overrides: { ...base.overrides, main: Object.fromEntries(keysOf(entries, 'main|')), remove: keysOf(entries, 'cut|').map(([, cut]) => cut) },
    }),
  },
  guesses: {
    file: 'guesses.json',
    problemOf: guessesProblemOf,
    empty: () => ({ version: 1, links: [] }),
    read(guesses) {
      const out = new Map();
      for (const [name, value] of Object.entries(guesses)) {
        if (name === 'version') continue;
        if (!GUESS_LISTS.includes(name)) { out.set(`top|${name}`, { v: value }); continue; }
        const seen = new Map();
        for (const [n, item] of value.entries()) {
          const id = JSON.stringify(item.id ?? [item.from, item.to, item.kind ?? null]);
          const nth = (seen.get(id) ?? 0) + 1; // the same link may be listed twice
          seen.set(id, nth);
          out.set(`${name}|${id}${nth > 1 ? `#${nth}` : ''}`, { v: item, n });
        }
      }
      return out;
    },
    // Every host writes the lists in the order of the file they came from.
    write(base, entries) {
      const sorted = [...entries].sort(([a, x], [b, y]) => (x.n ?? 0) - (y.n ?? 0) || (a < b ? -1 : 1));
      const out = { version: 1, ...Object.fromEntries(keysOf(sorted, 'top|')) };
      for (const name of GUESS_LISTS) {
        const list = keysOf(sorted, `${name}|`).map(([, item]) => item);
        if (list.length > 0 || name === 'links' || base[name]) out[name] = list;
      }
      return out;
    },
  },
  focus: {
    file: 'focus.json',
    problemOf: focusProblemOf,
    empty: emptyFocus,
    read(focus) {
      const out = new Map();
      for (const [id, s] of Object.entries(focus.sessions)) {
        out.set(`session|${id}`, { v: withoutNotes(s) });
        if (s.notesAt !== null) out.set(`notes|${id}`, { v: { notes: s.notes, notesAt: s.notesAt } });
      }
      return out.set('active', { v: focus.active });
    },
    // Notes without their session stay in the ledger only: a later change elsewhere
    // may bring the session back, and then its notes come with it.
    partProblem: (key, v) => (key.startsWith('notes|') ? notesProblem(isObject(v) ? v : {}) : undefined),
    write: (base, entries) => ({ ...base, sessions: joinNotes(keysOf(entries, 'session|'), keysOf(entries, 'notes|')), active: entries.find(([key]) => key === 'active')?.[1].v ?? null }),
  },
};

// A newer gh-md-editor may sync an entry this one cannot read. It stays in the
// ledger and travels on, but never reaches the file, which would then be refused.
function usable(doc, key, entry) {
  if (entry.gone) return false;
  const part = doc.partProblem?.(key, entry.v);
  if (part !== undefined) return part === null;
  try {
    const one = doc.write(doc.empty(), [[key, entry]]);
    const got = doc.read(one);
    return !doc.problemOf(one) && (got.has(key) || got.has(key.replace(/#\d+$/, '')));
  } catch { return false; }
}

// ---------- the ledger

const isEntry = (e) => isObject(e) && Number.isFinite(e.t) && (e.gone === true || e.v !== undefined);
const ledgerProblemOf = (l) => (isObject(l) && l.version === 1 && isObject(l.docs) && Object.values(l.docs).every((d) => isObject(d) && isObject(d.entries) && Object.values(d.entries).every(isEntry)) ? null : 'is not a sync ledger');

const sameEntry = (a, b) => !!a && !!b && a.t === b.t && !!a.gone === !!b.gone && canon(a.v) === canon(b.v);

// The later change; at the same time any fixed order will do, as long as every host picks the same.
function later(a, b) {
  if (!a || !b) return a ?? b;
  if (a.t !== b.t) return a.t > b.t ? a : b;
  if (!!a.gone !== !!b.gone) return a.gone ? b : a;
  return canon(a.v) >= canon(b.v) ? a : b;
}

function mergeEntries(mine, theirs) {
  const out = { ...mine };
  for (const [key, entry] of Object.entries(theirs)) out[key] = later(out[key], entry);
  return out;
}

const covers = (a, b) => Object.entries(b).every(([key, entry]) => sameEntry(a[key], entry));

// The ledger's entries after what changed in the file since. `t` is the file's own time,
// and always past the entry it replaces, so a slow clock cannot undo a change it has seen.
function noteChanges(doc, entries, value, fileTime) {
  const out = { ...entries };
  const now = doc.read(value);
  for (const [key, { v, n }] of now) {
    const had = out[key];
    if (had && !had.gone && canon(had.v) === canon(v)) continue;
    if (!had && key === 'active' && v === null) continue; // never chosen is not a choice
    out[key] = { t: Math.max(fileTime, (had?.t ?? 0) + 1), v, ...(n === undefined ? {} : { n }) };
  }
  for (const [key, had] of Object.entries(out)) {
    if (!now.has(key) && doc.partProblem?.(key, had.v) === undefined && usable(doc, key, had)) out[key] = { t: Math.max(fileTime, had.t + 1), gone: true };
  }
  return out;
}

// The entries to bring into another account: what this host holds. Removals stay behind,
// since they were never meant for the entries of that account.
function forNewAccount(doc, entries, value) {
  const held = value && doc.read(value);
  return Object.fromEntries(Object.entries(entries).filter(([key, entry]) => !entry.gone && (!held || held.has(key))));
}

// A file older than the one last compared is a copy put back: what it lacks was not removed.
// Those entries are forgotten here, and the service gives them back.
function forgetMissing(doc, entries, value) {
  const held = doc.read(value);
  return Object.fromEntries(Object.entries(entries).filter(([key, entry]) => entry.gone || held.has(key) || !usable(doc, key, entry)));
}

// ---------- the module

export function createLearnerSync({ configHome, settings, offReason, sendJson, readBody, service, broadcastEvent }) {
  const at = (name) => path.join(configHome(), 'map', name);
  const ledgerFile = () => at('sync.json');
  let status = { state: 'waiting', message: 'not synced yet', at: null };
  let timer = null;
  let running = null;
  let again = false;
  let lastPass = 0;
  let seenTimes = '';

  function setStatus(state, message = null) {
    if (state !== status.state || message !== status.message) console.log(`[learner-sync] ${state}${message ? `: ${message}` : ''}`);
    status = { state, message, at: state === 'ok' ? new Date().toISOString() : status.at };
  }

  // Runs `work(ledger, save)` as the only user of the ledger. A broken ledger is set aside:
  // it is rebuilt from the files and the service.
  const withLedger = (work) => locked(ledgerFile(), async (save) => {
    const { value, problem } = await readChecked(ledgerFile(), ledgerProblemOf);
    if (problem) await fs.rename(ledgerFile(), at(`sync.broken-${Date.now()}.json`));
    const ledger = value ?? { version: 1, docs: {} };
    return work(ledger, () => save(ledgerFile(), JSON.stringify(ledger)));
  });

  // The time of each file as open pages know it: after this server's own save, or after an event.
  const told = {};
  const timeOf = (name) => fs.stat(at(DOCS[name].file)).then((s) => s.mtimeMs, () => 0);
  const markOwn = async (name) => { told[name] = await timeOf(name); };

  const tell = (name) => broadcastEvent?.({ t: name === 'focus' ? 'focus' : 'map' });

  // Call with the file locked. A missing file is not told: pages keep what they show until it is back.
  async function tellOutside(name) {
    const time = await timeOf(name);
    if (time === 0 || time === told[name]) return;
    const first = told[name] === undefined;
    told[name] = time;
    if (!first) tell(name);
  }

  // The lock is taken only when a time differs, and keeps out this server's own half-done save.
  async function tellPages() {
    for (const name of Object.keys(DOCS)) {
      const time = await timeOf(name);
      if (time !== 0 && time !== told[name]) await locked(at(DOCS[name].file), () => tellOutside(name));
    }
  }

  // Call before a save. Without this, a new file with one entry would read as the removal of
  // all others, on every host. The ledger is on this host, so it works offline too.
  async function restoreMissing(name) {
    const file = at(DOCS[name].file);
    if (await fs.stat(file).then(() => true, (e) => e?.code !== 'ENOENT')) return;
    try { if ((await absorb(name)).changed) tell(name); } catch (e) {
      throw new HttpError(503, `${file} is missing and could not be put back from the synced copy (${String(e?.message ?? e)}). Nothing was saved; try again`);
    }
  }

  const saveCopy = (name, value) => fs.writeFile(at(name), JSON.stringify(value), { mode: 0o600 });

  // Takes this host's changes of one file into the ledger and `theirs` into both.
  // → {entries, changed}. Throws when the file is broken; nothing is written then.
  // `account`: whose entries `theirs` are. The first merge with an account keeps a copy of
  // the file and of the ledger. `recordOnly`: the file is only read.
  const absorb = (name, { theirs = {}, account = null, recordOnly = false } = {}) => withLedger((ledger, saveLedger) => {
    const doc = DOCS[name];
    const file = at(doc.file);
    return locked(file, async (save) => {
      await tellOutside(name);
      const { value, problem } = await readChecked(file, doc.problemOf);
      if (problem) throw new Error(problem);
      const known = ledger.docs[name];
      const before = known?.entries ?? {};
      if (recordOnly && !value) return { entries: before, changed: false };
      const seen = value ? (await fs.stat(file)).mtimeMs : known?.seen;
      const putBack = value && seen < known?.seen;
      // A missing file is not "everything was deleted": a broken one may have been moved
      // away. It is written again from the ledger.
      const start = putBack ? forgetMissing(doc, before, value) : before;
      let mine = value ? noteChanges(doc, start, value, Math.floor(seen)) : start;
      const joining = account !== null && canon(known?.account ?? null) !== canon(account);
      if (joining) {
        mine = forNewAccount(doc, mine, value);
        const stamp = Date.now();
        if (value) await fs.copyFile(file, at(`${name}.before-sync-${stamp}.json`));
        if (known) await saveCopy(`sync.before-${name}-${stamp}.json`, ledger);
      }
      const entries = mergeEntries(mine, theirs);
      const shown = Object.entries(entries).filter(([key, entry]) => usable(doc, key, entry));
      const next = doc.write(value ?? doc.empty(), shown);
      const problemAfter = doc.problemOf(next);
      if (problemAfter) throw new Error(`the merged ${doc.file} ${problemAfter}`);
      const changed = recordOnly ? false : value ? canon(next) !== canon(value) : shown.length > 0;
      // The file first: a ledger ahead of its file would read as deletions.
      if (changed) { await save(file, JSON.stringify(next, null, 2) + '\n'); await markOwn(name); }
      const seenNow = changed ? (await fs.stat(file)).mtimeMs : seen;
      const sameKeys = Object.keys(before).length === Object.keys(entries).length;
      if (!known || joining || seenNow !== known.seen || !sameKeys || !covers(before, entries)) {
        ledger.docs[name] = { ...known, entries, seen: seenNow, ...(account && { account }) };
        await saveLedger();
      }
      return { entries, changed };
    });
  });

  async function syncDoc(c, name) {
    let changed = false;
    for (let tries = 0; tries < PUT_TRIES; tries++) {
      const remote = await service.call(c, 'GET', `/v1/learner/${name}`);
      const theirs = isObject(remote?.entries) ? Object.fromEntries(Object.entries(remote.entries).filter(([, e]) => isEntry(e))) : {};
      const mine = await absorb(name, { theirs, account: [c.endpoint ?? '', c.username ?? ''] });
      changed ||= mine.changed;
      if (covers(theirs, mine.entries)) return changed;
      try {
        await service.call(c, 'PUT', `/v1/learner/${name}`, { version: remote.version, entries: mine.entries });
        return changed;
      } catch (e) {
        if (e?.status !== 409) throw e; // 409: another host saved in between, so merge again
      }
    }
    throw new Error('other hosts keep saving; trying again later');
  }

  async function pass() {
    const conf = await settings();
    const c = await service.config();
    const on = conf['exercises.enabled'] && c.enabled && !c.problem;
    // Before anything can stop the pass: a change made while sync is off, wrongly set up or
    // offline must keep the time it was made.
    for (const name of Object.keys(DOCS)) {
      const { changed } = await absorb(name, { recordOnly: !on }).catch(() => ({ changed: false })); // syncDoc reports it
      if (changed) tell(name); // a missing file was put back
    }
    if (!conf['exercises.enabled']) return;
    if (!c.enabled) return setStatus('off');
    if (c.problem) return setStatus('error', c.problem);
    try {
      await service.call(c, 'GET', '/v1/learner');
    } catch (e) {
      if (e?.status === 404) return setStatus('old-service', 'The sync service needs an update (1.5.0 or newer) before focus sessions and the Map reach your other hosts. They are saved on this host.');
      return setStatus('error', String(e?.message ?? e));
    }
    const failed = [];
    for (const name of Object.keys(DOCS)) {
      try {
        if (await syncDoc(c, name)) tell(name);
      } catch (e) { failed.push(String(e?.message ?? e)); }
    }
    setStatus(failed.length > 0 ? 'error' : 'ok', failed[0] ?? null);
  }

  // Never throws and never overlaps; a change during a pass runs one more.
  function syncNow() {
    if (running) { again = true; return running; }
    lastPass = Date.now();
    running = pass().catch((e) => setStatus('error', String(e?.message ?? e))).finally(() => {
      running = null;
      if (again) { again = false; void syncNow(); }
    });
    return running;
  }

  function changed() {
    clearTimeout(timer);
    timer = setTimeout(() => void syncNow(), AFTER_SAVE_MS);
    timer.unref?.();
  }

  // A page is reading: answer from the files at once, and look at the service behind it.
  const refresh = () => { if (Date.now() - lastPass > FRESH_MS) void syncNow(); };

  const fileTimes = async () => (await Promise.all(Object.values(DOCS).map((d) => fs.stat(at(d.file)).then((s) => s.mtimeMs, () => 0)))).join();

  async function look() {
    const times = await fileTimes();
    if (times !== seenTimes || Date.now() - lastPass > 5 * LOOK_EVERY_MS) await syncNow();
    seenTimes = await fileTimes();
  }

  function start() {
    for (const name of Object.keys(DOCS)) void markOwn(name); // 0 for no file, so its first one is told
    setInterval(() => void tellPages().catch(() => {}), TELL_EVERY_MS).unref();
    setTimeout(() => void look().catch(() => {}), 3000).unref();
    setInterval(() => void look().catch(() => {}), LOOK_EVERY_MS).unref();
  }

  // ---------- /api/focus

  async function syncStatus() {
    const c = await service.config();
    return c.enabled ? (status.state === 'off' ? { state: 'waiting', message: null, at: status.at } : status) : { state: 'off', message: null, at: status.at };
  }

  async function answer(focus) {
    const { sessions, active } = focus;
    return { sessions, active: active !== null && sessions[active] ? active : null, sync: await syncStatus() };
  }

  // Was this id's session removed, here or on another host? The removal is noted first:
  // a page may ask before the next sync pass has seen it.
  async function wasOf(id) {
    try {
      const { entries } = await absorb('focus', { recordOnly: true });
      const key = `session|${id}`;
      return Object.hasOwn(entries, key) && entries[key].gone ? 'removed' : 'unknown';
    } catch { return 'unknown'; }
  }

  async function apiGet(url) {
    const was = url.searchParams.get('was');
    if (was !== null && !SESSION_ID.test(was)) throw new HttpError(400, '`was` must be a session id');
    const { value, problem } = await readChecked(at('focus.json'), focusProblemOf);
    if (problem) throw new HttpError(409, `${problem}. Repair or move the file.`);
    const said = was === null ? {} : { was: await wasOf(was) };
    refresh();
    return { ...(await answer(value ?? emptyFocus())), ...said };
  }

  async function apiPatch(req) {
    const raw = await readBody(req);
    if (raw.length > MAX_BODY) throw new HttpError(413, 'the change is larger than 1 MB');
    let patch;
    try { patch = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'the body is not JSON'); }
    if (!isObject(patch) || Object.keys(patch).some((k) => !['sessions', 'active', 'expect'].includes(k))) throw new HttpError(400, 'the change must be {sessions?, active?, expect?}');
    const { sessions = {}, active, expect = {} } = patch;
    if (!isObject(sessions)) throw new HttpError(400, '`sessions` must be an object');
    for (const id of Object.keys(sessions)) if (!SESSION_ID.test(id)) throw new HttpError(400, `session ${id.slice(0, 80)}: has a bad id`);
    if (!isObject(expect) || !Object.entries(expect).every(([id, at]) => SESSION_ID.test(id) && isTime(at))) throw new HttpError(400, '`expect` must be {<session id>: <the updatedAt you read>}');
    const file = at('focus.json');
    await restoreMissing('focus');
    // The ledger must have seen a session to know later that it was removed. With sync off no
    // pass ever shows it one. A ledger that cannot be written must not stop the removal.
    if (Object.values(sessions).includes(null)) await absorb('focus', { recordOnly: true }).catch(() => {});
    // A removed session's notes stay in the ledger, so its id must never name another session.
    const { value: ledger } = await readChecked(ledgerFile(), ledgerProblemOf);
    const used = (id) => !!ledger?.docs.focus && Object.hasOwn(ledger.docs.focus.entries, `session|${id}`);
    const next = await locked(file, async (save) => {
      const { value, problem } = await readChecked(file, focusProblemOf);
      if (problem) throw new HttpError(409, `${problem}. Nothing was saved; repair or move the file.`);
      const base = value ?? emptyFocus();
      for (const [id, at] of Object.entries(expect)) {
        if (!Object.hasOwn(base.sessions, id)) throw new HttpError(409, `session ${id}: is not here any more. Nothing was saved.`);
        if (base.sessions[id].updatedAt !== at) throw new HttpError(409, `session ${id}: changed since you read it. Nothing was saved; read it again.`);
      }
      const all = { ...base.sessions };
      for (const [id, sent] of Object.entries(sessions)) {
        if (sent === null) delete all[id];
        else if (value && !Object.hasOwn(all, id) && used(id)) throw new HttpError(409, `session ${id}: this id belonged to a removed session; use a new one`);
        else all[id] = patched(id, Object.hasOwn(all, id) ? all[id] : null, sent);
      }
      if (Object.keys(all).length > MAX_SESSIONS) throw new HttpError(413, `at most ${MAX_SESSIONS} focus sessions are kept`);
      if (active !== undefined && active !== null && !Object.hasOwn(all, active)) throw new HttpError(400, '`active` must be the id of a saved session, or null');
      // An active session that this change deletes is closed with it.
      const chosen = active !== undefined ? active : sessions[base.active] === null ? null : base.active;
      // Home offers a paused session again, also one nobody worked on. `updatedAt` stays: pausing edits nothing.
      const left = base.active !== chosen && base.active !== null ? all[base.active] : null;
      if (left && !left.endedAt) all[base.active] = { ...left, pausedAt: new Date().toISOString() };
      const focus = { ...base, sessions: all, active: chosen };
      if (canon(focus) !== canon(base)) await save(file, JSON.stringify(focus, null, 2) + '\n');
      await markOwn('focus'); // the event below tells of an outside change too
      return focus;
    });
    changed();
    broadcastEvent?.({ t: 'focus' });
    return answer(next);
  }

  // → true when the request was one of the routes above.
  async function route(req, res, url) {
    const handler = url.pathname !== '/api/focus' ? null : req.method === 'GET' ? () => apiGet(url) : req.method === 'PATCH' ? () => apiPatch(req) : null;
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

  return { route, changed, restoreMissing, tellOutside, markOwn, refresh, start, syncNow, status: () => status };
}
