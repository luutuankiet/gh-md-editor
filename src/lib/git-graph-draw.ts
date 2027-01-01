// From a finished graph layout to SVG path data, and from one commit to its
// direct relatives. No DOM and no Svelte, so it can be checked from node.

import { CURRENT_LINE, MAIN_LINE, type GraphLayout, type GraphSegment } from './git-graph';

export const ROW_H = 24;
export const LANE_W = 14;
export const PAD_X = 11;

export const laneX = (column: number) => PAD_X + column * LANE_W;
export const rowY = (row: number) => row * ROW_H + ROW_H / 2;

// `main` and the current branch are also told apart by thickness.
export const lineWidth = (line: string) => (line === MAIN_LINE ? 3.5 : line === CURRENT_LINE ? 2.5 : 1.5);

/** SVG path data built stroke by stroke; straight strokes that continue become one. */
class Pen {
  private done = '';
  private x = -1;
  private y = -1;
  private down = false;

  /** A stroke that ends on `row`, coming from the row above it. */
  stroke(from: number, to: number, row: number) {
    const x1 = laneX(from);
    const y1 = rowY(row - 1);
    if (this.x !== x1 || this.y !== y1) {
      this.flush();
      this.done += `M${x1},${y1}`;
    }
    const x2 = laneX(to);
    const y2 = rowY(row);
    if (from === to) this.down = true;
    else {
      this.flush(y1);
      const bend = ROW_H * 0.55;
      this.done += `C${x1},${y1 + bend} ${x2},${y2 - bend} ${x2},${y2}`;
    }
    this.x = x2;
    this.y = y2;
  }

  private flush(y = this.y) {
    if (this.down) this.done += `V${y}`;
    this.down = false;
  }

  path() {
    this.flush();
    return this.done;
  }
}

export type LinePath = { line: string; d: string };

/** One path per line; `main` and the current branch last, so they lie on top. */
export function linePaths(layout: GraphLayout): LinePath[] {
  const pens = new Map<string, Pen>();
  const draw = (segments: readonly GraphSegment[], row: number) => {
    for (const s of segments) {
      let pen = pens.get(s.line);
      if (!pen) pens.set(s.line, (pen = new Pen()));
      pen.stroke(s.from, s.to, row);
    }
  };
  layout.rows.forEach((r, i) => draw(r.segments, i));
  draw(layout.tail, layout.rows.length);
  return [...pens]
    .map(([line, pen]) => ({ line, d: pen.path() }))
    .sort((a, b) => lineWidth(a.line) - lineWidth(b.line));
}

/**
 * All dots of one color as a single path of zero-length strokes: with round
 * caps each one is a disc. One element per color instead of one per commit.
 */
export function dotPaths(columns: readonly number[], colors: readonly number[]): { color: number; d: string }[] {
  const by = new Map<number, string>();
  columns.forEach((column, i) => by.set(colors[i], `${by.get(colors[i]) ?? ''}M${laneX(column)},${rowY(i)}h0`));
  return [...by].map(([color, d]) => ({ color, d }));
}

/** The drawn way from a commit to one parent. `to` is -1 when it runs off the loaded rows. */
export type Edge = { line: string; to: number; d: string };

/** Every stroke that leaves the commit on `row`, followed to the commit it ends at. */
export function edgesDown(layout: GraphLayout, row: number): Edge[] {
  const { rows, tail } = layout;
  const strokes = (i: number) => (i < rows.length ? rows[i].segments : i === rows.length ? tail : []);
  return strokes(row + 1)
    .filter((s) => s.from === rows[row].column)
    .map((first) => {
      const pen = new Pen();
      let at: GraphSegment | undefined = first;
      let i = row + 1;
      for (; at; i++) {
        pen.stroke(at.from, at.to, i);
        const column: number = at.to;
        if (i >= rows.length) return { line: first.line, to: -1, d: pen.path() };
        if (rows[i].column === column) break;
        at = strokes(i + 1).find((s) => s.from === column);
      }
      return { line: first.line, to: i, d: pen.path() };
    });
}

export type Relative = { sha: string; kind: 'parent' | 'child'; tag: string; role: string; row: number };

/** Direct parents, in git's order, then the children that are in the list. */
export function relativesOf(
  commits: readonly { sha: string; parents: readonly string[] }[],
  rowBySha: ReadonlyMap<string, number>,
  row: number,
): Relative[] {
  const { sha, parents } = commits[row];
  const merge = parents.length > 1;
  const found: Relative[] = parents.map((p, n) => ({
    sha: p,
    kind: 'parent',
    tag: merge ? `parent ${n + 1}` : 'parent',
    role: merge ? (n ? ' (merged in)' : ' (merged into)') : '',
    row: rowBySha.get(p) ?? -1,
  }));
  commits.forEach((c, i) => {
    if (c.parents.includes(sha)) found.push({ sha: c.sha, kind: 'child', tag: 'child', role: '', row: i });
  });
  return found;
}
