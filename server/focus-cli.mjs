// `gh-md-editor focus`: the active focus session, what is left in it, and the
// owner's notes. Read only. `brief` prints a short form of the same answer.
import path from 'node:path';
import { configHome, readSettings, serversToAsk } from './learner-cli.mjs';
import { readFocusFile } from './learner-sync.mjs';
import { askHere, askServer, fail, refused, warnings } from './map-cli.mjs';

// ---------- the session

// The first server that knows focus sessions, else the saved file. The file is
// read directly: the route would also start a sync, which this must not do.
async function openFocus() {
  const { servers, elsewhere } = serversToAsk();
  for (const e of servers) {
    const get = askServer(e);
    try { return { get, focus: await get('/api/focus'), root: e.root, from: 'server', elsewhere }; } catch (err) {
      if (err.status === 403) throw await refused(err.message);
    }
  }
  const settings = await readSettings();
  if (settings._error) throw fail(settings._error, 1);
  if (!settings['exercises.enabled']) throw fail(`exercises.enabled is off: set it to true in ${path.join(configHome(), 'settings.json')}`, 3);
  const { value, problem } = await readFocusFile(configHome());
  if (problem) throw fail(`the focus sessions did not load: ${problem}`, 1);
  const sync = settings['sync.enabled'] ? { state: 'not-run', message: 'no server is running here, so changes from other hosts may be missing' } : { state: 'off' };
  return { get: await askHere(), focus: { ...value, sync }, root: process.cwd(), from: 'local', elsewhere: false };
}

// One id means every copy of the exercise, on any host. First match wins.
function stateOf(copies, allLoaded) {
  const done = copies.filter((c) => c.state === 'done');
  if (done.some((c) => c.byHand === false)) return 'passed';
  if (done.some((c) => c.byHand === true)) return 'self-marked';
  if (done.length) return 'done-unconfirmed'; // nothing says a grader passed it
  const live = copies.filter((c) => !c.localDeleted);
  if (live.some((c) => c.state === 'attempted' || (c.here && c.opened))) return 'in-progress';
  if (live.length) return 'not-started';
  if (copies.length) return 'archived';
  return allLoaded ? 'not-found' : 'unknown';
}

