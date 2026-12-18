// Data for the exercises home tab: the list across every workspace on this
// server, and the calls that change it. The state lives here and not in the
// tab, so switching tabs keeps the rows, the search and the filters.

import { exerciseHref } from './exercise-link';
import { progressOf, type Win } from './exercise-progress';

export type HomeExercise = {
  path: string; name: string; topic: string; topicPath: string;
  project: string; projectName: string; inWorkspace: boolean; missing: boolean;
  exFile: string | null; state: 'new' | 'attempted' | 'done' | null; opened: boolean;
  lastActivity: string | null; task: string | null; summary: string | null;
  doneAt: string | null; tries: number; firstTry: boolean; byHand: boolean;
  lastVerdict: string | null; lastMessage: string | null; lastSessionId: string | null;
  openFiles: string[]; chats: { sessionId: string }[];
};
export type Grader = { ok: boolean; command: string; reason: string | null };
export type PreviewItem = {
  path: string; ok: boolean; reason: string | null; token: string | null;
  files: number; bytes: number; chats: number; chatsKept: number; chatBytes: number; state: string | null;
};
export type DeleteTarget = { paths: string[] } | { topicPath: string };
export type DeleteResult = { path: string; ok: boolean; reason: string | null; freed: number };

export const home = $state<{
  items: HomeExercise[]; pastWins: Win[]; partial: boolean; grader: Grader | null;
  loaded: boolean; loading: boolean; error: string | null;
  query: string; show: 'all' | 'progress' | 'new' | 'done'; sort: 'recent' | 'name'; hereOnly: boolean;
  view: 'topic' | 'state'; toggled: Record<string, boolean>;
}>({
  items: [], pastWins: [], partial: false, grader: null, loaded: false, loading: false, error: null,
  query: '', show: 'all', sort: 'recent', hereOnly: false,
  view: 'topic', toggled: {},
});

async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

// The last request wins: an older, slower reply never replaces a newer list.
// On failure the old rows stay. Every caller waits for the newest load, so the
// rows are current when its promise settles.
let seq = 0;
let newest: Promise<void> = Promise.resolve();
export async function loadHome(folder: string, fresh = false) {
  let mine = (newest = load(folder, fresh));
  for (;;) {
    await mine;
    if (mine === newest) return;
    mine = newest;
  }
}
async function load(folder: string, fresh: boolean) {
  const mine = ++seq;
  home.loading = true;
  try {
    const q = `workspace=${encodeURIComponent(folder || '.')}${fresh ? '&fresh=1' : ''}`;
    const body = await call<{ items: HomeExercise[]; pastWins?: Win[]; partial: boolean; grader: Grader }>(`/api/exercises/home?${q}`);
    if (mine !== seq) return;
    Object.assign(home, { items: body.items, pastWins: body.pastWins ?? [], partial: body.partial, grader: body.grader, error: null });
  } catch (e) {
    if (mine === seq) home.error = String((e as Error)?.message ?? e);
  } finally {
    if (mine === seq) { home.loading = false; home.loaded = true; }
  }
}

export const fetchExercise = (path: string, folder: string) =>
  call<{ item: HomeExercise }>(`/api/exercises/item?path=${encodeURIComponent(path)}&workspace=${encodeURIComponent(folder || '.')}`).then((r) => r.item);
