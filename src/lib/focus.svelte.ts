// Focus sessions: a named queue of exercises with notes, kept by the server and
// shared by every tab and host. Progress is never stored here; `rowsOf` reads it
// from the exercise lists each time.

import { exerciseUrl, fleet, home, loadFleet, openFromHome, remoteUrl, titleOf, type FleetRow, type HomeExercise } from './exercises-home.svelte';
import { place, setWork } from './learn-place.svelte';
import { offerFor, startHere } from './stand-in.svelte';
import { info } from './toasts.svelte';

export type FocusSource = { kind: 'node' | 'roadmap' | 'set' | 'custom'; id: string | null };
/** What a session is meant to teach. `node` is a map id, null when it is not on the map. */
export type FocusConcept = {
  node: string | null; title: string; why: string;
  /** The exercises that train it. An id the session's own `items` lacks is ignored. */
  items: string[];
};
export type FocusSession = {
  id: string; title: string; source: FocusSource; items: string[];
  createdAt: string; updatedAt: string; endedAt: string | null;
  notes: string; notesAt: string | null;
  // Said by whoever planned it. A session made on a page has none of these; null in a change removes one.
  /** The task it is for. */
  purpose?: string | null;
  concepts?: FocusConcept[] | null;
  by?: { kind: 'agent'; name: string } | null;
  /** The search that found the items: a note, never run again. */
  query?: string | null;
  /** The session this is a part of. */
  partOf?: string | null;
};
export type RowState = 'passed' | 'self-marked' | 'unconfirmed' | 'progress' | 'new' | 'archived' | 'missing' | 'unknown';
export type FocusRow = {
  id: string; title: string; set: string; setTitle: string; state: RowState;
  /** The copy to open here, the open workspace first. */
  here: HomeExercise | null;
  others: HomeExercise[];
  /** Live copies on other hosts; `url` is null when the host has no address. */
  away: { host: string; path: string; url: string | null }[];
  start: { main: boolean; line: string; host: string; run: () => void } | null;   // Do it here; main: its host does not answer
  /** Where it was done, for a state no grader pass confirms. */
  doneOn: string | null;
  /** When it was opened or cleared, on any host: full times, or a bare day where only that is known. */
  worked: string[];
  /** When it was finished, on any host, in the same two forms. */
  finished: string[];
};

type Change = { /** null deletes a session. */
  sessions?: Record<string, Partial<FocusSession> | null>; active?: string | null };
type Answer = { sessions: Record<string, FocusSession>; active: string | null; sync: unknown };

export const focus = $state<{
  sessions: Record<string, FocusSession>; active: string | null; loaded: boolean; error: string | null; sync: unknown;
  /** False on a server without /api/focus: every start action is hidden. */
  available: boolean;
  /** Why the last change is not on the server yet. The change stays on screen. */
  saveError: string | null;
  /** Goes up when a session starts or resumes, so the panel opens itself. */
  shown: number;
  /** Deleted on screen, and on the server only when the time to undo is over. */
  deleting: Record<string, true>;
  /** The session that Continue on a page put aside, named in the panel. */
  replaced: { by: string; title: string } | null;
}>({ sessions: {}, active: null, loaded: false, error: null, sync: null, available: true, saveError: null, shown: 0, deleting: {}, replaced: null });

