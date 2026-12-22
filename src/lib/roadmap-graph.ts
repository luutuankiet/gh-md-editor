// Pure layout for the roadmap graph: a roadmap in, positioned boxes and edge
// paths out. No DOM, no Svelte, so the skill map can reuse it.
//
// Milestones and topics form a vertical spine laid out by dagre, chained in
// reading order (parent before child, siblings by `order`). Skills are not
// dagre nodes: they stack in two columns beside their nearest spine ancestor,
// alternating left and right, so the spine stays a readable line.

import dagre from '@dagrejs/dagre';
import type { Roadmap, RoadmapNode } from './roadmap';

export const TOPIC_W = 180;
export const TOPIC_H = 52;
export const MILESTONE_W = 220;
export const MILESTONE_H = 32;
export const SKILL_W = 150;
export const SKILL_H = 34;
const COL_GAP = 28;      // spine box to a leaf column
const LEAF_GAP = 8;      // between stacked leaves
const RANK_SEP = 36;     // between spine slots
const MARGIN = 24;

export type GraphBox = {
  id: string;
  node: RoadmapNode;
  role: 'milestone' | 'topic' | 'skill';
  x: number; y: number; w: number; h: number;   // top-left corner
  anchor: string | null;                         // a skill's spine node
};
export type GraphEdge = {
  from: string; to: string;
  kind: 'spine' | 'leaf' | 'prereq';
  d: string;                                     // SVG path
};
export type GraphLayout = { boxes: GraphBox[]; edges: GraphEdge[]; width: number; height: number };

const byOrder = (a: RoadmapNode, b: RoadmapNode) => a.order - b.order || a.id.localeCompare(b.id);

// Spine nodes in reading order, and each skill's nearest spine ancestor.
function spineOrder(r: Roadmap): { spine: RoadmapNode[]; leavesOf: Map<string, RoadmapNode[]> } {
  const ids = new Set(r.nodes.map((n) => n.id));
  const children = new Map<string, RoadmapNode[]>();
  const roots: RoadmapNode[] = [];
  for (const n of r.nodes) {
    if (n.parent && ids.has(n.parent)) {
      const list = children.get(n.parent) ?? [];
      list.push(n);
      children.set(n.parent, list);
    } else {
      roots.push(n);
    }
  }

  const spine: RoadmapNode[] = [];
  const leavesOf = new Map<string, RoadmapNode[]>();
  const visit = (n: RoadmapNode, anchor: string | null) => {
    const isLeaf = n.kind === 'skill' && anchor !== null;
    if (isLeaf) {
      const list = leavesOf.get(anchor) ?? [];
      list.push(n);
      leavesOf.set(anchor, list);
    } else {
      spine.push(n);
    }
    const next = isLeaf ? anchor : n.id;
    for (const c of (children.get(n.id) ?? []).sort(byOrder)) visit(c, next);
  };
  for (const root of roots.sort(byOrder)) visit(root, null);
  return { spine, leavesOf };
}

function boxSize(n: RoadmapNode): [number, number] {
  if (n.kind === 'milestone') return [MILESTONE_W, MILESTONE_H];
  if (n.kind === 'skill') return [SKILL_W, SKILL_H];
  return [TOPIC_W, TOPIC_H];
}

