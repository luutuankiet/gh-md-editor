// Learner search: one search over exercises, roadmap topics and skills.
//   GET /api/learner-search?q=          keyword results, never waits on a network
//   GET /api/learner-search/meaning?q=  results by meaning; empty q starts the index
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readmeOf } from './activity.mjs';
import { ALIAS_GROUPS, buildIndex, hasFullMatch, rank, wordsOf } from './learner-search-rank.mjs';
import { createEmbedder, documentText, endpointProblem, queryText } from './learner-search-embed.mjs';

const REUSE_MS = 2_000;
const REFRESH_MS = 60_000;
const LOAD_LIMIT_MS = 60_000;
const MAX_FILE = 100_000;
const MAX_QUERY = 300;
const KEYWORD_LIMIT = 30;
const MEANING_LIMIT = 10;
// Provisional: no real model has been measured against these yet.
const MIN_SCORE = 0.25;
const STAND_OUT = 1.5;
const STAND_OUT_FROM = 20;

const list = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);
const readText = async (file) => (file ? (await fs.readFile(file, 'utf8').catch(() => '')).slice(0, MAX_FILE) : '');

// --- text that may leave this host -------------------------------------------

function projectNames(root, exercises) {
  const names = new Set([path.basename(root)]);
  for (const ex of exercises) {
    const parts = ex.path.split(path.sep);
    for (const marker of ['tmp', 'teaching-exercises']) {
      const at = parts.indexOf(marker);
      if (at > 0) names.add(parts[at - 1]);
    }
    if (typeof ex.lesson?.origin?.project === 'string') names.add(ex.lesson.origin.project);
  }
  return [...names].filter((n) => n.length > 2 && !['tmp', 'home'].includes(n)).sort((a, b) => b.length - a.length);
}

function scrubber(names) {
  const patterns = names.map((name) => {
    const words = wordsOf(name).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return words.length ? new RegExp(`(?<![\\p{L}\\p{N}])${words.join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`, 'giu') : null;
  }).filter(Boolean);
  return (text) => {
    let out = String(text ?? '')
      .replace(/[a-z]+:\/\/\S+/gi, ' ')
      .replace(/(?<![\w/])(?:~|\.{1,2}|[A-Za-z]:)?[\\/][\w.@-]+(?:[\\/][\w.@-]+)*/g, ' ')
      .replace(/(?<![\w/])[\w.@-]+(?:\/[\w.@-]+)*\/[\w@-]+\.\w+/g, ' ');
    for (const pattern of patterns) out = out.replace(pattern, ' ');
    return out.replace(/\s+/g, ' ').trim();
  };
}

const SENT_FIELDS = ['topic', 'summary', 'principle', 'pattern', 'task', 'blurb', 'about', 'aliases'];

// --- items -------------------------------------------------------------------

async function exerciseItem(ex, id) {
  const lesson = ex.lesson ?? {};
  const code = ex.entry ? path.join(ex.path, ex.entry) : null;
  const readme = await readmeOf(ex.path, null);
  return {
    id, title: ex.name, kind: 'exercise', place: ex.topic, state: ex.state,
    open: { type: 'exercise', path: ex.clientPath, entry: ex.entry },
    fields: {
      topic: ex.topic, summary: ex.summary, principle: lesson.principle, pattern: lesson.pattern,
      tags: list(lesson.tags), readme: await readText(readme), code: await readText(code),
    },
    refs: [['topic', lesson.nodes], ['skill', lesson.skills], ['buildsOn', lesson.buildsOn], ['prerequisite', lesson.prerequisites]],
  };
}

function roadmapItems({ roadmap, states }) {
  const titles = new Map(roadmap.nodes.map((n) => [n.id, n.title]));
  const whole = {
    id: `roadmap:${roadmap.id}`, title: roadmap.title ?? roadmap.id, kind: 'roadmap', place: 'Roadmaps', state: null,
    open: { type: 'roadmap', roadmap: roadmap.id }, fields: { blurb: roadmap.blurb ?? roadmap.summary }, refs: [],
  };
  return [whole, ...roadmap.nodes.map((n) => ({
    id: `node:${n.id}`, title: n.title ?? n.id,
    kind: roadmap.id === 'skills' ? 'skill' : n.parent ? 'roadmap-topic' : 'milestone',
    place: [whole.title, titles.get(n.parent)].filter(Boolean).join(' > '),
    state: states[n.id] ?? null,
    open: { type: 'node', roadmap: roadmap.id, node: n.id },
    fields: { blurb: n.blurb, about: n.about, aliases: list(n.aliases), roadmap: whole.title },
    refs: [['parent', n.parent ? [n.parent] : []], ['prerequisite', n.prereqs]],
  }))];
}

