<script lang="ts">
  // A roadmap as a graph: HTML buttons for nodes over one SVG layer for edges,
  // pan by drag, zoom by ctrl+wheel or pinch (Chromebook pinch arrives as
  // ctrl+wheel), arrow keys move between nodes, Enter opens one.
  // Generic on purpose: the roadmaps view and the skill map both render here.
  import { untrack } from 'svelte';
  import type { Roadmap } from '../../../lib/roadmap';
  import { layoutRoadmap, nearestInDirection } from '../../../lib/roadmap-graph';
  import { LOOKS, type Look } from '../../../lib/roadmaps.svelte';

  export type NodeCard = { about?: string; exercises?: number; last?: string | null };

  let {
    roadmap,
    looks,
    heat = null,
    colorBy = 'progress',
    frontier = new Set<string>(),
    selected = null,
    match = null,
    dimmed = null,
    cardOf = () => ({}),
    onSelect,
  }: {
    roadmap: Roadmap;
    looks: Map<string, Look>;              // per-node status
    heat?: Map<string, number> | null;     // per-node focus, any scale; normalised here
    colorBy?: 'progress' | 'focus';
    frontier?: Set<string>;                // "next up" nodes, accent outline
    selected?: string | null;
    match?: string | null;                 // first search hit, scrolled into view
    dimmed?: Set<string> | null;           // ids to fade (no filter match)
    cardOf?: (id: string) => NodeCard;     // hover card extras
    onSelect: (id: string) => void;
  } = $props();

  const layout = $derived(layoutRoadmap(roadmap));
  const maxHeat = $derived(heat ? Math.max(1, ...heat.values()) : 1);

  // done / total leaves under each spine node, for the mini progress bar
  const progressOf = $derived.by(() => {
    const m = new Map<string, { done: number; total: number }>();
    for (const b of layout.boxes) {
      if (!b.anchor) continue;
      const p = m.get(b.anchor) ?? { done: 0, total: 0 };
      p.total++;
      const l = looks.get(b.id);
      if (l === 'done' || l === 'due' || l === 'rusty' || l === 'claimed') p.done++;
      m.set(b.anchor, p);
    }
    return m;
  });

  let hovered = $state<string | null>(null);
  const lit = $derived(hovered ?? selected);

  // ---------- pan and zoom
  let viewport: HTMLDivElement;
  let scale = $state(1);
  let tx = $state(0);
  let ty = $state(0);
  const clamp = (s: number) => Math.min(2, Math.max(0.4, s));

  export function fit() {
    if (!viewport) return;
    const vw = viewport.clientWidth, vh = viewport.clientHeight;
    scale = clamp(Math.min(vw / layout.width, vh / layout.height, 1));
    tx = (vw - layout.width * scale) / 2;
    ty = Math.max(0, (vh - layout.height * scale) / 2);
  }
  // First paint: fit the width, start at the top.
  function fitWidth() {
    if (!viewport) return;
    const vw = viewport.clientWidth;
    scale = clamp(Math.min(1, vw / layout.width));
    tx = Math.max(0, (vw - layout.width * scale) / 2);
    ty = 0;
  }
  // Refit when the pane changes width (the topic panel opened), unless the reader moved the map.
  let moved = false;
  $effect(() => {
    if (!viewport) return;
    let width = viewport.clientWidth;
    const watch = new ResizeObserver(() => {
      if (viewport.clientWidth === width) return;
      width = viewport.clientWidth;
      if (!moved) fitWidth();
      if (selected) reveal(selected);
    });
    watch.observe(viewport);
    return () => watch.disconnect();
  });
  let laidFor = '';
  $effect(() => {
    const key = `${roadmap.id}:${roadmap.version}`;
    if (key !== laidFor && viewport) { laidFor = key; fitWidth(); }
  });

  function zoomAt(factor: number, cx: number, cy: number) {
    moved = true;
    const next = clamp(scale * factor);
    tx = cx - ((cx - tx) * next) / scale;
    ty = cy - ((cy - ty) * next) / scale;
    scale = next;
  }
  function zoomCentre(factor: number) {
    zoomAt(factor, viewport.clientWidth / 2, viewport.clientHeight / 2);
  }
  function onWheel(e: WheelEvent) {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const r = viewport.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY / 200), e.clientX - r.left, e.clientY - r.top);
    } else {
      moved = true;
      tx -= e.deltaX;
      ty -= e.deltaY;
    }
  }
  let drag = $state<{ x: number; y: number; tx: number; ty: number; id: number } | null>(null);
  function onDown(e: PointerEvent) {
    if (e.target instanceof Element && e.target.closest('button')) return;
    drag = { x: e.clientX, y: e.clientY, tx, ty, id: e.pointerId };
    viewport.setPointerCapture(e.pointerId);
  }
  function onMove(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    moved = true;
    tx = drag.tx + e.clientX - drag.x;
    ty = drag.ty + e.clientY - drag.y;
  }
  function onUp() { drag = null; }

  // Bring a node into view without moving the map when it already shows.
  export function reveal(id: string) {
    const b = layout.boxes.find((x) => x.id === id);
    if (!b || !viewport) return;
    // Focusing an off-screen button makes the browser scroll this box, which
    // the pan offsets know nothing about.
    viewport.scrollTo(0, 0);
    const vw = viewport.clientWidth, vh = viewport.clientHeight;
    const left = b.x * scale + tx, top = b.y * scale + ty;
    const right = left + b.w * scale, bottom = top + b.h * scale;
    if (left < 8 || right > vw - 8) tx = vw / 2 - (b.x + b.w / 2) * scale;
    const [from, to] = visibleRows(vh);
    if (top < from + 8 || bottom > to - 8) ty = (from + to) / 2 - (b.y + b.h / 2) * scale;
  }
  // The page around the map scrolls, so its lower part is often below the fold.
  // A strip too thin to show a topic counts as the whole map.
  function visibleRows(vh: number): [number, number] {
    const at = viewport!.getBoundingClientRect();
    let lo = 0, hi = window.innerHeight;
    for (let p = viewport!.parentElement; p; p = p.parentElement) {
      if (getComputedStyle(p).overflowY === 'visible') continue;
      const box = p.getBoundingClientRect();
      lo = Math.max(lo, box.top);
      hi = Math.min(hi, box.bottom);
    }
    const from = Math.max(0, lo - at.top), to = Math.min(vh, hi - at.top);
    return to - from < 100 ? [0, vh] : [from, to];
  }
  // Untracked: reveal reads the pan offsets, and following them would pull the
  // map back to the selection on every drag.
  $effect(() => { const id = selected; if (id) untrack(() => reveal(id)); });
  $effect(() => { const id = match; if (id) untrack(() => reveal(id)); });

  // ---------- keyboard
  const buttons = new Map<string, HTMLButtonElement>();
  function register(el: HTMLButtonElement, id: string) {
    buttons.set(id, el);
    return { destroy: () => { buttons.delete(id); } };
  }
  const DIRS: Record<string, 'up' | 'down' | 'left' | 'right'> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  function onKey(e: KeyboardEvent, id: string) {
    // Handled here rather than left to the button's own click so a keyboard
    // selection does not depend on the browser synthesising a click.
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelect(id);
      return;
    }
    const dir = DIRS[e.key];
    if (!dir) return;
    e.preventDefault();
    const next = nearestInDirection(layout.boxes, id, dir);
    if (!next) return;
    reveal(next);
    buttons.get(next)?.focus({ preventScroll: true });
  }
  export function focusNode(id: string) {
    reveal(id);
    buttons.get(id)?.focus({ preventScroll: true });
  }

  // Capped at 40% so the label stays readable on the strongest colour.
  const heatPct = (id: string) => Math.round(((heat?.get(id) ?? 0) / maxHeat) * 40);
  const cardFor = $derived(hovered ? { box: layout.boxes.find((b) => b.id === hovered), extra: cardOf(hovered) } : null);
  const fmtDay = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : 'never');
