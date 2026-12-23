// The reader's current item in the learning data, shared by the Exercises
// page, the Map and the open exercise. `at` is a graph id or an exercise
// folder. Folding, filtering and hovering never change it.
// Kept per window on purpose: two windows can be in two places.

import { fleet, home } from './exercises-home.svelte';
import type { GraphNode, LearningGraph } from './learning-graph';

const KEY = 'gmd.learn.place';
// `work`: for each focus session, the exercise of it the reader opened last, as `ex:<set>/<name>`.
type Kept = { at: string | null; last: string | null; work: Record<string, string> };
function stored(): Kept {
  try {
    const { at, last, work } = JSON.parse(sessionStorage.getItem(KEY) ?? '{}');
    return { at: typeof at === 'string' ? at : null, last: typeof last === 'string' ? last : null, work: work && typeof work === 'object' ? work : {} };
  } catch { return { at: null, last: null, work: {} }; }
}
// `last`: the folder of the exercise that was open last in this window.
export const place = $state<Kept>(stored());
function keep() {
  try { sessionStorage.setItem(KEY, JSON.stringify({ at: place.at, last: place.last, work: place.work })); } catch { /* private mode */ }
}
export function setPlace(at: string) {
  if (place.at === at) return;
  place.at = at;
  keep();
}
/** Only for an exercise opened while it is in the session: queueing one that is already open must not move the way back. */
export function setWork(session: string, id: string) {
  if (place.work[session] === id) return;
  place.work[session] = id;
  keep();
}
export function setOpenExercise(dir: string) {
  place.at = place.last = dir;
  keep();
}

// Goes up when something asks By map to show the current item, even the same one again.
export const landing = $state({ n: 0 });

// One folder can be named from the workspace or from the disk's root.
export const sameFolder = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
export const rowOf = (path: string) => home.items.find((i) => i.path === path || i.dir === path);

// The graph node of an exercise folder or a set folder.
export function nodeOfPath(graph: LearningGraph | null, path: string): string | null {
  const known = rowOf(path)?.path ?? path;
  return graph?.nodes.find((n) => n.copies?.some((c) => c.path === known || c.id === known))?.id
    ?? graph?.nodes.find((n) => n.kind === 'topic' && (n.id === path || n.set === path))?.id ?? null;
}
/** The topic a set of exercises sits under: its own, or the roadmap step that holds them. */
export function nodeOfSet(graph: LearningGraph | null, set: string): string | null {
  const own = graph?.nodes.find((n) => n.kind === 'topic' && n.set === set)?.id;
  const one = own ? null : graph?.nodes.find((n) => n.kind === 'exercise' && n.set === set);
  return own ?? (one ? graph!.upward(one.id)[1] ?? null : null);
}
export const nodeOf = (graph: LearningGraph | null, at: string | null): string | null =>
  (at && graph ? graph.resolve(at) ?? nodeOfPath(graph, at) : null);

export type Copies = { here: string | null; away: { id: string; host: string } | null };
// A copy on this host wins over one elsewhere.
export function copiesOf(node: GraphNode | null | undefined): Copies {
  const live = node?.copies?.filter((c) => !c.archived) ?? [];
  const away = live.find((c) => c.host && c.id);
  return { here: live.find((c) => !c.host && c.path)?.path ?? null, away: away ? { id: away.id!, host: away.host! } : null };
}
export const fleetRowOf = (away: NonNullable<Copies['away']>) => fleet.exercises.find((e) => e.host === away.host && e.id === away.id);
