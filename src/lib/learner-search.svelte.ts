// The home's search page (#view=search&q=<words>): keyword results first, then
// results by meaning in their own group. The state lives here, so Back finds the
// words, the rows and what was unfolded without asking the server again.

import { home, goPage, type HomeExercise, type HomeGroup, type HomePage } from './exercises-home.svelte';
import { linkOfNode } from './leads-to.svelte';

export type SearchKind = 'exercise' | 'roadmap' | 'milestone' | 'roadmap-topic' | 'skill';
export type SearchWhy = {
  field?: string; how?: 'exact' | 'prefix' | 'typo' | 'alias' | 'meaning'; words?: string[]; matched?: string[]; snippet?: string;
  via?: { id: string; kind: SearchKind; title: string; displayTitle?: string; relation: string; forward: boolean };
};
type SearchItem = {
  id: string; kind: SearchKind; title: string; state: string | null;
  // Exercises only: the title the home shows. `title` is the folder name.
  displayTitle?: string;
  displayPlace?: string;
  open: { type: 'exercise'; path: string; entry?: string | null } | { type: 'remote'; host: string; id: string; url: string | null } | { type: 'roadmap'; roadmap: string } | { type: 'node'; roadmap: string; node: string };
};
export type SearchRow = SearchItem & { place: string; summary?: string | null; needs?: SearchItem[]; why: SearchWhy; weaker?: boolean; nameMatch?: boolean; nameBy?: 'title' | 'folder' | null; outsideFilter?: boolean };
type GroupName = 'exercises' | 'topics' | 'skills';
// `loading`: something from the sync service is still on its way, so a later answer may hold more.
// `refreshing`: a saved copy was searched and a newer one is on its way. What that brought: `late`.
// `total` counts the matches before the server's cap. `next` is an exercise to go on with after the best match.
// `nameMatch`: the first row is named by the query. `noSuchName`: the folder name typed, when nothing has it.
type Keyword = { results: SearchRow[]; exactMatch: boolean; nameMatch?: boolean; noSuchName?: string | null; missing: string[]; stale: string[]; loading?: boolean; refreshing?: boolean; late?: { more: number; stale: string[] }; total: number; groupOrder: GroupName[]; next: SearchItem | null };
// Only with learnerSearch.otherHosts and sync on: the hosts search by meaning does not cover, and why.
type OtherHosts = { notCovering: { host: string; reason: string }[]; readAt: string | null; old?: boolean; loading?: boolean };
type Meaning = { otherHosts?: OtherHosts; state: 'off' | 'building' | 'unavailable' | 'ready'; reason?: string; done?: number; total?: number; results: SearchRow[] };

export const search = $state<{
  words: string;
  // The words the rows below answer; null before the first answer.
  answered: string | null; found: Keyword | null; error: string | null;
  // The server refused because exercises are switched off; `error` then says how to switch them on.
  off: boolean;
  meaning: (Meaning & { none: boolean }) | null;
  // Rows by meaning stand above the keyword rows. Set once per answer, never after the reader acted.
  lead: boolean; touched: boolean;
  unfolded: Record<string, boolean>;
  // The row last opened from here takes the focus again on Back.
  opened: string | null;
}>({ words: '', answered: null, found: null, error: null, off: false, meaning: null, lead: false, touched: false, unfolded: {}, opened: null });

// The first row is the best match and stands alone above these.
const GROUPS: Record<GroupName, { key: string; label: string; kinds: SearchKind[] }> = {
  exercises: { key: 'exercise', label: 'Exercises', kinds: ['exercise'] },
  topics: { key: 'roadmap', label: 'Roadmap topics', kinds: ['roadmap', 'milestone', 'roadmap-topic'] },
  skills: { key: 'skill', label: 'Skills', kinds: ['skill'] },
};
const SHOWN = 3;
// In the server's order, best row first. Weaker rows wait behind their own button.
export const groupsOf = (results: SearchRow[]) => (search.found?.groupOrder ?? [])
  .map((name) => ({ ...GROUPS[name], rows: results.slice(1).filter((r) => !r.weaker && GROUPS[name].kinds.includes(r.kind)) }))
  .filter((g) => g.rows.length);
// The keyword rows on screen: an item that leads by meaning is not repeated below.
export function keywordRows(): SearchRow[] {
  const rows = search.found?.results ?? [];
  if (!search.lead) return rows;
  const above = new Set(search.meaning?.results.map((r) => r.id));
  return rows.filter((r) => !above.has(r.id));
}
// The address of a roadmap, a topic or a skill.
export function hashOfRow({ open }: Pick<SearchRow, 'open'>): string {
  if (open.type === 'exercise') return '';
  if (open.type === 'remote') return '#view=host'; // its host gave no address
  if (open.type === 'roadmap') return `#roadmap=${encodeURIComponent(open.roadmap)}`;
  const link = linkOfNode(open.node);
  return link.kind === 'skill' ? `#skill=${encodeURIComponent(link.id)}` : `#roadmap=${encodeURIComponent(open.roadmap)}&node=${encodeURIComponent(open.node)}`;
}
// The home's own entry for an exercise row, once the list has loaded.
export function itemOf({ open }: Pick<SearchRow, 'open'>): HomeExercise | undefined {
  return open.type === 'exercise' ? home.items.find((i) => i.path === open.path || i.dir === open.path) : undefined;
}

