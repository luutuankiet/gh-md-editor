// Overview ruler: a VS Code-style 14px track on the right edge of an editor.
// It replaces the native vertical scrollbar with a translucent slider and
// paints lanes of ticks for git changes, search matches, the cursor and
// selections, and diagnostics, scaled to the whole document.
//
// Two ways in:
//   - `overviewRuler(extra)` is a CodeMirror extension for a view that scrolls
//     itself (the code editor, the unified diff, a merge pane).
//   - `mountRuler(host, scroller, marks)` is plain DOM, for a scroller that is
//     not one editor's: the side-by-side diff scrolls `.cm-mergeView`, which
//     holds two editors. The caller collects both panes' marks with `viewMarks`.
//
// The native scrollbar has to go for the track to be exactly 14px wide:
// Firefox only offers `scrollbar-width: auto | thin`, and Chrome 121+ ignores
// `::-webkit-scrollbar` on any element that also sets `scrollbar-width`.

import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';
import { Facet, type EditorState, type Extension } from '@codemirror/state';
import { getChunks } from '@codemirror/merge';
import { getSearchQuery, searchPanelOpen } from '@codemirror/search';
import { forEachDiagnostic } from '@codemirror/lint';

export type RulerLane = 'left' | 'center' | 'right' | 'full' | 'leftHalf' | 'rightHalf';

// A mark in document positions, as a source reports it.
export interface RulerMark {
  from: number;
  to?: number;
  lane: RulerLane;
  color: string;
  hollow?: boolean;
}

// A mark already placed: fractions of the scroller's full scroll height.
export interface PlacedMark {
  top: number;
  bottom?: number;
  lane: RulerLane;
  color: string;
  hollow?: boolean;
}

export type RulerSource = (state: EditorState) => RulerMark[];

// VS Code dark defaults (editorOverviewRuler.* and scrollbarSlider.*).
export const RULER_COLORS = {
  added: 'rgba(129,184,139,0.6)',
  modified: 'rgba(27,129,168,0.6)',
  deleted: '#ca4b51',
  match: 'rgba(209,134,22,0.8)',
  matchCurrent: '#e58520',
  word: 'rgba(160,160,255,0.75)',
  cursor: 'rgba(160,160,160,0.9)',
  error: 'rgba(255,18,18,0.7)',
  warning: '#cca700',
  info: '#3794ff',
  conflict: 'rgba(229,133,32,0.85)',
};

export const RULER_WIDTH = 14;
const MAX_PER_SOURCE = 5000;

export const overviewRulerSource = Facet.define<RulerSource>();

// ---------------------------------------------------------------------------
// Built-in sources.

// Git changes, from the unified merge view when one is configured. An added
// chunk has no original range, a deleted one no current range.
export function chunkMarks(
  chunks: readonly { fromA: number; toA: number; fromB: number; toB: number }[],
  side: 'a' | 'b',
  lane: RulerLane,
): RulerMark[] {
  const out: RulerMark[] = [];
  for (const ch of chunks) {
    const added = ch.fromA === ch.toA;
    const deleted = ch.fromB === ch.toB;
    const color = added ? RULER_COLORS.added : deleted ? RULER_COLORS.deleted : RULER_COLORS.modified;
    const from = side === 'b' ? ch.fromB : ch.fromA;
    const to = side === 'b' ? ch.toB : ch.toA;
    out.push({ from, to: Math.max(from, to - 1), lane, color });
  }
  return out;
}

const gitSource: RulerSource = (state) => {
  const info = getChunks(state);
  return info ? chunkMarks(info.chunks, info.side === 'a' ? 'a' : 'b', 'left') : [];
};

