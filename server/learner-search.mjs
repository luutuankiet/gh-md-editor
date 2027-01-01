// Learner search: one search over exercises, roadmap topics and skills.
//   GET /api/learner-search?q=          keyword results, never waits on a network
//        &host=  only exercises on that synced host; 400 for an unknown one
//        &format=text[&kind=&limit=&budget=]  both as short text for an agent
//   GET /api/learner-search/meaning?q=  results by meaning; empty q starts the index
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { topComment } from './exercise-entry.mjs';
import { readTopicMeta } from './exercise-lesson.mjs';
import { exerciseTitle } from './exercise-prompt.mjs';
import { ALIAS_GROUPS, buildIndex, groupOrder, hasFullMatch, rank, wordsOf, looksLikeName, nameMatchOf, typedName } from './learner-search-rank.mjs';
import { createEmbedder, endpointProblem, modelProfile, similarity, testService } from './learner-search-embed.mjs';
import { createFleetMeaning, otherHostsOn } from './learner-search-fleet.mjs';
import { askBoth, cleanSearchArgs } from './learner-search-text.mjs';
import { hostFacts, unknownHost } from './fleet-hosts.mjs';
import { defaultHost, syncConfig } from './roadmaps.mjs';

const REUSE_MS = 2_000;
const REFRESH_MS = 60_000;
const OLD_MS = 5 * 60_000; // for the command, which asks once and cannot ask again
const LOAD_LIMIT_MS = 60_000;
const MAX_FILE = 100_000;
const MAX_QUERY = 300;
const KEYWORD_LIMIT = 30;
const MEANING_LIMIT = 10;
// For a model with no measured cut-off: clearly above this query's other scores.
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
      // In the exercise home the project's folder is the one above the date.
      if (at > 1 && /^\d{8}(-\d+)?$/.test(parts[at - 1])) names.add(parts[at - 2]);
    }
    if (typeof ex.lesson?.origin?.project === 'string') names.add(ex.lesson.origin.project);
    // A path in the exercise home need not hold the repo's name.
    for (const name of ex.projectNames ?? []) names.add(name);
  }
  return [...names].filter((n) => n.length > 2 && !['tmp', 'home'].includes(n)).sort((a, b) => b.length - a.length);
}

// `Node.js` and `Three.js` are names of things, not files.
const FILE_NAME = /(?<![\w/])(?![A-Z][a-z]+\.js\b)[\w.$-]*[\w$-]\.(?:svelte|mjs|cjs|jsx?|tsx?|py|sh|sql|ya?ml|jsonl?|md|lkml|css|html|toml|ipynb|csv|txt|env)(?::\d+(?:-\d+)?)?(?!\w)/g;

function scrubber(names) {
  const patterns = names.map((name) => {
    const words = wordsOf(name).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return words.length ? new RegExp(`(?<![\\p{L}\\p{N}])${words.join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`, 'giu') : null;
  }).filter(Boolean);
  return (text) => {
    let out = String(text ?? '')
      .replace(/\s*Examples?:\s[^\s,;]*[/.]\S*:\d+(?:-\d+)?(?:,\s*\S*:\d+)*\.?/g, ' ')
      .replace(/(?:[a-z][a-z+.-]*:\/\/|www\.)\S+/gi, ' ')
      .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, ' ')
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, 'an address')
      .replace(/(?<![\w/])(?:~|\.{1,2}|[A-Za-z]:)?[\\/][\w.@-]+(?:[\\/][\w.@-]+)*/g, ' ')
      .replace(/(?<![\w/])[\w.@$*-]+(?:\/[\w.@$*-]+)*\/[\w@$*-]+\.\w+(?::\d+(?:-\d+)?)?/g, 'a file')
      .replace(FILE_NAME, 'a file');
    for (const pattern of patterns) out = out.replace(pattern, ' ');
    return out.replace(/\s+/g, ' ').trim();
  };
}

