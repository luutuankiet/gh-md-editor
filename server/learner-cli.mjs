// `gh-md-editor brief`: a plain-text learner brief for an agent about to write
// an exercise. Sections in priority order (SUGGEST, GAPS, NEAR, IDS) after a
// header and an `aim:` line; --budget trims whole sections from the bottom
// (SUGGEST never below 3 lines) and the last line always says what was cut.
//
//   gh-md-editor brief [--topic t] [--near node] [--roadmap a,b] [--tag a,b] [--days N] [--budget N] [--json]
//   gh-md-editor brief --node <id> [--prompt]   one node's evidence, or the build-an-exercise prompt
//   gh-md-editor brief --skills               every id on the skill map with its title, for `skills` in lesson.json
//   gh-md-editor brief --check <exercise folder>
//
// Data: a live server on this host (serversToAsk), else the sync service, else the
// local roadmap folder. Exercises near the scope come from lesson cards under
// the working folder (a server's root when one runs) and in the exercise home.
// Exit 3: no learner data.
// Offline (sync service or local folder) there are no grader passes: cards
// count as new exercises, and the header says so.
import { existsSync, promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { listServers } from './daemon.mjs';
import { cleanLesson, cleanTopic } from './exercise-lesson.mjs';
import { ignoredFolders, isIgnored } from './exercise-ignore.mjs';
import { folderForNew, homeFolder, idsOf, loadMoves, placeOf, repoOf } from './exercise-place.mjs';
import { fillRoadmap, nearNodes, nodesOfLesson, localDay, localStore, cloudStore, withSkills, skillsRoadmap, syncConfig, usableEndpoint, defaultHost, ownEvidence, dayOfPass, withWait, BRIEF_WAIT } from './roadmaps.mjs';
import { withFleet, addFleet } from './fleet-evidence.mjs';
import { hostFacts, hostsLine, unknownHost } from './fleet-hosts.mjs';
import { buildActivity, readmeOf, MAX_DAYS } from './activity.mjs';
import { entryFile } from './exercise-entry.mjs';
import { exercisePrompt } from './exercise-prompt.mjs';
import { readSettingsFile } from './user-settings.mjs';
import { exerciseRow, exerciseRows } from './exercise-rows.mjs';
import { roadmapItems } from './learner-search.mjs';
import { buildIndex, rank } from './learner-search-rank.mjs';
import { askBoth, cleanSearchArgs, renderSearch } from './learner-search-text.mjs';

// Matches the design doc's size script (chars / 3.6), so --budget means the same tokens there and here.
const CHARS_PER_TOKEN = 3.6;
const CAPS = { suggest: 4, gaps: 4, near: 6, ids: 12 };
const NEAR_LEAST = 3; // rows with links are long: shorten the list this far before a whole section goes
const GLYPH = { done: '+', learning: '~', new: '.', skip: '-', claimed: '?' };
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.cache']);
const MAX_SCAN_DEPTH = 8;
// The server's scan finds teaching-exercises/ down to 11 levels below the home,
// so an exercise sits at most 13 below it.
const HOME_SCAN_DEPTH = 13;

export function configHome() {
  if (process.env.GH_MD_EDITOR_HOME) return path.join(process.env.GH_MD_EDITOR_HOME, 'config');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), 'gh-md-editor');
}

const BOOL_FLAGS = new Set(['json', 'prompt', 'skills']);

// Also used by GET /api/learner/brief with the query's values.
export function cleanArgs(raw) {
  const out = { topic: '', near: '', roadmap: '', budget: 1500, check: '', node: '', tag: '', host: '', days: 14, json: false, prompt: false, skills: false, ...raw };
  out.budget = Number(out.budget) || 1500;
  const days = Number(out.days);
  out.days = Number.isInteger(days) && days >= 1 ? Math.min(days, MAX_DAYS) : 14;
  return out;
}

function parseArgs(argv) {
  const out = {};
  const known = new Set(['topic', 'near', 'roadmap', 'budget', 'check', 'node', 'tag', 'host', 'days', ...BOOL_FLAGS]);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (!known.has(key)) throw new Error(`unknown flag ${argv[i]}`);
    out[key] = BOOL_FLAGS.has(key) ? true : (argv[++i] ?? '');
  }
  if (Object.hasOwn(out, 'host') && !out.host) throw new Error('--host needs a host name');
  if (out.prompt && !out.node) throw new Error('--prompt needs --node <id>');
  return cleanArgs(out);
}

// With --json, stdout holds the JSON and nothing else. The modules a command loads
// log with console.log, which is right in a server; here that goes to stderr.
// Returns what prints the JSON. Only for a command, never in a server's process.
export function jsonOnStdout() {
  const print = console.log;
  console.log = console.error;
  return print;
}

// ---------- data sources ----------

// The running servers to ask, in order, each with its `base` URL. Only servers
// whose folder holds `folder` count, nearest first; when there is
// none, any server does and `elsewhere` is true.
export function serversToAsk(folder = process.cwd()) {
  const real = (dir) => { try { return realpathSync(dir); } catch { return dir; } };
  const servers = listServers().map((e) => {
    const host = ['0.0.0.0', '::', '', undefined].includes(e.host) ? '127.0.0.1' : e.host.includes(':') ? `[${e.host}]` : e.host;
    return { ...e, real: real(e.root), base: `http://${host}:${e.port}` };
  });
  const around = servers.filter((e) => path.relative(e.real, folder).split(path.sep)[0] !== '..').sort((a, b) => b.real.length - a.real.length);
  return { servers: around.length ? around : servers, elsewhere: !around.length };
}

