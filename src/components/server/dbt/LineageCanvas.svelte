<script lang="ts">
  // dbt lineage canvas: the type-filtered graph from the server, a selector over it (default: the
  // focused model's parents and children), dagre layout in a worker, draggable cards, pan and zoom.
  import { dbt } from '../../../lib/dbt/state.svelte';
  import { select, type Graph, type GNode } from '../../../lib/dbt/selector';
  import { loadPrefs, savePrefs, touchPos, DEFAULT_TYPES } from '../../../lib/dbt/lineage-prefs';
  import { openErrorFile } from '../../../lib/dbt/errlinks';
  import { choice } from '../../../lib/toasts.svelte';
  let { visible = false }: { visible?: boolean } = $props();

  const W = 200, H = 40;
  const ALL_TYPES = ['model', 'seed', 'source', 'snapshot', 'test', 'exposure', 'metric', 'semantic_model', 'saved_query', 'unit_test', 'analysis', 'operation'];
  const KNOWN = new Set(['model', 'seed', 'source', 'snapshot', 'test', 'exposure', 'analysis']);
  let prefs = $state(loadPrefs(''));
  let graph = $state<Graph | null>(null);
  let err = $state('');
  let input = $state('');
  let pos = $state<Record<string, [number, number]>>({});
  let view = $state({ x: 20, y: 20, k: 1 });
  let layoutMs = $state<number | null>(null);
  let sel = $state('');
  let vp: HTMLDivElement | undefined = $state();

  $effect(() => { const p = loadPrefs(dbt.workspace); prefs = p; input = p.selector; });

  const focusNode = $derived(graph && dbt.focus ? graph.nodes.find((n) => n.path && (dbt.focus === n.path || dbt.focus.endsWith('/' + n.path))) : undefined);
  const selector = $derived(input.trim() || (focusNode ? '+' + focusNode.name + '+' : ''));
  const typesKey = $derived([...prefs.types].sort().join(','));

  async function load() {
    try {
      const r = await fetch('/api/dbt/graph?types=' + encodeURIComponent(typesKey), { cache: 'no-cache' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      graph = j; err = '';
    } catch (e) { err = (e as Error).message; }
  }
  $effect(() => { void typesKey; if (visible && dbt.state === 'ready') load(); });

  const shown = $derived.by(() => {
    if (!graph || !selector) return null;
    const ids = select(graph, selector);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    return { nodes: [...ids].map((id) => byId.get(id)!).filter(Boolean), edges: graph.edges.filter(([a, b]) => ids.has(a) && ids.has(b)) };
  });

  let worker: Worker | null = null, ticket = 0;
  $effect(() => {
    const s = shown, key = selector;
    if (!s) return;
    const mine = ++ticket;
    (async () => {
      if (s.nodes.length > 2000 && (await choice('Draw ' + s.nodes.length + ' nodes? Large graphs are slow to lay out.', ['Draw', 'Cancel'], { key: 'dbt-lineage-big' })) !== 'Draw') return;
      worker ||= new Worker(new URL('../../../lib/dbt/lineage-worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => {
        if (mine !== ticket) return;
        const saved = prefs.pos[key] || {};
        pos = { ...e.data.pos, ...Object.fromEntries(Object.entries(saved).filter(([id]) => id in e.data.pos)) };
        layoutMs = e.data.ms;
      };
      worker.postMessage({ ids: s.nodes.map((n) => n.id), edges: s.edges.map(([a, b]) => [a, b]), w: W, h: H });
    })();
  });
  $effect(() => () => worker?.terminate());

  function persist() { prefs.selector = input.trim(); savePrefs(dbt.workspace, $state.snapshot(prefs) as typeof prefs); }
  function toggleType(t: string) { prefs.types = prefs.types.includes(t) ? prefs.types.filter((x) => x !== t) : [...prefs.types, t]; persist(); }
  function resetLayout() { delete prefs.pos[selector]; persist(); graph = graph && { ...graph }; }
  function open(n: GNode) { if (n.path) openErrorFile(dbt.workspace, n.path); }

  // Dragging a card moves only that card; each edge path reads its two endpoints, so only the dragged node's edges redraw.
  let drag: { id?: string; sx: number; sy: number; ox: number; oy: number } | null = null;
  function down(e: PointerEvent, id?: string) {
    if (e.button !== 0) return;
    e.stopPropagation();
    try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch {}
    const [ox, oy] = id ? pos[id] : [view.x, view.y];
    drag = { id, sx: e.clientX, sy: e.clientY, ox, oy };
    if (id) sel = id;
  }
  function move(e: PointerEvent) {
    if (!drag) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (drag.id) pos[drag.id] = [Math.round(drag.ox + dx / view.k), Math.round(drag.oy + dy / view.k)];
    else { view.x = drag.ox + dx; view.y = drag.oy + dy; }
  }
  function up() {
    if (drag?.id && pos[drag.id]) { touchPos(prefs, selector)[drag.id] = pos[drag.id]; persist(); }
    drag = null;
  }
  // Wheel zoom in the capture phase with passive off, so the page never scrolls instead.
  $effect(() => {
    if (!vp) return;
    const el = vp;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect(), k = Math.min(3, Math.max(0.1, view.k * Math.exp(-e.deltaY * 0.0015)));
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      view = { x: mx - ((mx - view.x) * k) / view.k, y: my - ((my - view.y) * k) / view.k, k };
    };
    el.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => el.removeEventListener('wheel', onWheel, { capture: true });
  });
  function fit() {
    if (!vp || !shown?.nodes.length) return;
    const ps = shown.nodes.map((n) => pos[n.id]).filter(Boolean);
    if (!ps.length) return;
    const x0 = Math.min(...ps.map((p) => p[0])), y0 = Math.min(...ps.map((p) => p[1]));
    const x1 = Math.max(...ps.map((p) => p[0])) + W, y1 = Math.max(...ps.map((p) => p[1])) + H;
    const k = Math.min(1.5, (vp.clientWidth - 40) / (x1 - x0), (vp.clientHeight - 40) / (y1 - y0));
    view = { x: 20 - x0 * k, y: 20 - y0 * k, k };
  }
  let fitted = '';
  $effect(() => { const k = selector + '|' + typesKey; if (layoutMs != null && Object.keys(pos).length && fitted !== k) { fitted = k; fit(); } });

  const near = $derived.by(() => {
    if (!sel || !shown) return null;
    const s = new Set([sel]);
    for (const [a, b] of shown.edges) { if (a === sel) s.add(b); if (b === sel) s.add(a); }
    return s;
  });
  function edgePath(a: [number, number] | undefined, b: [number, number] | undefined) {
    if (!a || !b) return '';
    const x1 = a[0] + W, y1 = a[1] + H / 2, x2 = b[0], y2 = b[1] + H / 2, c = Math.max(30, Math.abs(x2 - x1) / 2);
    return 'M' + x1 + ',' + y1 + ' C' + (x1 + c) + ',' + y1 + ' ' + (x2 - c) + ',' + y2 + ' ' + x2 + ',' + y2;
  }
  const label = (n: GNode) => (n.type === 'source' && n.src ? n.src + '.' + n.name : n.name);
</script>

<div class="lin">
  <div class="bar">
    <input class="sel" bind:value={input} placeholder={focusNode ? '+' + focusNode.name + '+' : 'selector, e.g. +my_model+ or 1+models/marts/x.sql+1'} spellcheck="false" onchange={persist} title="dbt selector: name, path, folder/, source:src.table, N+ and +N depth, @, space for union" />
    {#each ALL_TYPES as t}
      <label class="ty" class:on={prefs.types.includes(t)}><input type="checkbox" checked={prefs.types.includes(t)} onchange={() => toggleType(t)} />{t.replace('_', ' ')}</label>
    {/each}
    <button onclick={fit}>Fit</button>
    <button onclick={resetLayout} title="Forget dragged positions for this selector">Reset layout</button>
    {#if prefs.types.join(',') !== DEFAULT_TYPES.join(',')}<button onclick={() => { prefs.types = [...DEFAULT_TYPES]; persist(); }}>Default types</button>{/if}
    <span class="muted">{shown ? shown.nodes.length + ' of ' + graph?.nodes.length + ' nodes' : ''}{layoutMs != null ? ', layout ' + layoutMs + ' ms' : ''}</span>
  </div>
  {#if dbt.state !== 'ready'}
    <p class="muted pad">Start dbt to see lineage.</p>
  {:else if err}
    <p class="err pad">Could not load lineage: {err}</p>
  {:else if !selector}
    <p class="muted pad">Open a dbt model, or type a selector.</p>
  {:else if shown && !shown.nodes.length}
    <p class="muted pad">Nothing matches {selector} with the selected types.</p>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="vp" bind:this={vp} onpointerdown={(e) => { sel = ''; down(e); }} onpointermove={move} onpointerup={up} onpointercancel={up}>
    {#if shown}
      <div class="world" style="transform: translate({view.x}px, {view.y}px) scale({view.k})">
        <svg class="edges" width="1" height="1">
          {#each shown.edges as e (e[0] + '>' + e[1])}
            <path d={edgePath(pos[e[0]], pos[e[1]])} class:dash={e[2]} class:dim={near && !(near.has(e[0]) && near.has(e[1]))} />
          {/each}
        </svg>
        {#each shown.nodes as n (n.id)}
          {#if pos[n.id]}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div class="card t-{KNOWN.has(n.type) ? n.type : 'other'}" class:focus={n.id === focusNode?.id} class:dim={near && !near.has(n.id)} style="transform: translate({pos[n.id][0]}px, {pos[n.id][1]}px)" title="{n.id}{n.path ? '\n' + n.path : ''}\nDouble-click to open" onpointerdown={(e) => down(e, n.id)} ondblclick={() => open(n)}>
              <span class="badge">{n.type.replace('_', ' ')}</span><span class="nm">{label(n)}</span>{#if n.mat}<span class="mat">{n.mat}</span>{/if}
            </div>
          {/if}
        {/each}
      </div>
    {/if}
  </div>
</div>

<style>
  .lin { display: flex; flex-direction: column; height: 100%; font-size: 12px; }
  .bar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; padding: 4px 8px; border-bottom: 1px solid var(--border, #444); }
  .sel { font: inherit; font-family: var(--mono, monospace); min-width: 280px; background: var(--bg-1, #1e1e1e); color: inherit; border: 1px solid var(--border, #444); padding: 2px 6px; }
  .ty { display: inline-flex; align-items: center; gap: 2px; opacity: .6; cursor: pointer; } .ty.on { opacity: 1; }
  .ty input { margin: 0; }
  button { font: inherit; padding: 1px 8px; background: var(--bg-2, #2a2d2e); color: inherit; border: 1px solid var(--border, #444); border-radius: 3px; cursor: pointer; }
  .muted { opacity: .7; } .err { color: #f48771; } .pad { padding: 4px 10px; margin: 0; }
  .vp { position: relative; flex: 1; overflow: hidden; cursor: grab; touch-action: none; }
  .world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
  .edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
  path { fill: none; stroke: #8a8f98; stroke-width: 1.3; } path.dash { stroke-dasharray: 5 4; } path.dim { opacity: .15; }
  .card { position: absolute; left: 0; top: 0; width: 200px; height: 40px; box-sizing: border-box; display: flex; align-items: center; gap: 6px; padding: 0 8px; border-radius: 6px; background: var(--bg-2, #252526); border: 1px solid #555; border-left: 4px solid #888; cursor: move; user-select: none; white-space: nowrap; overflow: hidden; }
  .card.focus { border-color: #e0b040; box-shadow: 0 0 0 1px #e0b040; }
  .card.dim { opacity: .3; }
  .badge { font-size: 10px; text-transform: uppercase; opacity: .75; } .nm { overflow: hidden; text-overflow: ellipsis; flex: 1; } .mat { font-size: 10px; opacity: .55; }
  .t-model { border-left-color: #4f8cc9; } .t-seed { border-left-color: #4caf50; } .t-source { border-left-color: #c9784f; } .t-snapshot { border-left-color: #9c6ade; } .t-test { border-left-color: #c9b44f; } .t-exposure { border-left-color: #d0508a; } .t-other { border-left-color: #888; }
</style>
