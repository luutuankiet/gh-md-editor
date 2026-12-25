// What is inside an item, and the graph in the form server/select-syntax.mjs reads.
// Framework-free: the command line runs it too, through map-placement.ts.
import type { SelectIndex, SelectLink, SelectNode } from '../../server/select-syntax.mjs';
import type { GraphNode, LearningGraph } from './learning-graph';

/** The exercises under an item, each once. What is marked Skip, itself or by a branch inside the item, only counts with `skips`. */
export function exercisesIn(graph: LearningGraph, node: GraphNode, skips: boolean): GraphNode[] {
  const found = new Map<string, GraphNode>();
  const seen = new Set<string>([node.id]);
  const visit = (id: string) => {
    const at = graph.node(id);
    if (!at || seen.has(id)) return;
    seen.add(id);
    if (at.progress === 'skip' && !skips) return;
    if (at.kind === 'exercise') { found.set(id, at); return; }
    graph.children(id).forEach(visit);
  };
  if (node.kind === 'exercise') return [node];
  const route = graph.route(node.id);
  if (route) { route.steps.forEach((s) => visit(s.id)); route.exercises.filter((id) => skips || !skippedAbove(graph, id)).forEach(visit); }
  else if (node.kind === 'principle') graph.links(node.id).filter((e) => e.to === node.id).forEach((e) => visit(e.from));
  else graph.children(node.id).forEach(visit);
  return [...found.values()];
}
const skippedAbove = (graph: LearningGraph, id: string) => graph.pathUp(id).steps.some((s) => graph.node(s.id)?.progress === 'skip');

// Directly inside an item, as exercisesIn sees it.
function inside(graph: LearningGraph, node: GraphNode): string[] {
  const route = graph.route(node.id);
  if (route) return [...route.steps.map((s) => s.id), ...route.exercises, ...graph.children(node.id)];
  if (node.kind === 'principle') return graph.links(node.id).filter((e) => e.to === node.id).map((e) => e.from);
  return graph.children(node.id);
}

type SessionInput = { id: string; title: string; items: readonly string[] };

/** `host`: this host's name, for copies that carry none. Build it once per graph. */
export function selectIndex(graph: LearningGraph, sessions: Iterable<SessionInput>, host: string): SelectIndex {
  const above = new Map(graph.nodes.map((n) => [n.id, graph.upward(n.id)]));
  const upward = (id: string) => above.get(id) ?? [];
  const isSkipped = (id: string) => upward(id).some((up) => graph.node(up)?.progress === 'skip');
  const nodes = graph.nodes.map((n): SelectNode => ({
    id: n.id, kind: n.kind, title: n.title, tags: n.tags ?? [], sets: [n.set, n.setTitle].filter((s) => s !== undefined),
    hosts: [...new Set((n.copies ?? []).map((c) => c.host ?? host))],
    state: n.kind === 'exercise' ? n.state ?? 'new' : null, byHand: n.byHand, difficulty: n.difficulty, archived: !!n.archived, skipped: isSkipped(n.id),
  }));

  const needs = new Map<string, SelectLink[]>(), neededBy = new Map<string, SelectLink[]>();
  const add = (map: Map<string, SelectLink[]>, from: string, id: string, guess: boolean) => { map.set(from, [...(map.get(from) ?? []), { id, guess }]); };
  const first = graph.edges.filter((e) => e.kind === 'needs');
  for (const e of first) {
    add(needs, e.from, e.to, e.by === 'suggested');
    add(neededBy, e.to, e.from, e.by === 'suggested');
  }

  return {
    nodes, byId: new Map(nodes.map((n) => [n.id, n])), kids: new Map(graph.nodes.map((n) => [n.id, inside(graph, n)])),
    needs, neededBy, hasGuesses: first.some((e) => e.by === 'suggested'), upward,
    routeOrder: new Map(graph.nodes.filter((n) => n.kind === 'roadmap').map((n) => [n.id, exercisesIn(graph, n, true).map((x) => x.id)])),
    sessions: [...sessions].map(({ id, title, items }) => ({ id, title, items: new Set(items) })),
  };
}