// A lesson names things loosely: a full node id, a bare skill id, or an exercise.
function resolveLinks(items) {
  const ids = new Set(items.map((i) => i.id));
  const loose = new Map();
  for (const item of items) {
    const names = item.kind === 'exercise' ? [item.title] : item.kind === 'skill' ? item.fields.aliases : [];
    for (const name of names) if (!loose.has(name)) loose.set(name, item.id);
  }
  for (const item of items) {
    item.links = item.refs.flatMap(([relation, refs]) => list(refs).flatMap((ref) => {
      const to = [`node:${ref}`, `node:skills.${ref}`, `exercise:${ref}`, `exercise:${item.place}/${ref}`].find((id) => ids.has(id)) ?? loose.get(ref);
      return to ? [{ to, relation }] : [];
    }));
  }
  return items;
}

// --- why a result matched ----------------------------------------------------

function snippetOf(item, reason) {
  const text = [reason.field === 'title' ? item.title : item.fields[reason.field] ?? ''].flat().join(', ').replace(/\s+/g, ' ');
  const terms = reason.how === 'alias' ? ALIAS_GROUPS[reason.group] : [reason.term];
  const at = Math.max(0, ...terms.map((t) => text.toLowerCase().indexOf(t)));
  const from = Math.max(0, at - 50);
  return `${from ? '...' : ''}${text.slice(from, at + 100)}${text.length > at + 100 ? '...' : ''}`;
}

const shown = (item, why) => ({ id: item.id, kind: item.kind, title: item.title, place: item.place, state: item.state, why, open: item.open });

function whyKeyword({ item, words, reason, via }) {
  if (!reason) return { via: { id: via.item.id, kind: via.item.kind, title: via.item.title, relation: via.relation, forward: via.forward } };
  return { field: reason.field, how: reason.how, words, snippet: snippetOf(item, reason) };
}