class FocusError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
async function request(change?: Change): Promise<Answer> {
  const res = await fetch('/api/focus', change && {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.sessions) throw new FocusError(body?.error ?? `HTTP ${res.status}`, res.status);
  return body as Answer;
}
const reasonOf = (e: unknown) => String((e as Error)?.message ?? e);

// What the server last said, and the changes it has not confirmed. The page shows
// one on top of the other, so neither a failed save nor a reload loses a change.
let server: Answer = { sessions: {}, active: null, sync: null };
let sending: Change | null = null;
let waiting: Change | null = null;
let answers = 0;

function joined(a: Change | null, b: Change | null): Change | null {
  if (!a || !b) return a ?? b;
  const sessions = { ...a.sessions };
  for (const [id, fields] of Object.entries(b.sessions ?? {})) sessions[id] = fields && { ...sessions[id], ...fields };
  return { ...a, ...b, sessions };
}
function show() {
  const change = joined(sending, waiting);
  const sessions = { ...server.sessions };
  for (const [id, fields] of Object.entries(change?.sessions ?? {})) {
    if (!fields) { delete sessions[id]; continue; }
    // Part of a session that another host deleted: nothing to show it on.
    if (!sessions[id] && !fields.id) continue;
    const now = new Date().toISOString();
    const base = sessions[id] ?? { createdAt: now, updatedAt: now, endedAt: null, notes: '', notesAt: null };
    sessions[id] = { ...base, ...fields } as FocusSession;
  }
  Object.assign(focus, { sessions, active: change?.active !== undefined ? change.active : server.active, sync: server.sync });
}
function accept(answer: Answer) {
  answers += 1;
  server = answer;
  show();
}

export async function loadFocus(): Promise<void> {
  const before = answers;
  try {
    const answer = await request();
    // A save that was answered meanwhile is newer than this reply.
    if (before === answers) accept(answer);
    Object.assign(focus, { error: null, available: true });
  } catch (e) {
    if ((e as FocusError).status === 404) focus.available = false;
    focus.error = reasonOf(e);
  } finally {
    focus.loaded = true;
  }
}
if (typeof window !== 'undefined') window.addEventListener('gmd:focus', () => void loadFocus());

// One request at a time, so an older change never lands after a newer one.
let running: Promise<void> | null = null;
export function saveWaiting(): Promise<void> {
  running ??= (async () => {
    while (waiting) {
      sending = waiting;
      waiting = null;
      try {
        const answer = await request(sending);
        sending = null;
        focus.saveError = null;
        accept(answer);
      } catch (e) {
        waiting = joined(sending, waiting);
        sending = null;
        if (await dropGone(e)) continue;
        focus.saveError = reasonOf(e);
        break;
      }
    }
  })().finally(() => { running = null; });
  return running;
}
/**
 * A session deleted on another host refuses every change (409, or 400 for its missing
 * fields). Drops those changes, so they cannot block the ones to other sessions.
 */
async function dropGone(e: unknown): Promise<boolean> {
  if (![400, 409].includes((e as FocusError).status) || !waiting) return false;
  try { accept(await request()); } catch { return false; }
  const all = Object.entries(waiting.sessions ?? {});
  const kept = all.filter(([id, fields]) => !fields || fields.id || server.sessions[id]);
  const active = waiting.active;
  const lostActive = !!active && !server.sessions[active] && !kept.some(([id, fields]) => id === active && fields);
  if (kept.length === all.length && !lostActive) return false;
  const rest: Change = { ...waiting, sessions: Object.fromEntries(kept) };
  if (lostActive) delete rest.active;
  waiting = kept.length || rest.active !== undefined ? rest : null;
  show();
  info('This session was deleted on another host, so the change was not saved.', { key: 'focus-gone' });
  return true;
}
/** Give up on changes the server keeps refusing, and show what it has. */
export function dropUnsaved() {
  waiting = null;
  focus.saveError = null;
  show();
}
function change(c: Change): Promise<void> {
  waiting = joined(waiting, c);
  show();
  return saveWaiting();
}

// ---------- the actions

export function sessionFor(source: FocusSource): FocusSession | null {
  if (source.kind === 'custom') return null;
  return unfinished().find((s) => s.source.kind === source.kind && s.source.id === source.id) ?? null;
}
/** Unfinished sessions, the one changed last first. */
export const unfinished = () => byChange(Object.values(focus.sessions).filter((s) => !s.endedAt && !focus.deleting[s.id]));
export const finished = () => byChange(Object.values(focus.sessions).filter((s) => s.endedAt && !focus.deleting[s.id]));
const byChange = (all: FocusSession[]) => all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

// crypto.randomUUID is missing on a plain http address, which is how most hosts are opened.
const newId = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function startFocus(source: FocusSource, title: string, items: string[]): Promise<{ session: FocusSession; next: string | null }> {
  const same = sessionFor(source);
  if (same) return resumeFocus(same.id);
  const id = newId();
  await change({ sessions: { [id]: { id, title: title.slice(0, 300) || 'Focus session', source, items: [...new Set(items)] } }, active: id });
  return opened(id);
}
export async function resumeFocus(id: string): Promise<{ session: FocusSession; next: string | null }> {
  undoDelete(id);
  if (focus.active !== id) await change({ active: id });
  return opened(id);
}
function opened(id: string) {
  focus.shown += 1;
  const session = focus.sessions[id];
  return { session, next: wayBack(id, rowsOf(session)) };
}
export const urlOfRow = (r: FocusRow) => (r.here ? exerciseUrl(r.here) : r.away.find((a) => a.url)?.url ?? null);
/**
 * Makes the session active and opens its next exercise. Returns the page the browser
 * refused to open in a new tab, or null. `still` is false once the reader has moved on.
 */
export async function openNext(id: string, still: () => boolean, pick?: typeof todayNext): Promise<{ url: string; title: string } | null> {
  const before = focus.active !== id && focus.active ? focus.sessions[focus.active] : null;
  focus.replaced = before && !before.endedAt ? { by: id, title: before.title } : null;
  await resumeFocus(id);
  const next = () => {
    const rows = focus.sessions[id] ? rowsOf(focus.sessions[id]) : [];
    return pick ? pick(id, rows) : rows.find((r) => r.id === wayBack(id, rows));
  };
  if (!next()?.here) await loadFleet();
  const row = next();
  if (!row || !still()) return null;
  if (row.here?.inWorkspace) { openFromHome(row.here.path); return null; }
  if (row.start?.main) { row.start.run(); return null; }
  const url = urlOfRow(row);
  if (!url) return null;
  const tab = window.open(url, '_blank');
  if (!tab) return { url, title: row.title };
  tab.opener = null;
  return null;
}
export const leaveFocus = () => change({ active: null });
export const finishFocus = (id: string) =>
  change({ sessions: { [id]: { endedAt: new Date().toISOString() } }, ...(focus.active === null || focus.active === id ? { active: null } : {}) });
/** Undo of Finish, and Reopen. */
export const reopenFocus = (id: string) => change({ sessions: { [id]: { endedAt: null } }, active: id });
/** Back among the unfinished sessions; the active one stays active. */
export const reopenForLater = (id: string) => change({ sessions: { [id]: { endedAt: null } } });
/** Undo of that: finished again, at the time it was finished before. */
export const undoReopen = (id: string, endedAt: string) => change({ sessions: { [id]: { endedAt } } });
/** Makes a session and leaves the active one alone. Returns its id. */
export function saveForLater(title: string, items: string[], plan: Pick<FocusSession, 'purpose' | 'concepts'> = {}): string {
  const id = newId();
  const source: FocusSource = { kind: 'custom', id: null };
  void change({ sessions: { [id]: { id, title: title.trim().slice(0, 300) || 'Focus session', source, items: [...new Set(items)], ...plan } } });
  return id;
}
/** The same exercises in the same order, with the plan but without the notes. */
export const duplicateFocus = (s: FocusSession) => saveForLater(`${s.title.slice(0, 295)} copy`, s.items, { ...(s.purpose ? { purpose: s.purpose } : {}), ...(s.concepts?.length ? { concepts: s.concepts } : {}) });

// The server refuses a deleted id for good, so Undo has to come before the delete is
// sent. A window closed before that keeps the session.
export const UNDO_MS = 10_000;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
export function deleteFocus(id: string) {
  undoDelete(id);
  focus.deleting[id] = true;
  timers.set(id, setTimeout(() => { void change({ sessions: { [id]: null } }); undoDelete(id); }, UNDO_MS));
}
export function undoDelete(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  delete focus.deleting[id];
}
export const renameFocus = (id: string, title: string) => change({ sessions: { [id]: { title: title.trim().slice(0, 300) } } });
/** An empty text takes the purpose off. */
export const setPurpose = (id: string, text: string) => change({ sessions: { [id]: { purpose: text.trim().slice(0, 1000) || null } } });
export const setFocusItems = (id: string, items: string[]) => change({ sessions: { [id]: { items: [...new Set(items)] } } });

/** Undo of a start: the earlier session is active again, and one made by that start goes. */
export async function undoStart(id: string, before: string | null, made: boolean): Promise<void> {
  const earlier = before && focus.sessions[before] && !focus.sessions[before].endedAt ? before : null;
  await change({ ...(made && focus.sessions[id] ? { sessions: { [id]: null } } : {}), ...(focus.active === id ? { active: earlier } : {}) });
}
/** Undo of taking out: back at their old places; what was added since stays at the end. */
export async function putBack(id: string, before: string[], taken: Set<string>): Promise<void> {
  const now = focus.sessions[id]?.items;
  if (!now) return;
  await setFocusItems(id, [...before.filter((x) => taken.has(x) || now.includes(x)), ...now]);
}

// ---------- notes

export type NotesResult = { ok: true; at: string | null } | { ok: false; why: string } | { ok: false; theirs: string; at: string | null };
/**
 * Save the notes, unless they changed since `from` (the `notesAt` the edit began at).
 * Kept apart from the other changes: a failed note stays with its text box, and no
 * queue change ever carries notes.
 */
export async function saveNotes(id: string, text: string, from: string | null): Promise<NotesResult> {
  try {
    if (waiting || running) await saveWaiting();
    const before = answers;
    const now = await request();
    if (before === answers) accept(now);
    const saved = now.sessions[id];
    if (!saved) return { ok: false, why: focus.saveError ?? 'this session is no longer on the server' };
    if (saved.notes === text) return { ok: true, at: saved.notesAt };
    if ((saved.notesAt ?? '') > (from ?? '')) return { ok: false, theirs: saved.notes, at: saved.notesAt };
    const answer = await request({ sessions: { [id]: { notes: text } } });
    accept(answer);
    return { ok: true, at: answer.sessions[id].notesAt };
  } catch (e) {
    return { ok: false, why: reasonOf(e) };
  }
}

// ---------- rows

const idOf = (e: { topic: string; name: string }) => `ex:${e.topic}/${e.name}`;
function grouped<T extends { topic: string; name: string }>(all: T[]): Map<string, T[]> {
  const by = new Map<string, T[]>();
  for (const e of all) by.set(idOf(e), [...(by.get(idOf(e)) ?? []), e]);
  return by;
}

export function rowsOf(s: FocusSession): FocusRow[] {
  return rowsOfAll([s]).get(s.id)!;
}
/** The rows of many sessions, reading the exercise lists once. */
export function rowsOfAll(all: Pick<FocusSession, 'id' | 'items'>[]): Map<string, FocusRow[]> {
  const wanted = new Set(all.flatMap((s) => s.items));
  const local = grouped(home.items.filter((i) => !i.missing && wanted.has(idOf(i))));
  const remote = grouped((fleet.enabled ? [...fleet.exercises, ...fleet.local.filter((e) => e.localDeleted)] : []).filter((e) => wanted.has(idOf(e))));
  const allKnown = home.loaded && !home.error && !home.partial && fleet.loaded && !fleet.failed && !fleet.error;
  const rows = new Map([...wanted].map((id) => [id, rowOf(id, local.get(id) ?? [], remote.get(id) ?? [], allKnown)]));
  return new Map(all.map((s) => [s.id, s.items.map((id) => rows.get(id)!)]));
}
function startOf(live: FleetRow[]): FocusRow['start'] {
  const all = live.flatMap((e) => { const offer = offerFor(e); return offer ? [{ ...offer, host: e.host!, run: () => void startHere(e) }] : []; });
  // A copy on a host that answers is the better one to open.
  const down = all.length === live.length && all.every((o) => o.main);
  return all[0] ? { ...all[0], main: down, line: down ? all[0].line : '' } : null;
}
function rowOf(id: string, local: HomeExercise[], remote: FleetRow[], allKnown: boolean): FocusRow {
  const [set, name = ''] = id.slice(3).split(/\/(.*)/s);
  const here = [...local].sort((a, b) => Number(b.inWorkspace) - Number(a.inWorkspace));
  const live = remote.filter((e) => !e.localDeleted);
  const done = [...here.filter((i) => i.state === 'done').map((i) => ({ byHand: i.byHand as boolean | undefined, host: fleet.host })),
    ...remote.filter((e) => e.state === 'done').map((e) => ({ byHand: e.byHand, host: e.host ?? '' }))];
  const unsure = done.find((d) => d.byHand === undefined);
  const state: RowState =
    done.some((d) => d.byHand === false) ? 'passed'
    : done.some((d) => d.byHand === true) ? 'self-marked'
    : unsure ? 'unconfirmed'
    : here.some((i) => i.state === 'attempted' || i.opened) || live.some((e) => e.state === 'attempted') ? 'progress'
    : here.length || live.length ? 'new'
    : remote.length ? 'archived'
    : allKnown ? 'missing' : 'unknown';
  return {
    id, set, state, title: titleOf(name), setTitle: here.find((i) => i.topicMeta?.title)?.topicMeta?.title ?? home.topicMeta[here[0]?.topicPath]?.title ?? titleOf(set),
    here: here[0] ?? null, others: here.slice(1),
    away: live.map((e) => ({ host: e.host ?? '', path: e.path, url: remoteUrl(e) })),
    start: here.length ? null : startOf(live),
    doneOn: state === 'unconfirmed' ? unsure!.host : null,
    worked: [...local.flatMap((i) => [i.lastOpenedAt, i.doneAt]), ...remote.flatMap((e) => [e.lastOpenedAt, ...e.finishedDates])].filter((t): t is string => !!t),
    finished: [...local.map((i) => i.doneAt), ...remote.flatMap((e) => e.finishedDates)].filter((t): t is string => !!t),
  };
}

export const isCleared = (r: FocusRow) => r.state === 'passed' || r.state === 'self-marked' || r.state === 'unconfirmed';
/** Worked on since the session was made. A bare day counts only when it is a later day, so earlier work never does. */
export function workedSince(s: FocusSession, rows: FocusRow[]): boolean {
  const made = new Date(s.createdAt), day = made.toLocaleDateString('sv');
  return rows.some((r) => r.worked.some((t) => (t.length === 10 ? t > day : Date.parse(t) > made.getTime())));
}
/**
 * How many were first finished after the session was made. Null when a finished one has
 * no date, or only the bare day the session was made on: then nobody can say.
 */
export function doneSince(s: FocusSession, rows: FocusRow[]): number | null {
  const made = Date.parse(s.createdAt), day = new Date(made).toLocaleDateString('sv');
  let since = 0;
  for (const r of rows.filter(isCleared)) {
    const before = r.finished.some((t) => (t.length === 10 ? t < day : Date.parse(t) <= made));
    if (before) continue;
    if (!r.finished.length || r.finished.includes(day)) return null;
    since++;
  }
  return since;
}
/** The unfinished session, not the active one, that was changed or worked on last. */
export function pausedLast(): FocusSession | null {
  const all = unfinished().filter((s) => s.id !== focus.active);
  const rows = rowsOfAll(all);
  // An exercise can be in many sessions, and sorting compares each session many times: read every date once.
  const latest = new Map<FocusRow, number>();
  for (const r of new Set([...rows.values()].flat())) latest.set(r, Math.max(0, ...r.worked.map((t) => Date.parse(t))));
  const at = new Map(all.map((s) => [s.id, Math.max(Date.parse(s.updatedAt), ...rows.get(s.id)!.map((r) => latest.get(r)!))]));
  return all.sort((a, b) => at.get(b.id)! - at.get(a.id)!).find((s) => workedSince(s, rows.get(s.id)!)) ?? null;
}
export const canBeNext = (r: FocusRow) => (r.state === 'progress' || r.state === 'new') && (!!r.here || !!r.start || r.away.some((a) => a.url));

export function countOf(rows: FocusRow[]): { total: number; passed: number; selfMarked: number; unconfirmed: number; left: number } {
  const n = (state: RowState) => rows.filter((r) => r.state === state).length;
  const total = rows.length - n('archived') - n('missing');
  const [passed, selfMarked, unconfirmed] = [n('passed'), n('self-marked'), n('unconfirmed')];
  return { total, passed, selfMarked, unconfirmed, left: total - passed - selfMarked - unconfirmed };
}
/** Where "Back to" goes: the exercise of this session the reader opened last; once that is finished, the next one after it, as "Next" in the panel; else the first one left. */
export function wayBack(session: string, rows: FocusRow[]): string | null {
  const worked = rows.find((r) => r.id === place.work[session]);
  return worked && (worked.state === 'progress' || worked.state === 'new') ? worked.id : nextOf(rows, worked?.id);
}
/** What comes after `done`, which was just passed and may still be listed as unfinished: the panel's "Next". */
export function nextAfter(session: string, rows: FocusRow[], done: string): FocusRow | null {
  const id = place.work[session] === done ? nextOf(rows, done) : wayBack(session, rows.filter((r) => r.id !== done));
  return rows.find((r) => r.id === id) ?? null;
}
/** The reader has this exercise folder in front: it is what they work on, if the active session has it. */
export function openedInSession(dir: string) {
  const id = `ex:${dir.split('/').slice(-2).join('/')}`;
  if (focus.active && focus.sessions[focus.active]?.items.includes(id)) setWork(focus.active, id);
}
/** The exercise the left panel is on, as a node id. */
export const panelOn = $state<{ id: string | null }>({ id: null });
/** The panel's "Next": what follows the exercise it is on, if the reader works on that one in this session; else the way back. */
export function panelNext(session: string, rows: FocusRow[]): FocusRow | null {
  const on = rows.find((r) => r.id === panelOn.id && r.id === place.work[session]);
  const id = on ? nextOf(rows, on.id) : wayBack(session, rows);
  return rows.find((r) => r.id === id) ?? null;
}
/** "Next" on Today: the panel's, or the exercise the panel is on when that is the only one left. */
export const todayNext = (session: string, rows: FocusRow[]): FocusRow | null =>
  panelNext(session, rows) ?? rows.find((r) => r.id === wayBack(session, rows)) ?? null;
/** The first row after `after` that can be worked on, then from the top; never `after` itself. */
export function nextOf(rows: FocusRow[], after?: string): string | null {
  const at = rows.findIndex((r) => r.id === after);
  return [...rows.slice(at + 1), ...rows.slice(0, Math.max(at, 0))].find(canBeNext)?.id ?? null;
}
