// Focus sessions: a named queue of exercises with notes, kept by the server and
// shared by every tab and host. Progress is never stored here; `rowsOf` reads it
// from the exercise lists each time.

import { fleet, home, remoteUrl, titleOf, type FleetRow, type HomeExercise } from './exercises-home.svelte';

export type FocusSource = { kind: 'node' | 'roadmap' | 'set' | 'custom'; id: string | null };
export type FocusSession = {
  id: string; title: string; source: FocusSource; items: string[];
  createdAt: string; updatedAt: string; endedAt: string | null;
  notes: string; notesAt: string | null;
};
export type RowState = 'passed' | 'self-marked' | 'unconfirmed' | 'progress' | 'new' | 'archived' | 'missing' | 'unknown';
export type FocusRow = {
  id: string; title: string; set: string; setTitle: string; state: RowState;
  /** The copy to open here, the open workspace first. */
  here: HomeExercise | null;
  others: HomeExercise[];
  /** Live copies on other hosts; `url` is null when the host has no address. */
  away: { host: string; path: string; url: string | null }[];
  /** Where it was done, for a state no grader pass confirms. */
  doneOn: string | null;
};

type Change = { sessions?: Record<string, Partial<FocusSession>>; active?: string | null };
type Answer = { sessions: Record<string, FocusSession>; active: string | null; sync: unknown };

export const focus = $state<{
  sessions: Record<string, FocusSession>; active: string | null; loaded: boolean; error: string | null; sync: unknown;
  /** False on a server without /api/focus: every start action is hidden. */
  available: boolean;
  /** Why the last change is not on the server yet. The change stays on screen. */
  saveError: string | null;
  /** Goes up when a session starts or resumes, so the panel opens itself. */
  shown: number;
}>({ sessions: {}, active: null, loaded: false, error: null, sync: null, available: true, saveError: null, shown: 0 });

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
  for (const [id, fields] of Object.entries(b.sessions ?? {})) sessions[id] = { ...sessions[id], ...fields };
  return { ...a, ...b, sessions };
}
function show() {
  const change = joined(sending, waiting);
  const sessions = { ...server.sessions };
  for (const [id, fields] of Object.entries(change?.sessions ?? {})) {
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
        focus.saveError = reasonOf(e);
        break;
      }
    }
  })().finally(() => { running = null; });
  return running;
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
export const unfinished = () => byChange(Object.values(focus.sessions).filter((s) => !s.endedAt));
export const finished = () => byChange(Object.values(focus.sessions).filter((s) => s.endedAt));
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
  if (focus.active !== id) await change({ active: id });
  return opened(id);
}
function opened(id: string) {
  focus.shown += 1;
  const session = focus.sessions[id];
  return { session, next: nextOf(rowsOf(session)) };
}
export const leaveFocus = () => change({ active: null });
export const finishFocus = (id: string) =>
  change({ sessions: { [id]: { endedAt: new Date().toISOString() } }, ...(focus.active === null || focus.active === id ? { active: null } : {}) });
/** Undo of Finish, and Reopen. */
export const reopenFocus = (id: string) => change({ sessions: { [id]: { endedAt: null } }, active: id });
export const renameFocus = (id: string, title: string) => change({ sessions: { [id]: { title: title.trim().slice(0, 300) } } });
export const setFocusItems = (id: string, items: string[]) => change({ sessions: { [id]: { items: [...new Set(items)] } } });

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
  const wanted = new Set(s.items);
  const local = grouped(home.items.filter((i) => !i.missing && wanted.has(idOf(i))));
  const remote = grouped((fleet.enabled ? [...fleet.exercises, ...fleet.local.filter((e) => e.localDeleted)] : []).filter((e) => wanted.has(idOf(e))));
  const allKnown = home.loaded && !home.error && !home.partial && fleet.loaded && !fleet.failed && !fleet.error;
  return s.items.map((id) => rowOf(id, local.get(id) ?? [], remote.get(id) ?? [], allKnown));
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
    doneOn: state === 'unconfirmed' ? unsure!.host : null,
  };
}

export const isCleared = (r: FocusRow) => r.state === 'passed' || r.state === 'self-marked' || r.state === 'unconfirmed';
export const canBeNext = (r: FocusRow) => (r.state === 'progress' || r.state === 'new') && (!!r.here || r.away.some((a) => a.url));

export function countOf(rows: FocusRow[]): { total: number; passed: number; selfMarked: number; unconfirmed: number; left: number } {
  const n = (state: RowState) => rows.filter((r) => r.state === state).length;
  const total = rows.length - n('archived') - n('missing');
  const [passed, selfMarked, unconfirmed] = [n('passed'), n('self-marked'), n('unconfirmed')];
  return { total, passed, selfMarked, unconfirmed, left: total - passed - selfMarked - unconfirmed };
}
/** The first row after `after` that can be worked on, then from the top; never `after` itself. */
export function nextOf(rows: FocusRow[], after?: string): string | null {
  const at = rows.findIndex((r) => r.id === after);
  return [...rows.slice(at + 1), ...rows.slice(0, Math.max(at, 0))].find(canBeNext)?.id ?? null;
}