// `sync`: {away}, or null with sync off. `away` is set when a server could not reach the service.
async function fromServer(days, sync) {
  for (const e of serversToAsk().servers) {
    const q = [e.auth && `token=${encodeURIComponent(e.auth)}`, sync && `wait=${BRIEF_WAIT}`].filter(Boolean).join('&');
    const get = async (p) => {
      const res = await fetch(`${e.base}${p}${p.includes('?') ? '&' : '?'}${q}`, { signal: AbortSignal.timeout(5000) });
      if (sync && res.status === 502) sync.away = true;
      if (!res.ok) throw new Error(`${p} answered ${res.status}`);
      return res.json();
    };
    try {
      if (sync?.away) return null; // the next server asks the same service
      const { roadmaps } = await get('/api/roadmaps');
      const out = [];
      for (const r of roadmaps) {
        const { roadmap } = await get(`/api/roadmaps/${encodeURIComponent(r.id)}`);
        const view = await get(`/api/learner?roadmap=${encodeURIComponent(r.id)}`);
        out.push({ roadmap, view });
      }
      // An older server has no activity route: FOCUS is built locally then.
      const activity = await get(`/api/activity?days=${days}`).catch(() => null);
      // The page's own order. A server older than the ranking sends none: it is worked out here then.
      const today = await get('/api/today?all=1').catch(() => null);
      const ranked = today && Object.hasOwn(today, 'focus') ? today.suggested : null;
      return { src: 'server', root: e.root, ownOnly: out.some((i) => !i.view.everyHost), items: out, activity, ranked, plan: today?.checkin?.plan };
    } catch { /* try the next server, then the stores */ }
  }
  return null;
}

// null when the store holds nothing of the learner's, unless `needed`.
async function fromStore(store, src, exercises, needed = false) {
  const listed = await store.listRoadmaps();
  const items = [];
  const checkin = await store.getCheckin(localDay()).catch(() => null);
  // The skill map is always listed; the starter copy alone, with no marks,
  // is not learner data.
  let learner = false;
  for (const r of listed) {
    const roadmap = r.nodes ? r : await store.getRoadmap(r.id);
    if (!roadmap) continue;
    const [progress, links] = await Promise.all([store.getProgress(roadmap.id), store.listLinks({ roadmap: roadmap.id })]);
    if (roadmap.source !== 'builtin' || Object.keys(progress ?? {}).length || links.length) learner = true;
    items.push({ roadmap, links, view: fillRoadmap({ roadmap, progress, exercises, links, checkin }) });
  }
  return learner || needed ? { src, root: process.cwd(), items, plan: checkin?.plan } : null;
}

// `_error` says why a file that is there could not be read.
export const readSettings = () => readSettingsFile(path.join(configHome(), 'settings.json'));

// The exercise list and sync of one folder, in this process.
export async function syncModules(root, settings) {
  const [{ createExercises }, { createProgressSync }] = await Promise.all([import('./exercises.mjs'), import('./progress-sync.mjs')]);
  const inside = (abs) => (abs.startsWith(root + path.sep) ? path.relative(root, abs) : abs);
  const deps = { root, configHome, settings: async () => settings, resolveSafe: (p) => path.resolve(root, p), toClientPath: inside, chatTerminals: () => [], refreshChats: async () => {} };
  const exercises = createExercises(deps);
  return { exercises, sync: createProgressSync({ ...deps, exercises }) };
}

function syncUsable(settings) {
  const c = syncConfig(settings);
  return !settings._error && !!settings['exercises.enabled'] && !!(c.enabled && c.endpoint && c.username && c.password && usableEndpoint(c.endpoint));
}

// The sync modules in this process, or null with sync off. `own(root, cards)` gives
// this host's evidence rows; a card the exercise list lacks counts as new.
async function syncHere(host) {
  const settings = await readSettings();
  if (!syncUsable(settings)) return null;
  const open = async (root) => (await syncModules(root, settings)).sync;
  return {
    away: false,
    fleet: open(process.cwd()).then((s) => s.fleetEvidence()).catch(() => null), // asked at once, so its wait overlaps the others
    async own(root, cards) {
      const rows = ownEvidence(await open(root).then((s) => s.snapshotItems()).catch(() => []), host);
      const have = new Set(rows.map((r) => r.key));
      return [...rows, ...cards.filter((k) => !have.has(`${host}~${k.id}`)).map((k) => ({ ...newRow(host, k), same: k.ref }))];
    },
  };
}

const newRow = (host, k) => ({ key: `${host}~${k.id}`, state: 'new', tries: 0, at: null, lesson: k.lesson, finishedDates: [], passes: [], byHand: false, firstTry: false });

async function loadData(cards, days, sync = null) {
  const server = await fromServer(days, sync);
  if (server) return server;
  const conf = await readSettings();
  const c = syncConfig(conf);
  const host = c.host || defaultHost();
  const exercises = sync ? withFleet(await sync.own(process.cwd(), cards), await sync.fleet).exercises : cards.map((k) => newRow(host, k));
  if ((await sync?.fleet)?.error) sync.away = true; // one wait is enough
  // Work on any synced host is learner data, also before the first manual mark.
  const worked = !!sync && exercises.some((e) => e.state !== 'new' || e.passes?.length > 0);
  if (!sync?.away && c.enabled && c.endpoint && c.username && c.password && usableEndpoint(c.endpoint)) {
    const cloud = await withWait(BRIEF_WAIT, () => fromStore(withSkills(cloudStore(c)), 'cloud', exercises, worked)).catch(() => null);
    if (cloud) return cloud;
  }
  return fromStore(withSkills(localStore(path.join(configHome(), 'roadmaps'))), 'local', exercises, worked || (!!sync?.away && exercises.length > 0)).catch(() => null);
}

