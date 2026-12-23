// Where every item of the learning graph sits on the Map.
//
// The trunk is laid out as a radial tidy tree: a branch is a sector, a level is
// a ring, and that place is the item's HOME. Forces then hold items to their
// homes. With `hold` at 1 the tree is simply at rest; lower values let it loosen
// into a free graph.
//
// The picture depends only on the graph, the settings and the pins. It is always
// computed for the WHOLE tree, folded items too, and always from the homes, never
// from what is on screen. That is why folding moves nothing and why a drop and
// the next open agree. Pure: no DOM, no drawing.

import {
  forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY,
  type ForceX, type ForceY, type Simulation, type SimulationLinkDatum,
} from 'd3-force';
import { LEVELS, UNPLACED_ID, type GraphKind, type LearningGraph } from './learning-graph';
import type { MapSettings, Pin } from './map-types';

export const DEFAULT_SETTINGS: MapSettings = {
  hold: 1, center: 1, repel: 1, link: 1, linkDistance: 1,
  nodeSize: 1, linkThickness: 1,
  labelZoom: 1,            // higher: names appear only when zoomed in further
  showPrinciples: false, showGuesses: true, onlyMatches: false, practiceColours: false,
};

export type MapNode = {
  id: string; kind: GraphKind | 'root'; level: number;
  parent: MapNode | null; children: MapNode[];
  guessed: boolean;        // its place in the tree is a guess
  hue: number;             // which domain it belongs to; -1 for the unplaced group and principles
  ax: number; ay: number; angle: number;  // place in the untouched tree
  hx: number; hy: number; pinned: boolean; // home: the same, with pins applied
};
export type MapTree = { root: MapNode; nodes: MapNode[]; byId: Map<string, MapNode>; radius: number };

const RINGS = [0, 130, 290, 480, 730, 960];
const SLOT = [0, 40, 40, 18, 15, 15];     // room one label needs across its ring
const NESTED_GAP = 110;                    // a topic inside a topic sits one step further out
const PRINCIPLE_GAP = 44;

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** The tree with every home set, before pins. Principles stand in a column left of the circle. */
export function buildMapTree(graph: LearningGraph): MapTree {
  const blank = { children: [], guessed: false, hue: -1, ax: 0, ay: 0, angle: 0, hx: 0, hy: 0, pinned: false };
  const root: MapNode = { ...blank, id: '', kind: 'root', level: 0, parent: null, children: [] };
  const nodes: MapNode[] = [];
  const byId = new Map<string, MapNode>();
  const guessedMain = new Set(graph.edges.filter((e) => e.main && e.by === 'suggested').map((e) => e.from));
  const add = (id: string, parent: MapNode, hue: number) => {
    const kind = graph.node(id)!.kind;
    const level = kind === 'unplaced' ? 1 : LEVELS.indexOf(kind as (typeof LEVELS)[number]) + 1;
    const node: MapNode = { ...blank, id, kind, level, parent, children: [], guessed: guessedMain.has(id), hue };
    parent.children.push(node);
    nodes.push(node);
    byId.set(id, node);
    for (const child of graph.children(id)) add(child, node, hue);
  };
  graph.ofKind('domain').forEach((id, i) => add(id, root, i));
  if (graph.node(UNPLACED_ID)) add(UNPLACED_ID, root, -1);

  const radius = placeRadially(root);
  const principles = graph.ofKind('principle');
  principles.forEach((id, i) => {
    const y = (i - (principles.length - 1) / 2) * PRINCIPLE_GAP;
    const node: MapNode = { ...blank, id, kind: 'principle', level: 6, parent: root, children: [], ax: -radius - 260, ay: y, angle: Math.PI };
    nodes.push(node);
    byId.set(id, node);
  });
  return { root, nodes, byId, radius };
}

function placeRadially(root: MapNode): number {
  const room = new Map<MapNode, number>();
  const radii = new Map<MapNode, number>();
  let outer = 0;
  const demand = (node: MapNode, scale: number): number => {
    const above = node.parent ? radii.get(node.parent)! : 0;
    const nested = node.parent && node.parent.level >= node.level;
    const radius = nested ? above + NESTED_GAP * scale : Math.max(RINGS[node.level] * scale, node.parent?.level ? above + 60 * scale : 0);
    radii.set(node, radius);
    outer = Math.max(outer, radius);
    const kids = node.children.reduce((sum, child) => sum + demand(child, scale), 0);
    const need = Math.max(radius ? SLOT[node.level] / radius : 0, kids);
    room.set(node, need);
    return need;
  };
  let used = 0;
  for (let scale = 1, pass = 0; pass < 40; pass++, scale *= 1.05) {
    outer = 0;
    used = demand(root, scale);
    if (used <= Math.PI * 2) break;
  }
  const stretch = (Math.PI * 2) / (used || 1);
  const spread = (node: MapNode, start: number) => {
    const radius = radii.get(node)!;
    node.angle = (start + room.get(node)! / 2) * stretch - Math.PI / 2;
    node.ax = Math.cos(node.angle) * radius;
    node.ay = Math.sin(node.angle) * radius;
    let at = start + (room.get(node)! - node.children.reduce((sum, c) => sum + room.get(c)!, 0)) / 2;
    for (const child of node.children) {
      spread(child, at);
      at += room.get(child)!;
    }
  };
  spread(root, 0);
  return outer;
}