export const reportOpened = (path: string, openFiles: string[]) => call('/api/exercises/opened', { path, openFiles });
export const forgetExercise = (path: string) => call('/api/exercises/forget', { path });
export const markExerciseComplete = (path: string) => call('/api/exercises/complete', { path });
export const reopenExercise = (path: string) => call('/api/exercises/reopen', { path });
// The server takes at most 500 at a time.
async function batches<T, R>(all: T[], send: (some: T[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < all.length; i += 500) out.push(...await send(all.slice(i, i + 500)));
  return out;
}
const preview = (body: DeleteTarget) => call<{ items: PreviewItem[] }>('/api/exercises/delete-preview', body).then((r) => r.items);
export const previewDelete = (target: DeleteTarget) =>
  'paths' in target ? batches(target.paths, (paths) => preview({ paths })) : preview(target);
export const deleteExercises = (items: PreviewItem[], onlyDone: boolean) =>
  batches(items.map(({ path, token }) => ({ path, token })), (some) =>
    call<{ results: DeleteResult[] }>('/api/exercises/delete', { items: some, onlyDone }).then((r) => r.results));

export const groupOf = (i: HomeExercise): 'progress' | 'new' | 'done' | 'missing' =>
  i.missing ? 'missing' : i.state === 'done' ? 'done' : i.state === 'attempted' || i.opened ? 'progress' : 'new';

// `05-wrap-up-new-object` reads as `Wrap up new object`, numbered 5.
export const titleOf = (name: string) => {
  const words = name.replace(/^\d+[-_. ]+/, '').replace(/[-_]+/g, ' ').trim() || name;
  return words[0].toUpperCase() + words.slice(1);
};
export const numberOf = (name: string) => /^(\d+)[-_. ]/.exec(name)?.[1].replace(/^0+(?=\d)/, '') ?? '';

export type Topic = { path: string; name: string; projectName: string; inWorkspace: boolean; rows: HomeExercise[]; done: number; total: number; next: HomeExercise | null; lastActivity: string };

// One entry per topic folder, in the order to work on them: started topics
// first, then untouched ones, finished ones last; newest activity first in each.
export function topicsOf(items: HomeExercise[]): Topic[] {
  const by = new Map<string, HomeExercise[]>();
  for (const i of items) if (!i.missing) by.set(i.topicPath, [...(by.get(i.topicPath) ?? []), i]);
  const rank = (t: Topic) => (t.done === t.total ? 2 : t.rows.some((i) => groupOf(i) !== 'new') ? 0 : 1);
  return [...by].map(([path, unsorted]) => {
    const rows = unsorted.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return {
      path, name: rows[0].topic, projectName: rows[0].projectName, inWorkspace: rows[0].inWorkspace, rows,
      done: rows.filter((i) => i.state === 'done').length, total: rows.length,
      next: rows.find((i) => groupOf(i) === 'progress') ?? rows.find((i) => i.state !== 'done') ?? null,
      lastActivity: rows.reduce((m, i) => ((i.lastActivity ?? '') > m ? i.lastActivity! : m), ''),
    };
  }).sort((a, b) => rank(a) - rank(b) || b.lastActivity.localeCompare(a.lastActivity));
}

export function progress() {
  const wins = home.items.flatMap((i) => (i.doneAt ? [{ ts: i.doneAt, name: i.name, topic: i.topic, firstTry: i.firstTry }] : []));
  return progressOf([...home.pastWins, ...wins], topicsOf(home.items).filter((t) => t.done === t.total).length);
}

// One line to show beside the confetti when an exercise was just finished.
export function winLine(path: string): string | null {
  const t = topicsOf(home.items).find((o) => o.rows.some((i) => i.path === path));
  const doneAt = t?.rows.find((i) => i.path === path)?.doneAt;
  // Passing it again is not a new win.
  if (!t || !doneAt || Date.now() - Date.parse(doneAt) > 60_000) return null;
  const p = progress();
  const badge = p.earned.find((b) => b.have === b.need && (b.icon === '🎯' || (b.icon === '🏆' && t.done === t.total) || (b.icon === '🔥' && p.today === 1 && p.streak === b.need)));
  return [
    t.done === t.total ? `🏆 Topic finished: ${t.name}` : `✅ ${t.done} of ${t.total} in ${t.name}`,
    p.streak > 1 ? `🔥 ${p.streak} days in a row` : '',
    badge ? `${badge.icon} New badge: ${badge.label}` : '',
  ].filter(Boolean).join('  ·  ');
}

// The address that opens an exercise in its own workspace; exerciseHref builds
// it, so it matches every "Copy link". Two folders of one project can hold the
// same topic and name, so those use the full path.
export const twinOf = (i: HomeExercise): boolean =>
  home.items.some((o) => o !== i && o.path !== i.path && o.project === i.project && o.topic === i.topic && o.name === i.name);
export function exerciseUrl(i: HomeExercise): string {
  return exerciseHref(i.path, { full: twinOf(i) }) ?? `${location.pathname}?${new URLSearchParams({ exercise: i.path })}`;
}

export function ago(iso: string | null): string {
  if (!iso) return '';
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.round(min / 60)} h ago`;
  const days = Math.round(min / 1440);
  return days === 1 ? 'yesterday' : days < 60 ? `${days} days ago` : new Date(iso).toLocaleDateString();
}

export function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}