// Lesson cards under `root` and in the exercise home: teaching-exercises/<topic>/<NN-slug>/.grade/lesson.json.
// Folders matching */tmp/*/ws/ are scratch copies and skipped.
// So are the folders in the exercises.ignoredFolders setting.
async function scanCards(root) {
  const out = [];
  const seen = new Set(); // the home may be inside `root`
  const settings = await readSettings();
  const folders = ignoredFolders(settings['exercises.ignoredFolders']);
  const ignored = [...folders, ...await Promise.all(folders.map((f) => fs.realpath(f).catch(() => f)))];
  const walk = async (dir, depth, max) => {
    if (depth > max || /\/tmp\/[^/]+\/ws(\/|$)/.test(dir)) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (!ent.isDirectory() || SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.name === '.grade') {
        const lesson = await readCard(dir);
        if (lesson && path.basename(path.dirname(path.dirname(dir))) === 'teaching-exercises') {
          const real = await fs.realpath(dir).catch(() => dir);
          if (seen.has(real) || isIgnored(real, ignored)) continue;
          seen.add(real);
          out.push({
            ref: `${path.basename(path.dirname(dir))}/${path.basename(dir)}`,
            topic: path.basename(path.dirname(dir)), lesson, dir: real, readme: await readmeOf(real, null), archived: false,
          });
        }
        continue;
      }
      if (ent.name.startsWith('.')) continue;
      await walk(abs, depth + 1, max);
    }
  };
  await walk(root, 0, MAX_SCAN_DEPTH);
  const home = homeFolder(settings);
  if (home) await walk(home, 0, HOME_SCAN_DEPTH);
  const moves = await loadMoves(configHome());
  const ids = idsOf(await Promise.all(out.map((k) => placeOf(k.dir, settings, moves))));
  return out.map((k) => ({ id: ids.get(k.dir), ...k }));
}

async function readCard(exDir) {
  try { return cleanLesson(JSON.parse(await fs.readFile(path.join(exDir, '.grade', 'lesson.json'), 'utf8'))); } catch { return null; }
}

// The order /api/today gives, worked out here because no server gave it.
async function rankHere(data, cards, evidence) {
  const [{ rankSuggestions }, { openFocus }] = await Promise.all([import('./today-ranking.mjs'), import('./focus-cli.mjs')]);
  if (evidence) return rankSuggestions(data.items, evidence, data.session, data.plan);
  // The scanned cards do not say which exercises are done; this list does.
  const home = await openFocus().then(({ get }) => get('/api/exercises/home?workspace=.')).catch(() => null);
  const stateOf = new Map((home?.items ?? []).map((i) => [`${i.topic}/${i.name}`, i.state]));
  const exercises = cards.map((k) => ({ same: k.ref, lesson: k.lesson, state: stateOf.get(k.ref) ?? 'new' }));
  return rankSuggestions(data.items, exercises, data.session, data.plan);
}

// Names and links for the lesson cards, as `k.fields`; for the command and for
// GET /api/learner/brief.
export async function nameCards(cards, source) {
  const rows = exerciseRows(source);
  await Promise.all(cards.map(async (k) => { k.fields = await rows.here(k.dir, { lesson: k.lesson, host: k.host }); }));
}

// ---------- scope ----------

function matcher(topic) {
  const t = topic.toLowerCase();
  if (!t) return { node: () => true, card: () => true };
  const node = (n) => n.id.includes(t) || n.title.toLowerCase().includes(t) || (n.aliases ?? []).some((a) => a.includes(t));
  const card = (k) => [k.ref, k.lesson.pattern, k.lesson.principle, ...(k.lesson.tags ?? []), ...(k.lesson.skills ?? []), ...(k.lesson.nodes ?? [])]
    .some((s) => typeof s === 'string' && s.toLowerCase().includes(t));
  return { node, card };
}

const TOPIC_MATCHES = 3;
const TOPIC_CLOSE = 0.6; // a topic counts when it scores this share of the best one

// For a phrase nothing contains: the closest topics by the search ranking, best first.
// A topic that shares only filler words or a guessed spelling is not a match.
function topicsBySearch(phrase, roadmaps) {
  const topics = roadmaps.flatMap((roadmap) => roadmapItems({ roadmap, states: {} })).filter((i) => i.open.type === 'node');
  const found = rank(buildIndex(topics), phrase).filter((r) => r.sure > 0);
  const best = Math.max(0, ...found.map((r) => r.score));
  return [...new Set(found.filter((r) => r.score >= TOPIC_CLOSE * best).map((r) => r.item.open.node))].slice(0, TOPIC_MATCHES);
}

// ---------- brief data (shared by the CLI and GET /api/learner/brief) ----------

const CAP_FOCUS = 6;
const CAP_SESSION = 8;
const tagsOf = (list) => (list ?? []).filter((t) => typeof t === 'string');
const neighbour = (byId, state) => (id) => ({ id, title: byId.get(id)?.title ?? id, state: state.get(id)?.state ?? 'new', passes: state.get(id)?.evidence?.passes ?? 0 });

