<script lang="ts">
  // The roadmaps view: Today on top, then either the roadmap list or one
  // roadmap as sections of nodes with their states, and the node drawer.
  import { onMount } from 'svelte';
  import type { HomeExercise } from '../../../lib/exercises-home.svelte';
  import { rm, loadToday, loadList, openRoadmap, openNode, lookOf, LOOKS, sectionsOf, type Look, type TodaySuggestion } from '../../../lib/roadmaps.svelte';
  import TodayPanel from './TodayPanel.svelte';
  import NodeDrawer from './NodeDrawer.svelte';

  let { onOpenExercise }: { onOpenExercise: (i: HomeExercise) => void } = $props();

  onMount(() => {
    if (!rm.today.data) void loadToday();
    if (!rm.list.data) void loadList();
  });

  const open = $derived(rm.openId && rm.open.data?.roadmap.id === rm.openId ? rm.open.data : null);
  const sections = $derived(open ? sectionsOf(open.roadmap) : []);
  const learner = $derived(new Map((open?.view.nodes ?? []).map((n) => [n.id, n])));
  const frontier = $derived(new Set(open?.view.frontier ?? []));
  const titles = $derived(new Map((open?.roadmap.nodes ?? []).map((n) => [n.id, n.title])));
  const looks = $derived(new Map(sections.flatMap((s) => [
    [s.head.id, lookOf(learner.get(s.head.id), frontier, false)] as const,
    ...s.rows.map((r) => [r.node.id, lookOf(learner.get(r.node.id), frontier, r.leaf)] as const),
  ])));
  const counts = $derived.by(() => {
    const c: Partial<Record<Look, number>> = {};
    for (const l of looks.values()) c[l] = (c[l] ?? 0) + 1;
    return c;
  });
  const drawerNode = $derived(open?.roadmap.nodes.find((n) => n.id === rm.nodeId) ?? null);

  let lastChip: HTMLElement | null = null;
  function pick(id: string, el: HTMLElement) {
    lastChip = el;
    void openNode(id);
  }
  function closeDrawer() {
    void openNode(null);
    lastChip?.focus();
  }
  async function fromToday(s: TodaySuggestion) {
    if (rm.openId !== s.roadmap || !open) await openRoadmap(s.roadmap);
    void openNode(s.id);
  }
</script>

