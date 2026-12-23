// Which exercises belong to a set or to an item of the Map, in the order both
// views list them. Pure: everything is read from the graph that is passed in.

import type { LearningGraph } from './learning-graph';

export type ScopeGraph = Pick<LearningGraph, 'nodes' | 'node' | 'children' | 'route'>;

const inOrder = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

// By set, then by number: both are in the id, `ex:<folder>/<name>`.
const liveExercises = (graph: ScopeGraph, ids: string[]) =>
  ids.filter((id) => { const n = graph.node(id); return n?.kind === 'exercise' && !n.archived; }).sort(inOrder);

export function membersOfSet(graph: ScopeGraph, folder: string): string[] {
  return liveExercises(graph, graph.nodes.filter((n) => n.set === folder).map((n) => n.id));
}

/** Exercises of a domain, area, skill, topic or roadmap, archived ones left out. */
export function exercisesUnder(graph: ScopeGraph, id: string): string[] {
  const found = new Set<string>();
  const seen = new Set<string>();
  const walk = (at: string) => {
    if (seen.has(at)) return;
    seen.add(at);
    const below = graph.children(at);
    for (const ex of liveExercises(graph, below)) found.add(ex);
    for (const child of below) if (graph.node(child)?.kind !== 'exercise') walk(child);
  };
  // A roadmap holds its topics by its route, not as tree children.
  const route = graph.route(id);
  if (route) {
    for (const step of route.steps) walk(step.id);
    for (const ex of liveExercises(graph, route.exercises)) found.add(ex);
  } else walk(id);
  return [...found];
}

export function setsOf(graph: ScopeGraph): { folder: string; title: string; ids: string[] }[] {
  const sets = new Map<string, { title: string; ids: string[] }>();
  for (const n of graph.nodes) {
    if (n.kind !== 'exercise' || n.archived || !n.set) continue;
    const set = sets.get(n.set) ?? { title: '', ids: [] };
    set.title ||= n.setTitle ?? '';
    set.ids.push(n.id);
    sets.set(n.set, set);
  }
  return [...sets]
    .map(([folder, { title, ids }]) => ({ folder, title: title || folder, ids: ids.sort(inOrder) }))
    .sort((a, b) => inOrder(a.title, b.title));
}