// data: {src, root, items: [{roadmap, view}]}; cards: lesson cards
// [{id, ref, topic, lesson, dir, host?, readme, archived}]; activity: the
// /api/activity answer or null. → plain data, no budget cut (what --json prints).
export function briefData(data, cards, activity, args) {
  const want = args.roadmap ? new Set(args.roadmap.split(',')) : null;
  const items = data.items.filter((it) => !want || want.has(it.roadmap.id));
  const wantTags = args.tag ? args.tag.split(',').map((t) => t.trim()).filter(Boolean) : [];
  const hasTags = (tags) => wantTags.every((t) => tags.includes(t));
  let match = matcher(args.topic);
  let topicMatch = [];
  if (args.topic && !cards.some(match.card) && !items.some((it) => it.roadmap.nodes.some(match.node))) {
    topicMatch = topicsBySearch(args.topic, items.map((it) => it.roadmap));
    const chosen = new Set(topicMatch);
    match = { node: (n) => chosen.has(n.id), card: (k) => items.some((it) => nodesOfLesson(k.lesson, it.roadmap).some((id) => chosen.has(id))) };
  }
  const listed = data.hostCards ?? cards; // with --host, that host's only
  const suggest = [];
  const gaps = new Map();
  const ids = new Set();
  const scopeIds = new Set();
  const nodeTags = new Map();
  let aim = null;
  let node = null;

  for (const { roadmap, view: full } of items) {
    const byId = new Map(roadmap.nodes.map((n) => [n.id, n]));
    // A node's tags: its own plus those of the exercises joined to it.
    for (const n of roadmap.nodes) nodeTags.set(n.id, new Set(tagsOf(n.tags)));
    for (const k of cards) for (const id of nodesOfLesson(k.lesson, roadmap)) for (const t of tagsOf(k.lesson?.tags)) nodeTags.get(id)?.add(t);
    const view = nearNodes(full, args.near || null);
    const state = new Map(view.nodes.map((n) => [n.id, n]));
    const inScope = (id) => state.has(id) && byId.has(id) && match.node(byId.get(id)) && hasTags([...(nodeTags.get(id) ?? [])]);
    for (const n of view.nodes) if (inScope(n.id)) scopeIds.add(n.id);
    if (!aim || (view.aim?.recent ?? 0) > aim.recent) aim = view.aim;
    for (const s of view.suggestedNext) {
      if (!inScope(s.id)) continue;
      const n = state.get(s.id);
      suggest.push({ id: s.id, state: n.state, readiness: n.readiness ?? 0, difficulty: s.difficulty, why: s.why });
      ids.add(s.id);
    }
    const under = [...view.frontier.filter(inScope), ...view.recentStruggles.map((s) => s.node).filter(inScope)];
    for (const id of under) {
      for (const p of byId.get(id)?.prereqs ?? []) {
        const pn = full.nodes.find((x) => x.id === p);
        if (!pn || pn.state === 'done' || pn.state === 'skip' || (pn.evidence?.passes ?? 0) > 0) continue;
        if (!gaps.has(p)) gaps.set(p, new Set());
        gaps.get(p).add(id.split('.').pop());
        ids.add(p);
      }
    }
    if (args.node && byId.has(args.node) && !node) node = nodeBlock(args.node, roadmap, full, cards, nodeTags, data, listed);
  }

  // Both lists hold the same topics; `data.ranked` has them in the page's order, each once.
  const byTopic = new Map(suggest.map((s) => [s.id, s]));
  const ranked = (data.ranked ?? []).filter((r) => byTopic.has(r.id)).map((r) => ({ ...byTopic.get(r.id), reason: r.reason, outsideFocus: r.outsideFocus }));

  const cardOk = (k) => hasTags(tagsOf(k.lesson?.tags)) || (k.lesson?.nodes ?? []).some((n) => scopeIds.has(n));
  const near = listed.filter((k) => (match.card(k) || (k.lesson?.nodes ?? []).some((n) => scopeIds.has(n))) && (!wantTags.length || cardOk(k)));
  const skills = new Set(near.flatMap((k) => k.lesson?.skills ?? []));
  const tagCount = new Map();
  for (const k of listed) for (const t of tagsOf(k.lesson?.tags)) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
  for (const { roadmap } of items) for (const n of roadmap.nodes) for (const t of tagsOf(n.tags)) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);

  return {
    date: new Date().toISOString().slice(0, 10),
    scope: [args.topic && `topic:${args.topic}`, args.near && `near:${args.near}`, wantTags.length && `tag:${wantTags.join(',')}`, args.node && `node:${args.node}`].filter(Boolean).join(',') || 'all',
    roadmaps: items.map((i) => i.roadmap.id),
    src: data.src,
    ...(topicMatch.length && { topicMatch }),
    ...(data.fleetNotes && { fleetNotes: data.fleetNotes }),
    ...(data.fleet && { fleet: data.fleet }),
    ...(args.host && { host: args.host }),
    aim,
    suggest: data.ranked ? ranked : suggest,
    gaps: [...gaps].map(([id, by]) => ({ id, neededBy: [...by] })),
    near: near.map((k) => ({ ...k.fields, ref: k.ref, difficulty: k.lesson?.difficulty ?? null, pattern: k.lesson?.pattern ?? k.lesson?.principle ?? '' })),
    ids: { nodes: [...ids], skills: [...skills] },
    focus: focusRows(activity, items, cards, nodeTags, hasTags, wantTags.length > 0),
    focusDays: args.days,
    tags: [...tagCount].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    node: args.node ? node : undefined,
    session: data.session?.session || data.session?.error ? data.session : undefined,
  };
}

// Where a new exercise for `folder` (absolute, or null for none) goes:
// {newFolder, project?}, `project` only when the folder is in a git repo.
// Empty without a usable exercise home; nodeBlock then names a folder itself.
export async function newExercisePlace(folder, settings) {
  if (!homeFolder(settings)) return {};
  const newFolder = await folderForNew({ project: folder, settings }).catch(() => null);
  if (!newFolder) return {};
  const repo = folder ? await repoOf(folder) : null;
  return { newFolder, ...(repo && existsSync(path.join(repo.root, '.git')) ? { project: path.join(repo.root, repo.within) } : {}) };
}