// The root's id is '', and a server refuses an empty id. Up to 0.145.0 it even refuses the
// whole state.json over one, so a pin under the root is saved with this name instead.
const ROOT_PIN_PARENT = 'root';
const pinParent = (parent: MapNode | null) => parent?.id || ROOT_PIN_PARENT;

// A pin is an offset from the PARENT'S home, measured in the node's own frame:
// dx outward, dy sideways. So it follows its branch, and still makes sense after
// new exercises turn the sector a little.
export function pinAt(node: MapNode, x: number, y: number): Pin {
  const cos = Math.cos(node.angle), sin = Math.sin(node.angle);
  const right = x - (node.parent?.hx ?? 0), down = y - (node.parent?.hy ?? 0);
  return { parent: pinParent(node.parent), dx: right * cos + down * sin, dy: down * cos - right * sin };
}

/** Sets every home. A pin made under another parent is ignored, so a corrected item goes to its new branch. */
export function applyPins(tree: MapTree, pins: Record<string, Pin>): void {
  for (const node of tree.nodes) {          // parents come first
    const up = node.parent!;
    const pin = pins[node.id];
    node.pinned = !!pin && pin.parent === pinParent(up);
    if (node.pinned) {
      const cos = Math.cos(node.angle), sin = Math.sin(node.angle);
      node.hx = up.hx + pin.dx * cos - pin.dy * sin;
      node.hy = up.hy + pin.dx * sin + pin.dy * cos;
    } else {
      node.hx = up.hx + node.ax - up.ax;
      node.hy = up.hy + node.ay - up.ay;
    }
  }
}

/** Slider values to force values. At full hold the four graph forces are off, as the panel says. */
export function forcesFor(settings: MapSettings) {
  const loose = 1 - Math.min(1, Math.max(0, settings.hold));
  const link = loose ? settings.link : 1;
  return {
    loose,
    anchor: 0.3 * (1 - loose) ** 2,
    link: Math.min(1, lerp(0.12, 0.5, loose) * link),
    distance: loose ? settings.linkDistance : 1,
    charge: -160 * loose * settings.repel,
    reach: lerp(120, 1200, loose),
    center: 0.05 * loose * settings.center,
  };
}

type Body = { node: MapNode; x: number; y: number; vx: number; vy: number; fx: number | null; fy: number | null };
export type Point = { x: number; y: number };

/** A simulation over its own copies of the nodes: nothing on screen moves until its caller says so. */
export class MapSimulation {
  readonly bodies: Body[];
  private readonly sim: Simulation<Body, SimulationLinkDatum<Body>>;
  private readonly tight: boolean;

  constructor(tree: MapTree, settings: MapSettings, from?: (node: MapNode) => Point) {
    const f = forcesFor(settings);
    this.tight = !f.loose;
    const trunk = tree.nodes.filter((n) => n.kind !== 'principle');
    this.bodies = trunk.map((node) => {
      const at = from?.(node) ?? { x: node.hx, y: node.hy };
      return { node, x: at.x, y: at.y, vx: 0, vy: 0, fx: null, fy: null };
    });
    const bodyOf = new Map(this.bodies.map((b) => [b.node, b]));
    const links = this.bodies.filter((b) => bodyOf.has(b.node.parent!)).map((b) => ({ source: bodyOf.get(b.node.parent!)!, target: b }));
    const homeLength = (l: { source: Body; target: Body }) =>
      Math.hypot(l.source.node.ax - l.target.node.ax, l.source.node.ay - l.target.node.ay);
    this.sim = forceSimulation(this.bodies).stop().alphaDecay(0.05).velocityDecay(0.45)
      .force('link', forceLink<Body, (typeof links)[number]>(links).strength(f.link)
        .distance((l) => lerp(homeLength(l), 45, f.loose) * f.distance))
      .force('collide', forceCollide(7))
      .force('x', forceX<Body>((b) => lerp(b.node.hx, 0, f.loose)).strength(f.anchor + f.center))
      .force('y', forceY<Body>((b) => lerp(b.node.hy, 0, f.loose)).strength(f.anchor + f.center));
    if (f.charge) this.sim.force('charge', forceManyBody<Body>().strength(f.charge).distanceMax(f.reach));
    this.rehome();
  }

  /** Call after `applyPins`: d3-force caches each home. */
  rehome(): void {
    for (const b of this.bodies) {
      b.fx = b.node.pinned ? b.node.hx : null;
      b.fy = b.node.pinned ? b.node.hy : null;
    }
    const x = this.sim.force<ForceX<Body>>('x')!, y = this.sim.force<ForceY<Body>>('y')!;
    x.x(x.x());
    y.y(y.y());
  }

  /** Keeps it warm while a node is being dragged. */
  tickWarm(): void {
    this.sim.alphaTarget(0.3).alpha(Math.max(this.sim.alpha() * 0.9, 0.3)).tick();
  }

  /** Runs towards rest for at most `budget` ms, so one frame never blocks. True once it is at rest. */
  settle(budget = Infinity): boolean {
    // At full hold rest IS home. Letting the links have a say would pull the neighbours of a dropped branch.
    if (this.tight) {
      for (const b of this.bodies) { b.x = b.node.hx; b.y = b.node.hy; }
      return true;
    }
    const until = performance.now() + budget;
    do {
      this.sim.tick();
      if (this.sim.alpha() < this.sim.alphaMin()) return true;
      if (this.bodies.every((b) => Math.abs(b.vx) + Math.abs(b.vy) < 0.05)) return true;
    } while (performance.now() < until);
    return false;
  }
}