// deps: root, cacheHome(), settings, offReason, sendJson, snapshotItems
// (progress-sync) and roadmapSource() from roadmaps.mjs.
export function createLearnerSearch({ root, cacheHome, settings, offReason, sendJson, snapshotItems, roadmapSource }) {
  const folder = () => path.join(cacheHome(), 'learner-search');
  const embedder = createEmbedder(folder);
  const copies = new Map(); // sync account → { views, at, stale, loading }
  let current = null;

  // Roadmaps from the sync service: the copy at hand now, a refresh behind it.
  async function syncedRoadmaps({ key, load }) {
    const file = path.join(folder(), `roadmaps-${createHash('sha256').update(key).digest('hex').slice(0, 16)}.json`);
    if (!copies.has(key)) {
      const copy = { views: null, at: 0, stale: true, loading: false };
      copies.set(key, copy);
      copy.ready = fs.readFile(file, 'utf8').then((text) => { copy.views ??= JSON.parse(text); }).catch(() => {});
    }
    const copy = copies.get(key);
    await copy.ready;
    if (!copy.loading && Date.now() - copy.at > REFRESH_MS) {
      copy.loading = true;
      copy.at = Date.now();
      let timer;
      const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('too slow')), LOAD_LIMIT_MS); timer.unref(); });
      Promise.race([load(), limit]).then(async (views) => {
        copy.views = views;
        copy.stale = false;
        current = null;
        await fs.mkdir(folder(), { recursive: true });
        await fs.writeFile(`${file}.${process.pid}`, JSON.stringify(views), { mode: 0o600 });
        await fs.rename(`${file}.${process.pid}`, file);
      }).catch(() => { copy.stale = true; }).finally(() => { clearTimeout(timer); copy.loading = false; });
    }
    return copy;
  }

  async function collect() {
    const missing = [];
    const stale = [];
    const exercises = await snapshotItems().catch(() => { missing.push('exercises'); return []; });
    let views = [];
    try {
      const source = await roadmapSource();
      const copy = source.remote ? await syncedRoadmaps(source) : { views: await source.load(), stale: false };
      if (!copy.views) missing.push('roadmaps');
      else if (copy.stale) stale.push('roadmaps');
      views = copy.views ?? [];
    } catch { missing.push('roadmaps'); }

    const taken = new Set();
    const items = await Promise.all(exercises.map((ex) => {
      const id = `exercise:${ex.topic}/${ex.name}`;
      const unique = taken.has(id) ? `${id}~${ex.id}` : id;
      taken.add(id);
      return exerciseItem(ex, unique);
    }));
    items.push(...views.flatMap(roadmapItems));
    return { items: resolveLinks(items), index: buildIndex(items), scrub: scrubber(projectNames(root, exercises)), missing, stale };
  }

  function data() {
    if (!current || Date.now() > current.until) {
      const entry = { until: Infinity };
      entry.promise = collect().finally(() => { entry.until = Date.now() + REUSE_MS; });
      current = entry;
    }
    return current.promise;
  }

  async function keyword(query) {
    const { index, missing, stale } = await data();
    const ranked = query ? rank(index, query) : [];
    return { query, results: ranked.slice(0, KEYWORD_LIMIT).map((row) => shown(row.item, whyKeyword(row))), exactMatch: hasFullMatch(ranked, query), missing, stale };
  }

  async function meaning(query, s) {
    const conf = {
      endpoint: String(s['learnerSearch.endpoint'] ?? '').trim().replace(/\/+$/, ''),
      model: String(s['learnerSearch.model'] || 'gemini-embedding-2'),
      apiKey: String(s['learnerSearch.apiKey'] ?? '').trim(),
    };
    const none = (status) => ({ query, ...status, results: [] });
    if (s['learnerSearch.enabled'] === false) return none({ state: 'off', reason: 'learnerSearch.enabled is false' });
    if (!conf.endpoint) return none({ state: 'off', reason: 'learnerSearch.endpoint is empty' });
    const problem = endpointProblem(conf.endpoint);
    if (problem) return none({ state: 'unavailable', reason: problem });

    const { items, scrub } = await data();
    const docs = items.map((item) => ({
      text: documentText(conf.model, { title: scrub(item.title), text: SENT_FIELDS.flatMap((f) => item.fields[f] ?? []).map(scrub).filter(Boolean).join('. ') }),
    }));
    const space = embedder(conf);
    const asked = scrub(query);
    if (!asked) return none(await space.ensure(conf, docs));
    const { scores, ...status } = await space.search(conf, docs, queryText(conf.model, asked));
    if (!scores) return none(status);
    const mean = scores.reduce((sum, n) => sum + n, 0) / (scores.length || 1);
    const spread = Math.sqrt(scores.reduce((sum, n) => sum + (n - mean) ** 2, 0) / (scores.length || 1));
    const least = scores.length < STAND_OUT_FROM ? MIN_SCORE : Math.max(MIN_SCORE, mean + STAND_OUT * spread);
    const results = items.map((item, i) => ({ item, score: scores[i] })).filter((r) => r.score >= least)
      .sort((a, b) => b.score - a.score).slice(0, MEANING_LIMIT)
      .map(({ item, score }) => shown(item, { how: 'meaning', score: Math.round(score * 1000) / 1000 }));
    return { query, ...status, results };
  }

  async function route(req, res, url) {
    if (req.method !== 'GET' || !['/api/learner-search', '/api/learner-search/meaning'].includes(url.pathname)) return false;
    try {
      const s = await settings();
      if (!s['exercises.enabled']) return sendJson(res, 403, { error: offReason(s, 'exercises.enabled') }), true;
      const query = (url.searchParams.get('q') ?? '').trim().slice(0, MAX_QUERY);
      sendJson(res, 200, await (url.pathname.endsWith('/meaning') ? meaning(query, s) : keyword(query)));
    } catch (e) {
      console.error(`[learner-search] ${e?.message ?? e}`);
      sendJson(res, 500, { error: 'learner search failed; the server log says why' });
    }
    return true;
  }

  return { route };
}
