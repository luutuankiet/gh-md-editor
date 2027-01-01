// The Map on the command line: `unplaced` lists what it could not place, and
// `guesses` checks, tries out or installs a file of guessed links.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { configHome, jsonOnStdout, readSettings, serversToAsk } from './learner-cli.mjs';
import { cleanTopic } from './exercise-lesson.mjs';
import { installGuesses, readGuesses } from './map-data.mjs';

const SERVER_LIMIT = 20_000; // ms; other hosts' rows come from the sync service
export const fail = (message, code) => Object.assign(new Error(message), { code });

export async function placement() {
  try { return await import('./dist/map-placement.mjs'); } catch (e) {
    if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
    throw fail('dist/map-placement.mjs is missing: run `npm run build:server` first', 1);
  }
}

// ---------- the Map's data

// `get(route)` answers the JSON body or throws an error with its `status`.
export function askServer(e) {
  return async (route) => {
    const token = e.auth ? `${route.includes('?') ? '&' : '?'}token=${encodeURIComponent(e.auth)}` : '';
    const res = await fetch(`${e.base}${route}${token}`, { signal: AbortSignal.timeout(SERVER_LIMIT) });
    const body = await res.json();
    if (!res.ok) throw Object.assign(new Error(body.error ?? `${route} answered ${res.status}`), { status: res.status });
    return body;
  };
}

// `patch(route, change)` answers like `get`. An error without a `status` means no answer came.
export function patchServer(e) {
  return async (route, change) => {
    const res = await fetch(`${e.base}${route}${e.auth ? `?token=${encodeURIComponent(e.auth)}` : ''}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change), signal: AbortSignal.timeout(SERVER_LIMIT),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.error ?? `${route} answered ${res.status}`), { status: res.status });
    return body;
  };
}

// No server: the same routes in this process, over the working folder.
export async function askHere() {
  const settings = await readSettings();
  const [{ createExercises }, { createProgressSync }, { createRoadmaps }, { createMapData }] = await Promise.all([
    import('./exercises.mjs'), import('./progress-sync.mjs'), import('./roadmaps.mjs'), import('./map-data.mjs'),
  ]);
  const root = process.cwd();
  const deps = {
    root, configHome,
    settings: async () => settings,
    offReason: (_conf, key) => `${key} is off: set it to true in ${path.join(configHome(), 'settings.json')}`,
    resolveSafe: (p) => path.resolve(root, p),
    toClientPath: (abs) => (abs.startsWith(root + path.sep) ? path.relative(root, abs) : abs),
    sendJson: (res, code, body) => Object.assign(res, { code, body }),
    readBody: async () => Buffer.alloc(0),
    broadcast: () => {},
    chatTerminals: () => [], // no server, so no chat is open
    refreshChats: async () => {},
  };
  const exercises = createExercises(deps);
  const sync = createProgressSync({ ...deps, exercises });
  const parts = [exercises, sync, createRoadmaps({ ...deps, snapshotItems: sync.snapshotItems }), createMapData(deps)];
  return async (route) => {
    const res = {};
    for (const part of parts) if (await part.route({ method: 'GET' }, res, new URL(route, 'http://here'))) break;
    if (res.code !== 200) throw Object.assign(new Error(res.body?.error ?? `${route} is not known`), { status: res.code });
    return res.body;
  };
}

// Exercises read as off when settings.json is broken: say that instead.
export async function refused(message) {
  const { _error } = await readSettings();
  return _error ? fail(_error, 1) : fail(message, 3);
}

// The first server that has the Map, else this process. 403 is final: every
// server on this host reads the same settings.
async function openMap() {
  const { servers, elsewhere } = serversToAsk();
  for (const e of servers) {
    const get = askServer(e);
    try { return { get, map: await get('/api/map'), root: e.root, from: 'server', elsewhere, server: e }; } catch (err) {
      if (err.status === 403) throw await refused(err.message);
    }
  }
  const get = await askHere();
  try { return { get, map: await get('/api/map'), root: process.cwd(), from: 'local', elsewhere: false, server: null }; } catch (err) {
    throw err.status === 403 ? await refused(err.message) : fail(err.message, 1);
  }
}

// A broken topic.json reads like no topic.json in the server's answer.
async function brokenTopics(home) {
  const folders = new Map(home.items.filter((i) => !i.missing && i.dir && !home.topicMeta?.[i.topicPath]).map((i) => [i.topicPath, path.dirname(i.dir)]));
  const broken = [];
  for (const [topic, dir] of folders) {
    try {
      const text = await fs.readFile(path.join(dir, 'topic.json'), 'utf8');
      if (cleanTopic(JSON.parse(text))) broken.push(topic);
    } catch (e) {
      if (!['ENOENT', 'ENOTDIR'].includes(e?.code)) broken.push(topic);
    }
  }
  return broken;
}

// Everything the Map draws from, plus `missing`: what did not load. The Map
// shows the same failures as a notice, because the rest looks complete.
export async function loadMap() {
  const { get, map, root, from, elsewhere, server } = await openMap();
  const missing = [];
  const lost = (source, what, why) => missing.push({ source, what, why: String(why) });

  const [home, fleet, list] = await Promise.all([
    get('/api/exercises/home?workspace=.').catch((e) => { throw fail(`this host's exercises did not load: ${e.message}`, 1); }),
    get('/api/sync/fleet').catch((e) => ({ error: e.message })),
    get('/api/roadmaps').catch((e) => { throw fail(`the roadmaps did not load: ${e.message}`, 1); }),
  ]);
  if (home.partial) lost('home', "this host's exercises", 'the folder scan stopped early');
  if (!home.topicMeta) lost('topics', 'topic details', 'the server did not send them');
  else for (const topic of await brokenTopics(home)) lost('topics', `topic details of ${topic}`, 'topic.json cannot be read');
  if (fleet.error) lost('hosts', "other hosts' exercises", fleet.error);

  const loaded = await Promise.all(list.roadmaps.map(({ id, title }) => get(`/api/roadmaps/${encodeURIComponent(id)}`)
    .then((r) => ({ roadmap: r.roadmap, progress: Object.fromEntries((r.nodes ?? []).map((n) => [n.id, n.state])), aim: r.aim, struggles: r.recentStruggles }), (e) => { lost('roadmaps', `roadmap "${title}"`, e.message); return null; })));
  const roadmaps = loaded.filter(Boolean);
  if (map.guessesProblem) lost('guesses', 'installed guesses', map.guessesProblem);
  if (map.stateProblem) lost('state', 'your corrections', map.stateProblem);

  const { buildFromAnswers, UNPLACED_ID } = await placement();
  const build = (guesses) => buildFromAnswers({
    home, otherHosts: fleet.exercises ?? [], roadmaps: roadmaps.map((r) => r.roadmap),
    progress: Object.assign({}, ...roadmaps.map((r) => r.progress)), guesses, overrides: map.state?.overrides ?? null,
  });
  // The level seen over the most exercises, as `brief` picks it.
  const aim = roadmaps.reduce((best, r) => ((r.aim?.recent ?? 0) > (best?.recent ?? 0) ? r.aim : best), null);
  return { get, root, from, elsewhere, server, otherHosts: fleet.exercises ?? [], missing, aim, struggles: roadmaps.flatMap((r) => r.struggles ?? []), hasLevel: roadmaps.every((r) => r.aim && r.struggles), guesses: map.guesses ?? null, build, UNPLACED_ID };
}

