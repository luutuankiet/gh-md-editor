<script lang="ts">
  // The roadmaps view: Today on top, then either the roadmap list or one
  // roadmap as sections of nodes with their states, and the node drawer.
  import { onMount } from 'svelte';
  import { exercisesOfNode, groupOf, home, type HomeExercise } from '../../../lib/exercises-home.svelte';
  import ExerciseRow from '../learn/ExerciseRow.svelte';
  import { rm, loadToday, loadList, openRoadmap, openNode, lookOf, LOOKS, sectionsOf, nodeName, roadmapName, type Look, type TodaySuggestion } from '../../../lib/roadmaps.svelte';
  import type { LearnerView } from '../../../lib/roadmap-fill';
  import type { Roadmap } from '../../../lib/roadmap';
  import PromptButtons from './PromptButtons.svelte';
  import TodayPanel from './TodayPanel.svelte';
  import NodeDrawer from './NodeDrawer.svelte';
  import RoadmapGraph from './RoadmapGraph.svelte';
  import InfoTip from '../learn/InfoTip.svelte';
  import FilterBar from '../learn/FilterBar.svelte';
  import { emptyFilter, isFiltering, matches, tagCounts, type LearnFilter } from '../../../lib/learn-filter';
  import { activity, focusBy } from '../../../lib/activity.svelte';

  // Graph or Outline: narrow panes (under 480 px) open in Outline; a choice persists.
  const MODE_KEY = 'roadmaps.mode';
  let mode = $state<'graph' | 'outline'>((localStorage.getItem(MODE_KEY) as 'graph' | 'outline' | null) ?? (window.innerWidth < 480 ? 'outline' : 'graph'));
  function setMode(m: 'graph' | 'outline') { mode = m; localStorage.setItem(MODE_KEY, m); }

  // Find a topic: dims the rest; `/` focuses it.
  let toolsEl = $state<HTMLElement | null>(null);
  const findEl = $derived(toolsEl?.querySelector<HTMLInputElement>('input[type=search]') ?? null);
  const STATE_OF: Record<Look, string> = { locked: 'new', todo: 'new', learning: 'learning', claimed: 'done', done: 'done', due: 'due', rusty: 'due', skip: 'skip' };
  const headings = $derived(rm.open.data ? headingsOf(rm.open.data.roadmap) : new Set<string>());
  const nodeItems = $derived((rm.open.data?.roadmap.nodes ?? []).filter((n) => !headings.has(n.id)).map((n) => ({ id: n.id, text: `${n.title} ${n.id}`, tags: n.tags ?? [], state: STATE_OF[looks.get(n.id) ?? 'todo'] })));
  const nodeTags = $derived(tagCounts(nodeItems));
  const dimmed = $derived.by(() => {
    if (!isFiltering(graphFilter) || !rm.open.data) return null;
    return new Set(nodeItems.filter((n) => !matches(graphFilter, n)).map((n) => n.id));
  });
  // Something to practise right here when the suggested topic has no exercise.
  const unstarted = $derived(home.items.find((i) => i.inWorkspace && groupOf(i) === 'new'));
  const matchN = $derived(nodeItems.length - (dimmed?.size ?? 0));
  function nextMatch() { const hit = nodeItems.find((n) => !dimmed?.has(n.id)); if (hit) void openNode(hit.id); }
  function onGlobalKey(e: KeyboardEvent) {
    const typing = e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]');
    if (e.key === '/' && !typing && rm.openId) { e.preventDefault(); findEl?.focus(); }
    if (e.key === 'Escape' && rm.nodeId && !typing) closeDrawer();
  }

  // Deep link: #roadmap=<id>&node=<id> names the open roadmap and node.
  function readHash() {
    const h = new URLSearchParams(location.hash.slice(1));
    const r = h.get('roadmap');
    const n = h.get('node');
    // Back to a hash without them closes the node, then the roadmap.
    if (!r) { if (rm.openId && h.size) void openRoadmap(null); return; }
    restoring = true;
    void (async () => {
      try {
        if (rm.openId !== r) await openRoadmap(r);
        if (n && rm.nodeId !== n) await openNode(n);
        else if (!n && rm.nodeId) await openNode(null);
      } finally { restoring = false; }
    })();
  }
  // Opening a roadmap or node is a history entry; the first write after mount
  // and writes while a hash is being restored only replace.
  let restoring = $state(new URLSearchParams(location.hash.slice(1)).has('roadmap'));
  let wrote = false;
  $effect(() => {
    const h = new URLSearchParams(location.hash.slice(1));
    const open = rm.openId, node = rm.nodeId;
    if (restoring) return;
    if (open) h.set('roadmap', open); else h.delete('roadmap');
    if (node) h.set('node', node); else h.delete('node');
    if (!open && !node && !h.has('view')) h.set('view', 'roadmaps');
    const next = h.toString();
    if (next !== location.hash.slice(1)) history[wrote ? 'pushState' : 'replaceState'](null, '', `${location.pathname}${location.search}#${next}`);
    wrote = true;
  });


  let { onOpenExercise }: { onOpenExercise: (i: HomeExercise) => void } = $props();

  onMount(() => {
    if (!rm.today.data) void loadToday();
    if (!rm.list.data) void loadList();
    readHash();
    window.addEventListener('keydown', onGlobalKey);
    window.addEventListener('hashchange', readHash);
    return () => { window.removeEventListener('keydown', onGlobalKey); window.removeEventListener('hashchange', readHash); };
  });
  // List counts from the learner view, the same source the opened roadmap
  // uses (the list route counts manual marks only). One fetch per card;
  // until it lands the card shows the list route's numbers.
  let learnerCounts = $state<Record<string, { done: number; learning: number; total: number }>>({});
  let topicNames = $state<Record<string, string[]>>({});
  $effect(() => {
    for (const r of rm.list.data ?? []) {
      const id = encodeURIComponent(r.id);
      const read = <T,>(url: string) => fetch(url).then((res) => (res.ok ? (res.json() as Promise<T>) : null));
      Promise.all([read<LearnerView>(`/api/learner?roadmap=${id}`), read<{ roadmap: Roadmap }>(`/api/roadmaps/${id}`)])
        .then(([v, full]) => {
          if (!v?.nodes || !full) return;
          const heads = headingsOf(full.roadmap);
          topicNames[r.id] = full.roadmap.nodes.filter((n) => !heads.has(n.id)).map((n) => n.title);
          const topics = v.nodes.filter((n) => !heads.has(n.id));
          const c = { done: 0, learning: 0, total: topics.length };
          for (const n of topics) {
            if (n.state === 'done' || n.state === 'claimed') c.done++;
            else if (n.state === 'learning') c.learning++;
          }
          learnerCounts[r.id] = c;
        })
        .catch(() => {});
    }
  });
  // Milestones with topics under them are headings on the map, not topics to learn.
  function headingsOf(r: Roadmap): Set<string> {
    const parents = new Set(r.nodes.map((n) => n.parent));
    return new Set(r.nodes.filter((n) => n.kind === 'milestone' && parents.has(n.id)).map((n) => n.id));
  }
  const homeNext = $derived(rm.today.data?.suggested[0] ?? null);
  const homeNextExercise = $derived(homeNext ? exercisesOfNode(homeNext.id).find((i) => i.state !== 'done') : undefined);
  const countsOf = (r: { id: string; nodes: number; progress: { done: number; learning: number } }) =>
    learnerCounts[r.id] ?? { done: r.progress.done, learning: r.progress.learning, total: r.nodes };

  // Roadmaps home filter: local to this view. A roadmap's state is new (nothing
  // started), learning (some topics) or done (every topic); its tag is its source.
  let listFilter = $state<LearnFilter>(emptyFilter());
  const listItems = $derived((rm.list.data ?? []).map((r) => {
    const c = countsOf(r);
    const state = c.total && c.done >= c.total ? 'done' : c.done + c.learning > 0 ? 'learning' : 'new';
    return { r, text: `${r.title} ${r.id} ${(topicNames[r.id] ?? []).join(' ')}`, tags: r.source ? [r.source] : [], state };
  }));
  function topicHits(id: string): string[] {
    const words = listFilter.q.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? (topicNames[id] ?? []).filter((t) => words.every((w) => t.toLowerCase().includes(w))).slice(0, 3) : [];
  }
  const shownList = $derived(listItems.filter((i) => matches(listFilter, i)).map((i) => i.r));

  // Inside one roadmap: the graph's search, tags and colouring.
  let graphFilter = $state<LearnFilter>(emptyFilter());
  let colorBy = $state<'progress' | 'focus' | null>('progress');
  const heat = $derived(activity.data && rm.open.data ? focusBy('node', activity.data, rm.open.data.roadmap) : null);
  $effect(() => { if (colorBy === 'focus' && !activity.data && !activity.loading) void activity.load(84); });

  const evidenceOf = (id: string) => learner.get(id)?.evidence;
  const nextUp = $derived(rm.open.data?.view.suggestedNext[0] ?? null);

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
    for (const [id, l] of looks) if (!headings.has(id)) c[l] = (c[l] ?? 0) + 1;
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
    style="margin-left: {depth * 14}px" aria-label="{title}, {LOOKS[look].label}{frontier.has(id) ? ', ready next' : ''}" aria-expanded={rm.nodeId === id}
    onclick={(e) => pick(id, e.currentTarget)}>
    <i class="codicon codicon-{LOOKS[look].icon}" aria-hidden="true"></i>
    <span class="t">{title}</span>
  </button>
{/snippet}