const KEYWORD_WAIT = 120;
const MEANING_WAIT = 400;
const BUILDING_WAIT = 3000;
const LOADING_WAIT = 500; // doubles up to BUILDING_WAIT
// Rows by meaning may lead only this soon after the keyword rows; later, a reader would see rows move.
const LEAD_WITHIN = 1500;
let rowsCame = 0;

// Every new question takes a number; an answer to an older one is dropped.
let asked = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let loadingTimer: ReturnType<typeof setTimeout> | undefined;
let stop: AbortController | undefined;
let from: { page: HomePage; group: HomeGroup } = { page: 'home', group: 'topic' };

class Refused extends Error {}
async function get<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new (res.status === 403 ? Refused : Error)(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}
const problem = (e: unknown) => String((e as Error)?.message ?? e);
export const hashOf = (words: string) => `#view=search${words ? `&q=${encodeURIComponent(words)}` : ''}`;
const wordsOfHash = (hash: string) => new URLSearchParams(hash.slice(1)).get('q') ?? '';

// The Map answers the same box in place: same questions, every match instead of
// the first rows, and the address stays. `steps` are Enter presses not yet taken.
export const inMap = $state({ on: false, steps: 0 });
const nothing = () => ({ words: '', answered: null, found: null, error: null, off: false, meaning: null, lead: false, unfolded: {}, opened: null });
// The same as inMap.on, for code that runs while the Map is taken off the page:
// there Svelte still gives a $state the value from before the change.
let lit = false;
export function typeInMap(words: string) {
  const same = inMap.on && words.trim() === search.words.trim();
  if (!inMap.on) Object.assign(search, nothing());
  inMap.on = lit = !!words;
  search.words = words;
  if (!words && history.state?.gmdMapSearch) history.replaceState(null, '');
  if (same && words) return;
  inMap.steps = 0;
  ask(KEYWORD_WAIT);
}
export function endInMap() {
  if (lit) typeInMap('');
}
// The same words as the ordinary results list. The Map's own history entry keeps them for Back.
export function listFromMap() {
  const words = search.words;
  endInMap();
  history.replaceState({ gmdMapSearch: words }, '');
  typeWords(words);
}
export const wordsForMap = (): string => (!lit && history.state?.gmdMapSearch) || '';

export function typeWords(words: string) {
  if (home.page !== 'search') {
    if (!words) return;
    from = { page: home.page, group: home.group };
    goPage('search');
    // Escape can then go back over this entry instead of adding one.
    history.replaceState({ gmdSearch: from.page }, '');
    // Rows of an earlier search are not an answer to these words.
    Object.assign(search, { words: '', answered: null, found: null, error: null, off: false, meaning: null, lead: false, unfolded: {}, opened: null });
  }
  // A space at the end asks nothing new, so the rows stay.
  const same = home.page === 'search' && words.trim() !== '' && words.trim() === search.words.trim();
  search.words = words;
  // Typing stays in one history entry, so one Back leaves the search.
  history.replaceState(history.state, '', `${location.pathname}${location.search}${hashOf(words)}`);
  if (!same) ask(KEYWORD_WAIT);
}

// The address changed under the page: Back, Forward, a link or a reload.
export function followAddress() {
  endInMap();
  const words = wordsOfHash(location.hash);
  if (words === search.words && search.answered === words.trim()) {
    if (search.found) void freshenStates(words.trim());
    if (search.meaning?.state === 'building') askMeaningAgain();
    return;
  }
  search.words = words;
  ask(0);
}

// Back shows the rows as they were; only what the learner did since may change on them.
async function freshenStates(words: string) {
  const mine = asked;
  const now = await get<Keyword>(`/api/learner-search?q=${encodeURIComponent(words)}`).catch(() => null);
  if (!now || mine !== asked) return;
  const fresh = new Map(now.results.map((r) => [r.id, r]));
  for (const row of [...(search.found?.results ?? []), ...(search.meaning?.results ?? [])]) {
    const to = fresh.get(row.id);
    if (to) { row.state = to.state; row.needs = to.needs; }
  }
  if (search.found) search.found.next = now.next;
}

export function leaveSearch() {
  if (history.state?.gmdSearch) {
    // Set now, because Back is not immediate and a second Escape must not go back twice.
    home.page = history.state.gmdSearch;
    history.back();
    return;
  }
  goPage(from.page, from.page === 'exercises' ? from.group : undefined);
}

const keywordUrl = (words: string) => `/api/learner-search?q=${encodeURIComponent(words)}${inMap.on ? '&all=1' : ''}`;

