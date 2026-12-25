// Which items of the Map carry a pick mark, and what a Shift click reaches. Plain
// functions: the canvas works the marks out once per change, never per frame.
import type { LearningGraph, VisibleNode } from './learning-graph';
import { picksInside } from './hide-done';

export type PickState = 'all' | 'some';
export const PICK_BOX = 11;   // px on screen, at every zoom

/** One walk up from the picks. Same rule as the list: a parent is 'all' once nothing left to do in it is unpicked. */
export function pickMarks(graph: LearningGraph, picked: ReadonlyMap<string, unknown>, finished: ReadonlySet<string>, leavesOf: (id: string) => string[]): Map<string, PickState> | null {
  if (!picked.size) return null;
  const marks = new Map<string, PickState>();
  for (const [id, held] of picksInside(graph, picked.keys())) {
    if (!held) continue;
    const leaves = leavesOf(id), todo = leaves.filter((leaf) => !finished.has(leaf));
    marks.set(id, (todo.length ? todo : leaves).every((leaf) => picked.has(leaf)) ? 'all' : 'some');
  }
  for (const id of picked.keys()) marks.set(id, 'all');
  return marks;
}

/** The exercises drawn from one to the other under one parent, both included. Null when they are not neighbours. */
export function drawnBetween(shown: ReadonlyMap<string, VisibleNode>, from: string, to: string): string[] | null {
  const a = shown.get(from), b = shown.get(to);
  if (!a || !b || from === to || a.under !== b.under) return null;
  const row = [...shown].filter(([id, v]) => id.startsWith('ex:') && v.under === b.under).map(([id]) => id);
  const [i, j] = [row.indexOf(from), row.indexOf(to)];
  return i < 0 || j < 0 ? null : row.slice(Math.min(i, j), Math.max(i, j) + 1);
}

/** The list's checkbox, small: a tick, or a dash for a part. */
export function drawPickBox(c: CanvasRenderingContext2D, x: number, y: number, state: PickState, look: { bg: string; fg: string }, alpha: number) {
  c.globalAlpha = alpha;
  c.setLineDash([]);
  c.beginPath(); c.roundRect(x, y, PICK_BOX, PICK_BOX, 2.5);
  c.fillStyle = look.fg; c.fill();
  c.strokeStyle = look.bg; c.lineWidth = 1; c.stroke();
  c.lineWidth = 1.8; c.lineJoin = c.lineCap = 'round';
  c.beginPath();
  if (state === 'all') { c.moveTo(x + 2.6, y + 5.8); c.lineTo(x + 4.7, y + 7.9); c.lineTo(x + 8.5, y + 3.4); }
  else { c.moveTo(x + 3, y + 5.5); c.lineTo(x + 8, y + 5.5); }
  c.stroke();
  c.lineCap = 'butt';
  c.globalAlpha = 1;
}