// One node's evidence and what the "build an exercise" prompt needs.
function nodeBlock(id, roadmap, full, cards, nodeTags, data, listed = cards) {
  const byId = new Map(roadmap.nodes.map((n) => [n.id, n]));
  const state = new Map(full.nodes.map((n) => [n.id, n]));
  const own = byId.get(id);
  const ev = state.get(id)?.evidence ?? {};
  const toNeighbour = neighbour(byId, state);
  const joined = listed.filter((k) => nodesOfLesson(k.lesson, roadmap).includes(id));
  const anyDir = cards.map((k) => k.dir).find((d) => d && d.includes('/teaching-exercises/'));
  const folder = data.newFolder ?? (data.root ? path.join(data.root, 'teaching-exercises') : anyDir ? anyDir.slice(0, anyDir.indexOf('/teaching-exercises/') + 19) : null);
  return {
    id,
    title: own.title,
    about: own.about ?? '',
    tags: [...(nodeTags.get(id) ?? [])],
    roadmap: { id: roadmap.id, title: roadmap.title },
    state: state.get(id)?.state ?? 'new',
    passes: ev.passes ?? 0,
    lastPass: ev.lastPass ?? null,
    box: ev.box ?? null,
    due: ev.due === true,
    prereqs: (own.prereqs ?? []).map(toNeighbour),
    leadsTo: roadmap.nodes.filter((n) => (n.prereqs ?? []).includes(id)).map((n) => toNeighbour(n.id)),
    exercises: joined.map((k) => ({
      ...k.fields, ref: k.ref, host: k.host ?? null, path: k.dir ?? null, readme: k.readme ?? null, archived: k.archived === true,
      pattern: k.lesson?.pattern ?? k.lesson?.principle ?? '', difficulty: k.lesson?.difficulty ?? null, tags: tagsOf(k.lesson?.tags),
    })),
    folder,
    project: data.project,
  };
}

// Focus over the activity window: per node, topic and tag, tries + 2 x passes.
function focusRows(activity, items, cards, nodeTags, hasTags, scoped) {
  if (!activity?.exercises?.length) return [];
  const byKey = new Map();
  const bump = (kind, id, tries, passes, last, tags, host) => {
    const k = `${kind}|${id}`;
    const row = byKey.get(k) ?? { kind, id, tries: 0, passes: 0, last: '', tags: new Set(), hosts: new Set() };
    row.tries += tries;
    row.passes += passes;
    if (last > row.last) row.last = last;
    for (const t of tags) row.tags.add(t);
    if (host) row.hosts.add(host);
    byKey.set(k, row);
  };
  for (const ex of activity.exercises) {
    if (scoped && !hasTags(tagsOf(ex.tags))) continue;
    const dates = Object.keys(ex.byDay ?? {}).sort();
    const tries = dates.reduce((s, d) => s + ex.byDay[d][0], 0);
    const passes = dates.reduce((s, d) => s + ex.byDay[d][1], 0);
    const last = dates[dates.length - 1] ?? '';
    const tags = tagsOf(ex.tags);
    const from = ex.elsewhere ? ex.host : null;
    bump('topic', ex.topic, tries, passes, last, tags, from);
    for (const t of tags) bump('tag', t, tries, passes, last, [], from);
    for (const { roadmap } of items) for (const id of nodesOfLesson(ex, roadmap)) bump('node', id, tries, passes, last, nodeTags.get(id) ?? [], from);
  }
  return [...byKey.values()]
    .map(({ hosts, ...r }) => ({ ...r, tags: [...r.tags], ...(hosts.size && { hosts: [...hosts] }), focus: r.tries + 2 * r.passes }))
    .sort((a, b) => b.focus - a.focus || b.last.localeCompare(a.last));
}

// ---------- render ----------

// The plain-text brief, cut to args.budget.
export function renderBrief(b, args) {
  const head = [
    `BRIEF ${b.date} scope=${b.scope} roadmaps=${b.roadmaps.join(',') || 'none'} src=${b.src} budget=${args.budget}`,
    `glyphs: + done ~ learning . new - skip ? claimed | r=readiness`,
    // Grader passes live only in a running server's exercise state.
    ...(b.src === 'server' || b.fleetNotes ? [] : ['note: offline, no grader passes; mastery, struggles and aim come from manual progress only']),
    ...(b.topicMatch ? [`topic matched by search: ${b.topicMatch.join(', ')}`] : []),
    ...(b.fleet ? [hostsLine(b.fleet, b.host && `NEAR, FOCUS, TAGS and NODE exercises: ${b.host} only; the rest counts every host`)] : []),
    ...(b.fleetNotes ?? []),
    b.aim ? `aim: ${b.aim.difficulty} (first-try ${Math.round((b.aim.firstTry ?? 0) * 100)}% over last ${b.aim.recent})` : 'aim: core (no graded exercises yet)',
  ];
  const sections = [];
  if (b.node) {
    const n = b.node;
    sections.push({ name: 'NODE', title: `NODE ${n.id} "${n.title}" (${n.roadmap.id})`, cap: 20, rows: [
      `state ${GLYPH[n.state] ?? '.'} ${n.state} passes ${n.passes}${n.lastPass ? ` last ${String(n.lastPass).slice(0, 10)}` : ''} box ${n.box ?? '-'}${n.due ? ' due' : ''}`,
      ...(n.about ? [`about: ${n.about}`] : []),
      `tags: ${n.tags.join(',') || '(none)'}`,
      `prereqs: ${n.prereqs.map((p) => `${p.id} ${GLYPH[p.state] ?? '.'}`).join(', ') || '(none)'}`,
      `leads to: ${n.leadsTo.map((p) => `${p.id} ${GLYPH[p.state] ?? '.'}`).join(', ') || '(none)'}`,
      ...n.exercises.map((e) => `ex ${exerciseRow(e)} | ${e.pattern.slice(0, 50)} tags ${e.tags.join(',') || '-'} host ${e.host ?? 'this'}${e.archived ? ' archived' : ''} ${e.path ?? ''}`),
      `folder: ${n.folder ?? '(unknown)'}`,
    ] });
  }
  if (b.sessionRows) sections.push({ name: 'SESSION', ...b.sessionRows, cap: CAP_SESSION });
  sections.push(
    { name: 'SUGGEST', title: 'SUGGEST (pick 2-4; aim = level for the next exercise)', rows: b.suggest.map((s) => `${s.id} ${GLYPH[s.state] ?? '.'} r${s.readiness} aim:${s.difficulty}${s.outsideFocus ? ' OUTSIDE the focus session' : ''} why: ${[s.reason, s.why].filter(Boolean).join(' ')}`), cap: CAPS.suggest, floor: 3 },
    { name: 'FOCUS', title: `FOCUS (last ${b.focusDays} days; focus = tries + 2 x passes)`, rows: b.focus.map((f) => `${f.kind} ${f.id} tries ${f.tries} pass ${f.passes} last ${f.last}${f.tags.length ? ` tags ${f.tags.join(',')}` : ''}${f.hosts ? ` | also on host ${f.hosts.join(', ')}` : ''}`), cap: CAP_FOCUS, floor: 3 },
    { name: 'TAGS', title: 'TAGS (reuse these before inventing new ones)', rows: [b.tags.map(([t, c]) => `${t} ${c}`).join(', ') || '(none yet)'], cap: 1 },
    { name: 'GAPS', title: 'GAPS (prereq under a frontier node or a struggle, no pass yet)', rows: b.gaps.map((g) => `${g.id}  needed by ${g.neededBy.join(', ')}`), cap: CAPS.gaps },
    { name: 'NEAR', title: 'NEAR (existing exercises in scope; do not duplicate)', rows: b.near.map((k) => `${exerciseRow(k)} | ${k.pattern.slice(0, 50)}${k.elsewhere ? ` | on host ${k.host}` : ''}`), cap: CAPS.near, least: NEAR_LEAST },
    { name: 'IDS', title: 'IDS for lesson.json', rows: [`nodes: ${b.ids.nodes.slice(0, CAPS.ids).join(' ') || '(none in scope)'}`, `skills: ${b.ids.skills.slice(0, CAPS.ids).join(' ') || '(none in scope)'}`], cap: 2 },
  );
  return fit(head, sections, args.budget);
}

