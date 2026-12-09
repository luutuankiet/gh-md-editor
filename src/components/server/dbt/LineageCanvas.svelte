<script lang="ts">
  import { DBT_API } from '../../../lib/dbt/api';
  // dbt lineage canvas: the type-filtered graph from the server, a selector over it (default: the
  // focused model's parents and children), dagre layout in a worker, draggable cards, pan and zoom.
  import { dbt, dbtWaitText } from '../../../lib/dbt/state.svelte';
  import { splitSelector, type Graph, type GNode } from '../../../lib/dbt/selector';
  import { loadPrefs, savePrefs, touchPos, DEFAULT_TYPES, toTemplate, fromTemplate } from '../../../lib/dbt/lineage-prefs';
  import { untrack, tick } from 'svelte';
  import { lineageSvg, svgToPng, download } from '../../../lib/dbt/lineage-export';
  import { openDbtPath } from '../../../lib/dbt/errlinks';
  import { choice, error as toastError, info as toastInfo } from '../../../lib/toasts.svelte';
  import { dbtIcon, matPill } from '../../../lib/dbt/icons';
  import { requestPreview } from '../../../lib/dbt/state.svelte';
  let { visible = false }: { visible?: boolean } = $props();

  const W = 230, H = 52;
  const ALL_TYPES = ['model', 'seed', 'source', 'snapshot', 'test', 'exposure', 'metric', 'semantic_model', 'saved_query', 'unit_test', 'analysis', 'operation'];
  let prefs = $state(loadPrefs(''));
  let graph = $state<Graph | null>(null);
  let err = $state('');
  let input = $state('');
  let pos = $state<Record<string, [number, number]>>({});
  let view = $state({ x: 20, y: 20, k: 1 });
  let layoutMs = $state<number | null>(null);
  let sel = $state('');
  let vp: HTMLDivElement | undefined = $state();

  $effect(() => { const p = loadPrefs(dbt.workspace); prefs = p; input = p.pinned ? p.selector : ''; sel = p.hl || ''; });
  // The highlight is saved with the prefs so it survives a reload as well as a model switch.
  $effect(() => { const s = sel; untrack(() => { if ((prefs.hl || '') !== s) { prefs.hl = s; persist(); } }); });

  // The active file's node: only file-backed types (a schema .yml file is the path of its sources and tests too).
  const FOLLOW = ['model', 'seed', 'snapshot', 'analysis'];
  const focusNode = $derived(graph && dbt.focus ? graph.nodes.find((n) => n.path && FOLLOW.includes(n.type) && (dbt.focus === n.path || dbt.focus.endsWith('/' + n.path))) : undefined);
  const focusName = $derived(focusNode?.name || '');
  // Following: the box is rewritten from the template whenever another model opens (1+a+1 -> 1+b+1,
  // keeping the levels typed). Pinned: the box keeps what was typed. Typing never triggers a rewrite.
  $effect(() => {
    const name = focusName, pinned = prefs.pinned;
    untrack(() => { if (!pinned && name) input = fromTemplate(prefs.tpl, name); });
  });
  const selector = $derived(input.trim() || (focusName && !prefs.pinned ? fromTemplate(prefs.tpl, focusName) : ''));
  // A typed selector holding the active model's name follows (its levels become the template); one without it is pinned.
  function typed() {
    const s = input.trim();
    if (s) {
      const t = toTemplate(s, focusName);
      if (t) { prefs.tpl = t; prefs.pinned = false; } else { prefs.selector = s; prefs.pinned = true; }
    }
    persist();
  }
  function setPinned(on: boolean) {
    if (on) { prefs.selector = selector; prefs.pinned = true; input = selector; }
    else { prefs.pinned = false; if (focusName) input = fromTemplate(prefs.tpl, focusName); }
    persist();
  }
  const typesKey = $derived([...prefs.types].sort().join(','));

  async function load() {
    try {
      const r = await fetch(DBT_API + 'graph?types=' + encodeURIComponent(typesKey), { cache: 'no-cache' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      graph = j; err = '';
    } catch (e) { err = (e as Error).message; }
  }
  $effect(() => { void typesKey; if (visible && dbt.state === 'ready') load(); });

  // The engine evaluates the selector (full dbt syntax, as `dbt ls` would); the last good answer stays
  // on screen while the next one is in flight, so typing does not flicker the canvas.
  let picked = $state<Set<string> | null>(null);
  let pickedFor = '';
  let selErr = $state('');
  $effect(() => {
    const s = selector, gen = graph?.gen;
    if (!visible || dbt.state !== 'ready' || !s) { picked = null; selErr = ''; return; }
    void gen;
    const { select, exclude } = splitSelector(s);
    const ac = new AbortController();
    const t = setTimeout(async () => {
      try {
        const r = await fetch(DBT_API + 'select?select=' + encodeURIComponent(select) + '&exclude=' + encodeURIComponent(exclude), { signal: ac.signal, cache: 'no-cache' });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || r.statusText);
        pickedFor = s; picked = new Set(j.ids); selErr = '';
      } catch (e) { if (!ac.signal.aborted) { selErr = (e as Error).message; picked = null; } }
    }, 250);
    return () => { clearTimeout(t); ac.abort(); };
  });

  const shown = $derived.by(() => {
    if (!graph || !selector || !picked) return null;
    const ids = picked;
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    return { sel: pickedFor, nodes: [...ids].map((id) => byId.get(id)!).filter(Boolean), edges: graph.edges.filter(([a, b]) => ids.has(a) && ids.has(b)) };
  });

  // laid names the selector and types the current positions were laid out for. The fit keys on it, not
  // on the selector text: the selector changes ~250 ms before the engine answers, and fitting then would
  // fit the previous model's graph and skip the new one.
  let worker: Worker | null = null, ticket = 0;
  let laid = $state('');
  $effect(() => {
    const s = shown;
    if (!s) return;
    const key = s.sel, lk = key + '|' + typesKey;
    const mine = ++ticket;
    (async () => {
      if (s.nodes.length > 2000 && (await choice('Draw ' + s.nodes.length + ' nodes? Large graphs are slow to lay out.', ['Draw', 'Cancel'], { key: 'dbt-lineage-big' })) !== 'Draw') return;
      worker ||= new Worker(new URL('../../../lib/dbt/lineage-worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => {
        if (mine !== ticket) return;
        const saved = prefs.pos[key] || {};
        pos = { ...e.data.pos, ...Object.fromEntries(Object.entries(saved).filter(([id]) => id in e.data.pos)) };
        layoutMs = e.data.ms;
        laid = lk;
      };
      worker.postMessage({ ids: s.nodes.map((n) => n.id), edges: s.edges.map(([a, b]) => [a, b]), w: { ...widths }, h: H });
    })();
  });
  $effect(() => () => worker?.terminate());

  function persist() { savePrefs(dbt.workspace, $state.snapshot(prefs) as typeof prefs); }
  function toggleType(t: string) { prefs.types = prefs.types.includes(t) ? prefs.types.filter((x) => x !== t) : [...prefs.types, t]; persist(); }
  function resetLayout() { delete prefs.pos[shown?.sel ?? selector]; persist(); graph = graph && { ...graph }; }
  function open(n: GNode) { if (n.path) openDbtPath(n.path); }

  // Dragging a card moves only that card; each edge path reads its two endpoints, so only the dragged node's edges redraw.
  let drag: { id?: string; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null = null;
  function down(e: PointerEvent, id?: string) {
    if (e.button !== 0) return;
    e.stopPropagation();
    root?.focus({ preventScroll: true });
    try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch {}
    const [ox, oy] = id ? pos[id] : [view.x, view.y];
    drag = { id, sx: e.clientX, sy: e.clientY, ox, oy, moved: false };
    menu = null;
  }
  function move(e: PointerEvent) {
    if (!drag) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    drag.moved = true;
    if (drag.id) pos[drag.id] = [Math.round(drag.ox + dx / view.k), Math.round(drag.oy + dy / view.k)];
    else view = { x: drag.ox + dx, y: drag.oy + dy, k: view.k };
  }
  // A press without movement is a click: on a card it highlights that node's whole chain, on the canvas it clears.
  function up() {
    if (drag && !drag.moved) sel = drag.id || '';
    else if (drag?.id && pos[drag.id]) { touchPos(prefs, shown?.sel ?? selector)[drag.id] = pos[drag.id]; persist(); }
    drag = null;
  }
  let menu = $state<{ x: number; y: number; n: GNode } | null>(null);
  let opts = $state(false);
  let typesOpen = $state(false);
  // Toolbar zoom: about the canvas centre, same limits as the wheel.
  function zoom(f: number) {
    if (!vp) return;
    const k = Math.min(3, Math.max(0.1, view.k * f)), mx = vp.clientWidth / 2, my = vp.clientHeight / 2;
    view = { x: mx - ((mx - view.x) * k) / view.k, y: my - ((my - view.y) * k) / view.k, k };
  }
  function ctx(e: MouseEvent, n: GNode) {
    e.preventDefault(); e.stopPropagation();
    const r = vp!.getBoundingClientRect();
    menu = { x: Math.min(e.clientX - r.left, r.width - 210), y: Math.min(e.clientY - r.top, r.height - 300), n };
  }
  const sname = (n: GNode) => (n.type === 'source' && n.src ? 'source:' + n.src + '.' + n.name : n.name);
  function refocus(s: string) { input = s; sel = ''; typed(); menu = null; }
  async function previewNode(n: GNode) {
    menu = null;
    if (!n.path) return;
    const path = (dbt.workspace ? dbt.workspace.replace(/\/$/, '') + '/' : '') + n.path;
    try {
      const r = await fetch('/api/file?path=' + encodeURIComponent(path));
      const t = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
      const text = typeof t === 'string' ? t : t.content ?? t.text ?? '';
      open(n); requestPreview(n.path, text, '', n.name);
    } catch (e) { err = (e as Error).message; }
  }
  // Opens the model, waits until its tab is mounted (a mounted model tab sets dbt.focus to its path, in
  // the same flush that registers its listener), then asks that tab for its compiled pane. A fixed delay
  // missed tabs that took longer to open.
  async function compiled(n: GNode) {
    menu = null;
    const p = n.path;
    if (!p) return;
    open(n);
    const mounted = () => !!dbt.focus && (dbt.focus === p || dbt.focus.endsWith('/' + p));
    for (const t0 = Date.now(); !mounted() && Date.now() - t0 < 15000; ) await new Promise((r) => setTimeout(r, 50));
    if (!mounted()) { toastError('Show compiled SQL: ' + n.name + ' did not open'); return; }
    await tick();
    window.dispatchEvent(new CustomEvent('gmd:dbt-show-compiled', { detail: { path: p } }));
  }
  function copy(s: string) { menu = null; navigator.clipboard?.writeText(s).catch(() => {}); }
  function setOpt(k: 'showMat' | 'showTags', v: boolean) { prefs[k] = v; persist(); }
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
  // The Fit button shows every card however small. The automatic fit after a layout stops at
  // MIN_AUTO so names stay readable in a short bottom panel, and centres the focused model instead.
  const MIN_AUTO = 0.75;
  function fit(auto = false) {
    if (!vp || !shown?.nodes.length) return;
    const ps = shown.nodes.filter((n) => pos[n.id]).map((n) => [pos[n.id][0], pos[n.id][1], wOf(n.id)]);
    if (!ps.length) return;
    const x0 = Math.min(...ps.map((p) => p[0])), y0 = Math.min(...ps.map((p) => p[1]));
    const x1 = Math.max(...ps.map((p) => p[0] + p[2])), y1 = Math.max(...ps.map((p) => p[1])) + H;
    const k = Math.min(1.5, (vp.clientWidth - 40) / (x1 - x0), (vp.clientHeight - 40) / (y1 - y0));
    const c = auto && k < MIN_AUTO ? (focusNode && pos[focusNode.id] && [...pos[focusNode.id], wOf(focusNode.id)]) || ps[0] : null;
    view = c ? { x: vp.clientWidth / 2 - (c[0] + (c[2] ?? W) / 2) * MIN_AUTO, y: vp.clientHeight / 2 - (c[1] + H / 2) * MIN_AUTO, k: MIN_AUTO } : { x: Math.max(20, (vp.clientWidth - (x1 - x0) * k) / 2) - x0 * k, y: Math.max(20, (vp.clientHeight - (y1 - y0) * k) / 2) - y0 * k, k };
  }
  // Fit once per new layout or newly opened model; a manual pan or zoom stays until the next one.
  // Waits while the canvas is hidden (zero size), then fits when it is shown.
  let fitted = '';
  $effect(() => {
    const k = laid + '|' + (focusNode?.id || '');
    if (!laid || !visible || !vp?.clientWidth || fitted === k || !Object.keys(pos).length) return;
    fitted = k; untrack(() => fit(true));
  });

  // The clicked node plus every ancestor and descendant in the drawn graph.
  const near = $derived.by(() => {
    if (!sel || !shown || !shown.nodes.some((n) => n.id === sel)) return null;
    const up = new Map<string, string[]>(), dn = new Map<string, string[]>();
    for (const [a, b] of shown.edges) { (dn.get(a) || dn.set(a, []).get(a)!).push(b); (up.get(b) || up.set(b, []).get(b)!).push(a); }
    const s = new Set([sel]);
    for (const m of [up, dn]) { const q = [sel]; while (q.length) for (const x of m.get(q.pop()!) || []) if (!s.has(x)) { s.add(x); q.push(x); } }
    return s;
  });
  function edgePath(ia: string, ib: string) {
    const a = pos[ia], b = pos[ib];
    if (!a || !b) return '';
    const x1 = a[0] + wOf(ia), y1 = a[1] + H / 2, x2 = b[0], y2 = b[1] + H / 2, c = Math.max(30, Math.abs(x2 - x1) / 2);
    return 'M' + x1 + ',' + y1 + ' C' + (x1 + c) + ',' + y1 + ' ' + (x2 - c) + ',' + y2 + ' ' + (x2 - 1) + ',' + y2;
  }
  const label = (n: GNode) => n.label || (n.type === 'source' && n.src ? n.src + '.' + n.name : n.name);
  // Cards grow to fit their full name (and tag row) so a title is never cut; W is the floor.
  // 66 = 2x12 padding + 30 type tile + 10 gap + 2 border.
  let measure: CanvasRenderingContext2D | null = null;
  function cardW(n: GNode): number {
    measure ||= document.createElement('canvas').getContext('2d');
    if (!measure) return W;
    const cs = vp ? getComputedStyle(vp) : null, fam = cs?.fontFamily || 'sans-serif';
    measure.font = '500 ' + (cs?.fontSize || '13px') + ' ' + fam;
    let t = measure.measureText(label(n)).width;
    if (prefs.showTags && n.tags?.length) {
      measure.font = '9.5px ' + fam;
      t = Math.max(t, n.tags.reduce((s, g) => s + measure!.measureText(g).width + 11, -3));
    }
    return Math.max(W, Math.ceil(66 + t + 6));
  }
  let widths = $derived<Record<string, number>>(shown ? Object.fromEntries(shown.nodes.map((n) => [n.id, cardW(n)])) : {});
  const wOf = (id: string) => widths[id] ?? W;
  // Find over the drawn cards: a name substring ranks first, then the letters in order (fct_tsk finds
  // fct_tasks). Enter centres and highlights the current match; Enter again or Down moves to the next.
  let root: HTMLDivElement | undefined = $state();
  let findOpen = $state(false), findQ = $state(''), findI = $state(0), findAt = '';
  let findEl: HTMLInputElement | undefined = $state();
  function fuzzy(s: string, q: string) { let i = 0; for (const ch of s) if (ch === q[i]) i++; return i === q.length; }
  const hits = $derived.by(() => {
    const q = findQ.trim().toLowerCase();
    if (!q || !shown) return [];
    const r: [number, GNode][] = [];
    for (const n of shown.nodes) {
      if (!pos[n.id]) continue;
      const s = (label(n) + ' ' + n.name).toLowerCase(), at = s.indexOf(q);
      if (at >= 0) r.push([at, n]); else if (fuzzy(s, q)) r.push([1000, n]);
    }
    return r.sort((a, b) => a[0] - b[0] || pos[a[1].id][0] - pos[b[1].id][0] || pos[a[1].id][1] - pos[b[1].id][1]).map((x) => x[1]);
  });
  const hitIds = $derived(new Set(hits.map((n) => n.id)));
  const curHit = $derived(hits.length ? hits[Math.min(findI, hits.length - 1)] : undefined);
  function openFind() { findOpen = true; tick().then(() => { findEl?.focus(); findEl?.select(); }); }
  function closeFind() { findOpen = false; findQ = ''; findI = 0; findAt = ''; root?.focus({ preventScroll: true }); }
  function centre(id: string) {
    if (!vp || !pos[id]) return;
    const k = Math.min(1.5, Math.max(view.k, MIN_AUTO)), p = pos[id];
    view = { x: vp.clientWidth / 2 - (p[0] + wOf(id) / 2) * k, y: vp.clientHeight / 2 - (p[1] + H / 2) * k, k };
    sel = id;
  }
  function step(d: number) {
    if (!hits.length) return;
    const i = Math.min(findI, hits.length - 1);
    findI = findAt === hits[i].id ? (i + d + hits.length) % hits.length : i;
    findAt = hits[findI].id; centre(findAt);
  }
  function findKey(e: KeyboardEvent) {
    if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); step(e.shiftKey || e.key === 'ArrowUp' ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); }
  }
  // Keys while the canvas has focus (a click on it gives it focus): Ctrl/Cmd+F or / opens find, Escape
  // leaves the maximised view.
  function rootKey(e: KeyboardEvent) {
    if (e.target instanceof HTMLInputElement && e.target !== findEl && e.key !== 'Escape') return;
    if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') || (e.key === '/' && !(e.target instanceof HTMLInputElement))) { e.preventDefault(); e.stopPropagation(); openFind(); }
    else if (e.key === 'Escape' && max && !findOpen) { e.preventDefault(); e.stopPropagation(); setMax(false); }
  }

  // Maximise: the canvas covers the window (the bottom panel can also be dragged taller), refits, and
  // Escape or the same button restores it.
  let max = $state(false);
  // The refit waits for the viewport's new size (a ResizeObserver), not a frame: the fixed layout can land later.
  let refit = false;
  function setMax(on: boolean) { max = on; refit = true; if (on) root?.focus({ preventScroll: true }); }
  $effect(() => {
    if (!vp) return;
    const ro = new ResizeObserver(() => { if (refit && vp?.clientWidth) { refit = false; fit(true); } });
    ro.observe(vp);
    return () => ro.disconnect();
  });

  // Export the drawn graph as it is laid out (dragged positions, highlight and card options included).
  let exportOpen = $state(false);
  function exportSvg() {
    if (!shown || !vp) return null;
    const cs = getComputedStyle(vp), bgEl = root ? getComputedStyle(root) : cs;
    let bg = bgEl.backgroundColor;
    for (let el: Element | null = root || null; el && (!bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent'); el = el.parentElement) bg = getComputedStyle(el).backgroundColor;
    const cards = shown.nodes.filter((n) => pos[n.id]).map((n) => ({ id: n.id, label: label(n), type: n.type, x: pos[n.id][0], y: pos[n.id][1], w: wOf(n.id), tags: n.tags, mat: n.mat, dim: !!near && !near.has(n.id), focus: n.id === focusNode?.id, picked: n.id === sel }));
    if (!cards.length) return null;
    const edges = shown.edges.map((e) => ({ d: edgePath(e[0], e[1]), dash: !!e[2], hot: !!near && near.has(e[0]) && near.has(e[1]), dim: !!near && !(near.has(e[0]) && near.has(e[1])) }));
    return lineageSvg({ cards, edges, h: H, fg: cs.color, bg: bg && bg !== 'rgba(0, 0, 0, 0)' ? bg : '#1e1e1e', font: cs.fontFamily || 'sans-serif', showTags: prefs.showTags, showMat: prefs.showMat });
  }
  const fileBase = () => 'lineage-' + (shown?.sel || 'graph').replace(/[^\w+.-]+/g, '_').slice(0, 80);
  async function doExport(kind: 'svg' | 'png' | 'copy') {
    exportOpen = false;
    const r = exportSvg();
    if (!r) return;
    try {
      if (kind === 'svg') return download(new Blob([r.svg], { type: 'image/svg+xml' }), fileBase() + '.svg');
      const png = await svgToPng(r.svg, r.w, r.h, 2);
      if (kind === 'png') return download(png, fileBase() + '.png');
      // Browsers expose the image clipboard only on HTTPS or localhost; over plain http on a LAN name it is undefined.
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
        download(png, fileBase() + '.png');
        return toastInfo('Copying images needs HTTPS or localhost, so the PNG was downloaded instead', { timeout: 5000 });
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      toastInfo('Lineage image copied', { timeout: 2500 });
    } catch (e) { toastError('Export failed: ' + (e as Error).message); }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_static_element_interactions -->
<div class="lin" class:max bind:this={root} tabindex="-1" onkeydown={rootKey}>
  {#if findOpen}
    <div class="find" role="search" onpointerdown={(e) => e.stopPropagation()}>
      <input bind:this={findEl} bind:value={findQ} oninput={() => { findI = 0; findAt = ''; }} onkeydown={findKey} placeholder="Find a drawn node" spellcheck="false" aria-label="Find a drawn node" />
      <span class="cnt muted">{findQ.trim() ? (hits.length ? Math.min(findI, hits.length - 1) + 1 + '/' + hits.length : 'no match') : ''}</span>
      <button class="ib" onclick={() => step(-1)} disabled={!hits.length} title="Previous match (Shift+Enter)" aria-label="Previous match">&uarr;</button>
      <button class="ib" onclick={() => step(1)} disabled={!hits.length} title="Next match (Enter)" aria-label="Next match">&darr;</button>
      <button class="ib" onclick={closeFind} title="Close (Escape)" aria-label="Close find">&times;</button>
    </div>
  {/if}
  <!-- Floating toolbar, bottom right of the canvas, as in the dbt VS Code extension. -->
  <div class="bar" role="toolbar" tabindex="-1" onpointerdown={(e) => e.stopPropagation()}>
    <svg class="srch" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 10.5 14 14" stroke="currentColor" stroke-width="1.5"/></svg>
    <button class="ib pin" class:on={prefs.pinned} onclick={() => setPinned(!prefs.pinned)} title={prefs.pinned ? 'Pinned: this selector stays when another model opens. Click to follow the active model again' + (focusName ? ' (' + fromTemplate(prefs.tpl, focusName) + ')' : '') : 'Following the active model: opening another model rewrites the selector, keeping its levels. Click to pin this selector'} aria-label={prefs.pinned ? 'Unpin selector' : 'Pin selector'} aria-pressed={prefs.pinned}><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M10 1.5 14.5 6l-1.6.6-2.6 2.6.3 3.2-1.4 1.4L6.4 11 2.5 14.9 1.1 13.5 5 9.6 2.2 6.8l1.4-1.4 3.2.3 2.6-2.6Z" fill={prefs.pinned ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg></button>
    <input class="sel" bind:value={input} oninput={typed} placeholder={focusName && !prefs.pinned ? fromTemplate(prefs.tpl, focusName) : 'dbt selector, e.g. 1+my_model+1 tag:daily --exclude config.materialized:view'} spellcheck="false" title={'Opening a model rewrites the model name and keeps the levels (2+a+3 -> 2+b+3); a selector without the active model in it is pinned. dbt node selection, evaluated by dbt as `dbt ls --select ... --exclude ...` would: space = union, comma = intersection, methods (tag:, path:, resource_type:, package:, source:, exposure:, config.materialized:, fqn:, ...), graph operators (+, N+, +N, @), --exclude, --selector name'} />
    <span class="optw">
      <button class:on={prefs.types.join(',') !== DEFAULT_TYPES.join(',')} onclick={() => { typesOpen = !typesOpen; opts = false; }} title="Resource types to draw">Types</button>
      {#if typesOpen}
        <div class="pop" role="menu">
          {#each ALL_TYPES as t}
            <label class="ty"><input type="checkbox" checked={prefs.types.includes(t)} onchange={() => toggleType(t)} /><b>{t.replace('_', ' ')}</b></label>
          {/each}
          {#if prefs.types.join(',') !== DEFAULT_TYPES.join(',')}<button onclick={() => { prefs.types = [...DEFAULT_TYPES]; persist(); }}>Default types</button>{/if}
        </div>
      {/if}
    </span>
    <span class="optw">
      <button class:on={prefs.showMat || prefs.showTags} onclick={() => { opts = !opts; typesOpen = false; }} title="Show materialization and tags on cards" aria-label="Show on cards"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5Z" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg></button>
      {#if opts}
        <div class="pop" role="menu">
          <label><input type="checkbox" checked={prefs.showMat} onchange={(e) => setOpt('showMat', e.currentTarget.checked)} /><b>Materialization</b><small>Show node materializations</small></label>
          <label><input type="checkbox" checked={prefs.showTags} onchange={(e) => setOpt('showTags', e.currentTarget.checked)} /><b>Tags</b><small>Show node tags</small></label>
        </div>
      {/if}
    </span>
    <button class="ib" class:on={findOpen} onclick={() => (findOpen ? closeFind() : openFind())} title="Find a drawn node (Ctrl+F or / on the canvas): Enter centres and highlights it" aria-label="Find node"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 10.5 14 14" stroke="currentColor" stroke-width="1.5"/><path d="M5 7h4" stroke="currentColor" stroke-width="1.2"/></svg></button>
    <button class="ib" onclick={() => zoom(1.25)} title="Zoom in" aria-label="Zoom in">+</button>
    <button class="ib" onclick={() => zoom(0.8)} title="Zoom out" aria-label="Zoom out">&minus;</button>
    <button onclick={() => fit()} title="Zoom to show every card">Fit</button>
    <button onclick={resetLayout} title="Forget dragged positions for this selector">Reset</button>
    <span class="optw">
      <button class="ib" class:on={exportOpen} disabled={!shown?.nodes.length} onclick={() => { exportOpen = !exportOpen; opts = false; typesOpen = false; }} title="Export the drawn graph as an image" aria-label="Export image"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 11v2.5h11V11" fill="none" stroke="currentColor" stroke-width="1.4"/></svg></button>
      {#if exportOpen}
        <div class="pop exp" role="menu">
          <button onclick={() => doExport('png')}>Download PNG</button>
          <button onclick={() => doExport('svg')}>Download SVG</button>
          <button onclick={() => doExport('copy')}>Copy PNG to clipboard</button>
        </div>
      {/if}
    </span>
    <button class="ib" class:on={max} onclick={() => setMax(!max)} title={max ? 'Restore (Escape)' : 'Maximise the canvas to the whole window'} aria-label={max ? 'Restore canvas' : 'Maximise canvas'} aria-pressed={max}><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">{#if max}<path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" fill="none" stroke="currentColor" stroke-width="1.4"/>{:else}<path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" fill="none" stroke="currentColor" stroke-width="1.4"/>{/if}</svg></button>
    <button class="ib" onclick={() => load()} title="Reload the graph from dbt" aria-label="Refresh"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3" fill="none" stroke="currentColor" stroke-width="1.4"/></svg></button>
  </div>
  <div class="stat">
    <span class="muted">{shown ? shown.nodes.length + ' of ' + graph?.nodes.length + ' nodes' : ''}{layoutMs != null ? ', layout ' + layoutMs + ' ms' : ''}{sel ? ' (click empty canvas to clear highlight)' : ''}</span>
  </div>
  {#if dbt.state !== 'ready'}
    <p class="muted pad">{dbtWaitText('lineage')}</p>
  {:else if err}
    <p class="err pad">Could not load lineage: {err}</p>
  {:else if !selector}
    <p class="muted pad">Open a dbt model, or type a selector.</p>
  {:else if selErr}
    <p class="err pad">Selector error: {selErr}</p>
  {:else if shown && !shown.nodes.length}
    <p class="muted pad">Nothing matches {selector} with the selected types.</p>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="vp" bind:this={vp} style="background-position: {view.x}px {view.y}px; background-size: {18 * view.k}px {18 * view.k}px" onpointerdown={(e) => down(e)} onpointermove={move} onpointerup={up} onpointercancel={up} oncontextmenu={(e) => e.preventDefault()}>
    {#if shown}
      <div class="world" style="transform: translate({view.x}px, {view.y}px) scale({view.k})">
        <svg class="edges" width="1" height="1">
          <defs><marker id="lin-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M1,1 L7,4 L1,7" class="arr" /></marker></defs>
          {#each shown.edges as e (e[0] + '>' + e[1])}
            <path d={edgePath(e[0], e[1])} marker-end="url(#lin-arrow)" class:dash={e[2]} class:hot={near && near.has(e[0]) && near.has(e[1])} class:dim={near && !(near.has(e[0]) && near.has(e[1]))} />
          {/each}
        </svg>
        {#each shown.nodes as n (n.id)}
          {#if pos[n.id]}
            {@const ic = dbtIcon(n.type)}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div class="card" data-id={n.id} class:focus={n.id === focusNode?.id} class:picked={n.id === sel} class:dim={near && !near.has(n.id)} class:hit={hitIds.has(n.id)} class:cur={n.id === curHit?.id} class:miss={hits.length > 0 && !hitIds.has(n.id)} style="--tc: {ic.color}; --tile: {ic.tile}; width: {wOf(n.id)}px; transform: translate({pos[n.id][0]}px, {pos[n.id][1]}px)" title="{n.id}{n.path ? '\n' + n.path : ''}\nClick to highlight lineage, double-click to open, right-click for actions" onpointerdown={(e) => down(e, n.id)} ondblclick={() => open(n)} oncontextmenu={(e) => ctx(e, n)}>
              <span class="ic">{@html ic.svg}<i>{ic.abbr}</i></span>
              <span class="txt"><span class="nm">{label(n)}</span>{#if prefs.showTags && n.tags?.length}<span class="tags">{#each n.tags as t}<em>{t}</em>{/each}</span>{/if}</span>
              {#if prefs.showMat && n.mat}{@const mp = matPill(n.mat)}<span class="mat" style="background: {mp.bg}; border-color: {mp.border}">{mp.label}</span>{/if}
            </div>
          {/if}
        {/each}
      </div>
    {/if}
    {#if menu}
      {@const n = menu.n}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <div class="menu" role="menu" tabindex="-1" style="left: {menu.x}px; top: {menu.y}px" onpointerdown={(e) => e.stopPropagation()}>
        <button disabled={!n.path} onclick={() => { menu = null; open(n); }}>Open file</button>
        {#if n.type === 'model' || n.type === 'snapshot' || n.type === 'analysis'}
          <button onclick={() => compiled(n)}>Show compiled SQL</button>
          <button onclick={() => previewNode(n)}>Preview</button>
        {/if}
        <hr />
        <button onclick={() => refocus('+' + sname(n) + '+')}>Refocus on node</button>
        <button onclick={() => refocus('+' + sname(n))}>Show upstream</button>
        <button onclick={() => refocus(sname(n) + '+')}>Show downstream</button>
        <button onclick={() => { sel = n.id; menu = null; }}>Highlight lineage</button>
        <hr />
        <button onclick={() => copy(n.name)}>Copy name</button>
        <button onclick={() => copy(n.id)}>Copy unique id</button>
        {#if n.path}<button onclick={() => copy(n.path)}>Copy path</button>{/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .lin { position: relative; display: flex; flex-direction: column; height: 100%; font-size: 12px; outline: none; }
  .lin.max { position: fixed; inset: 0; z-index: 1000; height: auto; background: var(--bg, var(--bg-1, #1e1e1e)); }
  .find { position: absolute; left: 10px; top: 8px; z-index: 26; display: flex; gap: 4px; align-items: center; padding: 4px 6px; border-radius: 8px; background: var(--bg-1, #1e1e1e); border: 1px solid color-mix(in srgb, currentColor 22%, transparent); box-shadow: 0 4px 16px rgba(0, 0, 0, .25); }
  .find input { font: inherit; width: 200px; background: transparent; color: inherit; border: 0; outline: none; padding: 3px 6px; }
  .find .cnt { min-width: 52px; font-size: 11px; }
  .pop.exp { min-width: 190px; display: flex; flex-direction: column; } .pop.exp > button { text-align: left; border: 0; background: none; padding: 5px 10px; margin: 0; border-radius: 4px; }
  .pop.exp > button:hover { background: color-mix(in srgb, var(--accent, #4f9fe0) 25%, transparent); }
  .card.hit { box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #4f9fe0) 60%, transparent); }
  .card.cur { box-shadow: 0 0 0 2px var(--accent, #4f9fe0), 0 3px 10px rgba(0, 0, 0, .3); }
  .card.miss { opacity: .4; }
  .bar { position: absolute; right: 12px; bottom: 12px; z-index: 25; display: flex; gap: 4px; align-items: center; max-width: calc(100% - 24px); padding: 4px 6px; border-radius: 8px; background: var(--bg-1, #1e1e1e); border: 1px solid color-mix(in srgb, currentColor 22%, transparent); box-shadow: 0 4px 16px rgba(0, 0, 0, .25); }
  .srch { flex: none; opacity: .7; margin: 0 2px 0 4px; }
  .sel { font: inherit; font-family: var(--mono, monospace); width: 320px; min-width: 120px; flex: 0 1 auto; background: transparent; color: inherit; border: 0; border-right: 1px solid color-mix(in srgb, currentColor 18%, transparent); padding: 3px 6px; outline: none; }
  .ib { min-width: 26px; padding: 1px 6px; display: inline-flex; align-items: center; justify-content: center; }
  .stat { position: absolute; left: 10px; bottom: 6px; z-index: 5; pointer-events: none; font-size: 11px; }
  .pop .ty { grid-template-columns: auto 1fr; padding: 3px 6px; } .pop .ty b { font-weight: normal; text-transform: capitalize; }
  .pop > button { margin: 4px 6px 2px; }
  button { font: inherit; padding: 1px 8px; background: var(--bg-2, #2a2d2e); color: inherit; border: 1px solid var(--border, #444); border-radius: 3px; cursor: pointer; }
  button.on { border-color: var(--accent, #4f9fe0); }
  .pin.on { color: var(--accent, #4f9fe0); }
  .muted { opacity: .7; } .err { color: #f48771; } .pad { padding: 4px 10px; margin: 0; }
  .optw { position: relative; }
  .pop { position: absolute; z-index: 20; bottom: calc(100% + 8px); right: 0; min-width: 220px; padding: 6px; border-radius: 8px; background: var(--bg-1, #1e1e1e); border: 1px solid color-mix(in srgb, currentColor 22%, transparent); box-shadow: 0 6px 24px rgba(0, 0, 0, .3); }
  .pop label { display: grid; grid-template-columns: auto 1fr; column-gap: 8px; padding: 5px 6px; border-radius: 5px; cursor: pointer; }
  .pop label:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
  .pop input { grid-row: span 2; margin: 2px 0 0; } .pop small { opacity: .65; }
  .vp { position: relative; flex: 1; overflow: hidden; cursor: grab; touch-action: none; background-image: radial-gradient(color-mix(in srgb, currentColor 16%, transparent) 1px, transparent 1.2px); }
  .world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
  .edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
  path { fill: none; stroke: color-mix(in srgb, currentColor 42%, transparent); stroke-width: 1.2; }
  path.arr { stroke-width: 1.3; }
  path.dash { stroke-dasharray: 5 4; } path.dim { opacity: .12; } path.hot { stroke: color-mix(in srgb, currentColor 85%, transparent); stroke-width: 1.6; }
  .card { position: absolute; left: 0; top: 0; width: 230px; height: 52px; box-sizing: border-box; display: flex; align-items: center; gap: 10px; padding: 0 12px; border-radius: 6px; background: var(--bg-1, #1e1e1e); border: 1px solid color-mix(in srgb, currentColor 18%, transparent); box-shadow: 0 1px 2px rgba(0, 0, 0, .18); cursor: pointer; user-select: none; white-space: nowrap; transition: opacity .12s; }
  .card:hover { border-color: color-mix(in srgb, currentColor 40%, transparent); }
  .card.focus { border-color: color-mix(in srgb, currentColor 70%, transparent); box-shadow: 0 0 0 1px color-mix(in srgb, currentColor 40%, transparent), 0 3px 10px rgba(0, 0, 0, .3); }
  .card.picked { border-color: var(--tc); box-shadow: 0 0 0 1px var(--tc), 0 3px 10px rgba(0, 0, 0, .3); }
  .card.dim { opacity: .22; }
  .ic { flex: none; width: 30px; height: 32px; border-radius: 4px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1px; background: var(--tile); color: #1c1a19; }
  .ic i { font-style: normal; font-size: 8px; font-weight: 600; letter-spacing: .3px; font-family: var(--mono, monospace); }
  .txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .nm { font-weight: 500; }
  .tags { display: flex; gap: 3px; overflow: hidden; } .tags em { font-style: normal; font-size: 9.5px; padding: 0 4px; border-radius: 3px; background: color-mix(in srgb, currentColor 12%, transparent); opacity: .85; }
  .mat { position: absolute; right: 8px; top: -9px; font-size: 9.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .4px; padding: 1px 6px; border-radius: 6px; border: 1px solid; color: #f6f6f6; }
  .menu { position: absolute; z-index: 30; min-width: 200px; padding: 4px; border-radius: 8px; background: var(--bg-1, #1e1e1e); border: 1px solid color-mix(in srgb, currentColor 22%, transparent); box-shadow: 0 8px 28px rgba(0, 0, 0, .35); display: flex; flex-direction: column; }
  .menu button { text-align: left; border: 0; background: none; padding: 5px 10px; border-radius: 4px; }
  .menu button:hover:not(:disabled) { background: color-mix(in srgb, var(--accent, #4f9fe0) 25%, transparent); }
  .menu button:disabled { opacity: .45; cursor: default; }
  .menu hr { border: 0; border-top: 1px solid color-mix(in srgb, currentColor 15%, transparent); margin: 3px 4px; width: auto; }
</style>
