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
//     holds two editors. It mounts one ruler per pane, each anchored to its
//     pane's right edge and carrying only that pane's search and cursor, plus
//     a wider diff overview column at the far right: red removed ranges in
//     its left lane, green inserted ranges in its right, as VS Code does.
//
// The native vertical scrollbar has to go for the track to be exactly 14px
// wide. Chrome hides it alone with `::-webkit-scrollbar:vertical`; Firefox
// can only hide both bars together, so there the thin native bars stay and
// the opaque track covers the vertical one (see server/web/scrollbars.css).

import { BlockType, ViewPlugin, type BlockInfo, type EditorView, type ViewUpdate } from '@codemirror/view';
import { CharCategory, Facet, type EditorState, type Extension, type Text } from '@codemirror/state';
import { getChunks } from '@codemirror/merge';
import { SearchCursor, getSearchQuery, searchPanelOpen, type SearchQuery } from '@codemirror/search';
import { forEachDiagnostic } from '@codemirror/lint';

export type RulerLane = 'left' | 'center' | 'right' | 'full' | 'leftHalf' | 'rightHalf';

// A mark in document positions, as a source reports it.
export interface RulerMark {
  from: number;
  to?: number;
  lane: RulerLane;
  color: string;
  hollow?: boolean;
  // A cursor: drawn 2px high instead of the 6px minimum of other ticks.
  thin?: boolean;
}