const SENT_FIELDS = ['topic', 'summary', 'principle', 'pattern', 'task', 'blurb', 'about', 'aliases'];

// --- items -------------------------------------------------------------------

// A comment marks code with `│ `, a README with a fence; snippets leave fences out.
const fenced = (comment) => comment.replace(/(?:^[ \t]*│.*(?:\n|$))+/gm, (block) => `\`\`\`\n${block.replace(/^[ \t]*│ ?/gm, '').trimEnd()}\n\`\`\`\n`);

async function exerciseItem(ex, id, topicTitle) {
  const lesson = ex.lesson ?? {};
  const code = ex.entry ? path.join(ex.path, ex.entry) : null;
  const source = await readText(code);
  const readme = await readText(path.join(ex.path, 'README.md'));
  // Without a README the instructions are the comment at the top of the entry file.
  const comment = readme || !code ? '' : fenced(topComment(source, code));
  return {
    id, title: ex.name, displayTitle: exerciseTitle(ex.name), summary: plainText(ex.summary || lesson.pattern) || null, kind: 'exercise', place: ex.topic, displayPlace: topicTitle || exerciseTitle(ex.topic), state: ex.state,
    open: { type: 'exercise', path: ex.clientPath, entry: ex.entry },
    fields: {
      topic: ex.topic, topicTitle, summary: ex.summary, principle: lesson.principle, pattern: lesson.pattern,
      tags: list(lesson.tags), readme: readme || comment, code: comment ? '' : source,
    },
    refs: [['topic', lesson.nodes], ['skill', lesson.skills], ['buildsOn', lesson.buildsOn], ['prerequisite', lesson.prerequisites]],
  };
}

// An exercise on another host, from its sync row. Its text never leaves for the
// embeddings service: the scrubber does not know that host's project names. That
// host may send its vectors itself, see learner-search-fleet.mjs.
function remoteItem(row) {
  const lesson = row.lesson ?? {};
  const topic = String(row.topic ?? '');
  const name = String(row.name ?? '');
  return {
    id: `exercise:${row.host}~${row.id}`, title: name, displayTitle: exerciseTitle(name), summary: plainText(row.summary || lesson.pattern) || null, kind: 'exercise', place: topic, displayPlace: exerciseTitle(topic), state: row.state,
    remote: true, open: { type: 'remote', host: row.host, id: row.id, url: row.url },
    fields: { topic, summary: row.summary, principle: lesson.principle, pattern: lesson.pattern, tags: list(lesson.tags) },
    refs: [['topic', lesson.nodes], ['skill', lesson.skills]],
  };
}

