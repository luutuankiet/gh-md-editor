// Learner search as a few short lines for a coding agent: `gh-md-editor search`
// and GET /api/learner-search?format=text. Ranking is learner-search.mjs's; this
// file only joins its two answers, words first, and keeps them under a budget.
// chars / 3.6, the ratio `brief --budget` uses.
import { exerciseRow } from './exercise-rows.mjs';
import { ago, hostsLine } from './fleet-hosts.mjs';

const CHARS_PER_TOKEN = 3.6;
const MEANING_WAIT_MS = 1_500;
const LOADING_WAIT_MS = 3_000;
const MEANING_ROWS = 3; // lines kept for meaning hits when word hits fill the rest
const MAX_TITLE = 70;
const KINDS = { exercise: 'exercise', roadmap: 'roadmap', milestone: 'milestone', topic: 'roadmap-topic', skill: 'skill' };
const LABELS = Object.fromEntries(Object.entries(KINDS).map(([label, kind]) => [kind, label]));

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const oneLine = (text, max) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};

export function cleanSearchArgs(raw) {
  const positive = (name, fallback) => {
    const value = raw[name] ?? fallback;
    if (!/^0*[1-9]\d*$/.test(value)) throw new Error(`${name} must be a whole number, 1 or more; got "${oneLine(value, 30)}"`);
    return Number(value);
  };
  const names = String(raw.kind ?? '').split(',').map((k) => k.trim()).filter(Boolean);
  const wrong = names.find((k) => !Object.hasOwn(KINDS, k));
  if (wrong) throw new Error(`unknown kind ${oneLine(wrong, 30)}; use ${Object.keys(KINDS).join(', ')}`);
  const host = String(raw.host ?? '').trim();
  if (host && names.length && !names.includes('exercise')) throw new Error('only exercises belong to a host: use --host without --kind, or with --kind exercise');
  return { kinds: names.map((k) => KINDS[k]), host, limit: positive('limit', 10), budget: positive('budget', 600) };
}

// The two answers. Meaning hits get a short head start limit, never the 4 s the
// service is allowed; what is still loading from the sync service gets a retry.
// `fresh`: also wait while a saved list of the other hosts is being refreshed.
export async function askBoth(askKeyword, askMeaning, { fresh = false } = {}) {
  const late = sleep(MEANING_WAIT_MS).then(() => ({ state: 'unavailable', reason: `no answer in ${MEANING_WAIT_MS / 1000} s`, results: [] }));
  const failed = () => ({ state: 'unavailable', reason: 'the request failed', results: [] });
  const words = async () => {
    const until = Date.now() + LOADING_WAIT_MS;
    let answer = await askKeyword();
    while ((answer.loading || (fresh && answer.fleet?.refreshing)) && Date.now() < until) {
      await sleep(250);
      answer = await askKeyword();
    }
    if (fresh && answer.fleet?.refreshing) {
      const { refreshing, ...fleet } = answer.fleet;
      answer = { ...answer, fleet: { ...fleet, error: `no answer in ${LOADING_WAIT_MS / 1000} s` } };
    }
    return answer;
  };
  const [keyword, meaning] = await Promise.all([words(), Promise.race([Promise.resolve().then(askMeaning).catch(failed), late])]);
  return { keyword, meaning };
}

function rowOf(hit) {
  const { open, why } = hit;
  const state = hit.state ? ` ${hit.state}` : '';
  const what = `${oneLine(hit.title, MAX_TITLE)} (${oneLine(hit.place, MAX_TITLE)}) ${open.node ?? open.roadmap}`;
  const needs = hit.needs.filter((n) => !['done', 'skip'].includes(n.state));
  const named = needs.slice(0, 3).map((n) => `${n.open.node ?? oneLine(n.title, MAX_TITLE)} ${n.state}`);
  if (needs.length > 3) named.push(`+${needs.length - 3} more`);
  const linked = why.via ? ` | linked to ${oneLine(why.via.title, MAX_TITLE)}` : '';
  const lead = hit.kind === 'exercise' ? exerciseRow(hit.fields) : `${LABELS[hit.kind]}${state} ${what}`;
  const away = open.type === 'remote' ? ` | on host ${open.host}` : '';
  const hidden = hit.outsideFilter ? ' | hidden by the --kind filter, shown because its name matches' : '';
  return `${lead}${away}${hidden}${linked}${named.length ? ` | needs ${named.join(', ')}` : ''}`;
}