// A mark already placed: fractions of the scroller's full scroll height.
export interface PlacedMark {
  top: number;
  bottom?: number;
  lane: RulerLane;
  color: string;
  hollow?: boolean;
  // A cursor: drawn 2px high instead of the 6px minimum of other ticks.
  thin?: boolean;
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
  // The diff editor's own overview (diffEditorOverview.removed/insertedForeground):
  // removed ranges red, inserted green, never blue. Same hues as the diff tab's
  // line backgrounds, strong enough to read on the dark track.
  diffRemoved: 'rgba(248,81,73,0.85)',
  diffInserted: 'rgba(46,160,67,0.9)',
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

// A diff editor's column, as VS Code paints it: the original side's changed
// ranges in red, the modified side's in green, and nothing for a side whose
// range is empty (a pure insertion leaves the original column blank).
export function diffSideMarks(
  chunks: readonly { fromA: number; toA: number; fromB: number; toB: number }[],
  side: 'a' | 'b',
  lane: RulerLane,
): RulerMark[] {
  const out: RulerMark[] = [];
  const color = side === 'a' ? RULER_COLORS.diffRemoved : RULER_COLORS.diffInserted;
  for (const ch of chunks) {
    const from = side === 'b' ? ch.fromB : ch.fromA;
    const to = side === 'b' ? ch.toB : ch.toA;
    if (to > from) out.push({ from, to: Math.max(from, to - 1), lane, color });
  }
  return out;
}

// The unified diff's chunks, placed: red in the left third where the deleted
// block widget sits (above the chunk's first current line), green in the
// center third over the inserted lines; the right third is left to search. The widget is part of that line's block in the
// height map, so its height comes from the block's WidgetBefore children. A
// chunk the package shows inline (struck-through text inside the line) marks
// red over the same lines as the green.
export function unifiedDiffPlaced(
  view: EditorView,
  scroller: HTMLElement,
  chunks: readonly { fromA: number; toA: number; fromB: number; toB: number }[],
): PlacedMark[] {
  const sh = scroller.scrollHeight;
  if (!sh) return [];
  const offset = view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop;
  const len = view.state.doc.length;
  const out: PlacedMark[] = [];
  const parts = (b: BlockInfo): readonly BlockInfo[] => (Array.isArray(b.type) ? (b.type as readonly BlockInfo[]) : [b]);
  for (const ch of chunks) {
    const head = view.lineBlockAt(Math.min(ch.fromB, len));
    const kids = parts(head);
    const widgets = kids.filter((k) => k.type === BlockType.WidgetBefore);
    const text = kids.find((k) => k.type === BlockType.Text) ?? head;
    let green: [number, number] | null = null;
    if (ch.toB > ch.fromB) {
      const tail = view.lineBlockAt(Math.min(ch.toB - 1, len));
      const tailText = parts(tail).filter((k) => k.type === BlockType.Text).pop() ?? tail;
      green = [text.top, Math.max(text.bottom, tailText.bottom)];
      out.push({ top: (offset + green[0]) / sh, bottom: (offset + green[1]) / sh, lane: 'center', color: RULER_COLORS.diffInserted });
    }
    if (ch.toA > ch.fromA) {
      // A chunk shown inline still gets a widget, holding only the
      // accept/revert buttons and shorter than a line; that is no deleted block.
      const shown = widgets.length && widgets[widgets.length - 1].bottom - widgets[0].top >= view.defaultLineHeight * 0.75;
      const red: [number, number] = shown
        ? [widgets[0].top, widgets[widgets.length - 1].bottom]
        : green ?? (widgets.length ? [widgets[0].top, widgets[widgets.length - 1].bottom] : [head.top, head.top]);
      out.push({ top: (offset + red[0]) / sh, bottom: (offset + red[1]) / sh, lane: 'left', color: RULER_COLORS.diffRemoved });
    }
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
// The scan of a whole document for one query, kept until either changes. A
// 50k-line file takes hundreds of milliseconds to scan, and a cursor move or a
// re-measure must not pay that again: only the current-match tick moves.
export function cachedSearchMatches(state: EditorState): { from: number; to: number }[] {
  const q = getSearchQuery(state);
  if (!q.search || !q.valid) return [];
  const hit = searchCache.get(state.doc);
  if (hit && hit.query.eq(q)) return hit.matches;
  const matches: { from: number; to: number }[] = [];
  const cur = q.getCursor(state.doc);
  for (let r = cur.next(); !r.done && matches.length < MAX_PER_SOURCE; r = cur.next()) {
    matches.push({ from: r.value.from, to: r.value.to });
  }
  searchCache.set(state.doc, { query: q, matches });
  return matches;
}
const searchCache = new WeakMap<Text, { query: SearchQuery; matches: { from: number; to: number }[] }>();

const searchSource: RulerSource = (state) => {
  if (!searchPanelOpen(state)) return [];
  const matches = cachedSearchMatches(state);
  const head = state.selection.main.head;
  const out: RulerMark[] = [];
  let current: RulerMark | null = null;
  for (const r of matches) {
    const m: RulerMark = { from: r.from, lane: 'center', color: RULER_COLORS.match };
    if (!current && r.to >= head) current = m;
    out.push(m);
  }
  if (current) out.push({ ...current, color: RULER_COLORS.matchCurrent });
  return out;
};

// Ticks for the occurrence highlight: the word around an empty cursor (whole
// words only) or the selected text, matching what highlightSelectionMatches
// marks inline. That highlight only marks the visible lines, so this scans the
// whole document, cached per document and query.
export const occurrenceSource: RulerSource = (state) => {
  if (state.selection.ranges.length > 1) return [];
  const r = state.selection.main;
  let query: string, whole = false;
  if (r.empty) {
    const w = state.wordAt(r.head);
    if (!w) return [];
    query = state.sliceDoc(w.from, w.to);
    whole = true;
  } else {
    if (r.to - r.from > 200) return [];
    query = state.sliceDoc(r.from, r.to);
    if (!query.trim()) return [];
  }
  const key = (whole ? 'w:' : 's:') + query;
  let hit = occurrenceCache.get(state.doc);
  if (!hit || hit.key !== key) {
    const isWord = state.charCategorizer(r.head);
    const text = state.doc;
    const froms: number[] = [];
    const cur = new SearchCursor(text, query);
    for (let m = cur.next(); !m.done && froms.length < MAX_PER_SOURCE; m = cur.next()) {
      const { from, to } = m.value;
      if (whole && ((from > 0 && isWord(text.sliceString(from - 1, from)) === CharCategory.Word)
        || (to < text.length && isWord(text.sliceString(to, to + 1)) === CharCategory.Word))) continue;
      froms.push(from);
    }
    hit = { key, froms };
    occurrenceCache.set(state.doc, hit);
  }
  if (hit.froms.length < 2) return [];
  return hit.froms.map((from) => ({ from, lane: 'center' as const, color: RULER_COLORS.word }));
};
const occurrenceCache = new WeakMap<Text, { key: string; froms: number[] }>();

const selectionSource: RulerSource = (state) =>
  state.selection.ranges.map((r) => ({ from: r.from, to: r.empty ? undefined : r.to, lane: 'full', color: RULER_COLORS.cursor, thin: r.empty }));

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
  // Every mark spans its lines' band, like VS Code; `paint` gives a band
  // thinner than the minimum tick height a centred tick instead.
  for (const m of marks) {
    const from = Math.min(Math.max(0, m.from), len);
    const a = view.lineBlockAt(from);
    const b = m.to != null && m.to > m.from ? view.lineBlockAt(Math.min(m.to, len)) : a;
    out.push({ top: (offset + a.top) / sh, bottom: (offset + b.bottom) / sh, lane: m.lane, color: m.color, hollow: m.hollow, thin: m.thin });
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

// VS Code's ScrollbarState minimum: a thinner slider is too small to grab.
const MIN_SLIDER = 20;
// VS Code's decorationsOverviewRuler minimum tick height; a cursor stays 2px.
const MIN_TICK = 6;
const MIN_CURSOR = 2;
// Firefox with overlay scrollbars (GTK default) draws the horizontal bar over
// the content with no layout height, so clientHeight does not stop the track
// above it, and the track hid the thumb's last 14px. Its thickness when
// hovered; the same test as the @supports guard in scrollbars.css.
const OVERLAY_BAR = 8;
const nativeBarsUnderTrack = typeof CSS !== 'undefined' && !CSS.supports('selector(::-webkit-scrollbar)');

export interface RulerOptions {
  // Pixels per line for a wheel that reports lines (Firefox mouse wheels).
  lineHeight?: () => number;
  // Lay the track along this element's right edge instead of the host's. The
  // split diff's left pane sits inside the shared scroller, so its ruler hangs
  // off the host like the right pane's but lines up with that pane's edge. The
  // element gets `gmd-ruler-pane`, which reserves the strip inside it.
  anchor?: HTMLElement;
  // Extra class on the track, and on the scroller while the track is mounted.
  // The split diff's overview column uses them for its own width and for the
  // wider strip the scroller gives up at the host's right edge.
  trackClass?: string;
  scrollerClass?: string;
}

// `host` must be positioned and contain `scroller`; the track is laid over
// the host's right edge, and the scroller gives up that strip.
export function mountRuler(host: HTMLElement, scroller: HTMLElement, marks: () => PlacedMark[], opts: RulerOptions = {}): RulerHandle {
  host.classList.add('gmd-ruler-host');
  scroller.classList.add('gmd-ruler-scroller');
  const track = document.createElement('div');
  track.className = opts.trackClass ? `gmd-ruler ${opts.trackClass}` : 'gmd-ruler';
  if (opts.scrollerClass) scroller.classList.add(opts.scrollerClass);
  const canvas = document.createElement('canvas');
  const slider = document.createElement('div');
  slider.className = 'gmd-ruler-slider';
  track.append(canvas, slider);
  host.appendChild(track);
  const anchor = opts.anchor ?? null;
  anchor?.classList.add('gmd-ruler-pane');

  let frame = 0;
  let paintMarks = true;

  // The track covers the scroller's visible box only, so it stops above a
  // horizontal scrollbar and below a find panel, as VS Code's does.
  function placeTrack() {
    const hr = host.getBoundingClientRect();
    const sr = scroller.getBoundingClientRect();
    const top = Math.max(0, Math.round(sr.top - hr.top + scroller.clientTop));
    track.style.top = `${top}px`;
    track.style.bottom = 'auto';
    if (anchor) track.style.right = `${Math.max(0, Math.round(hr.right - anchor.getBoundingClientRect().right))}px`;
    const overlayBar = nativeBarsUnderTrack
      && scroller.scrollWidth > scroller.clientWidth
      && scroller.offsetHeight - scroller.clientHeight - scroller.clientTop * 2 <= 0;
    track.style.height = `${Math.max(0, scroller.clientHeight - (overlayBar ? OVERLAY_BAR : 0))}px`;
    // Firefox only (scrollbars.css): the track must be opaque to cover the
    // native bar under it, in whatever colour the editor is painted.
    for (let el: HTMLElement | null = scroller; el; el = el.parentElement) {
      const c = getComputedStyle(el).backgroundColor;
      if (c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)') { track.style.setProperty('--gmd-ruler-bg', c); break; }
    }
  }

  // Slider geometry. Below MIN_SLIDER the slider is drawn taller than the
  // viewport's share of the track, and its top runs over the track minus its
  // own height: top = p * (th - h), p the scroll fraction. With no minimum
  // in play that equals scrollTop / scrollHeight * th, the ticks' mapping, so
  // a tick at the first visible line sits on the slider's top edge. With the
  // minimum, the slider starts up to (h - true height) * p above that tick and
  // still covers every visible line's tick: VS Code accepts the same skew.
  function geometry() {
    const th = track.clientHeight;
    const sh = scroller.scrollHeight;
    const ch = scroller.clientHeight;
    const h = Math.min(th, Math.max(MIN_SLIDER, (ch / sh) * th));
    return { th, sh, ch, h, range: Math.max(1, sh - ch), room: Math.max(1, th - h) };
  }

  function placeSlider() {
    const { th, sh, ch, h, range, room } = geometry();
    if (!th || sh <= ch + 1) { slider.style.display = 'none'; return; }
    slider.style.display = '';
    const top = Math.min(th - h, (scroller.scrollTop / range) * room);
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
    const snap = (y: number) => Math.round(y * dpr) / dpr;
    // Pixel ranges per lane, colour and style; overlapping or touching ranges
    // merge into one before filling, so a dense stretch of translucent ticks
    // reads the same as a single one instead of stacking alpha.
    const groups = new Map<string, { m: PlacedMark; ys: [number, number][] }>();
    for (const m of list) {
      let y1 = m.top * h;
      let y2 = (m.bottom ?? m.top) * h;
      const min = m.thin ? MIN_CURSOR : MIN_TICK;
      if (y2 - y1 < min) { const mid = (y1 + y2) / 2; y1 = mid - min / 2; y2 = mid + min / 2; }
      if (y1 < 0) { y2 -= y1; y1 = 0; }
      if (y2 > h) { y1 = Math.max(0, y1 - (y2 - h)); y2 = h; }
      const key = `${m.lane}|${m.color}|${m.hollow ? 1 : 0}|${m.thin ? 1 : 0}`;
      let grp = groups.get(key);
      if (!grp) groups.set(key, (grp = { m, ys: [] }));
      grp.ys.push([snap(y1), snap(y2)]);
    }
    for (const { m, ys } of groups.values()) {
      const [x, lw] = laneX(m.lane, w);
      ys.sort((p, q) => p[0] - q[0]);
      const merged: [number, number][] = [];
      for (const r of ys) {
        const last = merged[merged.length - 1];
        // Hollow boxes stay separate: each one stands for its own folded match.
        if (last && !m.hollow && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
        else merged.push([r[0], r[1]]);
      }
      if (m.hollow) { g.strokeStyle = m.color; g.lineWidth = 1; }
      else g.fillStyle = m.color;
      for (const [y1, y2] of merged) {
        if (m.hollow) g.strokeRect(x + 0.5, y1 + 0.5, lw - 1, Math.max(1, y2 - y1 - 1));
        else g.fillRect(x, y1, lw, y2 - y1);
      }
    }
  }

  function schedule(withMarks = true) {
    paintMarks ||= withMarks;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (paintMarks) placeTrack();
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
  if (anchor) ro.observe(anchor);

  // The track is a sibling of the scroller, not inside it, so a wheel over it
  // would reach no scrollable element and do nothing.
  track.addEventListener('wheel', (e) => {
    const k = e.deltaMode === 1 ? (opts.lineHeight?.() || 16) : e.deltaMode === 2 ? scroller.clientHeight : 1;
    scroller.scrollBy({ top: e.deltaY * k, left: e.deltaX * k });
    e.preventDefault();
  }, { passive: false });

  // Drag the slider; click the track to centre the slider on that point, and
  // keep the press going as a drag from there, as VS Code does.
  let drag: { y: number; top: number } | null = null;
  const startDrag = (e: PointerEvent) => {
    drag = { y: e.clientY, top: scroller.scrollTop };
    slider.setPointerCapture(e.pointerId);
    slider.classList.add('active');
  };
  slider.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    startDrag(e);
  });
  slider.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const { th, range, room } = geometry();
    if (!th) return;
    scroller.scrollTop = drag.top + ((e.clientY - drag.y) * range) / room;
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
    const { h, range, room } = geometry();
    scroller.scrollTop = ((e.clientY - r.top - h / 2) * range) / room;
    startDrag(e);
  });

  schedule(true);
  return {
    refresh: () => schedule(true),
    destroy() {
      if (frame) cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', onScroll);
      ro.disconnect();
      track.remove();
      anchor?.classList.remove('gmd-ruler-pane');
      host.classList.remove('gmd-ruler-host');
      scroller.classList.remove('gmd-ruler-scroller');
      if (opts.scrollerClass) scroller.classList.remove(opts.scrollerClass);
    },
  };
}

// ---------------------------------------------------------------------------
// The extension form, for a view that is its own scroller.

// What makes the ticks stale. A plain scroll is not on the list: it only
// moves the slider, which the scroll listener does on its own. Rescanning on
// every viewport change cost half a second a frame on a 50k-line file.
export function rulerNeedsRefresh(u: ViewUpdate): boolean {
  return u.docChanged || u.selectionSet || u.heightChanged || u.geometryChanged || u.transactions.some((t) => t.effects.length > 0);
}

export function overviewRuler(extra: RulerSource[] = []): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      handle: RulerHandle;
      // Each source's last output, reused while the state is the same one.
      cache = new Map<RulerSource, { state: EditorState; marks: RulerMark[] }>();
      constructor(readonly view: EditorView) {
        this.handle = mountRuler(view.dom, view.scrollDOM, () => {
          const marks: RulerMark[] = [];
          for (const src of view.state.facet(overviewRulerSource)) {
            const hit = this.cache.get(src);
            if (hit && hit.state === view.state) { marks.push(...hit.marks); continue; }
            try {
              const out = src(view.state);
              this.cache.set(src, { state: view.state, marks: out });
              marks.push(...out);
            } catch { /* one bad source never blanks the rest */ }
          }
          return viewMarks(view, view.scrollDOM, marks);
        }, { lineHeight: () => view.defaultLineHeight });
      }
      update(u: ViewUpdate) {
        if (rulerNeedsRefresh(u)) this.handle.refresh();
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
