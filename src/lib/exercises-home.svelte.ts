// Data for the exercises home tab: the list across every workspace on this
// server, and the calls that change it. The state lives here and not in the
// tab, so switching tabs keeps the rows, the search and the filters.

import { STATE_WORDS } from './learn-words';
import { exerciseHref } from './exercise-link';
import { progressOf, type Win } from './exercise-progress';
import { asLesson, topicMetaOf, type Lesson, type TopicMeta } from './lesson';
import { focusHash, focusOfHash, itemHash, itemOfHash, mapFocusOfHash } from './learn-link';
import { place, sameFolder } from './learn-place.svelte';
import { emptyFilter, type LearnFilter } from './learn-filter';

export type HomeExercise = {
  // Absolute folder, the form /api/activity uses (`path` is relative inside the workspace).
  // Absent from an older server.
  dir?: string;
  path: string; name: string; topic: string; topicPath: string;
  project: string; projectName: string; inWorkspace: boolean; missing: boolean;
  // Only on an exercise that remembers its project: the repo, the place it would have there,
  // whether that repo is gone from this disk, and whether it sits in the exercise folder.
  repo?: string | null; logical?: string | null; repoMissing?: boolean; inHome?: boolean;
  exFile: string | null; state: 'new' | 'attempted' | 'done' | null; opened: boolean;
  lastOpenedAt?: string | null;   // when a reader opened it; lastActivity also counts checks and changed files
  lastActivity: string | null; task: string | null; summary: string | null;
  createdAt?: string | null;      // when its folder was made; an older server does not send it
  doneAt: string | null; tries: number; firstTry: boolean; byHand: boolean;
  lastVerdict: string | null; lastMessage: string | null; lastSessionId: string | null;
  openFiles: string[]; chats: { sessionId: string }[];
  // From .grade/lesson.json; null when there is none or the server is older.
  lesson: Lesson | null;
  // From <topic>/topic.json when the server sends it per item.
  topicMeta?: TopicMeta | null;
  // Only on work done here for another host: the exercise it belongs to.
  origin?: { host: string; id: string; sid: string };
};
export type Grader = { ok: boolean; command: string; reason: string | null };
export type PreviewItem = {
  path: string; ok: boolean; reason: string | null; token: string | null;
  files: number; bytes: number; chats: number; chatsKept: number; chatBytes: number; state: string | null;
  // Its chats that are running now; an older server does not send them.
  running?: { id: string; name: string; origin: string }[];
};
export type DeleteTarget = { paths: string[] } | { topicPath: string };
export type DeleteResult = { path: string; ok: boolean; reason: string | null; freed: number };

export const home = $state<{
  items: HomeExercise[]; pastWins: Win[]; partial: boolean; grader: Grader | null;
  loaded: boolean; loading: boolean; error: string | null;
  // The Exercises page's filter, in every grouping (learn-filter.ts).
  filter: LearnFilter; sort: 'recent' | 'created' | 'name'; hereOnly: boolean;
  page: HomePage; group: HomeGroup; focusId: string; toggled: Record<string, boolean>;
  // Lesson cards: compact shows the essentials, full opens every `More`.
  cardDetail: 'compact' | 'full';
  // topic.json per topic folder (`topicPath`), cleaned; absent topics fall back to topicFallback().
  topicMeta: Record<string, TopicMeta>;
}>({
  items: [], pastWins: [], partial: false, grader: null, loaded: false, loading: false, error: null,
  filter: emptyFilter(), sort: 'recent', hereOnly: false,
  page: 'today', group: storedGroup(), focusId: '', toggled: {}, cardDetail: storedDetail(), topicMeta: {},
});

export type HomePage = 'search' | 'today' | 'exercises' | 'map' | 'progress' | 'sync' | 'focus' | 'sessions';
// `focus` is one session (#focus=<id>); `sessions` is the page of all of them.
export const viewOf = (page: HomePage) => (page === 'sessions' ? 'focus' : page);
export type HomeGroup = 'tree' | 'topic' | 'state' | 'host' | 'created' | 'updated';

