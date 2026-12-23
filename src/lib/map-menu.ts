// What the Map's right-click menu needs to know about an item. Pure: it only
// reads the graph.
import { LEVELS, type GraphEdge, type GraphKind, type LearningGraph } from './learning-graph';

// Where the owner may hang an item: the rule the graph applies to a correction,
// so the picker never offers a place that would then be ignored.
export type ParentChoice = { id: string; title: string; kind: GraphKind; where: string; linked: boolean };

const levelOf = (kind: GraphKind) => (LEVELS as readonly string[]).indexOf(kind);

export const mainEdge = (graph: LearningGraph, id: string): GraphEdge | null =>
  graph.links(id).find((e) => e.main && e.from === id) ?? null;

export function parentChoices(graph: LearningGraph, id: string): ParentChoice[] {
  const mine = levelOf(graph.node(id)?.kind ?? 'unplaced');
  if (mine < 1) return [];
  const nests = LEVELS[mine] === 'skill' || LEVELS[mine] === 'topic';
  const rank = (kind: GraphKind) => (levelOf(kind) === mine ? -1 : levelOf(kind));
  const now = mainEdge(graph, id)?.to;
  const linked = new Set(graph.links(id).filter((e) => e.from === id).map((e) => e.to));
  const inside = new Set([id]);
  for (const x of inside) for (const kid of graph.children(x)) inside.add(kid);
  return graph.nodes.filter((n) => {
    const level = levelOf(n.kind);
    return level >= 0 && (level < mine || (nests && level === mine)) && n.id !== now && !inside.has(n.id);
  }).map((n) => ({
    id: n.id, title: n.title, kind: n.kind, linked: linked.has(n.id),
    where: graph.pathUp(n.id).steps.slice(1).reverse().map((s) => s.title).join(' › '),
  // Places it is already linked to first, then the closest level above, and its own level last.
  })).sort((a, b) => Number(b.linked) - Number(a.linked) || rank(b.kind) - rank(a.kind));
}

export type SharedSkill = { id: string; title: string; ids: string[] };

// The nearest skill of an item (or the principle itself), when something else uses it too.
export function sharedBy(graph: LearningGraph, id: string): SharedSkill | null {
  const node = graph.node(id);
  if (!node || !['skill', 'topic', 'exercise', 'principle'].includes(node.kind)) return null;
  const from = node.kind === 'principle' ? id
    : graph.pathUp(id).steps.find((s) => s.kind === 'skill')?.id
      ?? graph.links(id).find((e) => e.from === id && e.kind === 'trains' && graph.node(e.to)?.kind === 'skill')?.to;
  if (!from) return null;
  const ids = graph.sharing(from);
  return ids.some((x) => x !== id) ? { id: from, title: graph.node(from)!.title, ids } : null;
}

export function roadmapsThrough(graph: LearningGraph, id: string): { id: string; title: string; step: number | null; of: number }[] {
  if (!['skill', 'topic', 'exercise'].includes(graph.node(id)?.kind ?? '')) return [];
  const steps = new Map(graph.routesOf(id).map((r) => [r.roadmap, r.step]));
  return graph.ofKind('roadmap').flatMap((r) => {
    const route = graph.route(r)!;
    return steps.has(r) || route.skills.includes(id) ? [{ id: r, title: route.title, step: steps.get(r) ?? null, of: route.steps.length }] : [];
  });
}