// Gated on the find panel, not just the query: CodeMirror drops its inline
// match marks when the panel closes but keeps the query, so ticks keyed off
// the query alone would outlive the box that made them.
const searchSource: RulerSource = (state) => {
  if (!searchPanelOpen(state)) return [];
  const q = getSearchQuery(state);
  if (!q.search || !q.valid) return [];
  const out: RulerMark[] = [];
  const head = state.selection.main.head;
  let current: RulerMark | null = null;
  const cur = q.getCursor(state.doc);
  for (let n = 0, r = cur.next(); !r.done && n < MAX_PER_SOURCE; n++, r = cur.next()) {
    const m: RulerMark = { from: r.value.from, lane: 'center', color: RULER_COLORS.match };
    if (!current && r.value.to >= head) current = m;
    out.push(m);
  }
  if (current) out.push({ ...current, color: RULER_COLORS.matchCurrent });
  return out;
};

const selectionSource: RulerSource = (state) =>
  state.selection.ranges.map((r) => ({ from: r.from, to: r.empty ? undefined : r.to, lane: 'full', color: RULER_COLORS.cursor }));

const diagnosticSource: RulerSource = (state) => {
  const out: RulerMark[] = [];
  try {
    forEachDiagnostic(state, (d, from) => {
      if (out.length >= MAX_PER_SOURCE) return;
      const color = d.severity === 'error' ? RULER_COLORS.error : d.severity === 'warning' ? RULER_COLORS.warning : RULER_COLORS.info;
      out.push({ from, lane: 'right', color });
    });
  } catch { /* no lint state in this editor */ }
  return out;
};

// ---------------------------------------------------------------------------
// Placement: document positions to fractions of a scroller's scroll height.
// `lineBlockAt` follows rendered height, so folded or collapsed regions take
// the space they actually occupy, not their line count.

