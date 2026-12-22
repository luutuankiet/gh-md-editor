// `gh-md-editor brief`: a plain-text learner brief for an agent about to write
// an exercise. Sections in priority order (SUGGEST, GAPS, NEAR, IDS) after a
// header and an `aim:` line; --budget trims whole sections from the bottom
// (SUGGEST never below 3 lines) and the last line always says what was cut.
//
//   gh-md-editor brief [--topic t] [--near node] [--roadmap a,b] [--budget N]
//   gh-md-editor brief --check <exercise folder>
//
// Data: a live server on this host (registry), else the sync service, else the
// local roadmap folder. Exercises near the scope come from lesson cards under
// the working folder (a server's root when one runs). Exit 3: no learner data.
// Offline (sync service or local folder) there are no grader passes: cards
// count as new exercises, and the header says so.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { listServers } from './daemon.mjs';
import { cleanLesson } from './exercise-lesson.mjs';
import { fillRoadmap, nearNodes, localStore, cloudStore, syncConfig, usableEndpoint, defaultHost } from './roadmaps.mjs';

// Matches the design doc's size script (chars / 3.6), so --budget means the same tokens there and here.
const CHARS_PER_TOKEN = 3.6;
const CAPS = { suggest: 4, gaps: 4, near: 10, ids: 12 };
const GLYPH = { done: '+', learning: '~', new: '.', skip: '-', claimed: '?' };
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.cache']);
const MAX_SCAN_DEPTH = 8;

function configHome() {
  if (process.env.GH_MD_EDITOR_HOME) return path.join(process.env.GH_MD_EDITOR_HOME, 'config');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), 'gh-md-editor');
}

function parseArgs(argv) {
  const out = { topic: '', near: '', roadmap: '', budget: 1500, check: '' };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (!(key in out)) throw new Error(`unknown flag ${argv[i]}`);
    out[key] = argv[++i] ?? '';
  }
  out.budget = Number(out.budget) || 1500;
  return out;
}

// ---------- data sources ----------