// The grouping the reader chose with the buttons. One reached by a link or a jump is not kept.
function storedGroup(): HomeGroup {
  try {
    const kept = localStorage.getItem('gmd.learn.group') ?? '';
    return /^(topic|state|host|created|updated)$/.test(kept) ? kept as HomeGroup : 'tree';
  } catch { return 'tree'; }
}
export function chooseGroup(group: HomeGroup) {
  try { localStorage.setItem('gmd.learn.group', group); } catch { /* private mode */ }
  goPage('exercises', group);
}
// By map names the current item in its address; the other groupings have none.
const groupHash = (group: HomeGroup) => (group === 'tree' ? treeHash(place.at) : `#view=${group}`);

// Each page is a history entry (#view=<page>), so Back and Forward walk them.
// A grouping of the list has its own address (#view=topic|state|host|created|updated).
export function goPage(page: HomePage, group?: HomeGroup) {
  // With the home closed the address can move on by itself, so it has to agree too.
  const at = pageOfHash(location.hash);
  if (home.page === page && (!group || home.group === group) && (!at || at.page === page) && !history.state?.gmdExercise) return;
  // Back from a new grouping returns to the old one, so the entry left behind names it.
  if (group && home.page === 'exercises' && location.hash === '#view=exercises') history.replaceState(history.state, '', groupHash(home.group));
  home.page = page;
  if (group) home.group = group;
  history.pushState({ gmdHome: page }, '', `${location.pathname}${location.search}${page === 'exercises' ? groupHash(home.group) : `#view=${viewOf(page)}`}`);
}
/** The page of one focus session, as a history entry. */
export function goFocus(id: string) {
  home.page = 'focus';
  home.focusId = id;
  history.pushState({ gmdHome: 'focus' }, '', `${location.pathname}${location.search}${focusHash(id)}`);
}

// An exercise opened from the home is a history entry too. The address stays, so a
// reload works as before; the entry's state says what Back and Forward should show.
const askOpen = (path: string) => window.dispatchEvent(new CustomEvent('gmd:open-exercise', { detail: { path } }));
export function openFromHome(path: string) {
  enterExercise(path, true);
  askOpen(path);
}
// An exercise that came to the front, however it was opened, is one entry.
export function enterExercise(path: string, fromHome: boolean) {
  const now = history.state?.gmdExercise;
  if (now && sameFolder(now, path)) return;
  if (fromHome && !now) history.replaceState({ ...history.state, gmdHome: home.page }, '');
  history.pushState({ gmdExercise: path }, '');
}
// The home came to the front by its own tab: an entry too, naming its page.
export function enterHome(at: string | null) {
  if (!history.state?.gmdExercise) return;
  if (home.page === 'focus') { history.pushState({ gmdHome: 'focus' }, '', `${location.pathname}${location.search}${focusHash(home.focusId)}`); return; }
  const hash = home.page === 'map' && at ? itemHash('map', { at }) : home.page === 'exercises' ? groupHash(home.group) : `#view=${viewOf(home.page)}`;
  history.pushState({ gmdHome: home.page }, '', `${location.pathname}${location.search}${hash}`);
}
// Brings the home tab forward, from anywhere.
export const showHome = () => window.dispatchEvent(new CustomEvent('gmd:show-home'));
export function followHistory(toFront: () => void) {
  const on = () => {
    if (history.state?.gmdExercise) askOpen(history.state.gmdExercise);
    else if (history.state?.gmdHome) {
      // Today can have an empty address, which a home that mounts now cannot read.
      if (!location.hash) home.page = history.state.gmdHome;
      toFront();
    } else if (!history.state && pageOfHash(location.hash)) toFront(); // an address pasted over an open exercise
  };
  window.addEventListener('popstate', on);
  window.addEventListener('gmd:show-home', toFront);
  return () => { window.removeEventListener('popstate', on); window.removeEventListener('gmd:show-home', toFront); };
}

// The address of an item in By map. A folder on this disk is named by its exercise, never by its path.
export function treeHash(at: string | null): string {
  const row = at ? home.items.find((i) => i.path === at || i.dir === at) : undefined;
  const id = row ? `ex:${row.topic}/${row.name}` : at?.startsWith('/') ? null : at;
  return id ? `#view=tree&at=${encodeURIComponent(id).replace(/%(3A|2F)/g, decodeURIComponent)}` : '#view=tree';
}

// The page an address names, or null when it names none.
export function pageOfHash(hash: string): { page: HomePage; group?: HomeGroup; focus?: string; at?: string } | null {
  const session = focusOfHash(hash);
  if (session) return { page: 'focus', focus: session };
  if (/^#view=search(&|$)/.test(hash)) return { page: 'search' };
  // By map, on one item: #view=tree&at=<node id or ex:<folder>/<name>>.
  if (/^#view=tree(&|$)/.test(hash)) {
    const item = itemOfHash(hash);
    // A set opens in the list by set; a roadmap alone is its own item.
    return { page: 'exercises', group: item?.set ? 'topic' : 'tree', at: item?.at ?? (item?.roadmap ? `roadmap:${item.roadmap}` : undefined) };
  }
  // Roadmaps and Skill map were pages of their own: their addresses open the Map.
  if (mapFocusOfHash(hash) || itemOfHash(hash)?.view === 'map' || /^#view=(roadmaps|skills)$/.test(hash)) return { page: 'map' };
  if (hash === '#view=focus') return { page: 'sessions' };
  const view = /^#view=(\w+)$/.exec(hash)?.[1] ?? '';
  if (/^(topic|state|host|created|updated)$/.test(view)) return { page: 'exercises', group: view as HomeGroup };
  return /^(today|exercises|map|progress|sync)$/.test(view) ? { page: view as HomePage } : null;
}

function storedDetail(): 'compact' | 'full' {
  try { return localStorage.getItem('gmd.learn.cardDetail') === 'full' ? 'full' : 'compact'; } catch { return 'compact'; }
}
export function setCardDetail(d: 'compact' | 'full') {
  home.cardDetail = d;
  try { localStorage.setItem('gmd.learn.cardDetail', d); } catch { /* private mode */ }
}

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
let asked: string | null = null;
// Sent with the list and with the roadmaps asked for in the same load, so the
// server reads every exercise once for both. New for each load.
let loadId = '';
export const currentLoad = () => loadId;
export async function loadHome(folder: string, fresh = false, join = false) {
  let mine = join ? newest : (newest = load(folder, fresh));
  for (;;) {
    await mine;
    if (mine === newest) return;
    mine = newest;
  }
}
// For a view that opens: waits for the list already on its way, else asks for it.
// With many exercises the answer takes seconds, and a second request drops the first.
// After a change call loadHome: the answer on its way may be older than the change.
export async function joinHome(folder: string) {
  return loadHome(folder, false, home.loading && asked === folder);
}
async function load(folder: string, fresh: boolean) {
  asked = folder;
  loadId = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
  const mine = ++seq;
  home.loading = true;
  try {
    const q = `workspace=${encodeURIComponent(folder || '.')}${fresh ? '&fresh=1' : ''}&load=${loadId}`;
    const body = await call<{ items: HomeExercise[]; pastWins?: Win[]; partial: boolean; grader: Grader; topicMeta?: unknown }>(`/api/exercises/home?${q}`);
    if (mine !== seq) return;
    const items = body.items.map(withOrigin).map(withLesson);
    Object.assign(home, { items, topicMeta: topicMetaOf(items, body.topicMeta), pastWins: body.pastWins ?? [], partial: body.partial, grader: body.grader, error: null });
  } catch (e) {
    if (mine === seq) home.error = String((e as Error)?.message ?? e);
  } finally {
    if (mine === seq) { home.loading = false; home.loaded = true; }
  }
}

// The server names the original as `host` and `id`. Here `host` means "not on this
// computer" to the Map, so they move to `origin`.
function withOrigin(i: HomeExercise & { host?: string; id?: string; standIn?: string }): HomeExercise {
  const { host, id, standIn, ...rest } = i;
  return host && id && standIn ? { ...rest, origin: { host, id, sid: standIn } } : i;
}
// An older server sends no `lesson`; a bad one is dropped field by field.
const withLesson = <T extends { lesson?: Lesson | null }>(i: T): T => ({ ...i, lesson: asLesson(i.lesson) });

export const fetchExercise = (path: string, folder: string) =>
  call<{ item: HomeExercise }>(`/api/exercises/item?path=${encodeURIComponent(path)}&workspace=${encodeURIComponent(folder || '.')}`).then((r) => withLesson(r.item));
export type LoggedTime = { ms: number; first: number; last: number };
/** Every item with logged time, and the time of each day. */
export const fetchLoggedRows = () =>
  call<{ rows: (LoggedTime & { kind: string | null; id: string | null })[]; days?: Record<string, number> }>('/api/pomodoro/hours');
/** The time recorded on one exercise, by its id on the Map; null without any. */
export const fetchLogged = (id: string) =>
  call<{ item: LoggedTime | null }>(`/api/pomodoro/hours?kind=exercise&id=${encodeURIComponent(id)}`).then((r) => r.item);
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

// How a state looks on every page: the icon, the word and the action it offers.
export const STATE_LOOK = {
  new: { icon: 'circle-large-outline', word: STATE_WORDS.new.word, verb: 'Start' },
  progress: { icon: 'circle-large-outline mark-doing', word: STATE_WORDS.progress.word, verb: 'Continue' },
  done: { icon: 'pass-filled', word: STATE_WORDS.done.word, verb: 'Review' },
  missing: { icon: 'warning', word: STATE_WORDS.missing.word, verb: 'Open' },
} as const;
export const groupOf = (i: HomeExercise): 'progress' | 'new' | 'done' | 'missing' =>
  i.missing ? 'missing' : i.state === 'done' ? 'done' : i.state === 'attempted' || i.opened ? 'progress' : 'new';

// `05-wrap-up-new-object` reads as `Wrap up new object`, numbered 5.
// This server's exercises whose lesson card names a roadmap topic.
export const exercisesOfNode = (id: string): HomeExercise[] =>
  home.items.filter((i) => !i.missing && (i.lesson as { nodes?: string[] } | null)?.nodes?.includes(id));
// One title rule for the home, the search answers and the command.
import { exerciseTitle } from '../../server/exercise-prompt.mjs';
export { exerciseTitle as titleOf };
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
  return progressOf([...home.pastWins, ...wins, ...remoteWins()], topicsOf(home.items).filter((t) => t.done === t.total).length);
}

// One line to show beside the confetti when an exercise was just finished.
// A pass on an exercise that was already done.
export function passedAgain(path: string): string | null {
  const done = topicsOf(home.items).some((t) => t.rows.some((i) => i.path === path && i.doneAt));
  return done ? `Passed again: ${exerciseTitle(path.split('/').pop() ?? path)}` : null;
}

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
  return exerciseHref(i.path, { full: twinOf(i), item: i }) ?? `${location.pathname}?${new URLSearchParams({ exercise: i.path })}`;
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

// The list by date: calendar days on the reader's clock, newest first; whatever has no date comes last.
export type DateGroup = { key: string; title: string; rows: HomeExercise[] };
export const dateOf = (i: HomeExercise, by: 'created' | 'updated') => (by === 'created' ? i.createdAt : i.lastActivity) ?? '';
export const byDate = (rows: readonly HomeExercise[], by: 'created' | 'updated') => [...rows].sort((a, b) => dateOf(b, by).localeCompare(dateOf(a, by)) || a.path.localeCompare(b.path));
export function dateGroups(rows: readonly HomeExercise[], by: 'created' | 'updated'): DateGroup[] {
  const today = new Date().setHours(0, 0, 0, 0);
  const titleFor = (iso: string) => {
    if (!iso) return 'No date';
    const at = new Date(iso);
    // Rounded, because a day with a clock change is not 24 hours long.
    const days = Math.round((today - new Date(iso).setHours(0, 0, 0, 0)) / 86400000);
    if (days <= 0) return 'Today';
    if (days === 1) return 'Yesterday';
    if (days < 7) return 'Last 7 days';
    if (days < 30) return 'Last 30 days';
    return at.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  };
  const groups = new Map<string, HomeExercise[]>();
  for (const i of byDate(rows, by)) {
    const title = titleFor(dateOf(i, by));
    groups.set(title, [...(groups.get(title) ?? []), i]);
  }
  return [...groups].map(([title, rows]) => ({ key: `date:${title}`, title, rows }));
}
export const clock = (iso: string) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

// Fleet sync: the same list from every host that pushes to one cloud store.
// Off by default; with it off the page sees `{enabled:false}` and changes nothing.
export type FleetRow = {
  id: string; path: string; topic: string; name: string; summary: string;
  state: 'new' | 'attempted' | 'done'; createdAt: string | null; updatedAt: string | null;
  lastOpenedAt?: string | null;
  finishedDates: string[]; attempts: number;
  host?: string; localDeleted?: boolean; clientPath?: string; firstTry?: boolean;
  lesson?: Lesson | null; restoredFrom?: string | null;
  blueprintFiles?: number; blueprintBytes?: number; blueprintSavedAt?: string | null;
  // The work done for it on another host while its own was down.
  standIn?: { sid: string; by: string; here: boolean; finished: boolean; acknowledged: boolean; conflicts: string[]; clientPath?: string };
  // Missing when the host or the sync service is too old to say who marked it done.
  byHand?: boolean;
};
export type FleetHost = { host: string; openUrl: string; serverVersion?: string; lastSeenAt?: string };
export type SyncSettings = {
  enabled: boolean; endpoint: string; username: string; host: string; openUrl: string;
  passwordSet: boolean; defaultHost: string; lastPush: { at: string; ok: boolean; error: string | null } | null;
};
export const fleet = $state<{
  enabled: boolean; host: string; local: FleetRow[]; hosts: FleetHost[]; exercises: FleetRow[]; error: string | null;
  settings: SyncSettings | null; groupByHost: boolean; hostSort: 'updated' | 'created';
  // Whether an answer came at all, and whether the last request failed.
  loaded: boolean; failed: boolean;
}>({ loaded: false, failed: false, enabled: false, host: '', local: [], hosts: [], exercises: [], error: null, settings: null, groupByHost: true, hostSort: 'updated' });

export async function loadFleet() {
  try {
    const [f, s] = await Promise.all([
      call<{ enabled: boolean; host?: string; local?: FleetRow[]; hosts?: FleetHost[]; exercises?: FleetRow[]; error?: string | null }>('/api/sync/fleet'),
      call<SyncSettings>('/api/sync/settings'),
    ]);
    Object.assign(fleet, {
      enabled: f.enabled, host: f.host ?? '', local: (f.local ?? []).map(withLesson), hosts: f.hosts ?? [], exercises: (f.exercises ?? []).map(withLesson),
      error: f.error ?? null, settings: s, failed: false,
    });
  } catch {
    // Exercises off, or an older server: the tab works as before.
    fleet.enabled = false;
    fleet.failed = true;
  } finally {
    fleet.loaded = true;
    window.dispatchEvent(new Event('gmd:fleet'));
  }
}
export const saveSync = (body: Record<string, unknown>) => call<SyncSettings>('/api/sync/settings', body);
export const testSync = () => call<{ ok: boolean; health: unknown; auth: unknown; error: string | null }>('/api/sync/test', {});

// Remote exercises count toward the stats. An archived one still counts its wins.
export function remoteWins(): Win[] {
  if (!fleet.enabled) return [];
  return fleet.exercises.filter((e) => !e.standIn?.here).flatMap((e) => e.finishedDates.map((d) => ({ ts: `${d}T12:00:00`, name: e.name, topic: e.topic, firstTry: false })));
}
export function remoteCounts() {
  const live = fleet.enabled ? fleet.exercises.filter((e) => !e.localDeleted && !e.standIn?.here) : [];
  return { done: live.filter((e) => e.state === 'done').length, total: live.length };
}

// The ?folder=&exercise= address on the host that holds it, as exerciseHref builds it there.
export function remoteUrl(e: FleetRow): string | null {
  const h = fleet.hosts.find((o) => o.host === e.host);
  if (!h?.openUrl || e.localDeleted) return null;
  const holder = e.path.replace(/\/?teaching-exercises\/[^/]+\/[^/]+$/, '');
  const dated = /^(?:(.*)\/)?tmp\/\d{8}$/.exec(holder);
  const project = dated ? (dated[1] || '/') : holder;
  const q = new URLSearchParams();
  // In that host's exercise folder the path names no project: use the one the row
  // carries, else open the exercise's own folder.
  if (!dated && /\/\d{8}$/.test(holder)) {
    q.set('folder', (e as { project?: string | null }).project || e.path);
    q.set('exercise', e.path);
    return `${h.openUrl.replace(/\/+$/, '')}/?${q}`;
  }
  if (project) q.set('folder', project);
  // Named from the project on: the page that opens it drops a leading slash.
  q.set('exercise', project ? e.path.slice(project.length).replace(/^\/+/, '') : e.path);
  return `${h.openUrl.replace(/\/+$/, '')}/?${q}`;
}
