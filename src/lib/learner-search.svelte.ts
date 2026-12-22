// The home's search page (#view=search&q=<words>): keyword results first, then
// results by meaning in their own group. The state lives here, so Back finds the
// words, the rows and what was unfolded without asking the server again.

import { home, goPage, type HomeGroup, type HomePage } from './exercises-home.svelte';

export type SearchKind = 'exercise' | 'roadmap' | 'milestone' | 'roadmap-topic' | 'skill';
export type SearchWhy = {
  field?: string; how?: 'exact' | 'prefix' | 'typo' | 'alias' | 'meaning'; words?: string[]; snippet?: string;
  via?: { id: string; kind: SearchKind; title: string; relation: string; forward: boolean };
};
export type SearchRow = {
  id: string; kind: SearchKind; title: string; place: string; state: string | null; why: SearchWhy;
  open: { type: 'exercise'; path: string } | { type: 'roadmap'; roadmap: string } | { type: 'node'; roadmap: string; node: string };
};
type Keyword = { results: SearchRow[]; exactMatch: boolean; missing: string[]; stale: string[] };
type Meaning = { state: 'off' | 'building' | 'unavailable' | 'ready'; reason?: string; done?: number; total?: number; results: SearchRow[] };

export const search = $state<{
  words: string;
  // The words the rows below answer; null before the first answer.
  answered: string | null; found: Keyword | null; error: string | null;
  meaning: Meaning | null; unfolded: Record<string, boolean>;
  // The row last opened from here takes the focus again on Back.
  opened: string | null;
}>({ words: '', answered: null, found: null, error: null, meaning: null, unfolded: {}, opened: null });

const KEYWORD_WAIT = 120;
const MEANING_WAIT = 400;
const BUILDING_WAIT = 3000;

// Every new question takes a number; an answer to an older one is dropped.
let asked = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let stop: AbortController | undefined;
let from: { page: HomePage; group: HomeGroup } = { page: 'today', group: 'topic' };

async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}
const problem = (e: unknown) => String((e as Error)?.message ?? e);
const hashOf = (words: string) => `#view=search${words ? `&q=${encodeURIComponent(words)}` : ''}`;
const wordsOfHash = (hash: string) => new URLSearchParams(hash.slice(1)).get('q') ?? '';

export function typeWords(words: string) {
  if (home.page !== 'search') {
    if (!words) return;
    from = { page: home.page, group: home.group };
    goPage('search');
  }
  search.words = words;
  // Typing stays in one history entry, so one Back leaves the search.
  history.replaceState(history.state, '', `${location.pathname}${location.search}${hashOf(words)}`);
  ask(KEYWORD_WAIT);
}

// The address changed under the page: Back, Forward, a link or a reload.
export function followAddress() {
  const words = wordsOfHash(location.hash);
  if (words === search.words && search.answered === words.trim()) return;
  search.words = words;
  ask(0);
}

export function leaveSearch() {
  goPage(from.page, from.page === 'exercises' ? from.group : undefined);
}

function ask(wait: number) {
  const mine = ++asked;
  clearTimeout(timer);
  stop?.abort();
  stop = new AbortController();
  const { signal } = stop;
  const words = search.words.trim();
  if (!words) {
    Object.assign(search, { answered: null, found: null, error: null, meaning: null, unfolded: {}, opened: null });
    return;
  }
  timer = setTimeout(async () => {
    try {
      const found = await get<Keyword>(`/api/learner-search?q=${encodeURIComponent(words)}`, signal);
      if (mine !== asked) return;
      Object.assign(search, { answered: words, found, error: null, meaning: null, unfolded: {}, opened: null });
    } catch (e) {
      if (mine !== asked) return;
      Object.assign(search, { answered: words, found: null, error: problem(e), meaning: null });
    }
    timer = setTimeout(() => void askMeaning(mine, words, signal), Math.max(0, MEANING_WAIT - wait));
  }, wait);
}

async function askMeaning(mine: number, words: string, signal: AbortSignal) {
  let answer: Meaning;
  try {
    answer = await get<Meaning>(`/api/learner-search/meaning?q=${encodeURIComponent(words)}`, signal);
  } catch (e) {
    answer = { state: 'unavailable', reason: problem(e), results: [] };
  }
  if (mine !== asked) return;
  search.meaning = answer;
  if (answer.state === 'building') timer = setTimeout(() => void askMeaning(mine, words, signal), BUILDING_WAIT);
}

export function retry() {
  ask(0);
}
