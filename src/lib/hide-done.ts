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

/** `5 left` for every parent, as the exercise list counts it. One with no exercise inside is not in the map. */
export function leftTexts(graph: LearningGraph): Map<string, string> {
  const holding = holdingExercises(graph), texts = new Map<string, string>();
  for (const n of graph.nodes) {
    if (n.kind !== 'exercise' && (holding.has(n.id) || linked(graph).get(n.id)?.ids.length)) texts.set(n.id, `${availableIn(graph, n.id)} left`);
  }
  return texts;
}

export type Hidden = {
  ids: Set<string>;     // a hidden parent's whole branch is in here too
  noExercises: string;  // `2 topics and 5 skills have` no exercises yet, of those still to do; the same with `showEmpty`, '' for none
};

/**
 * What `Hide done` hides. A parent hides when nothing is left in it, so one marked done stays
 * while it has a new exercise. A pick never hides, nor does anything it sits in.
 * `showEmpty`: keep the topics and skills without exercises, and what they sit in.
 */
export function hiddenWhenDone(graph: LearningGraph, picked: Iterable<string>, { showEmpty = false, inside = picksInside(graph, picked) }: { showEmpty?: boolean; inside?: ReadonlyMap<string, number> } = {}): Hidden {
  const own = new Set([...picked].map(graph.resolve));
  const ids = new Set(graph.nodes.filter((n) => !availableIn(graph, n.id) && !inside.has(n.id) && !own.has(n.id)).map((n) => n.id));
  const empty = withoutExercises(graph);
  if (showEmpty) for (const { id } of empty) for (const up of graph.upward(id)) ids.delete(up);
  return { ids, noExercises: emptyText(empty) };
}

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function emptyText(empty: GraphNode[]): string {
  const topics = empty.filter((n) => n.kind === 'topic').length, skills = empty.length - topics;
  const named = [topics && many(topics, 'topic'), skills && many(skills, 'skill')].filter(Boolean).join(' and ');
  return named && `${named} ${empty.length === 1 ? 'has' : 'have'}`;
}

/** What an item's card says about the things inside with nothing left: `45 done, 2 skipped`. */
export function restText(graph: LearningGraph, rest: GraphNode[]): string {
  const holding = holdingExercises(graph), counts = new Map<string, number>();
  for (const n of rest) {
    const word = n.kind !== 'exercise' ? (holding.has(n.id) || linked(graph).get(n.id)?.ids.length ? 'with nothing left' : 'without exercises')
      : n.state === 'done' ? 'done' : n.archived ? 'archived' : 'skipped';
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts].map(([word, n]) => `${n} ${word}`).join(', ');
}

// Every parent with an exercise somewhere in its branch.
function holdingExercises(graph: LearningGraph): Set<string> {
  const holding = new Set<string>();
  for (const n of [...graph.nodes].reverse()) if (n.kind === 'exercise' || holding.has(n.id)) { const up = graph.upward(n.id)[1]; if (up) holding.add(up); }
  return holding;
}

// Topics and skills with no exercise at all inside. One that is done or skipped would hide anyway, so it does not count.
function withoutExercises(graph: LearningGraph): GraphNode[] {
  const holding = holdingExercises(graph), skipped = new Set<string>();
  for (const n of graph.nodes) if (n.progress === 'skip' || skipped.has(graph.upward(n.id)[1] ?? '')) skipped.add(n.id);  // parents come first
  return graph.nodes.filter((n) => (n.kind === 'topic' || n.kind === 'skill') && !holding.has(n.id) && !skipped.has(n.id) && n.progress !== 'done' && n.progress !== 'claimed');
}
