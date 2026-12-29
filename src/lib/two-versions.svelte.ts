// A file changed on this computer and on the one that stood in for it: this one
// keeps its own text until the learner chooses. The server backs up the other text.
import { mount, unmount } from 'svelte';
import TwoVersionsDialog from '../components/server/learn/TwoVersionsDialog.svelte';
import { loadStandIns, standIn, type Conflict } from './stand-in.svelte';

export type ExerciseKey = { id?: string; path: string };
export const conflictsOf = (all: Conflict[], e: ExerciseKey) =>
  all.filter((c) => c.exercise && (c.exercise.id === e.id || c.exercise.path === e.path));

async function reply<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}
export type Waiting = { conflicts: Conflict[]; folders: Record<string, string> };
/** The files still to settle, as they are on disk now, and where each backup is. */
export async function readConflicts(e: ExerciseKey): Promise<Waiting> {
  const got = await reply<{ conflicts: Conflict[]; returned?: { sid: string; folder: string }[] }>(await fetch('/api/sync/stand-in-conflicts'));
  standIn.conflicts = got.conflicts;
  return { conflicts: conflictsOf(got.conflicts, e), folders: Object.fromEntries((got.returned ?? []).map((r) => [r.sid, r.folder])) };
}
/** `ownHash` is the text that was shown, so a file changed since is not replaced. */
export async function settle(c: Conflict, choice: 'mine' | 'theirs'): Promise<void> {
  await reply(await fetch('/api/sync/stand-in-conflicts/resolve', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sid: c.sid, path: c.path, choice, ownHash: c.own.hash }),
  }));
  void loadStandIns();
}

// Outside the row: the row changes, or goes, while its files are settled.
let open: Record<string, unknown> | null = null;
export function openTwoVersions(exercise: ExerciseKey, title: string) {
  if (open) return;
  const back = document.activeElement as HTMLElement | null;
  open = mount(TwoVersionsDialog, { target: document.body, props: { exercise, title, onclose: () => {
    if (open) void unmount(open);
    open = null;
    back?.focus?.();
  } } });
}
