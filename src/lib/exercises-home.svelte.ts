// Data for the exercises home tab: the list across every workspace on this
// server, and the calls that change it. The state lives here and not in the
// tab, so switching tabs keeps the rows, the search and the filters.

import { exerciseHref } from './exercise-link';

export type HomeExercise = {
  path: string; name: string; topic: string; topicPath: string;
  project: string; projectName: string; inWorkspace: boolean; missing: boolean;
  exFile: string | null; state: 'new' | 'attempted' | 'done' | null; opened: boolean;
  lastActivity: string | null; task: string | null;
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
  items: HomeExercise[]; partial: boolean; grader: Grader | null;
  loaded: boolean; loading: boolean; error: string | null;
  query: string; show: 'all' | 'progress' | 'new' | 'done'; sort: 'recent' | 'name'; hereOnly: boolean;
}>({
  items: [], partial: false, grader: null, loaded: false, loading: false, error: null,
  query: '', show: 'all', sort: 'recent', hereOnly: false,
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
// On failure the old rows stay.
let seq = 0;
export async function loadHome(folder: string, fresh = false) {
  const mine = ++seq;
  home.loading = true;
  try {
    const q = `workspace=${encodeURIComponent(folder || '.')}${fresh ? '&fresh=1' : ''}`;
    const body = await call<{ items: HomeExercise[]; partial: boolean; grader: Grader }>(`/api/exercises/home?${q}`);
    if (mine !== seq) return;
    Object.assign(home, { items: body.items, partial: body.partial, grader: body.grader, error: null });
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