// The first search after a server start is answered before roadmaps and skills have come
// from the sync service. The same words are asked again until that load ends.
function askWhileLoading(mine: number, words: string, signal: AbortSignal, wait: number) {
  loadingTimer = setTimeout(async () => {
    const now = await get<Keyword>(keywordUrl(words), signal).catch(() => null);
    if (mine !== asked || !search.found) return;
    if (!now) { search.found.loading = false; return; }
    if (now.loading || now.refreshing) return askWhileLoading(mine, words, signal, Math.min(wait * 2, BUILDING_WAIT));
    if (!inMap.on && !search.found.loading && search.found.results.length) {
      // The rows came from a saved copy and may be read by now: they stay, and a line below them tells.
      const there = new Set(search.found.results.map((r) => r.id));
      search.found.late = { more: now.results.filter((r) => !there.has(r.id)).length, stale: now.stale.filter((s) => !search.found!.stale.includes(s)) };
      return;
    }
    if (!inMap.on && begun() && (search.found.results.length || search.meaning?.results.length)) {
      search.found = addedBelow(search.found, now);
      return;
    }
    rowsCame = performance.now();
    Object.assign(search, { found: now, lead: false });
    if (search.meaning?.state === 'off') return;
    // Search by meaning missed the same items. The new number drops an answer still on its way.
    clearTimeout(timer);
    void askMeaning(++asked, words, signal);
  }, wait);
}

// The reader has begun on the rows: they keep their places and the new ones go after them.
function addedBelow(old: Keyword, now: Keyword): Keyword {
  const there = new Set([...old.results, ...(search.meaning?.results ?? [])].map((r) => r.id));
  return {
    ...now, next: old.next,
    results: [...old.results, ...now.results.filter((r) => !there.has(r.id))],
    groupOrder: [...old.groupOrder, ...now.groupOrder.filter((g) => !old.groupOrder.includes(g))],
  };
}

function ask(wait: number) {
  const mine = ++asked;
  clearTimeout(timer);
  clearTimeout(loadingTimer);
  stop?.abort();
  stop = new AbortController();
  const { signal } = stop;
  const words = search.words.trim();
  if (!words) {
    Object.assign(search, { answered: null, found: null, error: null, off: false, meaning: null, lead: false, unfolded: {}, opened: null });
    return;
  }
  timer = setTimeout(async () => {
    try {
      const found = await get<Keyword>(keywordUrl(words), signal);
      if (mine !== asked) return;
      rowsCame = performance.now();
      Object.assign(search, { found, error: null, off: false, meaning: null, lead: false, touched: false, opened: null, ...keep(words) });
      if (found.loading || found.refreshing) askWhileLoading(mine, words, signal, LOADING_WAIT);
    } catch (e) {
      if (mine !== asked) return;
      Object.assign(search, { found: null, error: problem(e), off: e instanceof Refused, meaning: null, lead: false, ...keep(words) });
      if (search.off) return;
    }
    timer = setTimeout(() => void askMeaning(mine, words, signal), Math.max(0, MEANING_WAIT - wait));
  }, wait);
}

// Try again and Search again ask the same words, so the groups stay unfolded.
const keep = (words: string) => ({ answered: words, unfolded: words === search.answered ? search.unfolded : {} });

// The reader has begun: a key, a click, the wheel or a pointer movement since the rows came,
// or the focus on them. A pointer that only rests there was left while typing.
const begun = () => search.touched || home.page !== 'search' || !!document.querySelector('.results:focus-within');

async function askMeaning(mine: number, words: string, signal: AbortSignal) {
  let answer: Meaning;
  try {
    answer = await get<Meaning>(`/api/learner-search/meaning?q=${encodeURIComponent(words)}`, signal);
  } catch (e) {
    answer = { state: 'unavailable', reason: problem(e), results: [] };
  }
  if (mine !== asked) return;
  // Weak keyword rows give way to rows by meaning, but only soon and before the reader has begun.
  // After that the new rows go below, so nothing moves and Enter opens the same row.
  search.lead = !!search.found?.results.length && !search.found.exactMatch && answer.results.length > 0 && answer.state === 'ready'
    && performance.now() - rowsCame <= LEAD_WITHIN && !begun();
  // Below, a row already in view above is not repeated. Decided once, so nothing moves later.
  const above = new Set(search.lead ? [] : [
    search.found?.results[0]?.id,
    ...groupsOf(search.found?.results ?? []).flatMap((g) => (search.unfolded[g.key] ? g.rows : g.rows.slice(0, SHOWN)).map((r) => r.id)),
  ]);
  search.meaning = { ...answer, none: !answer.results.length, results: answer.results.filter((r) => !above.has(r.id)) };
  if (answer.state === 'building' && (home.page === 'search' || inMap.on)) timer = setTimeout(() => void askMeaning(mine, words, signal), BUILDING_WAIT);
}

export function retry() {
  ask(0);
}

function askMeaningAgain() {
  clearTimeout(timer);
  stop ??= new AbortController();
  void askMeaning(asked, search.words.trim(), stop.signal);
}
export function retryMeaning() {
  search.meaning = null;
  askMeaningAgain();
}