// What `brief` prints for these args: --prompt text, --json data, or the text brief.
// → {type: 'text' | 'json', body}; null when --node names no known node.
export function briefOutput(data, cards, activity, args) {
  const b = briefData(data, cards, activity, args);
  if (args.node && !b.node) return null;
  if (args.prompt) return { type: 'text', body: exercisePrompt(b.node) };
  if (args.json) return { type: 'json', body: b };
  return { type: 'text', body: renderBrief({ ...b, sessionRows: data.sessionRows }, args) };
}

// Lay out sections, then cut until the text fits the budget: drop the lowest
// section with no floor; when only floored sections are left, take a row off
// the lowest one still above its floor.
function fit(head, sections, budget) {
  const block = (s, n) => {
    const rows = s.rows.slice(0, n);
    const more = s.rows.length - rows.length;
    return [s.title, ...(rows.length ? rows : ['(none)']), ...(more > 0 ? [`(+${more} more)`] : []), ''];
  };
  const shown = sections.map((s) => ({ s, n: s.cap }));
  const cut = [];
  const text = () => [...head, '', ...shown.flatMap(({ s, n }) => block(s, n)), `trimmed: ${cut.join(', ') || 'none'}`].join('\n');
  while (text().length / CHARS_PER_TOKEN > budget) {
    const long = shown.find((x) => x.s.least && Math.min(x.n, x.s.rows.length) > x.s.least);
    if (long) { long.n = Math.min(long.n, long.s.rows.length) - 1; if (!cut.includes(`${long.s.name} rows`)) cut.push(`${long.s.name} rows`); continue; }
    const drop = shown.findLastIndex((x) => !x.s.floor && x.s.name !== 'NODE');
    if (drop >= 0) { cut.unshift(shown[drop].s.name); shown.splice(drop, 1); continue; }
    const shrink = shown.findLast((x) => x.s.floor && x.n > x.s.floor && x.n > 0 && Math.min(x.n, x.s.rows.length) > x.s.floor);
    if (!shrink) break;
    shrink.n = Math.min(shrink.n, shrink.s.rows.length) - 1;
    if (!cut.includes(`${shrink.s.name} rows`)) cut.push(`${shrink.s.name} rows`);
  }
  return text();
}

// ---------- --skills ----------

// The learner's skill map (the starter without learner data) as indented lines, `<skill id>  <title>`.
function skillLines(data) {
  const { nodes = [] } = (data?.items ?? []).find((it) => it.roadmap.id === 'skills')?.roadmap ?? skillsRoadmap() ?? {};
  const lines = [];
  const walk = (parent, depth) => {
    for (const n of nodes.filter((x) => (x.parent ?? '') === parent).sort((a, b) => a.order - b.order)) {
      lines.push(`${'  '.repeat(depth)}${n.id.slice('skills.'.length)}  ${n.title}`);
      walk(n.id, depth + 1);
    }
  };
  walk('', 0);
  return lines;
}

// ---------- --check ----------

async function check(dir, data) {
  let raw;
  try { raw = JSON.parse(await fs.readFile(path.join(dir, '.grade', 'lesson.json'), 'utf8')); } catch (e) {
    return { code: 1, line: `fail lesson.json: ${e?.code === 'ENOENT' ? 'missing' : 'not JSON'}` };
  }
  const lesson = cleanLesson(raw) ?? {};
  const known = new Set((data?.items ?? []).flatMap((it) => it.roadmap.nodes.map((n) => n.id)));
  // Without learner data `skills.<id>` nodes are checked against the starter
  // skill map; other nodes only with it.
  if (!data) for (const n of skillsRoadmap()?.nodes ?? []) known.add(n.id);
  const problems = [];
  for (const k of ['nodes', 'skills']) {
    const dropped = (Array.isArray(raw[k]) ? raw[k] : []).filter((x) => !(lesson[k] ?? []).includes(x));
    if (dropped.length) problems.push(`${k} dropped by the cleaner: ${dropped.join(' ')}`);
  }
  const unknown = (lesson.nodes ?? []).filter((n) => !known.has(n) && (data || n.startsWith('skills.')));
  if (unknown.length) problems.push(`nodes not in any roadmap: ${unknown.join(' ')}`);
  const entry = raw?.entry;
  if (entry !== undefined && (typeof entry !== 'string' || await entryFile(dir) !== path.normalize(entry))) problems.push(`entry is not a file inside the exercise: ${typeof entry === 'string' ? entry : JSON.stringify(entry)}`);
  const nodes = lesson.nodes ?? [];
  const summary = `${nodes.length} node${nodes.length === 1 ? '' : 's'}${nodes.length ? ` (${nodes.join(' ')})` : ''}, ${(lesson.skills ?? []).length} skill, difficulty ${lesson.difficulty ?? 'unset'}${data ? '' : ', nodes outside skills unchecked (no learner data)'}`;
  return problems.length ? { code: 1, line: `fail lesson.json: ${problems.join('; ')}` } : { code: 0, line: `ok lesson.json: ${summary}` };
}

