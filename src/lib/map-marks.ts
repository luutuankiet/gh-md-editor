// The one drawing of an item's icon: the Map, its legend and any list use it, so they cannot drift apart.
// Inside: a gauge of what is done. Outside: a flat band for recent practice.
import type { GraphNode, RollUp } from './learning-graph';

// Shares are 0 to 1. charted includes proven; what lies between them is done without a grader pass.
export type Mark = { proven: number; charted: number; doing: boolean; skipped: boolean; leaf: boolean };
export type MarkLook = { dark: boolean; bg: string; fg: string };

export const HEAT_INK = {
  dark: ['#75497f', '#ad5bb9', '#d47bdd', '#fbb4ff'],
  light: ['#dba8e3', '#bd68ca', '#93309f', '#56085f'],
};
export const HEAT_WORDS = ['None', 'A little', 'Some', 'A lot', 'Most'];

// One colour for each subject, taken in the order of the subjects and used again after the last.
export const HUES = {
  dark: ['#8ab4ff', '#7fd6a4', '#d3a6f5', '#f0b98a', '#7fd3dc', '#e7a0b8'],
  light: ['#2f62c9', '#1c8050', '#8440b8', '#a4581a', '#137685', '#b03565'],
};

const EDGE = 0.8, GAP = 1;   // half the outline; the ring of background between outline and band
const FLAT: Record<string, number> = { area: 0.95, skill: 0.78 };   // centre to flat side, for r = 1

export const doneOf = (s: Readonly<RollUp>) => s.passed + s.selfDone + s.doneUnknown;
/** "6/9", or nothing for a branch with nothing to chart. */
export const countOf = (s: Readonly<RollUp>) => (s.total ? `${doneOf(s)}/${s.total}` : '');

/** What the icon of an item shows. `sum` is its `rollUp`. */
export function markOf(node: GraphNode, sum: Readonly<RollUp>): Mark {
  const total = sum.total || 1, marked = node.kind === 'skill' && node.progress === 'claimed';
  return {
    proven: sum.passed / total, charted: marked ? 1 : doneOf(sum) / total,
    doing: sum.inProgress > 0 || (node.progress === 'learning' && doneOf(sum) < total),   // a finished branch can still be 'learning'
    skipped: node.progress === 'skip', leaf: !!sum.leaf,
  };
}

const bandWidth = (r: number, step: number) => step * Math.min(1.5, Math.max(0.7, 0.22 * r));
/** How far the icon and its band reach from the centre. Rings and names start outside it. */
export const markReach = (r: number, step: number) => (step ? r + EDGE + GAP + bandWidth(r, step) : r);

// Corners for r = 1 around 0, worked out once: this runs for every icon in every frame.
const ring = (n: number, reach: (i: number) => number) => Array.from({ length: n }, (_, i): [number, number] => {
  const a = (i * 2 * Math.PI) / n - Math.PI / 2;
  return [Math.cos(a) * reach(i), Math.sin(a) * reach(i)];
});
const TRIANGLE = ring(3, () => 1.2);
const CORNERS: Record<string, [number, number][]> = {
  principle: ring(10, (i) => (i % 2 ? 0.5 : 1.15)), area: ring(6, () => 1.1), skill: ring(4, () => 1.1), exercise: TRIANGLE,
};
const cornersOf = (kind: string) => CORNERS[kind] ?? TRIANGLE;
const isBox = (kind: string) => kind === 'domain' || kind === 'unplaced';
const isDisc = (kind: string) => kind === 'topic' || kind === 'root' || kind === 'more';

/** Adds the outline of a kind to the path. */
export function traceShape(c: CanvasRenderingContext2D, kind: string, x: number, y: number, r: number) {
  c.beginPath();
  if (isBox(kind)) c.roundRect(x - r, y - r, r * 2, r * 2, r * 0.35);
  else if (isDisc(kind)) c.arc(x, y, r, 0, 7);
  else { for (const p of cornersOf(kind)) c.lineTo(x + p[0] * r, y + p[1] * r); c.closePath(); }
}

// The part of the shape below `top`, as one plain path: a clip per icon would be slow.
function traceBelow(c: CanvasRenderingContext2D, kind: string, x: number, y: number, r: number, top: number) {
  c.beginPath();
  if (isDisc(kind)) { const a = Math.asin(Math.max(-1, Math.min(1, (top - y) / r))); c.arc(x, y, r, a, Math.PI - a); return; }
  if (isBox(kind)) { const q = Math.min(r * 0.35, y + r - top); c.roundRect(x - r, top, r * 2, y + r - top, [0, 0, q, q]); return; }
  const p = cornersOf(kind).map(([px, py]): [number, number] => [x + px * r, y + py * r]);
  p.forEach((a, i) => {
    const b = p[(i + 1) % p.length];
    if (a[1] >= top) c.lineTo(a[0], a[1]);
    if ((a[1] >= top) !== (b[1] >= top)) c.lineTo(a[0] + ((b[0] - a[0]) * (top - a[1])) / (b[1] - a[1]), top);
  });
  c.closePath();
}

