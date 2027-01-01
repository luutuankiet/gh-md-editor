// `gh-md-editor focus`: the active focus session, or the one an id or a link
// names, what is left in it, and the owner's notes; `focus list`: all of them; `focus select`: the exercises an expression names. These only read; focus-write.mjs has the commands that save. `brief` prints a short form of the same answer.
import path from 'node:path';
import { addressOf, listServers } from './daemon.mjs';
import { configHome, jsonOnStdout, readSettings, serversToAsk } from './learner-cli.mjs';
import { readFocusFile, SESSION_ID } from './learner-sync.mjs';
import { askHere, askServer, fail, loadMap, placement, refused, warnings } from './map-cli.mjs';
import { exerciseRow, exerciseRows } from './exercise-rows.mjs';
import { titleLink } from './exercise-address.mjs';
import { defaultHost } from './progress-sync.mjs';
import { directMatches, parse, readback, select, SelectError } from './select-syntax.mjs';

// ---------- the session

// The first server that knows focus sessions, else the saved file. The file is
// read directly: the route would also start a sync, which this must not do.
export async function openFocus() {
  const { servers, elsewhere } = serversToAsk();
  for (const e of servers) {
    const get = askServer(e);
    try { return { get, focus: await get('/api/focus'), root: e.root, from: 'server', elsewhere, server: e, ...(await addressFor(e)) }; } catch (err) {
      if (err.status === 403) throw await refused(err.message);
    }
  }
  const settings = await readSettings();
  if (settings._error) throw fail(settings._error, 1);
  if (!settings['exercises.enabled']) throw fail(`exercises.enabled is off: set it to true in ${path.join(configHome(), 'settings.json')}`, 3);
  const { value, problem } = await readFocusFile(configHome());
  if (problem) throw fail(`the focus sessions did not load: ${problem}`, 1);
  const sync = settings['sync.enabled'] ? { state: 'not-run', message: 'no server is running here, so changes from other hosts may be missing' } : { state: 'off' };
  return { get: await askHere(), focus: { ...value, sync }, root: process.cwd(), from: 'local', elsewhere: false, ...(await addressFor(null)) };
}

// The address to put in a link: the one this host gives its other hosts, because it stays the same,
// else the running server's. Only its path is kept: a query could hold a token.
export async function addressFor(server) {
  const given = (await readSettings())['sync.openUrl'];
  const url = URL.canParse(given) ? new URL(given) : null;
  if (['http:', 'https:'].includes(url?.protocol)) return { address: `${url.origin}${url.pathname.replace(/\/+$/, '')}/`, addressFrom: 'setting' };
  if (!server) return { address: undefined, addressFrom: null };
  return { address: addressOf(server), addressFrom: server.tunnelUrl ? 'tunnel' : 'local' };
}

// The same for the server this runs in.
export const ownAddress = () => addressFor(listServers().find((e) => e.pid === process.pid));