// topic.json of the exercise's topic folder (or of `dir` itself when it is a
// topic folder) → {code, line}, or null when there is none.
async function checkTopic(dir) {
  for (const d of [dir, path.dirname(dir)]) {
    let raw;
    try { raw = JSON.parse(await fs.readFile(path.join(d, 'topic.json'), 'utf8')); } catch (e) {
      if (e?.code === 'ENOENT') continue;
      return { code: 1, line: 'fail topic.json: not JSON' };
    }
    const clean = cleanTopic(raw) ?? {};
    const dropped = Object.keys(raw ?? {}).filter((k) => !(k in clean) || (Array.isArray(raw[k]) && raw[k].length !== clean[k].length));
    return dropped.length
      ? { code: 1, line: `fail topic.json: dropped by the cleaner: ${dropped.join(' ')}` }
      : { code: 0, line: `ok topic.json: ${Object.keys(clean).join(' ') || 'empty'}` };
  }
  return null;
}

// Where names and links come from: the server that gave the answer, else this process.
async function linkSource(server) {
  const [{ addressFor, linkNote }, { askHere, askServer }] = await Promise.all([import('./focus-cli.mjs'), import('./map-cli.mjs')]);
  const from = await addressFor(server);
  return { get: server ? askServer(server) : await askHere().catch((e) => async () => { throw e; }), root: server?.root ?? process.cwd(), address: from.address, note: from.address ? linkNote(from) : null };
}

export async function runBrief(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) { console.error(String(e.message)); return 2; }
  // --check, --skills and --prompt print text, also with --json.
  const print = args.json && !args.check && !args.skills && !args.prompt ? jsonOnStdout() : console.log;
  const root = process.cwd();
  const cards = args.check || args.skills ? [] : await scanCards(root);
  const host = syncConfig(await readSettings()).host || defaultHost();
  const sync = args.check || args.skills ? null : await syncHere(host);
  const data = await loadData(cards, args.days, sync);
  if (args.check) {
    const dir = path.resolve(args.check);
    const r = await check(dir, data);
    const t = await checkTopic(dir);
    console.log(r.line);
    if (t) console.log(t.line);
    return r.code || t?.code || 0;
  }
  if (args.skills) {
    const lines = skillLines(data);
    console.log(lines.join('\n') || 'no skill map');
    return lines.length ? 0 : 3;
  }
  if (!data) { console.log('no learner data (no server, no sync, no local store)'); return 3; }
  // A running server's own root holds the exercises it already counts.
  const scanned = data.root && data.root !== root ? await scanCards(data.root) : cards;
  for (const k of scanned) k.host ??= host;
  const fleet = await sync?.fleet;
  const wrong = unknownHost(args.host, fleet && hostFacts({ ...fleet, readAt: null }), host);
  if (wrong) { console.error(wrong); return 2; }
  const own = fleet ? await sync.own(data.root ?? root, scanned) : [];
  const { exercises, joined } = withFleet(own, fleet);
  // Without a server answer, FOCUS reads the scanned cards' attempts directly.
  const activity = data.activity ?? await buildActivity({
    exercises: scanned.map((k) => ({ key: `${host}~${k.id}`, topic: k.topic, lesson: k.lesson, dir: k.dir, host, readme: k.readme })),
    checkins: {}, days: args.days,
  });
  if (!args.prompt) {
    await (await import('./focus-cli.mjs')).addSession(data);
    data.ranked ??= await rankHere(data, scanned, fleet && exercises);
  }
  await nameCards(scanned, await linkSource(serversToAsk().servers.find((e) => data.src === 'server' && e.root === data.root)));
  addFleet({ data, cards: scanned, activity }, own, fleet, joined, dayOfPass, args.host);
  if (joined && data.ownOnly) data.fleetNotes.push('note: the running server is an older version: aim, mastery and GAPS count the passes of this host only; passes on other hosts are not known to it');
  if (args.node) Object.assign(data, await newExercisePlace(root, await readSettings()));
  const out = briefOutput(data, scanned, activity, args);
  if (!out) { console.error(`no node ${args.node} in ${args.roadmap || 'any roadmap'}`); return 2; }
  print(out.type === 'json' ? JSON.stringify(out.body, null, 2) : out.body);
  return 0;
}

// ---------- gh-md-editor search ----------

// The text answer, with a name and a link on every exercise it may show.
export async function nameHits({ keyword, meaning }, args, source, elsewhere = false) {
  const rows = exerciseRows(source);
  const named = async (part) => ({ ...part, results: await Promise.all(part.results.map(async (r, i) => (i < args.limit ? { ...r, fields: await rows.forHit(r) } : r))) });
  return renderSearch({ keyword: await named(keyword), meaning: await named(meaning) }, { ...args, note: source.note }, source.root, elsewhere);
}

const SEARCH_USAGE = 'usage: gh-md-editor search <words> [--kind exercise,topic,milestone,roadmap,skill] [--host NAME] [--limit N] [--budget N] [--json]';