export function roadmapItems({ roadmap, states }) {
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

const brief = ({ id, kind, title, displayTitle, state, open }) => ({ id, kind, title, displayTitle, state, open });

// A lesson names things loosely: a full node id, a bare skill id, or an exercise.
function resolveLinks(items) {
  const ids = new Map(items.map((i) => [i.id, i]));
  const loose = new Map();
  for (const item of items) {
    if (item.remote) continue; // a lesson here never means an exercise elsewhere
    const names = item.kind === 'exercise' ? [item.title] : item.kind === 'skill' ? item.fields.aliases : [];
    for (const name of names) if (!loose.has(name)) loose.set(name, item.id);
  }
  for (const item of items) {
    item.links = item.refs.flatMap(([relation, refs]) => list(refs).flatMap((ref) => {
      const to = [`node:${ref}`, `node:skills.${ref}`, `exercise:${ref}`, `exercise:${item.place}/${ref}`].find((id) => ids.has(id)) ?? loose.get(ref);
      return to ? [{ to, relation }] : [];
    }));
    item.needs = item.links.filter((l) => l.relation === 'prerequisite').map(({ to }) => {
      return brief(ids.get(to));
    });
  }
  return items;
}

// --- why a result matched ----------------------------------------------------

// Markdown as one line of plain words; fenced code is dropped. The length limits keep
// a long line of unclosed brackets or stars from taking seconds.
function plainText(markdown) {
  return String(markdown ?? '')
    .replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, ' ')
    .replace(/<!--[\s\S]*?(?:-->|(?![\s\S]))/g, ' ')
    .replace(/<\/?[a-z][^<>\n]*>/gi, ' ')
    .replace(/!\[([^\]\n]{0,300})\]\([^)\n]{0,1000}\)/g, '$1')
    .replace(/\[([^\]\n]{0,300})\]\([^)\n]{0,1000}\)/g, '$1')
    .replace(/^[ \t|:-]+$/gm, (line) => (line.includes('---') ? ' ' : line))
    .replace(/^[ \t]*(?:>[ \t]*)*(?:#{1,6}|[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, '')
    .replace(/^[ \t]*>+[ \t]*/gm, '')
    .replace(/(?<![\p{L}\p{N}*_])(\*{1,3}|_{1,3})(?=\S)([^\n]{0,300}?\S)\1(?![\p{L}\p{N}*_])/gu, '$2')
    .replace(/[`|]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// Where the matched word starts in the text, as a whole word, or -1.
function placeOf(term, text) {
  const words = wordsOf(term);
  return text.search(new RegExp(`(?<![\\p{L}\\p{N}])${words.join('[^\\p{L}\\p{N}]+')}s?(?![\\p{L}\\p{N}])`, 'iu'));
}

// One plain line saying where the match is; never code, never half a word.
function snippetOf(item, reason) {
  if (reason.field === 'code') return 'Found in the starter code';
  const text = [reason.field === 'title' ? item.title : item.fields[reason.field] ?? ''].flat().map(plainText).join(', ');
  const terms = reason.how === 'alias' ? ALIAS_GROUPS[reason.group] : [reason.term];
  const found = terms.map((term) => placeOf(term, text)).filter((at) => at >= 0);
  if (!found.length && reason.field === 'readme') return 'Found in the instructions';
  const at = found.length ? Math.min(...found) : 0;
  const space = at > 50 ? text.indexOf(' ', at - 51) : -1;
  const from = at <= 50 ? 0 : space >= 0 && space < at ? space + 1 : at;
  const cut = text.length > at + 100 ? text.lastIndexOf(' ', at + 100) : -1;
  const to = cut > at ? cut : text.length > at + 100 ? at + 100 : text.length;
  return `${from ? '...' : ''}${text.slice(from, to)}${to < text.length ? '...' : ''}`;
}

const shown = (item, why) => ({ id: item.id, kind: item.kind, title: item.title, displayTitle: item.displayTitle, summary: item.summary, place: item.place, displayPlace: item.displayPlace, state: item.state, needs: item.needs, why, open: item.open });

function whyKeyword({ item, words, matched, reason, via }) {
  if (!reason) return { via: { id: via.item.id, kind: via.item.kind, title: via.item.title, displayTitle: via.item.displayTitle, relation: via.relation, forward: via.forward } };
  return { field: reason.field, how: reason.how, words, matched, snippet: snippetOf(item, reason) };
}

const isOver = (item) => ['done', 'skip'].includes(item.state);

// After a best match that is done or is no exercise: the exercise that names it in
// its lesson card, in progress before new. One still waiting on something else is left out.
function nextAfter({ item: best }, items) {
  if (!best || (best.kind === 'exercise' && best.state !== 'done')) return null;
  const ready = items.filter((item) => item.kind === 'exercise' && !item.remote && item !== best && !isOver(item)
    && item.links.some((link) => link.to === best.id)
    && item.needs.every((need) => need.id === best.id || isOver(need)));
  ready.sort((a, b) => (b.state === 'attempted') - (a.state === 'attempted') || a.id.localeCompare(b.id));
  return ready.length ? brief(ready[0]) : null;
}

// deps: root, cacheHome(), settings, offReason, sendJson, snapshotItems
// (progress-sync) and roadmapSource() from roadmaps.mjs.
const KEY_ELSEWHERE = 'the saved API key was entered for another address; enter the key again to use it here';

export function createLearnerSearch({ root, cacheHome, settings, offReason, sendJson, snapshotItems, roadmapSource, fleetSource = async () => null, syncService = null, buildVectors = true, keyAllowed = async () => true, ownRoute = null }) {
  const folder = () => path.join(cacheHome(), 'learner-search');
  const embedder = createEmbedder(folder);
  const copies = new Map(); // sync account → { views, at, savedAt, failed, loading }
  let current = null;

  // From the sync service: the copy at hand now, a refresh behind it.
  // `older`: {name, read} of the file an older version saved, used until there is a new one.
  async function syncedCopy(name, { key, load }, older = null) {
    const fileOf = (kind) => path.join(folder(), `${kind}-${createHash('sha256').update(key).digest('hex').slice(0, 16)}.json`);
    const file = fileOf(name);
    const saved = (from) => Promise.all([fs.readFile(from, 'utf8'), fs.stat(from)]).then(([text, { mtimeMs }]) => ({ views: JSON.parse(text), savedAt: mtimeMs }));
    if (!copies.has(key)) {
      const copy = { views: null, at: 0, savedAt: 0, failed: false, error: null, loading: false };
      copies.set(key, copy);
      copy.ready = saved(file)
        .catch(async (e) => { if (!older) throw e; const was = await saved(fileOf(older.name)); return { ...was, views: older.read(was.views) }; })
        .then((found) => Object.assign(copy, found)).catch(() => {});
    }
    const copy = copies.get(key);
    await copy.ready;
    if (!copy.loading && Date.now() - copy.at > REFRESH_MS) {
      copy.loading = true;
      copy.at = Date.now();
      let timer;
      const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('too slow')), LOAD_LIMIT_MS); timer.unref(); });
      Promise.race([load(copy.views), limit]).then(async (views) => {
        Object.assign(copy, { views, savedAt: Date.now(), failed: false, error: null });
        current = null;
        await fs.mkdir(folder(), { recursive: true });
        await fs.writeFile(`${file}.${process.pid}`, JSON.stringify(views), { mode: 0o600 });
        await fs.rename(`${file}.${process.pid}`, file);
      }, (e) => { copy.failed = true; copy.error = String(e?.message ?? e); }).catch(() => {}).finally(() => { clearTimeout(timer); copy.loading = false; current = null; });
    }
    return copy;
  }

  async function collect() {
    const missing = [];
    const stale = []; // the last refresh failed
    const old = [];
    const exercises = await snapshotItems().catch(() => { missing.push('exercises'); return []; });
    let views = [];
    let loading = false; // nothing to search there until a load ends
    let refreshing = false; // a saved copy was searched, a newer one is on its way
    const note = (name, copy) => {
      if (!copy.views) missing.push(name);
      else if (copy.failed) stale.push(name);
      else if (copy.savedAt && Date.now() - copy.savedAt > OLD_MS) old.push(name);
      if (copy.loading) { if (copy.views) refreshing = true; else loading = true; }
    };
    try {
      const source = await roadmapSource();
      const copy = source.remote ? await syncedCopy('roadmaps', source) : { views: await source.load() };
      note('roadmaps', copy);
      views = copy.views ?? [];
    } catch { missing.push('roadmaps'); }
    let elsewhere = [];
    let fleet; // which hosts are in the answer; not set with sync off
    try {
      const source = await fleetSource();
      const copy = source && await syncedCopy('other-hosts', source, { name: 'exercises', read: (rows) => ({ hosts: null, rows }) });
      if (copy) {
        note('other computers', copy);
        const readAt = copy.savedAt ? new Date(copy.savedAt).toISOString() : null;
        fleet = { ...hostFacts({ host: source.host, ...copy.views, readAt, error: copy.failed ? copy.error : null }), ...(copy.loading && { refreshing: true }) };
      }
      // Work done here for another host is in this host's own list already.
      const doneHere = new Set(exercises.filter((ex) => ex.standIn).map((ex) => `${ex.host}~${ex.id}`));
      elsewhere = (copy?.views?.rows ?? []).filter((row) => !doneHere.has(`${row.host}~${row.id}`));
    } catch { missing.push('other computers'); }

    const topicTitles = new Map(); // topic folder → its own title, read once per folder
    const topicTitleOf = (folder) => {
      if (!topicTitles.has(folder)) topicTitles.set(folder, readTopicMeta(folder).then((meta) => meta?.title));
      return topicTitles.get(folder);
    };
    const taken = new Set();
    const items = await Promise.all(exercises.map(async (ex) => {
      const id = `exercise:${ex.topic}/${ex.name}`;
      const unique = taken.has(id) ? `${id}~${ex.id}` : id;
      taken.add(id);
      return { ...await exerciseItem(ex, unique, await topicTitleOf(path.dirname(ex.path))), owner: ex.host ?? null, syncId: ex.id, standIn: !!ex.standIn };
    }));
    items.push(...views.flatMap(roadmapItems), ...elsewhere.map((row) => ({ ...remoteItem(row), owner: row.host })));
    return { items: resolveLinks(items), index: buildIndex(items), scrub: scrubber(projectNames(root, exercises)), missing, stale, old, loading, refreshing, fleet };
  }

  function data() {
    if (!current || Date.now() > current.until) {
      const entry = { until: Infinity };
      entry.promise = collect().finally(() => { entry.until = Date.now() + REUSE_MS; });
      current = entry;
    }
    return current.promise;
  }

  const ownHost = (s) => syncConfig(s).host || defaultHost();

  // For --host: only exercises on that host. One made here for another host is on both.
  async function onHost(host) {
    if (!host) return () => true;
    const here = ownHost(await settings());
    return (item) => item.kind === 'exercise' && (item.owner === host || (!item.remote && host === here));
  }

  async function keyword(query, kinds = [], limit = KEYWORD_LIMIT, host = '') {
    const { items, index, missing, stale, old, loading, refreshing, fleet } = await data();
    const there = await onHost(host);
    const inKinds = (item) => !kinds.length || kinds.includes(item.kind);
    const everywhere = query ? rank(index, query) : [];
    const found = everywhere.filter((row) => there(row.item));
    // An item named by the query comes first, also when the filter would hide it.
    const name = typedName(query);
    const namedAnywhere = items.map((item) => [item, nameMatchOf(item, name)]).filter(([, by]) => by);
    const named = new Map(namedAnywhere.filter(([item]) => there(item)));
    const byName = [
      ...found.filter((row) => named.has(row.item)),
      ...[...named.keys()].filter((item) => !found.some((row) => row.item === item))
        .map((item) => ({ item, words: [], matched: [], score: 0, focused: 0, strong: true, named: true })),
    ].sort((a, b) => inKinds(b.item) - inKinds(a.item));
    const ranked = [...byName, ...found.filter((row) => !named.has(row.item) && inKinds(row.item))];
    const nameMatch = byName.length > 0;
    const exactMatch = nameMatch || hasFullMatch(ranked);
    // Not said while exercises are still missing: it could be one of those.
    const noSuchName = !namedAnywhere.length && !loading && !missing.includes('exercises') && looksLikeName(name) ? name.split('/').slice(-2).join('/') : null;
    const top = ranked.slice(0, limit);
    return {
      query,
      results: top.map((row) => ({
        ...shown(row.item, row.named ? { field: 'title', how: 'exact', words: [], matched: [] } : whyKeyword(row)),
        weaker: exactMatch && !row.strong && !named.has(row.item),
        nameMatch: named.has(row.item), nameBy: named.get(row.item) ?? null, outsideFilter: !inKinds(row.item),
      })),
      nameMatch, noSuchName, exactMatch, missing, stale, old, loading, refreshing, fleet,
      ...(host && { host }), // an older server ignores the parameter and does not repeat it
      total: ranked.length,
      groupOrder: groupOrder(top),
      next: top.length ? nextAfter(top[0], items.filter(there)) : null,
    };
  }

  // → { conf, profile } for the service, or { stop } saying why there is none.
  async function serviceOf(s, { pin = true } = {}) {
    const model = String(s['learnerSearch.model'] || 'gemini-embedding-2').trim();
    const profile = modelProfile(model);
    const size = Number(s['learnerSearch.dimensions'] || NaN);
    const conf = {
      endpoint: String(s['learnerSearch.endpoint'] ?? '').trim().replace(/\/+$/, ''),
      model,
      dimensions: Number.isInteger(size) && size > 0 ? size : profile.dimensions,
      format: profile.format,
      batch: profile.batch,
      build: buildVectors,
      apiKey: String(s['learnerSearch.apiKey'] ?? '').trim(),
    };
    if (!conf.endpoint) return { stop: { state: 'off', reason: 'learnerSearch.endpoint is empty' } };
    const problem = endpointProblem(conf.endpoint);
    if (problem) return { stop: { state: 'unavailable', reason: problem } };
    if (conf.apiKey && !(await keyAllowed(conf.apiKey, conf.endpoint, pin))) return { stop: { state: 'unavailable', reason: KEY_ELSEWHERE, needsKey: true } };
    return { conf, profile };
  }

  async function docsFor(profile) {
    const { items, scrub, missing } = await data();
    // One empty text makes the service refuse its whole batch.
    const docs = items.filter((item) => !item.remote).map((item) => ({
      item,
      title: scrub(item.title),
      content: SENT_FIELDS.flatMap((f) => item.fields[f] ?? []).map(scrub).filter(Boolean).join('. '),
    })).filter((d) => d.title || d.content).map((d) => ({ item: d.item, text: profile.document({ title: d.title, text: d.content }) }));
    return { docs, scrub, missing };
  }

  const fleetMeaning = syncService && createFleetMeaning({
    folder, settings, service: syncService, syncedCopy,
    spaceFor: async (s) => {
      const { conf, profile, stop } = await serviceOf(s);
      if (stop) return { stop };
      const { docs, missing } = await docsFor(profile);
      // A failed read looks like a host without exercises, and would remove its vectors.
      if (missing.includes('exercises')) return { stop: { state: 'unavailable', reason: 'the exercises of this host could not be read' } };
      return { conf, space: embedder(conf), docs };
    },
  });

  // Only looks. Opening Settings must never send item text or start a build.
  async function status(s) {
    if (s['learnerSearch.enabled'] === false) return { state: 'off', reason: 'learnerSearch.enabled is false' };
    const { conf, profile, stop } = await serviceOf(s, { pin: false });
    if (stop) return stop;
    return embedder(conf).look(conf, (await docsFor(profile)).docs);
  }

  async function test(s) {
    const { conf, stop } = await serviceOf(s);
    if (stop) return { ok: false, reason: stop.reason };
    const answer = await testService(conf);
    if (answer.ok) embedder(conf).forgetFailure();
    return answer;
  }

  async function meaning(query, s, kinds = [], host = '') {
    const there = await onHost(host);
    const none = (state) => ({ query, ...state, results: [] });
    if (s['learnerSearch.enabled'] === false) return none({ state: 'off', reason: 'learnerSearch.enabled is false' });
    const { conf, profile, stop } = await serviceOf(s);
    if (stop) return none(stop);
    const cutOff = Number.parseFloat(s['learnerSearch.minScore']);
    const { docs, scrub } = await docsFor(profile);
    const space = embedder(conf);
    const asked = scrub(query);
    if (!asked) return none(await space.ensure(conf, docs));
    const [{ scores: own, vector, ...status }, copy] = await Promise.all([space.search(conf, docs, profile.query(asked)), otherHostsOn(s) ? fleetMeaning?.copyFor(s, conf) : null]);
    if (!own) return none(status);
    const ranked = docs.map(({ item }, i) => ({ item, score: own[i] }));
    let otherHosts;
    if (copy) {
      // Read again: on a first search the list of their exercises came meanwhile.
      const { found, about } = fleetMeaning.match(copy, (await data()).items.filter((item) => item.remote), vector.length);
      ranked.push(...found.map((f) => ({ item: f.item, score: similarity(vector, f.vector) })));
      otherHosts = { ...about, notCovering: about.notCovering.filter((h) => !host || h.host === host) };
    }
    const scores = ranked.map((r) => r.score);
    const mean = scores.reduce((sum, n) => sum + n, 0) / (scores.length || 1);
    const spread = Math.sqrt(scores.reduce((sum, n) => sum + (n - mean) ** 2, 0) / (scores.length || 1));
    const standOut = scores.length < STAND_OUT_FROM ? MIN_SCORE : Math.max(MIN_SCORE, mean + STAND_OUT * spread);
    const least = Number.isFinite(cutOff) ? cutOff : profile.minScore ?? standOut;
    const results = ranked.filter((r) => r.score >= least && there(r.item) && (!kinds.length || kinds.includes(r.item.kind)))
      .sort((a, b) => b.score - a.score).slice(0, MEANING_LIMIT)
      .map(({ item, score }) => shown(item, { how: 'meaning', score: Math.round(score * 1000) / 1000 }));
    return { query, ...status, ...(otherHosts && { otherHosts }), results };
  }

  async function route(req, res, url) {
    const own = { 'GET /api/learner-search/status': status, 'POST /api/learner-search/test': test }[`${req.method} ${url.pathname}`];
    if (!own && (req.method !== 'GET' || !['/api/learner-search', '/api/learner-search/meaning'].includes(url.pathname))) return false;
    try {
      const s = await settings();
      if (!s['exercises.enabled']) return sendJson(res, 403, { error: offReason(s, 'exercises.enabled') }), true;
      if (own) return sendJson(res, 200, await own(s)), true;
      const query = (url.searchParams.get('q') ?? '').trim().slice(0, MAX_QUERY);
      const kind = url.searchParams.get('kind');
      let args;
      try { args = cleanSearchArgs({ kind, limit: url.searchParams.get('limit'), budget: url.searchParams.get('budget'), host: url.searchParams.get('host') }); }
      catch (e) { return sendJson(res, 400, { error: e.message }), true; }
      if (url.searchParams.get('format') === 'text' && !url.pathname.endsWith('/meaning')) {
        // Loaded here, not at the top: learner-cli.mjs imports this file.
        const [{ nameHits }, { linkNote, ownAddress }] = await Promise.all([import('./learner-cli.mjs'), import('./focus-cli.mjs')]);
        const from = await ownAddress();
        const answer = await askBoth(() => keyword(query, args.kinds, KEYWORD_LIMIT, args.host), () => meaning(query, s, args.kinds, args.host));
        const wrong = unknownHost(args.host, answer.keyword.fleet, ownHost(s));
        if (wrong) return sendJson(res, 400, { error: wrong }), true;
        const text = await nameHits(answer, args, { get: ownRoute, root, address: from.address, note: from.address ? linkNote(from) : null });
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(text), true;
      }
      if (url.pathname.endsWith('/meaning')) return sendJson(res, 200, await meaning(query, s, args.kinds, args.host)), true;
      const answer = await keyword(query, args.kinds, url.searchParams.get('all') === '1' ? Infinity : KEYWORD_LIMIT, args.host);
      // While the list is still loading the name may yet turn up: the caller asks again.
      const wrong = answer.fleet?.refreshing ? null : unknownHost(args.host, answer.fleet, ownHost(s));
      sendJson(res, wrong ? 400 : 200, wrong ? { error: wrong } : answer);
    } catch (e) {
      console.error(`[learner-search] ${e?.message ?? e}`);
      sendJson(res, 500, { error: 'learner search failed; the server log says why' });
    }
    return true;
  }

  return { route, keyword, meaning, pushed: (c, about) => fleetMeaning?.pushed(c, about) };
}