async function fromServer() {
  for (const e of listServers()) {
    const base = `http://127.0.0.1:${e.port}`;
    const q = e.auth ? `token=${encodeURIComponent(e.auth)}` : '';
    const get = async (p) => {
      const res = await fetch(`${base}${p}${p.includes('?') ? '&' : '?'}${q}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`${p} answered ${res.status}`);
      return res.json();
    };
    try {
      const { roadmaps } = await get('/api/roadmaps');
      const out = [];
      for (const r of roadmaps) {
        const { roadmap } = await get(`/api/roadmaps/${encodeURIComponent(r.id)}`);
        const view = await get(`/api/learner?roadmap=${encodeURIComponent(r.id)}`);
        out.push({ roadmap, view });
      }
      return { src: 'server', root: e.root, items: out };
    } catch { /* try the next server, then the stores */ }
  }
  return null;
}

async function fromStore(store, src, exercises) {
  const listed = await store.listRoadmaps();
  const items = [];
  for (const r of listed) {
    const roadmap = r.nodes ? r : await store.getRoadmap(r.id);
    if (!roadmap) continue;
    const [progress, links] = await Promise.all([store.getProgress(roadmap.id), store.listLinks({ roadmap: roadmap.id })]);
    items.push({ roadmap, view: fillRoadmap({ roadmap, progress, exercises, links, checkin: null }) });
  }
  return items.length ? { src, root: process.cwd(), items } : null;
}

async function readSettings() {
  try { return JSON.parse(await fs.readFile(path.join(configHome(), 'settings.json'), 'utf8')); } catch { return {}; }
}

async function loadData(cards) {
  const server = await fromServer();
  if (server) return server;
  const conf = await readSettings();
  const c = syncConfig(conf);
  const host = c.host || defaultHost();
  const exercises = cards.map((k) => ({ key: `${host}~${k.id}`, state: 'new', tries: 0, at: null, lesson: k.lesson, finishedDates: [], passes: [], byHand: false, firstTry: false }));
  if (c.enabled && c.endpoint && c.username && c.password && usableEndpoint(c.endpoint)) {
    const cloud = await fromStore(cloudStore(c), 'cloud', exercises).catch(() => null);
    if (cloud) return cloud;
  }
  return fromStore(localStore(path.join(configHome(), 'roadmaps')), 'local', exercises).catch(() => null);
}

// Lesson cards under `root`: teaching-exercises/<topic>/<NN-slug>/.grade/lesson.json.
// Folders matching */tmp/*/ws/ are scratch copies and skipped.
async function scanCards(root) {
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > MAX_SCAN_DEPTH || /\/tmp\/[^/]+\/ws(\/|$)/.test(dir)) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (!ent.isDirectory() || SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.name === '.grade') {
        const lesson = await readCard(dir);
        if (lesson && path.basename(path.dirname(path.dirname(dir))) === 'teaching-exercises') {
          const real = await fs.realpath(dir).catch(() => dir);
          out.push({ id: createHash('sha1').update(real).digest('hex').slice(0, 16), ref: `${path.basename(path.dirname(dir))}/${path.basename(dir)}`, lesson });
        }
        continue;
      }
      if (ent.name.startsWith('.')) continue;
      await walk(abs, depth + 1);
    }
  };
  await walk(root, 0);
  return out;
}

async function readCard(exDir) {
  try { return cleanLesson(JSON.parse(await fs.readFile(path.join(exDir, '.grade', 'lesson.json'), 'utf8'))); } catch { return null; }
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

// ---------- render ----------

function render(data, cards, args) {
  const want = args.roadmap ? new Set(args.roadmap.split(',')) : null;
  const items = data.items.filter((it) => !want || want.has(it.roadmap.id));
  const match = matcher(args.topic);
  const suggest = [];
  const gaps = new Map();
  const ids = new Set();
  const scopeIds = new Set();
  let aim = null;
  for (const { roadmap, view: full } of items) {
    const view = nearNodes(full, args.near || null);
    const byId = new Map(roadmap.nodes.map((n) => [n.id, n]));
    const state = new Map(view.nodes.map((n) => [n.id, n]));
    const inScope = (id) => state.has(id) && byId.has(id) && match.node(byId.get(id));
    for (const n of view.nodes) if (inScope(n.id)) scopeIds.add(n.id);
    if (!aim || (view.aim?.recent ?? 0) > aim.recent) aim = view.aim;
    for (const s of view.suggestedNext) {
      if (!inScope(s.id)) continue;
      const n = state.get(s.id);
      suggest.push(`${s.id} ${GLYPH[n.state] ?? '.'} r${n.readiness ?? 0} aim:${s.difficulty} why: ${s.why}`);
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
  }
  const near = cards.filter((k) => match.card(k) || (k.lesson.nodes ?? []).some((n) => scopeIds.has(n)));
  const skills = new Set(near.flatMap((k) => k.lesson.skills ?? []));
  const scope = [args.topic && `topic:${args.topic}`, args.near && `near:${args.near}`].filter(Boolean).join(',') || 'all';
  const head = [
    `BRIEF ${new Date().toISOString().slice(0, 10)} scope=${scope} roadmaps=${items.map((i) => i.roadmap.id).join(',') || 'none'} src=${data.src} budget=${args.budget}`,
    `glyphs: + done ~ learning . new - skip ? claimed | r=readiness`,
    // Grader passes live only in a running server's exercise state.
    ...(data.src === 'server' ? [] : ['note: offline, no grader passes; mastery, struggles and aim come from manual progress only']),
    aim ? `aim: ${aim.difficulty} (first-try ${Math.round((aim.firstTry ?? 0) * 100)}% over last ${aim.recent})` : 'aim: core (no graded exercises yet)',
  ];
  const sections = [
    { name: 'SUGGEST', title: 'SUGGEST (pick 2-4; aim = level for the next exercise)', rows: suggest, cap: CAPS.suggest, floor: 3 },
    { name: 'GAPS', title: 'GAPS (prereq under a frontier node or a struggle, no pass yet)', rows: [...gaps].map(([id, by]) => `${id}  needed by ${[...by].join(', ')}`), cap: CAPS.gaps },
    { name: 'NEAR', title: 'NEAR (existing exercises in scope; do not duplicate)', rows: near.map((k) => `${k.ref} ${k.lesson.difficulty ? `d:${k.lesson.difficulty} ` : ''}${(k.lesson.pattern ?? k.lesson.principle ?? '').slice(0, 50)}`), cap: CAPS.near },
    { name: 'IDS', title: 'IDS for lesson.json', rows: [`nodes: ${[...ids].slice(0, CAPS.ids).join(' ') || '(none in scope)'}`, `skills: ${[...skills].slice(0, CAPS.ids).join(' ') || '(none in scope)'}`], cap: 2 },
  ];
  return fit(head, sections, args.budget);
}

// Lay out sections, then drop from the bottom until the text fits the budget.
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
    const last = shown[shown.length - 1];
    if (!last) break;
    if (last.s.floor && last.n > last.s.floor) { last.n--; if (!cut.includes(`${last.s.name} rows`)) cut.push(`${last.s.name} rows`); continue; }
    if (last.s.floor) break;
    cut.unshift(last.s.name);
    shown.pop();
  }
  return text();
}

// ---------- --check ----------

async function check(dir, data) {
  let raw;
  try { raw = JSON.parse(await fs.readFile(path.join(dir, '.grade', 'lesson.json'), 'utf8')); } catch (e) {
    return { code: 1, line: `fail lesson.json: ${e?.code === 'ENOENT' ? 'missing' : 'not JSON'}` };
  }
  const lesson = cleanLesson(raw) ?? {};
  const known = new Set((data?.items ?? []).flatMap((it) => it.roadmap.nodes.map((n) => n.id)));
  const problems = [];
  for (const k of ['nodes', 'skills']) {
    const dropped = (Array.isArray(raw[k]) ? raw[k] : []).filter((x) => !(lesson[k] ?? []).includes(x));
    if (dropped.length) problems.push(`${k} dropped by the cleaner: ${dropped.join(' ')}`);
  }
  const unknown = (lesson.nodes ?? []).filter((n) => !known.has(n));
  if (data && unknown.length) problems.push(`nodes not in any roadmap: ${unknown.join(' ')}`);
  const nodes = lesson.nodes ?? [];
  const summary = `${nodes.length} node${nodes.length === 1 ? '' : 's'}${nodes.length ? ` (${nodes.join(' ')})` : ''}, ${(lesson.skills ?? []).length} skill, difficulty ${lesson.difficulty ?? 'unset'}${data ? '' : ', nodes unchecked (no learner data)'}`;
  return problems.length ? { code: 1, line: `fail lesson.json: ${problems.join('; ')}` } : { code: 0, line: `ok lesson.json: ${summary}` };
}

export async function runBrief(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) { console.error(String(e.message)); return 2; }
  const root = process.cwd();
  const cards = args.check ? [] : await scanCards(root);
  const data = await loadData(cards);
  if (args.check) {
    const r = await check(path.resolve(args.check), data);
    console.log(r.line);
    return r.code;
  }
  if (!data) { console.log('no learner data (no server, no sync, no local store)'); return 3; }
  // A running server's own root holds the exercises it already counts.
  const scanned = data.root && data.root !== root ? await scanCards(data.root) : cards;
  console.log(render(data, scanned, args));
  return 0;
}