export function layoutRoadmap(r: Roadmap): GraphLayout {
  const { spine, leavesOf } = spineOrder(r);

  // 1. One dagre slot per spine node, wide enough for its leaf columns.
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'TB', nodesep: 40, ranksep: RANK_SEP, marginx: MARGIN, marginy: MARGIN });
  g.setDefaultEdgeLabel(() => ({}));
  const slotSide = (id: string) => {
    const leaves = leavesOf.get(id) ?? [];
    return leaves.length ? SKILL_W + COL_GAP : 0;
  };
  const columnHeight = (count: number) => (count ? count * SKILL_H + (count - 1) * LEAF_GAP : 0);
  for (const n of spine) {
    const [w, h] = boxSize(n);
    const leaves = leavesOf.get(n.id) ?? [];
    const tallest = columnHeight(Math.ceil(leaves.length / 2));
    g.setNode(n.id, { width: w + 2 * slotSide(n.id), height: Math.max(h, tallest) });
  }

  // 2. Chain the spine in reading order; prereqs between spine nodes also rank.
  for (let i = 1; i < spine.length; i++) g.setEdge(spine[i - 1].id, spine[i].id, { weight: 4 });
  const spineIds = new Set(spine.map((n) => n.id));
  for (const n of spine) {
    for (const p of n.prereqs ?? []) {
      if (spineIds.has(p) && p !== n.id && !g.hasEdge(p, n.id)) g.setEdge(p, n.id, { weight: 1 });
    }
  }
  dagre.layout(g);

  // 3. Place spine boxes at the top of their slot, leaves in two columns.
  const boxes: GraphBox[] = [];
  const at = new Map<string, GraphBox>();
  const add = (b: GraphBox) => { boxes.push(b); at.set(b.id, b); };
  for (const n of spine) {
    const slot = g.node(n.id);
    const [w, h] = boxSize(n);
    const top = slot.y - slot.height / 2;
    add({ id: n.id, node: n, role: n.kind === 'milestone' ? 'milestone' : 'topic', x: slot.x - w / 2, y: top, w, h, anchor: null });
    const leaves = leavesOf.get(n.id) ?? [];
    leaves.forEach((leaf, i) => {
      const left = i % 2 === 0;
      const row = Math.floor(i / 2);
      const x = left ? slot.x - w / 2 - COL_GAP - SKILL_W : slot.x + w / 2 + COL_GAP;
      add({ id: leaf.id, node: leaf, role: 'skill', x, y: top + row * (SKILL_H + LEAF_GAP), w: SKILL_W, h: SKILL_H, anchor: n.id });
    });
  }

  // Left-side skill boxes can land at a negative x, which clipped them off the
  // left of the pane: shift every box right so the leftmost sits at MARGIN.
  const minX = Math.min(MARGIN, ...boxes.map((b) => b.x));
  if (minX < MARGIN) for (const b of boxes) b.x += MARGIN - minX;

  // 4. Edges: the spine line, short leaf connectors, prereqs between any two nodes.
  const edges: GraphEdge[] = [];
  for (let i = 1; i < spine.length; i++) {
    const a = at.get(spine[i - 1].id)!;
    const b = at.get(spine[i].id)!;
    edges.push({ from: a.id, to: b.id, kind: 'spine', d: verticalPath(a, b) });
  }
  for (const b of boxes) {
    if (!b.anchor) continue;
    const a = at.get(b.anchor)!;
    const leftSide = b.x < a.x;
    const x1 = leftSide ? a.x : a.x + a.w;
    const x2 = leftSide ? b.x + b.w : b.x;
    const y1 = a.y + Math.min(a.h, 20);
    const y2 = b.y + b.h / 2;
    edges.push({ from: a.id, to: b.id, kind: 'leaf', d: `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}` });
  }
  // A skill meets its prereq line on the side facing the spine; the spine uses its right.
  const sideOf = (box: GraphBox): 1 | -1 => {
    const anchor = box.anchor ? at.get(box.anchor) : null;
    return anchor && box.x > anchor.x ? -1 : 1;
  };
  const chained = new Set(edges.filter((e) => e.kind === 'spine').map((e) => `${e.from}>${e.to}`));
  for (const b of boxes) {
    for (const p of b.node.prereqs ?? []) {
      const a = at.get(p);
      if (!a || a.id === b.id || chained.has(`${a.id}>${b.id}`) || b.anchor === a.id) continue;
      edges.push({ from: a.id, to: b.id, kind: 'prereq', d: gutterPath(a, b, sideOf(a), sideOf(b)) });
    }
  }

  const width = Math.max(0, ...boxes.map((b) => b.x + b.w)) + MARGIN;
  const height = Math.max(0, ...boxes.map((b) => b.y + b.h)) + MARGIN;
  return { boxes, edges, width, height };
}

function verticalPath(a: GraphBox, b: GraphBox): string {
  const x1 = a.x + a.w / 2, y1 = a.y + a.h;
  const x2 = b.x + b.w / 2, y2 = b.y;
  const mid = (y1 + y2) / 2;
  return `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`;
}

// A prereq edge leaves and arrives through the gutters beside the spine, so it
// never runs over a skill's label or past the edge of the map. `side` is 1 for
// a box's right edge, -1 for its left.
function gutterPath(a: GraphBox, b: GraphBox, sideA: 1 | -1, sideB: 1 | -1): string {
  const reach = COL_GAP * 0.9;
  const x1 = sideA === 1 ? a.x + a.w : a.x, y1 = a.y + a.h / 2;
  const x2 = sideB === 1 ? b.x + b.w : b.x, y2 = b.y + b.h / 2;
  return `M ${x1} ${y1} C ${x1 + sideA * reach} ${y1}, ${x2 + sideB * reach} ${y2}, ${x2} ${y2}`;
}

// Keyboard: the nearest box in an arrow's direction, scored so a box straight
// ahead beats one far to the side.
export function nearestInDirection(boxes: GraphBox[], fromId: string, dir: 'up' | 'down' | 'left' | 'right'): string | null {
  const from = boxes.find((b) => b.id === fromId);
  if (!from) return boxes[0]?.id ?? null;
  const cx = from.x + from.w / 2, cy = from.y + from.h / 2;
  let best: string | null = null;
  let bestScore = Infinity;
  for (const b of boxes) {
    if (b.id === fromId) continue;
    const dx = b.x + b.w / 2 - cx;
    const dy = b.y + b.h / 2 - cy;
    const ahead = dir === 'down' ? dy : dir === 'up' ? -dy : dir === 'right' ? dx : -dx;
    const side = dir === 'down' || dir === 'up' ? Math.abs(dx) : Math.abs(dy);
    if (ahead <= 1) continue;
    const score = ahead + side * 2;
    if (score < bestScore) { bestScore = score; best = b.id; }
  }
  return best;
}
