// dagre layout off the main thread. Over 1500 nodes, longest-path ranking avoids network-simplex's cost.
import dagre from '@dagrejs/dagre';

self.onmessage = (e: MessageEvent<{ ids: string[]; edges: [string, string][]; w: number | Record<string, number>; h: number }>) => {
  const { ids, edges, w, h } = e.data;
  const wOf = (id: string) => (typeof w === "number" ? w : w[id] ?? 230);
  const t0 = performance.now();
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'LR', nodesep: 14, ranksep: 70, ranker: ids.length > 1500 ? 'longest-path' : 'network-simplex' });
  g.setDefaultEdgeLabel(() => ({}));
  for (const id of ids) g.setNode(id, { width: wOf(id), height: h });
  for (const [a, b] of edges) g.setEdge(a, b);
  dagre.layout(g);
  const pos: Record<string, [number, number]> = {};
  for (const id of ids) { const n = g.node(id); pos[id] = [Math.round(n.x - wOf(id) / 2), Math.round(n.y - h / 2)]; }
  (self as unknown as Worker).postMessage({ pos, ms: Math.round(performance.now() - t0) });
};