<div class="roadmaps">
  {#if !rm.openId}<p class="intro muted">A roadmap is your list of topics to learn, in order. Each day: <strong>1</strong> save today's plan, <strong>2</strong> pick a ready topic, <strong>3</strong> pass an exercise on it with the grader. A topic is Done when you pass two different exercises on two different days, one of them harder than intro.</p>{/if}
  {#if !rm.openId}
    {#if homeNext}
      <div class="next card" aria-label="Do this next">
        <strong><i class="codicon codicon-arrow-circle-right" aria-hidden="true"></i> Do this next:</strong>
        <span class="grow">{nodeName(homeNext.roadmap, homeNext.id)} <span class="muted">in {roadmapName(homeNext.roadmap)}{homeNextExercise ? '' : ` (suggested level: ${homeNext.difficulty})`}</span></span>
        <button type="button" onclick={() => void fromToday(homeNext)}>Open topic</button>
        {#if homeNextExercise}
          <div class="full"><ExerciseRow item={homeNextExercise} primary /></div>
        {:else if !homeNext.open.length}
          <div class="full">
            <span class="muted">{exercisesOfNode(homeNext.id).length ? 'You passed every exercise here for this topic. Build a new one:' : 'No exercise for this topic yet.'}</span>
            {#if unstarted}<div class="muted">Or practise one you already have:</div><ExerciseRow item={unstarted} />{/if}
            <PromptButtons emphasis node={{ id: homeNext.id, title: nodeName(homeNext.roadmap, homeNext.id), roadmap: { id: homeNext.roadmap, title: roadmapName(homeNext.roadmap) } }} />
          </div>
        {/if}
      </div>
    {/if}
    <TodayPanel onPick={(s) => void fromToday(s)} />
    <div class="bar">
      <strong><i class="codicon codicon-map" aria-hidden="true"></i> Your roadmaps</strong>
      <InfoTip label="Your roadmaps" text="Learning plans, one per subject, written by you or an agent. Open one to see its topics as a map and to mark what you know." />
      <button type="button" class="icon-btn" aria-label="Reload roadmaps" title="Reload roadmaps" disabled={rm.list.loading} onclick={() => void loadList()}>
        <i class="codicon codicon-refresh" class:codicon-modifier-spin={rm.list.loading} aria-hidden="true"></i>
      </button>
    </div>
    {#if rm.list.error}
      <p class="notice bad" role="alert"><i class="codicon codicon-error" aria-hidden="true"></i> Could not load roadmaps: {rm.list.error} <button type="button" onclick={() => void loadList()}>Try again</button></p>
    {:else if !rm.list.data}
      <p class="muted"><i class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></i> Loading roadmaps…</p>
    {:else if !rm.list.data.length}
      <p class="empty">No roadmaps yet. A roadmap is a list of topics for one subject. Ask your agent: "make me a roadmap for X".</p>
    {:else}
      <FilterBar bind:filter={listFilter} tags={tagCounts(listItems)} matchCount={shownList.length} states={['all', 'new', 'learning', 'done']} searchLabel="Search roadmaps" placeholder="Search roadmaps and their topics" />
      <p class="muted fcount" aria-live="polite">{shownList.length} of {listItems.length} roadmaps shown</p>
      {#if !shownList.length}<p class="empty">No roadmap matches these filters. <button type="button" onclick={() => (listFilter = emptyFilter())}>Clear filters</button></p>{/if}
      <ul class="list">
        {#each shownList as r (r.id)}
          <li>
            {#if countsOf(r).total === 0}
              <div class="row card">
                <span class="t">{r.title}</span>
                <span class="muted">Empty roadmap: no topics yet.</span>
                <div class="full"><PromptButtons node={null} coach={{ id: r.id, title: r.title, roadmap: { id: r.id, title: r.title } }} /></div>
              </div>
            {:else}
            <button type="button" class="row" onclick={() => void openRoadmap(r.id)} aria-label="Open roadmap {r.title}">
              <span class="t">{r.title}</span>

              <span class="muted">{countsOf(r).done} of {countsOf(r).total} topics done, {countsOf(r).learning} in progress</span>
              <span class="pbar" aria-hidden="true"><span style="width: {countsOf(r).total ? Math.round((countsOf(r).done / countsOf(r).total) * 100) : 0}%"></span></span>
              <i class="codicon codicon-chevron-right" aria-hidden="true"></i>
              {#if topicHits(r.id).length}<span class="muted hits">Topics found: {topicHits(r.id).join(', ')}</span>{/if}
            </button>
            {/if}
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
      {#if sections.length && colorBy === 'focus'}<div class="legend muted" aria-label="Legend">Stronger colour = more practice in the last 12 weeks.</div>
      {:else if sections.length}<div class="legend" aria-label="Legend">
        {#each Object.entries(counts) as [l, n] (l)}
          <span class="look-{l}"><i class="codicon codicon-{LOOKS[l as Look].icon}" aria-hidden="true"></i> {n} {LOOKS[l as Look].label}</span>
        {/each}
        {#if counts.claimed}<InfoTip label="Done (self-marked)" text="You marked this done yourself. It becomes Done when you pass two different exercises on two different days, one of them harder than intro." />{/if}
        {#if frontier.size}<span class="muted" title="Earlier topics are done: work on an outlined topic next. Not counted again above."><span class="swatch" aria-hidden="true"></span> outline = ready next</span>{/if}
        <span class="muted">Your level right now: {open.view.aim.difficulty}</span>
        <InfoTip label="your level" text="Based on how often you passed on the first try in your last 6 exercises. More than 85% moves it up one level; under 70% moves it down one." />
      </div>{/if}
      {#if nextUp}
        <div class="next card" aria-label="Next on this roadmap">
          <strong><i class="codicon codicon-arrow-circle-right" aria-hidden="true"></i> Next on this roadmap:</strong>
          <span class="grow">{titles.get(nextUp.id) ?? nextUp.id}{#if !exercisesOfNode(nextUp.id).some((i) => i.state !== 'done')} <span class="muted">(suggested level: {nextUp.difficulty})</span>{/if}</span>
          <button type="button" class:go={!drawerNode} onclick={() => void openNode(nextUp.id)}>Open topic</button>
        </div>
      {/if}
      {#if sections.length}
        <div class="bar tools">
          <span class="seg" role="group" aria-label="View as">
            <button type="button" aria-pressed={mode === 'graph'} class:on={mode === 'graph'} onclick={() => setMode('graph')}><i class="codicon codicon-type-hierarchy" aria-hidden="true"></i> Graph</button>
            <button type="button" aria-pressed={mode === 'outline'} class:on={mode === 'outline'} onclick={() => setMode('outline')}><i class="codicon codicon-list-tree" aria-hidden="true"></i> Outline</button>
          </span>
        </div>
        <div class="find" bind:this={toolsEl} aria-label="Find a topic (press /)">
          <FilterBar bind:filter={graphFilter} tags={nodeTags} matchCount={matchN} bind:colorBy onNext={nextMatch} states={['all', 'new', 'learning', 'done', 'due', 'skip']} searchLabel="Find a topic" placeholder="Find a topic by name or tag" />
          {#if isFiltering(graphFilter)}
            {#if matchN}<p class="muted fcount">{matchN} {matchN === 1 ? 'topic matches' : 'topics match'}; the rest are dimmed. Press Enter to open the first.</p>
            {:else}<p class="empty fcount">No topic matches. <button type="button" onclick={() => (graphFilter = emptyFilter())}>Clear filters</button></p>{/if}
          {/if}
          {#if colorBy === 'focus' && !heat?.size}<p class="muted fcount">No practice in the last 12 weeks yet, so every topic shows the same colour.</p>{/if}
        </div>
      {/if}
      {#if !sections.length}<p class="empty">This roadmap has no nodes yet.</p>{/if}
      <!-- Wide panes: map and drawer side by side, the drawer sticky so it stays
           beside the clicked node on a long map. Narrow panes: stacked. -->
      <div class="body" class:with-drawer={!!drawerNode}>
        {#if mode === 'graph' && sections.length}
          <RoadmapGraph roadmap={open.roadmap} {looks} {frontier} {dimmed} selected={rm.nodeId} match={isFiltering(graphFilter) ? nodeItems.find((n) => !dimmed?.has(n.id))?.id ?? null : null} colorBy={colorBy ?? 'progress'} {heat}
            cardOf={(id) => ({ exercises: (evidenceOf(id)?.attempted ?? 0) + (evidenceOf(id)?.done ?? 0), last: evidenceOf(id)?.lastAt ?? null })}
            onSelect={(id) => void openNode(id)} />
        {:else}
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
        {/if}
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
  .roadmaps { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; min-width: 0; container-type: inline-size; }
  .body { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  .side { container-type: inline-size; }
  @container (min-width: 640px) {
    .body.with-drawer { display: grid; grid-template-columns: minmax(0, 1fr) minmax(260px, 380px); align-items: start; }
    .side { position: sticky; top: 8px; max-height: calc(100vh - 16px); overflow-y: auto; }
  }
  /* Narrow panes: the topic panel is a bottom sheet over the map. */
  @container (max-width: 639px) {
    .side { position: fixed; left: 0; right: 0; bottom: 0; z-index: 30; max-height: 62vh; overflow-y: auto;
      background: var(--bg, #1e1e1e); border-top: 1px solid var(--border, #8884); box-shadow: 0 -6px 18px #0006; border-radius: 8px 8px 0 0; }
  }
  .next .full { flex-basis: 100%; display: flex; flex-direction: column; gap: 4px; }
  .bar { display: flex; align-items: center; gap: 8px; }
  .grow { flex: 1; overflow-wrap: anywhere; }
  .list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .row { width: 100%; display: flex; flex-wrap: wrap; gap: 2px 8px; align-items: center; text-align: left; }
  .row .t { font-weight: 600; flex: 1 1 auto; }
  .row .codicon { margin-left: auto; } .hits { flex-basis: 100%; }
  .intro { margin: 0; font-size: 12px; }
  .pbar { flex-basis: 100%; height: 4px; border-radius: 2px; background: color-mix(in srgb, var(--muted, #8b8b8b) 30%, transparent); }
  .pbar span { display: block; height: 100%; border-radius: 2px; background: var(--ok, #89d185); }
  .next { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 8px 10px; border: 1px solid var(--accent, #3794ff); border-radius: 6px; }
  .tools { flex-wrap: wrap; }
  .find { min-width: 0; } .fcount { margin: 4px 0 0; font-size: 12px; }
  .row.card { padding: 6px 8px; border: 1px dashed var(--border, #8886); border-radius: 6px; } .row .full { flex-basis: 100%; }
  .seg .on { background: var(--accent, #3794ff); color: var(--accent-fg, #fff); }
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
  .look-rusty.chip { background: color-mix(in srgb, var(--warn, #cca700) 18%, transparent); }
  .look-learning.chip { background: linear-gradient(90deg, color-mix(in srgb, var(--accent, #3794ff) 18%, transparent) 50%, transparent 50%); }
  .look-locked { opacity: 0.6; }
  .look-skip { opacity: 0.55; text-decoration: line-through; }
  .look-claimed .codicon { color: var(--accent, #3794ff); }
  .look-done .codicon, .look-due .codicon { color: var(--ok, #89d185); }
  .look-rusty .codicon { color: var(--warn, #cca700); }
  .bad { color: var(--danger, #f14c4c); }
</style>