</script>

<div class="graph">
  <div class="tools" role="toolbar" aria-label="Map zoom">
    <button type="button" class="icon-btn" title="Zoom in" aria-label="Zoom in" onclick={() => zoomCentre(1.2)}><i class="codicon codicon-zoom-in" aria-hidden="true"></i></button>
    <button type="button" class="icon-btn" title="Zoom out" aria-label="Zoom out" onclick={() => zoomCentre(1 / 1.2)}><i class="codicon codicon-zoom-out" aria-hidden="true"></i></button>
    <button type="button" class="icon-btn" title="Fit the whole map" aria-label="Fit the whole map" onclick={fit}><i class="codicon codicon-screen-full" aria-hidden="true"></i></button>
  </div>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="viewport" bind:this={viewport} onwheel={onWheel} onpointerdown={onDown} onpointermove={onMove} onpointerup={onUp} onpointercancel={onUp}
    class:dragging={!!drag}>
    <div class="plane" style="width: {layout.width}px; height: {layout.height}px; transform: translate({tx}px, {ty}px) scale({scale})">
      <svg width={layout.width} height={layout.height} aria-hidden="true">
        {#each layout.edges as e (e.kind + e.from + e.to)}
          {#if e.kind !== 'prereq' || lit === e.from || lit === e.to}
            <path d={e.d} class="edge {e.kind}" class:hot={lit === e.from || lit === e.to} />
          {/if}
        {/each}
      </svg>
      {#each layout.boxes as b (b.id)}
        {@const look = looks.get(b.id) ?? 'todo'}
        {@const prog = progressOf.get(b.id)}
        {@const optional = b.node.tailoring?.priority === 'optional'}
        <button type="button" use:register={b.id}
          class="node {b.role} look-{look}" class:sel={selected === b.id} class:front={frontier.has(b.id)} class:optional
          class:dim={dimmed?.has(b.id)} class:focus={colorBy === 'focus'}
          style="left: {b.x}px; top: {b.y}px; width: {b.w}px; height: {b.h}px; --heat: {colorBy === 'focus' ? heatPct(b.id) : 0}%"
          data-node={b.id}
          aria-label="{b.node.title}, {LOOKS[look].label}{frontier.has(b.id) ? ', ready next' : ''}"
          aria-pressed={selected === b.id}
          onclick={() => onSelect(b.id)} onkeydown={(e) => onKey(e, b.id)}
          onmouseenter={() => (hovered = b.id)} onmouseleave={() => { if (hovered === b.id) hovered = null; }}
          onfocus={() => (hovered = b.id)} onblur={() => { if (hovered === b.id) hovered = null; }}>
          {#if b.role !== 'milestone'}<i class="codicon codicon-{LOOKS[look].icon} state" aria-hidden="true"></i>{/if}
          <span class="t">{b.node.title}</span>
          {#if look === 'due' || look === 'rusty'}<i class="codicon codicon-history corner" title="Review due" aria-hidden="true"></i>{/if}
          {#if prog && b.role === 'topic'}
            <span class="bar" aria-hidden="true"><span style="width: {Math.round((prog.done / prog.total) * 100)}%"></span></span>
          {/if}
        </button>
      {/each}
      {#if cardFor?.box && !drag}
        {@const b = cardFor.box}
        {@const look = looks.get(b.id) ?? 'todo'}
        <div class="card" role="tooltip" style="left: {b.x}px; top: {b.y + b.h + 6}px">
          <strong>{b.node.title}</strong>
          <span class="muted">{LOOKS[look].label}{frontier.has(b.id) ? ', ready next' : ''}</span>
          {#if cardFor.extra.about ?? b.node.about ?? b.node.blurb}<span class="about">{cardFor.extra.about ?? b.node.about ?? b.node.blurb}</span>{/if}
          <span class="muted">{cardFor.extra.exercises ?? 0} exercise{cardFor.extra.exercises === 1 ? '' : 's'} · last practised {fmtDay(cardFor.extra.last)}</span>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .graph { position: relative; min-width: 0; }
  .tools { display: flex; justify-content: flex-end; gap: 2px; margin-bottom: 4px; }
  .tools button { font: inherit; color: var(--fg, #d0d0d0); background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 6px; cursor: pointer; }
  .tools button:hover:not(:disabled) { border-color: var(--accent, #3794ff); } .tools button:disabled { opacity: 0.6; cursor: default; }
  .tools button:focus-visible { outline: 2px solid var(--accent, #3794ff); outline-offset: 1px; }
  .viewport { position: relative; overflow: hidden; height: min(72vh, 900px); min-height: 320px; border: 1px solid var(--border, #3c3c3c); border-radius: 6px; touch-action: none; cursor: grab; }
  .viewport.dragging { cursor: grabbing; }
  .plane { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
  svg { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
  .edge { fill: none; stroke: var(--muted, #8b8b8b); stroke-width: 1.5; opacity: 0.6; }
  .edge.leaf { stroke-dasharray: 3 3; opacity: 0.5; }
  .edge.prereq { stroke-dasharray: 6 4; stroke: var(--accent, #3794ff); }
  .edge.hot { opacity: 1; stroke-width: 2; }
  .node { position: absolute; display: flex; align-items: center; gap: 6px; padding: 4px 8px; text-align: left; border-radius: 6px; cursor: pointer;
    border: 1px solid var(--border, #6b6b6b); background: var(--bg, #1e1e1e); color: inherit; font: inherit; overflow: hidden; }
  .node.topic { border-width: 2px; font-weight: 600; flex-wrap: wrap; align-content: center; }
  .node.skill { font-size: 12px; }
  .node.milestone { border: none; background: none; justify-content: center; font-weight: 700; font-size: 14px; text-transform: uppercase; letter-spacing: 0.04em; }
  .node .t { flex: 1; min-width: 0; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; line-height: 1.3; padding-bottom: 1px; }
  .node.milestone .t { flex: 0 1 auto; }
  .node.optional { border-style: dashed; }
  .node.sel { outline: 2px solid var(--focus, #007fd4); outline-offset: 2px; }
  .node.front { box-shadow: 0 0 0 2px var(--accent, #3794ff); }
  .node:focus-visible { outline: 2px solid var(--focus, #007fd4); outline-offset: 2px; }
  .node.dim { opacity: 0.25; }
  .node.focus { background: color-mix(in srgb, var(--warn, #e2a400) var(--heat), var(--bg, #1e1e1e)); }
  .corner { position: absolute; top: 2px; right: 3px; font-size: 12px; color: var(--warn, #cca700); }
  .bar { flex-basis: 100%; height: 3px; border-radius: 2px; background: color-mix(in srgb, var(--muted, #8b8b8b) 30%, transparent); }
  .bar span { display: block; height: 100%; border-radius: 2px; background: var(--ok, #89d185); }
  .card { position: absolute; z-index: 3; width: 240px; display: flex; flex-direction: column; gap: 3px; padding: 8px; border-radius: 6px; font-size: 12px;
    background: var(--bg-raised, #252526); border: 1px solid var(--border, #6b6b6b); box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35); pointer-events: none; }
  .card .about { overflow-wrap: anywhere; }
  /* same state looks as the outline */
  .look-claimed.node:not(.milestone) { border-style: dashed; border-color: var(--accent, #3794ff); }
  .look-done.node:not(.focus):not(.milestone), .look-due.node:not(.focus):not(.milestone) { background: color-mix(in srgb, var(--ok, #89d185) 22%, var(--bg, #1e1e1e)); }
  .look-rusty.node:not(.focus):not(.milestone) { background: repeating-linear-gradient(135deg, color-mix(in srgb, var(--warn, #cca700) 25%, var(--bg, #1e1e1e)) 0 6px, var(--bg, #1e1e1e) 6px 12px); }
  .look-learning.node:not(.focus):not(.milestone) { background: linear-gradient(90deg, color-mix(in srgb, var(--accent, #3794ff) 18%, var(--bg, #1e1e1e)) 50%, var(--bg, #1e1e1e) 50%); }
  /* Faded from inside: the box stays solid, so lines behind it do not show through its label. */
  .look-locked > :global(*) { opacity: 0.6; }
  .look-skip > :global(*) { opacity: 0.5; }
  .look-skip .t { text-decoration: line-through; }
  .look-claimed .state { color: var(--accent, #3794ff); }
  .look-done .state, .look-due .state { color: var(--ok, #89d185); }
  .look-rusty .state { color: var(--warn, #cca700); }
</style>