export function viewMarks(view: EditorView, scroller: HTMLElement, marks: RulerMark[]): PlacedMark[] {
  const sh = scroller.scrollHeight;
  if (!sh) return [];
  const offset = view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop;
  const len = view.state.doc.length;
  const out: PlacedMark[] = [];
  for (const m of marks) {
    const from = Math.min(Math.max(0, m.from), len);
    const top = (offset + view.lineBlockAt(from).top) / sh;
    let bottom: number | undefined;
    if (m.to != null && m.to > m.from) {
      const b = view.lineBlockAt(Math.min(m.to, len));
      bottom = (offset + b.bottom) / sh;
    }
    out.push({ top, bottom, lane: m.lane, color: m.color, hollow: m.hollow });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The track itself.

function laneX(lane: RulerLane, w: number): [number, number] {
  const third = Math.floor(w / 3);
  switch (lane) {
    case 'left': return [1, third];
    case 'center': return [third + 1, third];
    case 'right': return [2 * third + 1, w - 2 * third - 2];
    case 'leftHalf': return [1, Math.floor(w / 2) - 1];
    case 'rightHalf': return [Math.ceil(w / 2), Math.floor(w / 2) - 1];
    default: return [0, w];
  }
}

export interface RulerHandle {
  refresh(): void;
  destroy(): void;
}

// `host` must be positioned and contain `scroller`; the track is laid over
// the host's right edge, and the scroller gives up that strip.
export function mountRuler(host: HTMLElement, scroller: HTMLElement, marks: () => PlacedMark[]): RulerHandle {
  host.classList.add('gmd-ruler-host');
  scroller.classList.add('gmd-ruler-scroller');
  const track = document.createElement('div');
  track.className = 'gmd-ruler';
  const canvas = document.createElement('canvas');
  const slider = document.createElement('div');
  slider.className = 'gmd-ruler-slider';
  track.append(canvas, slider);
  host.appendChild(track);

  let frame = 0;
  let paintMarks = true;

  function placeSlider() {
    const th = track.clientHeight;
    const sh = scroller.scrollHeight;
    const ch = scroller.clientHeight;
    if (!th || sh <= ch + 1) { slider.style.display = 'none'; return; }
    slider.style.display = '';
    // Same mapping as the ticks: a fraction of the full scroll height times
    // the track height, so the slider covers exactly the ticks in view.
    const h = Math.max(4, (ch / sh) * th);
    const top = Math.min(th - h, (scroller.scrollTop / sh) * th);
    slider.style.height = `${h}px`;
    slider.style.transform = `translateY(${top}px)`;
  }

  function paint() {
    const dpr = window.devicePixelRatio || 1;
    const w = track.clientWidth;
    const h = track.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    let list: PlacedMark[] = [];
    try { list = marks(); } catch { /* ticks are non-critical */ }
    for (const m of list) {
      const [x, lw] = laneX(m.lane, w);
      const y = Math.max(0, Math.min(h - 2, m.top * h));
      const mh = m.bottom != null ? Math.max(2, (m.bottom - m.top) * h) : 2;
      if (m.hollow) {
        g.strokeStyle = m.color;
        g.lineWidth = 1;
        g.strokeRect(x + 0.5, y + 0.5, lw - 1, Math.max(2, mh) - 1);
      } else {
        g.fillStyle = m.color;
        g.fillRect(x, y, lw, mh);
      }
    }
  }

  function schedule(withMarks = true) {
    paintMarks ||= withMarks;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      placeSlider();
      if (paintMarks) paint();
      paintMarks = false;
    });
  }

  const onScroll = () => schedule(false);
  scroller.addEventListener('scroll', onScroll, { passive: true });
  const ro = new ResizeObserver(() => schedule(true));
  ro.observe(host);
  ro.observe(scroller);

  // Drag the slider; click the track to centre the viewport on that point.
  let drag: { y: number; top: number } | null = null;
  slider.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    drag = { y: e.clientY, top: scroller.scrollTop };
    slider.setPointerCapture(e.pointerId);
    slider.classList.add('active');
  });
  slider.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const th = track.clientHeight;
    if (!th) return;
    scroller.scrollTop = drag.top + ((e.clientY - drag.y) * scroller.scrollHeight) / th;
  });
  const endDrag = (e: PointerEvent) => {
    if (!drag) return;
    drag = null;
    slider.classList.remove('active');
    try { slider.releasePointerCapture(e.pointerId); } catch { /* already released */ }
  };
  slider.addEventListener('pointerup', endDrag);
  slider.addEventListener('pointercancel', endDrag);
  track.addEventListener('pointerdown', (e) => {
    if (e.target === slider) return;
    e.preventDefault();
    const r = track.getBoundingClientRect();
    const frac = (e.clientY - r.top) / Math.max(1, r.height);
    scroller.scrollTop = frac * scroller.scrollHeight - scroller.clientHeight / 2;
  });

  schedule(true);
  return {
    refresh: () => schedule(true),
    destroy() {
      if (frame) cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', onScroll);
      ro.disconnect();
      track.remove();
      host.classList.remove('gmd-ruler-host');
      scroller.classList.remove('gmd-ruler-scroller');
    },
  };
}

// ---------------------------------------------------------------------------
// The extension form, for a view that is its own scroller.

export function overviewRuler(extra: RulerSource[] = []): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      handle: RulerHandle;
      constructor(readonly view: EditorView) {
        this.handle = mountRuler(view.dom, view.scrollDOM, () => {
          const marks: RulerMark[] = [];
          for (const src of view.state.facet(overviewRulerSource)) {
            try { marks.push(...src(view.state)); } catch { /* one bad source never blanks the rest */ }
          }
          return viewMarks(view, view.scrollDOM, marks);
        });
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.selectionSet || u.viewportChanged || u.geometryChanged || u.transactions.some((t) => t.effects.length)) {
          this.handle.refresh();
        }
      }
      destroy() { this.handle.destroy(); }
    },
  );
  return [
    plugin,
    overviewRulerSource.of(gitSource),
    overviewRulerSource.of(searchSource),
    overviewRulerSource.of(selectionSource),
    overviewRulerSource.of(diagnosticSource),
    ...extra.map((s) => overviewRulerSource.of(s)),
  ];
}