export function warnings({ missing, elsewhere, root }) {
  const lines = missing.map((m) => `  ${m.what}: ${m.why}`);
  if (lines.length) lines.unshift('INCOMPLETE: some data did not load, so this can be wrong:');
  if (elsewhere) lines.unshift(`note: no server covers this folder; answered by the one for ${root}`);
  return lines;
}

// ---------- gh-md-editor unplaced

const UNPLACED_USAGE = 'usage: gh-md-editor unplaced [--json]';

// Exit 0 with or without items, also when `complete` is false; 1 when the data
// did not load, 2 for bad usage, 3 when exercises are off.
export async function runUnplaced(argv) {
  if (argv.some((a) => a === '--help' || a === '-h')) {
    console.log(`${UNPLACED_USAGE}\n  lists what the Map shows under "Not placed yet". Changes nothing.`);
    return 0;
  }
  const wrong = argv.find((a) => a !== '--json');
  if (wrong !== undefined) { console.error(`unknown argument ${wrong}\n${UNPLACED_USAGE}`); return 2; }
  const print = argv.includes('--json') ? jsonOnStdout() : console.log;
  try {
    const data = await loadMap();
    const graph = data.build(data.guesses);
    const items = graph.children(data.UNPLACED_ID).map((id) => {
      const { kind, title, archived } = graph.node(id);
      const reason = graph.links(id).find((e) => e.from === id && e.to === data.UNPLACED_ID)?.reason;
      return { id, kind, title, holds: graph.children(id).length, archived: !!archived, reason: reason ?? null };
    });
    const counts = {};
    for (const kind of ['area', 'skill', 'topic', 'exercise']) {
      counts[kind] = { unplaced: items.filter((i) => i.kind === kind).length, total: graph.ofKind(kind).length };
    }
    if (argv.includes('--json')) {
      print(JSON.stringify({ root: data.root, from: data.from, complete: !data.missing.length, missing: data.missing, counts, items }, null, 2));
      return 0;
    }
    const totals = Object.entries(counts).map(([kind, n]) => `${kind} ${n.unplaced} of ${n.total}`).join(', ');
    const lines = items.map((i) => [i.kind, i.id, i.title, i.holds ? `holds ${i.holds}` : '', i.archived ? 'archived' : '', i.reason ?? ''].join('\t').trimEnd());
    console.log([...warnings(data), `not placed yet: ${items.length} (${totals})`, ...lines].join('\n'));
    return 0;
  } catch (e) { console.error(e.message); return e.code === 3 ? 3 : 1; }
}