const LEFT = ['in-progress', 'not-started'];
const readable = (id) => {
  const name = id.slice(id.lastIndexOf('/') + 1).replace(/^\d+[-_]/, '').replace(/[-_]+/g, ' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
};

function rowOf(id, copies, allLoaded) {
  const live = copies.filter((c) => !c.localDeleted);
  const state = stateOf(copies, allLoaded);
  const doneOn = state === 'done-unconfirmed' ? copies.find((c) => c.state === 'done') : null;
  const copy = doneOn ?? live.find((c) => c.here) ?? live[0] ?? copies[0];
  return { id, title: readable(id), state, here: live.some((c) => c.here), host: copy?.here ? null : copy?.host ?? null, path: copy?.path ?? copy?.clientPath ?? null };
}

function countsOf(items) {
  const n = (...states) => items.filter((i) => states.includes(i.state)).length;
  return {
    total: items.length - n('archived', 'not-found'), passed: n('passed'), selfMarked: n('self-marked'),
    unconfirmed: n('done-unconfirmed'), left: n(...LEFT), unknown: n('unknown'), archived: n('archived'), notFound: n('not-found'),
  };
}

// `session` is null when none is active. `missing` says what did not load.
// `open` says where to read; a running server passes its own routes.
export async function loadSession(open = openFocus) {
  const { get, focus, root, from, elsewhere } = await open();
  const missing = [];
  const lost = (source, what, why) => missing.push({ source, what, why: String(why) });
  const { state: syncState, message } = focus.sync ?? {};
  if (!['ok', 'off', undefined].includes(syncState)) lost('sync', 'focus changes from other hosts', message ?? 'the first sync has not finished');

  const session = focus.active === null ? null : focus.sessions[focus.active] ?? null;
  const base = { root, from, elsewhere, missing };
  if (!session || session.endedAt) return { ...base, session: null, counts: null, next: null, items: [] };

  const [home, fleet] = await Promise.all([
    get('/api/exercises/home?workspace=.').catch((e) => ({ error: e.message })),
    get('/api/sync/fleet').catch((e) => ({ error: e.message })),
  ]);
  if (home.error) lost('home', "this host's exercises", home.error);
  else if (home.partial) lost('home', "this host's exercises", 'the folder scan stopped early');
  if (fleet.error) lost('hosts', "other hosts' exercises", fleet.error);

  const copies = new Map();
  const add = (row, here) => {
    if (row.missing) return;
    const id = `ex:${row.topic}/${row.name}`;
    copies.set(id, [...(copies.get(id) ?? []), { ...row, here }]);
  };
  for (const row of home.items ?? []) add(row, true);
  for (const row of fleet.exercises ?? []) add(row, false);

  const allLoaded = !missing.some((m) => m.source === 'home' || m.source === 'hosts');
  const items = session.items.map((id) => rowOf(id, copies.get(id) ?? [], allLoaded));
  const { endedAt, items: ids, ...kept } = session;
  return { ...base, session: kept, counts: countsOf(items), next: items.find((i) => LEFT.includes(i.state))?.id ?? null, items };
}

// ---------- text

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
const cutTo = (text, max) => (text.length > max ? `${text.slice(0, max).trimEnd()}...` : text);
const on = (i) => (i.host ? ` on ${i.host}` : '');
const LABEL = {
  passed: () => 'passed', 'self-marked': () => 'self-marked', 'done-unconfirmed': (i) => `done${on(i)}, not known if graded`,
  'in-progress': (i) => `in progress${on(i)}`, 'not-started': (i) => `not started${on(i)}`,
  archived: () => 'archived', 'not-found': () => 'not found', unknown: () => 'not known, some data did not load',
};

function countLine(c) {
  return [
    `${c.passed} of ${c.total} passed`, c.selfMarked && `${c.selfMarked} self-marked`, c.unconfirmed && `${c.unconfirmed} done but not known if graded`,
    `${c.left} left`, c.unknown && `${c.unknown} not known`, c.archived && `${c.archived} archived`, c.notFound && `${c.notFound} not found`,
  ].filter(Boolean).join(', ');
}

const sourceText = ({ kind, id }) => (id ? `${kind} ${id}` : kind);

function renderFocus(d) {
  if (!d.session) return [...warnings(d), 'no active focus session'].join('\n');
  const { session: s, counts, next, items } = d;
  return [
    ...warnings(d),
    `focus session: ${oneLine(s.title)}`,
    `source: ${sourceText(s.source)}`,
    `progress: ${countLine(counts)}`,
    `next: ${next ?? 'nothing left'}`,
    ...(s.notes.trim() ? [`notes (${s.notesAt ?? 'no date'}):`, ...s.notes.split('\n').map((l) => `  ${l}`.trimEnd())] : ['notes: none']),
    `queue: ${items.length}`,
    ...items.map((i, n) => [`${i.id === next ? '>' : ' '} ${n + 1}`, i.id, i.title, LABEL[i.state](i), i.path ?? ''].join('\t').trimEnd()),
  ].join('\n');
}

const BRIEF_NOTES = 280; // characters
const BRIEF_TITLE = 80;

// Rows for `brief`; `data` is loadSession()'s answer or {error}. Empty without a session.
// The first `floor` rows stay however small the budget is.
function briefSession(data) {
  if (data?.error) return { title: 'SESSION (the active focus session)', rows: [`not known: ${oneLine(data.error)}`], floor: 1 };
  if (!data?.session) return null;
  const { session: s, counts, next, items, missing } = data;
  const notes = oneLine(s.notes);
  const cut = notes.length > BRIEF_NOTES ? ` (cut; all ${s.notes.length} characters: gh-md-editor focus)` : '';
  return {
    title: `SESSION "${cutTo(oneLine(s.title), BRIEF_TITLE)}" (active focus session; all of it: gh-md-editor focus)`,
    floor: missing.length ? 2 : 1,
    rows: [
      `${countLine(counts)}; next: ${next ?? 'nothing left'}; source ${sourceText(s.source)}`,
      ...(missing.length ? [`INCOMPLETE, did not load: ${missing.map((m) => m.what).join(', ')}`] : []),
      ...(notes ? [`notes: ${cutTo(notes, BRIEF_NOTES)}${cut}`] : []),
      ...items.filter((i) => LEFT.includes(i.state)).map((i) => `left: ${i.id} ${LABEL[i.state](i)}`),
    ],
  };
}

// Puts the session on the data `brief` prints, for the command and for GET /api/learner/brief.
export async function addSession(data, open) {
  // Exercises off (code 3) means there is no session to tell about.
  data.session = await loadSession(open).catch((e) => (e.code === 3 ? null : { error: e.message }));
  data.sessionRows = briefSession(data.session);
  return data;
}

// ---------- gh-md-editor focus

const USAGE = 'usage: gh-md-editor focus [--json]';

// Exit 0 with or without an active session, also when `complete` is false; 1
// when the sessions did not load, 2 for bad usage, 3 when exercises are off.
export async function runFocus(argv) {
  if (argv.some((a) => a === '--help' || a === '-h')) {
    console.log(`${USAGE}\n  shows the active focus session: its progress, its notes and what is left. Changes nothing.`);
    return 0;
  }
  const wrong = argv.find((a) => a !== '--json');
  if (wrong !== undefined) { console.error(`unknown argument ${wrong}\n${USAGE}`); return 2; }
  try {
    const data = await loadSession();
    const { root, from, missing, session, counts, next, items } = data;
    console.log(argv.includes('--json')
      ? JSON.stringify({ root, from, complete: !missing.length, missing, session, counts, next, items }, null, 2)
      : renderFocus(data));
    return 0;
  } catch (e) { console.error(e.message); return e.code === 3 ? 3 : 1; }
}