export type MarkDrawing = {
  kind: string; x: number; y: number; r: number; mark: Mark; ink: string; look: MarkLook;
  step?: number; guess?: boolean; alpha?: number; bandAlpha?: number;   // step: heat, 0 to 4
};
/** Draws band, gauge, outline, centre dot or slash, and the in-progress dot. */
export function drawMark(c: CanvasRenderingContext2D, d: MarkDrawing) {
  const { kind, x, y, r, mark, ink, look, step = 0, alpha = 1 } = d;
  let traced = !step;   // the path in hand is the plain outline
  if (step) {
    const grow = (px: number) => r + px / (FLAT[kind] ?? 1);
    c.globalAlpha = 1; c.fillStyle = look.bg;
    traceShape(c, kind, x, y, grow(EDGE + GAP + bandWidth(r, step))); c.fill();
    c.globalAlpha = d.bandAlpha ?? alpha; c.fillStyle = HEAT_INK[look.dark ? 'dark' : 'light'][step - 1]; c.fill();
    traceShape(c, kind, x, y, grow(EDGE + GAP));
  } else traceShape(c, kind, x, y, r);
  c.globalAlpha = 1; c.fillStyle = look.bg; c.fill();

  c.fillStyle = c.strokeStyle = ink;
  const disc = mark.leaf && mark.charted > mark.proven && !mark.skipped;
  if (!mark.skipped) {
    const high = kind === 'exercise' ? r * 1.8 : isBox(kind) || isDisc(kind) ? r * 2 : r * 2.2;
    const bottom = y + (kind === 'exercise' ? r * 0.6 : high / 2), least = kind === 'skill' ? 3 : 2;
    const part = (share: number, strength: number) => {
      if (share <= 0) return;
      const top = bottom - Math.min(high - least, Math.max(least, share * high));
      if (share < 1) { traceBelow(c, kind, x, y, r, top); traced = false; } else if (!traced) { traceShape(c, kind, x, y, r); traced = true; }
      c.globalAlpha = alpha * strength; c.fill();
      if (strength < 1 && share < 1 && r >= 7) {   // pale on the background is hard to see without an edge
        const half = isBox(kind) ? r : isDisc(kind) ? Math.sqrt(Math.max(0, r * r - (top - y) ** 2)) : 0;
        if (half) { c.globalAlpha = alpha; c.fillRect(x - half, top, half * 2, 1); }
      }
    };
    if (mark.charted > mark.proven) part(mark.charted, disc ? 0.22 : look.dark ? 0.42 : 0.36);
    part(mark.proven, 1);
  }
  c.globalAlpha = alpha; c.lineWidth = 1.6;
  c.setLineDash(d.guess ? [3, 2.5] : []);
  if (!traced) traceShape(c, kind, x, y, r);
  c.stroke();
  c.setLineDash([]);
  if (disc) { c.beginPath(); c.arc(x, y, Math.max(1.3, r * 0.42), 0, 7); c.fill(); }
  if (mark.skipped) { c.lineWidth = 1.5; c.beginPath(); c.moveTo(x - r * 1.25, y + r * 1.25); c.lineTo(x + r * 1.25, y - r * 1.25); c.stroke(); }
  if (mark.doing) {
    const off = Math.max(r * 0.8, r * 0.71 + 1.7), q = Math.max(1.9, r * 0.32);
    c.globalAlpha = 1; c.fillStyle = look.bg; c.beginPath(); c.arc(x + off, y - off, q + (r < 5 ? 0.7 : 1.3), 0, 7); c.fill();
    c.globalAlpha = alpha; c.fillStyle = look.fg; c.beginPath(); c.arc(x + off, y - off, q, 0, 7); c.fill();
  }
  c.globalAlpha = 1;
}

// Lemon: the one hue no branch, heat band, path (orange) or route (blue) uses.
export const FLAG_INK = { dark: '#e9ec4e', light: '#6f7200' };
export const FLAG = { w: 9, h: 12 };
/** The pennant of the focus session, in a box of FLAG size at x, y. Solid: left to do. Hollow and grey: cleared. */
export function drawFlag(c: CanvasRenderingContext2D, x: number, y: number, cleared: boolean, look: MarkLook & { dim: string }, alpha = 1) {
  const pole = x + 1, tip = x + FLAG.w - 0.5, top = y + 1, low = y + 7.5;
  const trace = () => { c.beginPath(); c.moveTo(pole, y + FLAG.h - 0.5); c.lineTo(pole, top); c.lineTo(tip, (top + low) / 2); c.lineTo(pole, low); };
  c.setLineDash([]); c.lineJoin = 'round';
  c.globalAlpha = alpha; c.strokeStyle = look.bg; c.lineWidth = 4; trace(); c.stroke();   // lifts it off lines and icons
  c.fillStyle = cleared ? look.bg : FLAG_INK[look.dark ? 'dark' : 'light']; c.fill();
  c.strokeStyle = cleared ? look.dim : FLAG_INK[look.dark ? 'dark' : 'light']; c.lineWidth = 1.3; trace(); c.stroke();
  c.globalAlpha = 1;
}