// A running server's two answers, else null. 403 is final: every server on this
// host reads the same settings.
async function searchServer(query, args) {
  const { servers, elsewhere } = serversToAsk();
  for (const e of servers) {
    const params = new URLSearchParams({ q: query, kind: args.kind ?? '', ...(args.host && { host: args.host }), ...(e.auth && { token: e.auth }) });
    const get = async (route) => {
      const res = await fetch(`${e.base}${route}?${params}`, { signal: AbortSignal.timeout(5000) });
      const body = await res.json();
      if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status });
      return body;
    };
    try {
      const answer = await askBoth(() => get('/api/learner-search'), () => get('/api/learner-search/meaning'), { fresh: true });
      if (args.host && answer.keyword.host !== args.host) continue; // an older server: it did not filter
      return { root: e.root, elsewhere, server: e, ...answer };
    } catch (err) {
      if (err.status === 403 || (args.host && err.status === 400)) throw err;
    }
  }
  return null;
}

// No server: the same modules in this process, over the working folder.
async function searchHere(query, args) {
  const settings = await readSettings();
  if (settings._error) throw new Error(settings._error);
  if (!settings['exercises.enabled']) throw Object.assign(new Error(`exercises.enabled is off: set it to true in ${path.join(configHome(), 'settings.json')}`), { status: 403 });
  const [{ createExercises }, { createProgressSync }, { createRoadmaps }, { createLearnerSearch }] = await Promise.all([
    import('./exercises.mjs'), import('./progress-sync.mjs'), import('./roadmaps.mjs'), import('./learner-search.mjs'),
  ]);
  const root = process.cwd();
  const inside = (abs) => (abs.startsWith(root + path.sep) ? path.relative(root, abs) : abs);
  const deps = { root, configHome, settings: async () => settings, resolveSafe: (p) => path.resolve(root, p), toClientPath: inside, chatTerminals: () => [], refreshChats: async () => {} };
  const { createKeyPin } = await import('./learner-search-key.mjs');
  const { allowed: keyAllowed } = createKeyPin(() => path.join(configHome(), 'learner-search-key.json'));
  const { snapshotItems, fleetSource, service: syncService } = createProgressSync({ ...deps, exercises: createExercises(deps) });
  const { roadmapSource } = createRoadmaps({ ...deps, snapshotItems });
  const cacheHome = () => process.env.GH_MD_EDITOR_HOME || path.join(process.env.HOME || '', '.cache', 'gh-md-editor');
  const search = createLearnerSearch({ ...deps, cacheHome, snapshotItems, roadmapSource, fleetSource, syncService, buildVectors: false, keyAllowed });
  return { root, ...(await askBoth(() => search.keyword(query, args.kinds, undefined, args.host), () => search.meaning(query, settings, args.kinds, args.host), { fresh: true })) };
}

// Links to other hosts need the service once more. Not asked when it is known to be
// away, and never waited for longer than a brief: the saved link is used then.
function knownAway(source, away) {
  const get = (route) => {
    if (route !== '/api/sync/fleet') return source.get(route);
    return away ? Promise.resolve({}) : Promise.race([source.get(route), new Promise((done) => { setTimeout(done, BRIEF_WAIT, {}).unref(); })]);
  };
  return { ...source, get };
}

// Exit 0 with or without hits, 2 for bad usage or an unknown host, 3 when the feature is off.
export async function runSearch(argv) {
  const raw = {};
  const words = [];
  let args;
  try {
    for (let i = 0; i < argv.length; i++) {
      if (!argv[i].startsWith('--')) { words.push(argv[i]); continue; }
      const key = argv[i].slice(2);
      if (!['kind', 'host', 'limit', 'budget', 'json'].includes(key)) throw new Error(`unknown flag ${argv[i]}`);
      raw[key] = key === 'json' ? true : (argv[++i] ?? '');
    }
    if (!words.join('').trim()) throw new Error(SEARCH_USAGE);
    if (Object.hasOwn(raw, 'host') && !raw.host.trim()) throw new Error('--host needs a host name');
    args = { ...cleanSearchArgs(raw), kind: raw.kind };
  } catch (e) { console.error(e.message); return 2; }
  const query = words.join(' ').trim().slice(0, 300);
  const print = raw.json ? jsonOnStdout() : console.log;
  try {
    const answer = await searchServer(query, args) ?? await searchHere(query, args);
    const settings = await readSettings();
    const thisHost = syncConfig(settings).host || defaultHost();
    if (!answer.keyword.fleet && answer.server && syncUsable(settings)) answer.keyword.fleet = { ...hostFacts({ host: thisHost }), olderServer: true };
    const wrong = unknownHost(args.host, answer.keyword.fleet, thisHost);
    if (wrong) { console.error(wrong); return 2; }
    const { fleet } = answer.keyword;
    const cut = ({ results, fleet: _fleet, host: _host, ...rest }) => ({ ...rest, results: results.slice(0, args.limit) });
    const short = { keyword: cut(answer.keyword), meaning: cut(answer.meaning) };
    const source = knownAway(await linkSource(answer.server), !!fleet?.error);
    if (!raw.json) return print(await nameHits(answer, args, source, answer.elsewhere)), 0;
    const rows = exerciseRows(source);
    // `title` is the card's title here; the page's route keeps the folder name there.
    for (const part of Object.values(short)) part.results = await Promise.all(part.results.map(async (r) => ({ ...r, ...await rows.forHit(r) })));
    print(JSON.stringify({ root: answer.root, ...(source.note && { linkNote: source.note }), ...(fleet && { fleet }), ...(args.host && { host: args.host }), ...short }));
    return 0;
  } catch (e) { console.error(e.message); return { 400: 2, 403: 3 }[e.status] ?? 1; }
}