// What to say beside a link, or null when it works anywhere.
export function linkNote({ addressFrom }) {
  if (addressFrom === 'setting') return null;
  if (addressFrom === 'tunnel') return 'this address can change when the server restarts: set sync.openUrl for a lasting one';
  return addressFrom === 'local' ? 'works only on this computer: set sync.openUrl for an address that works elsewhere' : NO_ADDRESS;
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

async function rowOf(id, copies, allLoaded, { rows, root }) {
  const live = copies.filter((c) => !c.localDeleted);
  const state = stateOf(copies, allLoaded);
  const doneOn = state === 'done-unconfirmed' ? copies.find((c) => c.state === 'done') : null;
  const copy = doneOn ?? live.find((c) => c.here) ?? live[0] ?? copies[0];
  const [topic, name] = id.slice('ex:'.length).split('/');
  const { title, setTitle, ref, difficulty, url, urlMissing } = copy?.here
    ? await rows.here(path.resolve(root, copy.path))
    : await rows.elsewhere(copy ?? { topic, name });
  return {
    id, title, setTitle, ref, state, difficulty, here: live.some((c) => c.here), host: copy?.here ? null : copy?.host ?? null, path: copy?.path ?? copy?.clientPath ?? null,
    url, ...(url ? {} : { urlMissing: copy ? urlMissing : 'no copy of this exercise was found' }), exists: copies.length > 0,
  };
}

function countsOf(items) {
  const n = (...states) => items.filter((i) => states.includes(i.state)).length;
  return {
    total: items.length - n('archived', 'not-found'), passed: n('passed'), selfMarked: n('self-marked'),
    unconfirmed: n('done-unconfirmed'), left: n(...LEFT), unknown: n('unknown'), archived: n('archived'), notFound: n('not-found'),
  };
}

const syncProblem = ({ state, message } = {}) => (['ok', 'off', undefined].includes(state) ? []
  : [{ source: 'sync', what: 'focus changes from other hosts', why: String(message ?? 'the first sync has not finished') }]);

// Every copy of every exercise. `missing` says what did not load.
async function loadItems({ get, focus, root, address }) {
  const rows = exerciseRows({ get, root, address });
  const missing = syncProblem(focus.sync);
  const lost = (source, what, why) => missing.push({ source, what, why: String(why) });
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
  return { missing, itemsOf: (session) => Promise.all(session.items.map((id) => rowOf(id, copies.get(id) ?? [], allLoaded, { rows, root }))) };
}

// The active session, or the one with `id`, also when it is finished. `session` is
// null when none is active. `open` says where to read; a running server passes its own routes.
export async function loadSession(open = openFocus, id = null) {
  const opened = await open();
  const { focus, root, from, elsewhere } = opened;
  const base = { root, from, elsewhere };
  const wanted = id ?? focus.active;
  const session = wanted === null ? null : focus.sessions[wanted] ?? null;
  if (!session || (id === null && session.endedAt)) return { ...base, missing: syncProblem(focus.sync), session: null, counts: null, next: null, items: [] };

  const { missing, itemsOf } = await loadItems(opened);
  const items = await itemsOf(session);
  const { endedAt, items: ids, ...kept } = session;
  const next = endedAt ? null : items.find((i) => LEFT.includes(i.state))?.id ?? null;
  return { ...base, missing, session: kept, counts: countsOf(items), next, items };
}

// ---------- text

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
const cutTo = (text, max) => (text.length > max ? `${text.slice(0, max).trimEnd()}...` : text);
const on = (i) => (i.host ? ` on ${i.host}` : '');
export const LABEL = {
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

// An exercise that left the queue no longer counts for its concept.
function conceptLines({ concepts }, queue) {
  if (!concepts?.length) return [];
  const line = (c) => {
    const ids = c.items.filter((id) => queue.includes(id));
    return ['  -', oneLine(c.title), c.node ?? 'not on the Map', ids.join(' ') || 'no exercise yet', oneLine(c.why)].join('\t').trimEnd();
  };
  return [`concepts: ${concepts.length}`, ...concepts.map(line)];
}

function renderFocus(d) {
  if (!d.session) return [...warnings(d), 'no active focus session'].join('\n');
  const { session: s, counts, next, items } = d;
  return [
    ...warnings(d),
    `focus session: ${oneLine(s.title)}`,
    ...(d.state ? [`state: ${d.state}`] : []),
    `link: ${d.link}${d.linkNote ? ` (${d.linkNote})` : ''}`,
    ...(s.purpose ? [`purpose: ${oneLine(s.purpose)}`] : []),
    ...(s.by ? [`made by: ${oneLine(s.by.name)}`] : []),
    `source: ${sourceText(s.source)}`,
    ...(s.query ? [`found with: ${oneLine(s.query)}`] : []),
    ...(s.partOf ? [`part of: ${s.partOf}`] : []),
    `progress: ${countLine(counts)}`,
    `next: ${next ?? (d.state === 'finished' ? 'none, the session is finished' : 'nothing left')}`,
    ...(s.notes.trim() ? [`notes (${s.notesAt ?? 'no date'}):`, ...s.notes.split('\n').map((l) => `  ${l}`.trimEnd())] : ['notes: none']),
    ...conceptLines(s, items.map((i) => i.id)),
    `queue: ${items.length}`,
    ...items.map((i, n) => [`${i.id === next ? '>' : ' '} ${n + 1}`, i.id, titleLink(i.title, i.url), LABEL[i.state](i), i.path ?? ''].join('\t').trimEnd()),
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
      ...items.filter((i) => LEFT.includes(i.state)).map((i) => `left: ${titleLink(i.title, i.url)} ${i.id} ${LABEL[i.state](i)}`),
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

// ---------- links

export const linkOf = (id, address) => `${address ?? ''}#focus=${encodeURIComponent(id)}`;

const OTHER_LINKS = [['skill', 'a skill'], ['roadmap', 'a roadmap'], ['item', 'an item on the Map'], ['at', 'an item on the Map'], ['set', 'an exercise set'], ['view', 'a page']];

// The id in an id, a bare hash or a full link. The rest of a link is not used,
// and no message repeats any of it: it can hold a sign-in token.
export function idOf(given) {
  if (SESSION_ID.test(given)) return given;
  const cut = given.indexOf('#');
  const hash = new URLSearchParams(cut < 0 ? '' : given.slice(cut + 1));
  if (hash.has('focus')) {
    const id = hash.get('focus');
    if (SESSION_ID.test(id)) return id;
    throw fail('the session id in this link is missing or damaged: copy the link again', 2);
  }
  const query = new URLSearchParams((cut < 0 ? given : given.slice(0, cut)).split('?')[1] ?? '');
  const other = OTHER_LINKS.find(([key]) => hash.has(key))?.[1] ?? (query.has('exercise') ? 'an exercise' : null);
  if (other) throw fail(`this link opens ${other}, not a focus session`, 2);
  throw fail('not a focus session id or link: a link ends in #focus=<id>, and needs quotes in a shell', 2);
}

// ---------- gh-md-editor focus select

const SELECT_USAGE = "usage: gh-md-editor focus select '<expression>' [--all] [--json]";
const SELECT_HELP = `${SELECT_USAGE}
  Lists the exercises an expression names, as the Map has them. Changes nothing.

  git                     everything in Git: an area, a skill, a topic, a roadmap or one exercise
  git sql                 a space means either
  git,state:new           a comma means both, with no spaces around it
  +git   git+   @git      with what to do before it, with what comes after it, or both
  2+git   git+1           the same, only that many steps away
  git --exclude merge     leave out what follows; a name nothing has is refused
  'git*'                  * is any text, ? is one character, [ab] is one of these
  '"Git basics"'          a name with spaces, + , @ or : needs double quotes inside the shell's quotes
  tag:easy                filters: type, state, difficulty, tag, roadmap, principle, set, host, session, ex
                          states: new, progress, done, passed, marked, archived, skipped
                          difficulties: intro, core, stretch

  Finished, archived and skipped exercises are left out, unless you name them or ask for that state.
  --all                   list the left out ones too
  --json                  the same as data`;

const EXCLUDE = /^--exclude(\s|$)/;

// The expression with a mark under the place that is wrong.
const mistake = (e, text) => [e.message, ...(text.trim() ? [`  ${text}`, `  ${' '.repeat(e.at)}^`] : []), ...(e.fix ? [`fix: ${e.fix}`] : [])].join('\n');

function selectState(node) {
  if (node.archived) return 'archived';
  if (node.state === 'done') return node.byHand === undefined ? 'done-unconfirmed' : node.byHand ? 'self-marked' : 'passed';
  return node.state === 'attempted' ? 'in-progress' : 'not-started';
}

export function selectRow(graph, index, id) {
  const node = graph.node(id);
  const copies = node.copies ?? [];
  const live = copies.filter((c) => !c.archived);
  const copy = live.find((c) => c.host === null) ?? live[0] ?? copies[0];
  return { id, title: node.title, state: selectState(node), skipped: index.byId.get(id).skipped, host: copy?.host ?? null, path: copy?.path ?? null };
}

// Only an expression with session: needs these. Without them the rest still answers.
async function sessionsFor(parsed, missing) {
  if (![...parsed.include, ...parsed.exclude].flat().some((t) => t.method === 'session')) return [];
  try {
    const { focus } = await openFocus();
    missing.push(...syncProblem(focus.sync));
    return Object.values(focus.sessions);
  } catch (e) {
    missing.push({ source: 'sessions', what: 'focus sessions', why: e.message });
    return [];
  }
}

// A state, type or difficulty is a known word, also when no item has it now.
const FIXED_WORDS = ['state', 'type', 'difficulty'];

// A misspelt name behind --exclude would leave nothing out, and so pick more than was asked for.
function refuseUnknownExclude(index, expression, parsed, near) {
  const term = parsed.exclude.flat().find((t) => !FIXED_WORDS.includes(t.method) && !directMatches(index, t).length);
  if (!term) return;
  const isNear = near && near.from >= term.pos;
  const fix = isNear ? expression.slice(0, near.from) + near.insert + expression.slice(near.to) : 'finish or remove this name';
  const name = `${term.method ? `${term.method}:` : ''}${term.value}`;
  throw new SelectError(`Nothing matches ${name}, so --exclude would not leave it out.${isNear ? ` Did you mean ${near.label}?` : ''}`, term.pos, fix);
}

async function selectItems(expression, parsed) {
  const data = await loadMap();
  const { root, from, elsewhere } = data;
  const missing = [...data.missing];
  const sessions = await sessionsFor(parsed, missing);
  const settings = await readSettings();
  const { nearName, selectIndex } = await placement();
  const graph = data.build(data.guesses);
  const index = selectIndex(graph, sessions, String(settings['sync.host'] ?? '') || defaultHost());
  const { picked, left, notes } = select(index, expression);
  const near = notes.some((n) => n.kind === 'no-match') ? nearName(index, expression) : null;
  try { refuseUnknownExclude(index, expression, parsed, near); } catch (e) {
    for (const line of warnings(data)) console.error(line);  // the name may be in what did not load
    throw e;
  }
  const given = await addressFor(data.server);
  const named = exerciseRows({ get: data.get, root, address: given.address });
  // The Map's state says more than the card's (who marked it done), so it stays.
  const rows = (ids) => Promise.all(ids.map(async (id) => {
    const row = selectRow(graph, index, id);
    const [topic, name] = id.slice('ex:'.length).split('/');
    const fields = row.host === null && row.path
      ? await named.here(path.resolve(root, row.path))
      : await named.elsewhere(data.otherHosts.find((e) => e.host === row.host && e.path === row.path) ?? { topic, name, host: row.host });
    const { title, setTitle, ref, difficulty, url, urlMissing } = fields;
    return { ...row, title, setTitle, ref, difficulty: difficulty ?? graph.node(id).difficulty ?? null, url, ...(url ? {} : { urlMissing }) };
  }));
  return {
    root, from, elsewhere, missing, expression, readback: readback(parsed, index), notes,
    didYouMean: near && { title: near.label, write: near.insert },
    counts: { picked: picked.length, left: left.length }, picked: await rows(picked), left: await rows(left), linkNote: linkNote(given),
  };
}

function renderSelect(d, all) {
  const label = (i) => LABEL[i.state](i) + (i.skipped ? ', skipped' : '');
  // The id, not the plain set/name: `focus create` takes ids.
  const lines = (items) => items.map((i) => exerciseRow({ ...i, ref: i.id, state: label(i) }));
  const { picked, left } = d.counts;
  return [
    ...warnings(d),
    `selects: ${oneLine(d.readback)}`,
    ...d.notes.flatMap((n) => [`note: ${oneLine(n.text)}`, ...(n.kind === 'same-name' ? n.items.map((i) => `  ${i.id}\t${oneLine(i.path)}`) : [])]),
    ...(d.didYouMean ? [`Did you mean ${oneLine(d.didYouMean.title)}?`] : []),
    `picked: ${picked}`,
    ...lines(d.picked),
    ...(left ? [`left out, finished, archived or skipped: ${left}${all ? '' : ' (--all lists them)'}`] : []),
    ...(all ? lines(d.left) : []),
    ...(d.linkNote && (picked || (all && left)) ? [`links: ${d.linkNote}`] : []),
  ].join('\n');
}

// `'git --all'`: an option inside the quotes would be read as a name.
function optionInside(words) {
  const inside = words.filter((w) => /\s/.test(w)).join(' ').replace(/"[^"]*"/g, (name) => '_'.repeat(name.length));
  const option = /(?:^|\s)(--all|--json|--help)(?=\s|$)/.exec(inside)?.[1];
  if (!option) return '';
  const rest = words.join(' ').replace(new RegExp(`(^|\\s)${option}(?=\\s|$)`), '').trim();
  return `${option} goes outside the quotes\nfix: gh-md-editor focus select '${rest.replaceAll("'", "'\\''") || '<expression>'}' ${option}`;
}

// Exit 0 also when nothing matches (but not behind --exclude) or `complete` is false; 1 when the data did
// not load, 2 for bad usage or a mistake in the expression, 3 when exercises are off.
async function runSelect(argv) {
  if (argv.some((a) => a === '--help' || a === '-h')) { console.log(SELECT_HELP); return 0; }
  const words = argv.filter((a) => a !== '--json' && a !== '--all');
  const misplaced = optionInside(words);
  if (misplaced) { console.error(misplaced); return 2; }
  const wrong = words.find((a) => a.startsWith('-') && !EXCLUDE.test(a));
  if (wrong !== undefined) { console.error(`unknown argument ${/^-+[\w-]*=?/.exec(wrong)[0]}\n${SELECT_USAGE}`); return 2; }
  const expression = words.join(' ').replace(/\s/g, ' ');
  const print = argv.includes('--json') ? jsonOnStdout() : console.log;
  try {
    const data = await selectItems(expression, parse(expression));
    if (argv.includes('--json')) {
      const { elsewhere: _, root, from, missing, ...rest } = data;
      print(JSON.stringify({ root, from, complete: !missing.length, missing, ...rest }, null, 2));
    } else console.log(renderSelect(data, argv.includes('--all')));
    return 0;
  } catch (e) {
    if (e instanceof SelectError) { console.error(mistake(e, expression)); return 2; }
    console.error(e.message);
    return e.code === 3 ? 3 : 1;
  }
}

// ---------- gh-md-editor focus

const USAGE = "usage: gh-md-editor focus [list | [show] '<id or link>' | select '<expression>' | suggest '<concept>'... | create | change | remove] [--json]";
const HELP = `${USAGE}
  focus                   the active focus session: its progress, its notes and what is left
  focus list              every focus session, with its state, the day it was made, its progress and its link
  focus show '<id or link>'
                          one focus session, active or not; the word show may be left out. Quote a link: a shell drops what follows a #.
                          Only the id in a link is used; its address is never contacted.
  focus select '<expression>'
                          the exercises an expression names; focus select --help explains expressions
  focus suggest '<concept>'...
                          exercises for the concepts a task needs, and which are within reach; focus suggest --help explains more
  --json                  the same as data
  These change nothing. The next three save, need a running server, and explain themselves with --help:
  focus create --file <draft.json>
                          save a planned session for a task, without starting it, and print its link
  focus change '<id or link>' --file <draft.json>
                          replace the fields that are in the file
  focus remove '<id or link>'
                          delete a planned session`;

const NO_ADDRESS = "no server is running here: put this host's address in front";
const localDay = (time) => new Date(time).toLocaleDateString('sv-SE'); // YYYY-MM-DD
export const stateIn = (focus, s) => (s.endedAt ? 'finished' : s.id === focus.active ? 'active' : 'not active');

function renderList(d) {
  const note = d.linkNote && d.sessions.length ? [`note on every link: ${d.linkNote}`] : [];
  return [
    ...warnings(d), ...note,
    ...(d.sessions.length ? d.sessions.map((s) => [s.state, localDay(s.createdAt), countLine(s.counts), oneLine(s.title), s.link, oneLine(s.purpose ?? ''), s.by ? `by ${oneLine(s.by.name)}` : ''].join('\t').trimEnd()) : ['no focus sessions']),
  ].join('\n');
}

async function listSessions(opened) {
  const { focus, address } = opened;
  const about = linkNote(opened);
  const { missing, itemsOf } = await loadItems(opened);
  const rank = (s) => ['active', 'not active', 'finished'].indexOf(s.state);
  const sessions = (await Promise.all(Object.values(focus.sessions)
    .map(async (s) => ({
      id: s.id, title: s.title, state: stateIn(focus, s), createdAt: s.createdAt, updatedAt: s.updatedAt, endedAt: s.endedAt,
      counts: countsOf(await itemsOf(s)), link: linkOf(s.id, address), purpose: s.purpose ?? null, by: s.by ?? null,
    }))))
    .sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
  return { missing, linkNote: about, sessions };
}

export async function findSession({ focus, get, server }, id) {
  if (Object.hasOwn(focus.sessions, id)) return focus.sessions[id];
  // An older server gives no `was`, and then the general message stays true.
  const was = server ? (await get(`/api/focus?was=${id}`).catch(() => null))?.was : null;
  if (was === 'removed') throw fail(`focus session ${id} was removed, so there is nothing to show or change. See what is left with: gh-md-editor focus list`, 1);
  throw fail(`no focus session ${id} on this host: it may have been deleted, or sync has not brought it yet. See what is here with: gh-md-editor focus list`, 1);
}

async function showSession(opened, id) {
  const { focus, address } = opened;
  const found = id === null ? null : await findSession(opened, id);
  const data = await loadSession(async () => opened, id);
  const link = data.session && linkOf(data.session.id, address);
  return { ...data, link, linkNote: link && linkNote(opened), ...(found && { state: stateIn(focus, found), endedAt: found.endedAt }) };
}

// Exit 0 with or without an active session, also when `complete` is false; 1
// when the sessions did not load or none has the given id, 2 for bad usage or a
// link to something else, 3 when exercises are off.
export async function runFocus(argv) {
  if (argv[0] === 'select') return runSelect(argv.slice(1));
  if (argv[0] === 'suggest') return (await import('./focus-suggest.mjs')).runSuggest(argv.slice(1));
  if (['create', 'change', 'remove'].includes(argv[0])) return (await import('./focus-write.mjs')).runWrite(argv[0], argv.slice(1));
  const shows = argv[0] === 'show';
  if (shows) argv = argv.slice(1);
  if (argv.some((a) => a === '--help' || a === '-h')) { console.log(HELP); return 0; }
  const json = argv.includes('--json');
  const words = argv.filter((a) => !a.startsWith('-'));
  const wrong = argv.find((a) => a.startsWith('-') && a !== '--json');
  // Only the name of an option is repeated: its value may be a secret.
  if (wrong !== undefined) { console.error(`unknown argument ${/^-+[\w-]*/.exec(wrong)[0]}\n${USAGE}`); return 2; }
  if (words.length > 1 || (shows && !words.length)) { console.error(`give one session id or link\n${USAGE}`); return 2; }
  const print = json ? jsonOnStdout() : console.log;
  try {
    const isList = !shows && words[0] === 'list';
    const id = words.length && !isList ? idOf(words[0].trim()) : null;
    const opened = await openFocus();
    const { root, from, elsewhere } = opened;
    const data = { root, from, elsewhere, ...(isList ? await listSessions(opened) : await showSession(opened, id)) };
    if (json) {
      const { elsewhere: _, missing, ...rest } = data;
      print(JSON.stringify({ root, from, complete: !missing.length, missing, ...rest }, null, 2));
    } else console.log(isList ? renderList(data) : renderFocus(data));
    return 0;
  } catch (e) { console.error(e.message); return [2, 3].includes(e.code) ? e.code : 1; }
}
