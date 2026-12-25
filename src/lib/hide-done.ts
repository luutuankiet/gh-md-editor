// `Hide done` on the Map and in the exercise list: what is left inside an item, how many
// picks it holds, and what hides. Plain functions without page state, so a node script can
// check them. "Left" is what picking the item adds: not done, skipped or archived.
import type { GraphNode, LearningGraph } from './learning-graph';
import { exercisesIn } from './select-index';

type Linked = { ids: string[]; available: number };
const linkedOf = new WeakMap<LearningGraph, Map<string, Linked>>();

// Roadmaps, milestones and principles hold links, not branches, so one exercise can be in many
// of them. They are few: worked out once per graph, on first use.
function linked(graph: LearningGraph): Map<string, Linked> {
  let all = linkedOf.get(graph);
  if (!all) {
    all = new Map();
    for (const n of graph.nodes) {
      if (graph.available(n.id) !== null) continue;
      const ids = exercisesIn(graph, n, true).map((x) => x.id);
      all.set(n.id, { ids, available: ids.filter((id) => graph.available(id)).length });
    }
    linkedOf.set(graph, all);
  }
  return all;
}

/** Exercises left inside any item, for `5 left`. For an exercise: 1 or 0. */
export function availableIn(graph: LearningGraph, id: string): number {
  return graph.available(id) ?? linked(graph).get(graph.resolve(id)!)?.available ?? 0;
}

/** How many picks each parent holds, whatever their state. A parent with none is not in the map. */
export function picksInside(graph: LearningGraph, picked: Iterable<string>): Map<string, number> {
  const inside = new Map<string, number>();
  const ids = new Set([...picked].map(graph.resolve).filter((id) => id !== null));
  if (!ids.size) return inside;
  for (const id of ids) for (const up of graph.upward(id).slice(1)) inside.set(up, (inside.get(up) ?? 0) + 1);
  for (const [id, { ids: held }] of linked(graph)) {
    const n = held.filter((x) => ids.has(x)).length;
    if (n) inside.set(id, n);
  }
  return inside;
}

export type Hidden = {
  ids: Set<string>;     // a hidden parent's whole branch is in here too
  noExercises: number;  // topics to do that have no exercises yet; the same number with `showEmpty`
};

/**
 * What `Hide done` hides. A parent hides when nothing is left in it, so one marked done stays
 * while it has a new exercise. A pick never hides, nor does anything it sits in.
 * `showEmpty`: keep the topics without exercises, and what they sit in.
 */
export function hiddenWhenDone(graph: LearningGraph, picked: Iterable<string>, { showEmpty = false, inside = picksInside(graph, picked) }: { showEmpty?: boolean; inside?: ReadonlyMap<string, number> } = {}): Hidden {
  const own = new Set([...picked].map(graph.resolve));
  const ids = new Set(graph.nodes.filter((n) => !availableIn(graph, n.id) && !inside.has(n.id) && !own.has(n.id)).map((n) => n.id));
  const empty = emptyTopics(graph);
  if (showEmpty) for (const id of empty) for (const up of graph.upward(id)) ids.delete(up);
  return { ids, noExercises: empty.length };
}

// Topics with no exercise at all inside. One that is done or skipped would hide anyway, so it does not count.
function emptyTopics(graph: LearningGraph): string[] {
  const holding = new Set<string>(), skipped = new Set<string>();
  const under = (n: GraphNode) => graph.upward(n.id)[1];
  for (const n of graph.nodes) if (n.progress === 'skip' || skipped.has(under(n) ?? '')) skipped.add(n.id);  // parents come first
  for (const n of [...graph.nodes].reverse()) if (n.kind === 'exercise' || holding.has(n.id)) { const up = under(n); if (up) holding.add(up); }
  return graph.nodes.filter((n) => n.kind === 'topic' && !holding.has(n.id) && !skipped.has(n.id) && n.progress !== 'done' && n.progress !== 'claimed').map((n) => n.id);
}