// Only with learnerSearch.otherHosts on.
function otherHostsNote({ notCovering, readAt, old }) {
  const notes = [];
  if (notCovering.length) notes.push(`not covering ${notCovering.map((h) => h.host).join(', ')}`);
  if (old) notes.push(`other hosts from a saved copy read ${ago(readAt)}`);
  return notes.length ? `meaning search: ${notes.join('; ')}` : '';
}

function meaningNote({ state, reason, done, total, otherHosts }) {
  if (state === 'ready') return otherHosts ? otherHostsNote(otherHosts) : '';
  if (state === 'building') return `meaning search: indexing ${done}/${total}`;
  return state === 'off' && /endpoint|enabled/.test(reason) ? 'meaning search: off' : `meaning search: ${state}, ${reason}`;
}

export function renderSearch({ keyword, meaning }, { limit, budget, note = null }, root = '', elsewhere = false) {
  const query = oneLine(keyword.query, 60);
  const wordHits = keyword.results;
  const copied = [...keyword.stale, ...(keyword.old ?? [])];
  const next = keyword.next ? ` | next ${keyword.next.open.path} ${keyword.next.state}` : '';
  const render = (words, close) => {
    const firstWeaker = words.findIndex((r) => r.weaker);
    const total = new Set([...wordHits, ...meaning.results].map((r) => r.id)).size;
    const left = total - words.length - close.length;
    const first = !wordHits.length ? `no word match for "${query}"`
      : `"${query}": ${keyword.nameMatch ? 'best match first' : keyword.exactMatch ? 'contains all these words, best first' : 'no exact match, closest first'}`;
    return [
      keyword.noSuchName ? `No exercise is named "${oneLine(keyword.noSuchName, MAX_TITLE)}". If an agent suggested it, it may not be made yet.` : '',
      elsewhere ? `${first} | no server for this folder, searched ${root}` : first,
      keyword.fleet ? hostsLine(keyword.fleet, keyword.host && `exercises on ${keyword.host} only`) : '',
      ...words.flatMap((r, i) => [...(i === firstWeaker ? ['weaker matches:'] : []), `${rowOf(r)}${i ? '' : next}`]),
      ...(close.length ? ['close in meaning:', ...close.map(rowOf)] : []),
      ...(left > 0 ? [`${left}${keyword.total > wordHits.length ? '+' : ''} more left out; narrow the words, or raise --limit and --budget`] : []),
      ...(keyword.missing.length ? [`could not search: ${keyword.missing.join(', ')}`] : []),
      ...(copied.length ? [`from a saved copy: ${copied.join(', ')}`] : []),
      ...(keyword.missing.includes('other computers') ? ['exercises made on other computers may be missing here'] : []),
      ...(copied.includes('other computers') ? ['exercises made on other computers may be out of date here'] : []),
      meaningNote(meaning),
      note && [...words, ...close].some((r) => r.open.type === 'exercise') ? `links: ${note}` : '',
    ].filter(Boolean).join('\n');
  };
  const pick = (n) => {
    const extra = meaning.results.filter((r) => !wordHits.slice(0, n).some((w) => w.id === r.id)).length;
    const words = wordHits.slice(0, n - Math.min(MEANING_ROWS, extra, n - 1));
    const close = meaning.results.filter((r) => !words.some((w) => w.id === r.id)).slice(0, n - words.length);
    return render(words, close);
  };
  let n = limit;
  while (n > 1 && pick(n).length / CHARS_PER_TOKEN > budget) n--;
  return pick(n);
}