// ---------- gh-md-editor guesses

const GUESSES_USAGE = 'usage: gh-md-editor guesses <file> [--dry-run]';

// item id -> its main parent
function parentsOf(graph) {
  const parents = new Map();
  for (const { id } of graph.nodes) for (const child of graph.children(id)) parents.set(child, id);
  return parents;
}

function compareGraphs(before, after, unplaced) {
  const [was, is] = [parentsOf(before), parentsOf(after)];
  const line = (graph, id, ...more) => [graph.node(id).kind, id, graph.node(id).title, ...more].join('\t');
  const items = after.nodes.map((n) => n.id).filter((id) => id !== unplaced);
  const known = items.filter((id) => before.node(id));
  const moved = known.filter((id) => was.get(id) !== is.get(id));
  return [
    ['placed', moved.filter((id) => was.get(id) === unplaced).map((id) => line(after, id, `-> ${is.get(id)}`))],
    ['no longer placed', moved.filter((id) => is.get(id) === unplaced).map((id) => line(after, id, `was ${was.get(id)}`))],
    ['moved', moved.filter((id) => ![was.get(id), is.get(id)].includes(unplaced)).map((id) => line(after, id, `${was.get(id)} -> ${is.get(id)}`))],
    ['new on the Map', items.filter((id) => !before.node(id)).map((id) => line(after, id, is.has(id) ? `-> ${is.get(id)}` : ''))],
    ['gone from the Map', before.nodes.map((n) => n.id).filter((id) => id !== unplaced && !after.node(id)).map((id) => line(before, id))],
    ['still not placed', known.filter((id) => is.get(id) === unplaced && was.get(id) === unplaced).map((id) => line(after, id))],
  ];
}

// Exit 0 when the file is valid, 1 when it is not or the Map's data did not
// load, 3 when exercises are off. Writes nothing.
async function dryRun(source) {
  let guesses;
  try { guesses = await readGuesses(source); } catch (e) { console.error(`not valid, nothing changed: ${e.message}`); return 1; }
  try {
    const data = await loadMap();
    const after = data.build(guesses);
    const { used, alreadyLinked, removed, ignored } = after.report;
    const same = JSON.stringify(guesses) === JSON.stringify(data.guesses);
    console.log([
      `dry run, nothing changed: ${source} is valid${same ? ' and is the file already installed' : ''}`,
      ...warnings(data),
      `links: ${used} used, ${alreadyLinked} already there, ${removed} removed by you, ${ignored.length} ignored`,
      ...ignored.map((i) => `  ${i.what}\t${i.from} -> ${i.to}\t${i.why}`),
      ...compareGraphs(data.build(data.guesses), after, data.UNPLACED_ID).flatMap(([name, lines]) => [`${name}: ${lines.length}`, ...lines.map((l) => `  ${l.trimEnd()}`)]),
    ].join('\n'));
    return 0;
  } catch (e) { console.error(`the file is valid, but its effect is unknown: ${e.message}`); return e.code === 3 ? 3 : 1; }
}

// `gh-md-editor guesses <file>` installs the Map's guessed links for every
// server that shares this config folder; an open Map shows them on its next load.
export async function runGuesses(argv) {
  const files = argv.filter((a) => a !== '--dry-run');
  if (files.length !== 1 || files[0].startsWith('-')) {
    const help = files.some((a) => a === '--help' || a === '-h');
    console[help ? 'log' : 'error'](`${GUESSES_USAGE}\n  --dry-run shows what the file would change on the Map and writes nothing.`);
    return help ? 0 : 2;
  }
  const source = path.resolve(files[0]);
  if (argv.length > 1) return dryRun(source);
  try {
    const done = await installGuesses(configHome(), source);
    if (done.same) { console.log(`already installed: ${done.file}`); return 0; }
    console.log(`installed: ${done.file}`);
    if (done.previous) console.log(`the one before: ${done.previous}`);
    if (done.broken) console.log(`the file that was there is broken and was kept as: ${done.broken}`);
    return 0;
  } catch (e) {
    console.error(`not installed, nothing changed: ${e.message}`);
    return 1;
  }
}