{#snippet chip(id: string, title: string, look: Look, depth: number, kind: string)}
  <button type="button" class="chip look-{look} kind-{kind}" class:sel={rm.nodeId === id} class:front={frontier.has(id)}
    style="margin-left: {depth * 14}px" aria-label="{title}, {LOOKS[look].label}{frontier.has(id) ? ', next up' : ''}" aria-expanded={rm.nodeId === id}
    onclick={(e) => pick(id, e.currentTarget)}>
    <i class="codicon codicon-{LOOKS[look].icon}" aria-hidden="true"></i>
    <span class="t">{title}</span>
  </button>
{/snippet}

<div class="roadmaps">
  <TodayPanel onPick={(s) => void fromToday(s)} />

  {#if !rm.openId}
    <div class="bar">
      <strong><i class="codicon codicon-map" aria-hidden="true"></i> Roadmaps</strong>
      <button type="button" class="icon-btn" aria-label="Refresh roadmaps" title="Refresh roadmaps" disabled={rm.list.loading} onclick={() => void loadList()}>
        <i class="codicon codicon-refresh" class:codicon-modifier-spin={rm.list.loading} aria-hidden="true"></i>
      </button>
    </div>
    {#if rm.list.error}
      <p class="notice bad" role="alert"><i class="codicon codicon-error" aria-hidden="true"></i> Could not load roadmaps: {rm.list.error} <button type="button" onclick={() => void loadList()}>Try again</button></p>
    {:else if !rm.list.data}
      <p class="muted"><i class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></i> Loading roadmaps…</p>
    {:else if !rm.list.data.length}
      <p class="empty"><strong>No roadmaps yet</strong><br />Ask your agent to write one for what you are learning; it appears here.</p>
    {:else}
      <ul class="list">
        {#each rm.list.data as r (r.id)}
          <li>
            <button type="button" class="row" onclick={() => void openRoadmap(r.id)} aria-label="Open roadmap {r.title}">
              <span class="t">{r.title}</span>
              <span class="muted">{r.nodes} nodes · {r.progress.done} marked done · {r.progress.learning} learning</span>
              <i class="codicon codicon-chevron-right" aria-hidden="true"></i>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    <div class="bar">
      <button type="button" class="icon-btn" aria-label="Back to all roadmaps" title="All roadmaps" onclick={() => { void openRoadmap(null); void loadList(); }}>
        <i class="codicon codicon-arrow-left" aria-hidden="true"></i>
      </button>
      <strong class="grow">{open?.roadmap.title ?? rm.list.data?.find((r) => r.id === rm.openId)?.title ?? rm.openId}</strong>
      <button type="button" class="icon-btn" aria-label="Refresh roadmap" title="Refresh roadmap" disabled={rm.open.loading} onclick={() => void openRoadmap(rm.openId)}>
        <i class="codicon codicon-refresh" class:codicon-modifier-spin={rm.open.loading} aria-hidden="true"></i>
      </button>
    </div>
    {#if rm.open.error}
      {#if rm.open.error.startsWith('no roadmap ')}
        <p class="notice bad" role="alert"><i class="codicon codicon-error" aria-hidden="true"></i> This roadmap no longer exists; it may have been renamed or deleted. <button type="button" onclick={() => { void openRoadmap(null); void loadList(); }}>Back to all roadmaps</button></p>
      {:else}
        <p class="notice bad" role="alert"><i class="codicon codicon-error" aria-hidden="true"></i> Could not load this roadmap: {rm.open.error} <button type="button" onclick={() => void openRoadmap(rm.openId)}>Try again</button></p>
      {/if}
    {:else if !open}
      <p class="muted"><i class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></i> Loading roadmap…</p>
    {:else}
      {#if open.roadmap.summary}<p class="muted">{open.roadmap.summary}</p>{/if}
      {#if sections.length}<div class="legend" aria-label="Legend">
        {#each Object.entries(counts) as [l, n] (l)}
          <span class="look-{l}"><i class="codicon codicon-{LOOKS[l as Look].icon}" aria-hidden="true"></i> {n} {LOOKS[l as Look].label}</span>
        {/each}
        {#if frontier.size}<span title="Prereqs are done: these are the nodes to work on next"><span class="swatch" aria-hidden="true"></span> {frontier.size} next up</span>{/if}
        <span class="muted" title="The difficulty your recent first-try passes suggest">suggested level: {open.view.aim.difficulty}</span>
      </div>{/if}
      {#if !sections.length}<p class="empty">This roadmap has no nodes yet.</p>{/if}
      <!-- Wide panes: map and drawer side by side, the drawer sticky so it stays
           beside the clicked node on a long map. Narrow panes: stacked. -->
      <div class="body" class:with-drawer={!!drawerNode}>
        <div class="map">
          {#each sections as s (s.head.id)}
            <section class="sec" aria-label={s.head.title}>
              {@render chip(s.head.id, s.head.title, looks.get(s.head.id) ?? 'todo', 0, s.head.kind)}
              {#each s.rows as r (r.node.id)}
                {@render chip(r.node.id, r.node.title, looks.get(r.node.id) ?? 'todo', r.depth + 1, r.node.kind)}
              {/each}
            </section>
          {/each}
        </div>
        {#if drawerNode}
          <div class="side">
            <NodeDrawer node={drawerNode} learner={learner.get(drawerNode.id)} look={looks.get(drawerNode.id) ?? 'todo'}
              nodeTitle={(id) => titles.get(id) ?? id} {onOpenExercise} onClose={closeDrawer} />
          </div>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .roadmaps { display: flex; flex-direction: column; gap: 10px; min-width: 0; container-type: inline-size; }
  .body { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  @container (min-width: 640px) {
    .body.with-drawer { display: grid; grid-template-columns: minmax(0, 1fr) minmax(260px, 380px); align-items: start; }
    .side { position: sticky; top: 8px; max-height: calc(100vh - 16px); overflow-y: auto; }
  }
  .bar { display: flex; align-items: center; gap: 8px; }
  .grow { flex: 1; overflow-wrap: anywhere; }
  .list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .row { width: 100%; display: flex; flex-wrap: wrap; gap: 2px 8px; align-items: center; text-align: left; }
  .row .t { font-weight: 600; flex: 1 1 auto; }
  .row .codicon { margin-left: auto; }
  .legend { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; }
  .map { display: flex; flex-direction: column; gap: 10px; }
  .sec { display: flex; flex-direction: column; gap: 3px; }
  .chip { display: flex; align-items: center; gap: 6px; text-align: left; border: 1px solid transparent; border-radius: 4px; padding: 3px 6px; background: none; max-width: 100%; }
  .chip .t { overflow-wrap: anywhere; }
  .chip.kind-milestone { font-weight: 700; }
  .chip.sel { outline: 2px solid var(--accent, #3794ff); }
  .chip.front { border: 2px solid var(--accent, #3794ff); }
  .swatch { display: inline-block; width: 12px; height: 10px; border: 2px solid var(--accent, #3794ff); border-radius: 3px; vertical-align: -1px; }
  .chip:focus-visible { outline: 2px solid var(--focus, #007fd4); }
  /* claimed is dashed and unfilled; mastered is solid: studied is not proven */
  .look-claimed.chip { border: 1px dashed var(--accent, #3794ff); }
  .look-done.chip, .look-due.chip { background: color-mix(in srgb, var(--ok, #89d185) 22%, transparent); }
  .look-rusty.chip { background: repeating-linear-gradient(135deg, color-mix(in srgb, var(--warn, #cca700) 25%, transparent) 0 6px, transparent 6px 12px); }
  .look-learning.chip { background: linear-gradient(90deg, color-mix(in srgb, var(--accent, #3794ff) 18%, transparent) 50%, transparent 50%); }
  .look-locked { opacity: 0.6; }
  .look-skip { opacity: 0.55; text-decoration: line-through; }
  .look-claimed .codicon { color: var(--accent, #3794ff); }
  .look-done .codicon, .look-due .codicon { color: var(--ok, #89d185); }
  .look-rusty .codicon { color: var(--warn, #cca700); }
  .bad { color: var(--danger, #f14c4c); }
</style>
