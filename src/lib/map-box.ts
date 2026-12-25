// What a box dragged on the Map takes. Pure: no page state, no DOM, no drawing.
//
//   an exercise       itself
//   a folded parent   everything in it
//   an open parent    nothing: its drawn children decide
//   "12 more"         those 12
//
// An item is in the box when the centre of its icon is. What the filter hides is never taken,
// and only new exercises are.
import { LEVELS, type FoldedGraph, type GraphKind, type LearningGraph, type VisibleNode } from './learning-graph';
import { moreOf, type MapNode } from './map-layout';
import { exercisesIn } from './select-index';

export type Point = { x: number; y: number };
/** Map coordinates, never negative sizes. */
export type MapRect = Point & { w: number; h: number };
/** The view of the Map: screen = map * k + (x, y). Screen points count from the canvas corner. */
export type MapView = Point & { k: number };
/** An item where it is drawn now. */
export type PlacedItem = Point & { t: Pick<MapNode, 'id'> };

export const toMap = (p: Point, view: MapView): Point => ({ x: (p.x - view.x) / view.k, y: (p.y - view.y) / view.k });
/** Between two corners in Map coordinates, dragged in any direction. */
export const rectOf = (a: Point, b: Point): MapRect => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
/** Between two screen points of one view. When the view moves during the drag, keep `toMap` of the start and use `rectOf`. */
export const boxRect = (from: Point, to: Point, view: MapView): MapRect => rectOf(toMap(from, view), toMap(to, view));

export type BoxInput = {
  graph: LearningGraph;
  shown: ReadonlyMap<string, VisibleNode>;   // the drawn items by id, "more" items too
  shownAs: FoldedGraph['shownAs'];
  shows: (id: string) => boolean;            // whether the filter lets an item through
  finished: { has(id: string): boolean };    // done, skipped or archived, by the picks' own rule
  picked: { has(id: string): boolean };
};
export type BoxTake = {
  ids: string[];                             // to add, or to take out; each once, in the Map's order
  rings: Set<string>;                        // drawn items to ring: those exercises, and what stands for them in the box
  parents: Partial<Record<GraphKind, number>>;  // folded parents in the box that bring some of `ids`
  left: string[];                            // left out: finished and not picked
  already: number;                           // in the picks before; when taking out: not in them
  hidden: number;                            // hidden by the filter, inside what is in the box
  open: number;                              // open parents in the box
  others: number;                            // everything else in the box
};

type Stand = { open: boolean; kind: GraphKind | null; inside: number[]; hidden: number[] };  // kind: of a folded parent
const HIT = 1, HIDDEN = 2, TAKEN = 3;

/**
 * Make one when the drag starts, and again when the graph, the folding, the filter or the
 * picks change. What an item stands for is worked out once, when a box first reaches it.
 */
export function mapBox({ graph, shown, shownAs, shows, finished, picked }: BoxInput) {
  const order = new Map(graph.nodes.map((n, i) => [n.id, i]));
  const stands = new Map<string, Stand>();

  // The children of a branch that are not drawn. Those held back by the limit come first, as
  // children are sorted by level and a level folds as a whole.
  function undrawn(id: string, part: 'held' | 'folded'): string[] {
    const { left } = shown.get(id)!, kids = graph.children(id).filter((kid) => shownAs(kid) !== kid && shows(kid));
    return part === 'held' ? kids.slice(0, left) : kids.slice(left);
  }
  function standOf(id: string): Stand {
    const v = shown.get(id)!, branch = moreOf(id);
    const isOpen = branch === null && v.open;
    const roots = isOpen ? [] : branch !== null ? undrawn(branch, 'held')
      : graph.children(id).some((kid) => shownAs(kid) === kid) ? undrawn(id, 'folded') : [id];
    const stand: Stand = { open: isOpen, kind: branch !== null || isOpen || v.node.kind === 'exercise' ? null : v.node.kind, inside: [], hidden: [] };
    for (const root of roots) {
      for (const { id: ex } of exercisesIn(graph, graph.node(root)!, true)) (shows(ex) ? stand.inside : stand.hidden).push(order.get(ex)!);
    }
    return stand;
  }

  return function take(box: MapRect, placed: Iterable<PlacedItem>, takeOut = false): BoxTake {
    const right = box.x + box.w, bottom = box.y + box.h;
    const marks = new Uint8Array(graph.nodes.length);
    const hits: { id: string; stand: Stand }[] = [];
    const result: BoxTake = { ids: [], rings: new Set(), parents: {}, left: [], already: 0, hidden: 0, open: 0, others: 0 };
    if (!box.w || !box.h) return result;
    for (const { t: { id }, x, y } of placed) {
      if (!(x >= box.x && x <= right && y >= box.y && y <= bottom) || !shown.has(id)) continue;   // not shown: fading out
      let stand = stands.get(id);
      if (!stand) stands.set(id, stand = standOf(id));
      if (stand.open) { result.open++; continue; }
      result.others++;
      hits.push({ id, stand });
      for (const i of stand.inside) marks[i] = HIT;
      for (const i of stand.hidden) marks[i] ||= HIDDEN;
    }

    marks.forEach((mark, i) => {
      if (!mark) return;
      if (mark === HIDDEN) { result.hidden++; return; }
      const { id } = graph.nodes[i], has = picked.has(id);
      if (has !== takeOut) result.already++;
      else if (!takeOut && finished.has(id)) result.left.push(id);
      else {
        marks[i] = TAKEN;
        result.ids.push(id);
        if (shown.has(id)) result.rings.add(id);
      }
    });
    for (const { id, stand } of hits) {
      if (!stand.inside.some((i) => marks[i] === TAKEN)) continue;
      result.rings.add(id);
      if (stand.kind) result.parents[stand.kind] = (result.parents[stand.kind] ?? 0) + 1;
    }
    return result;
  };
}

const some = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

/** The chip by the pointer: "3 topics, 21 exercises". Empty when nothing would change. */
export function boxText({ ids, parents }: BoxTake): string {
  if (!ids.length) return '';
  const kinds = [...LEVELS, 'unplaced', 'principle'] as const;
  const folded = kinds.flatMap((kind) => (!parents[kind] ? [] : kind === 'unplaced' ? ['Unplaced'] : [some(parents[kind], kind)]));
  return [...folded, some(ids.length, 'exercise')].join(', ');
}
/** Why the box changes nothing; empty when it does, or when nothing is in it. `key`: the name of the picking key, Cmd or Ctrl. */
export function boxReason(take: BoxTake, key: string, takeOut = false): string {
  const { ids, left, already, hidden, open, others } = take;
  if (ids.length || !(open + others)) return '';
  if (!others) return `Only open parents here. ${key} click one to ${takeOut ? 'take out' : 'pick'} all of it.`;
  if (takeOut) return already ? 'None of these are picked.' : 'No exercises here.';
  const out = left.length ? `${left.length} done, skipped or archived` : '';
  if (already) return out ? `Nothing new here: ${already} picked before, ${out}.` : `Already picked: ${some(already, 'exercise')}.`;
  if (out) return `Nothing left to do here: ${out}.`;
  return hidden ? `Filter on: ${some(hidden, 'exercise')} here ${hidden === 1 ? 'is' : 'are'} hidden.` : 'No exercises here.';
}
