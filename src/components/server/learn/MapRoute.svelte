<script module lang="ts">
  import { LOOKS, type Look } from '../../../lib/roadmaps.svelte';
  // The state words a reader sees: Passed is the grader's word, Marked done is the reader's own.
  const WORDS: Partial<Record<Look, string>> = {
    claimed: 'Marked done', done: 'Passed', due: 'Passed, due for review', rusty: 'Passed, review overdue',
  };
  export const lookWord = (l: Look) => WORDS[l] ?? LOOKS[l].label;
</script>

<script lang="ts">
  // The Map's side panel for one roadmap: its steps in order, with the same
  // numbers the canvas puts on their nodes. Hovering or focusing a row reports
  // the step; a step hovered on the canvas comes back in as `hovered`. The
  // check-in and the open step come in as snippets, because they fetch.
  import { untrack, type Snippet } from 'svelte';
  import type { LearningGraph, RouteStep } from '../../../lib/learning-graph';
  import type { Roadmap, RoadmapNode } from '../../../lib/roadmap';
  import type { LearnerView } from '../../../lib/roadmap-fill';
  import { lookOf } from '../../../lib/roadmaps.svelte';
  import { exercisesOfNode } from '../../../lib/exercises-home.svelte';
  import { emptyFilter, matches, tagCounts, type LearnFilter } from '../../../lib/learn-filter';
  import FilterBar from './FilterBar.svelte';
  import InfoTip from './InfoTip.svelte';

  let { graph, roadmap, view, hovered = null, selected = null, openId = null, onhover, onselect, onnext, ondetails, onclose, onback, onrefresh, checkin, prompts, details }: {
    graph: LearningGraph; roadmap: Roadmap; view: LearnerView | null;
    hovered?: string | null; selected?: string | null;
    openId?: string | null;               // the step whose details are shown in place of the list
    onhover: (id: string | null) => void; onselect: (id: string) => void;
    onnext: (id: string) => void;         // shows the step on the Map and opens its card
    ondetails: (id: string | null) => void; onclose: () => void;
    onback: () => void;                   // to the list of roadmaps
    onrefresh: () => void;
    checkin?: Snippet; prompts?: Snippet; details?: Snippet<[string]>;
  } = $props();

  type Step = RouteStep & { node: RoadmapNode | undefined };
  const byId = $derived(new Map(roadmap.nodes.map((n) => [n.id, n])));
  const learners = $derived(new Map((view?.nodes ?? []).map((n) => [n.id, n])));
  const frontier = $derived(new Set(view?.frontier ?? []));
  const steps = $derived<Step[]>((graph.route(roadmap.id)?.steps ?? []).map((s) => ({ ...s, node: byId.get(s.id) })));
  const parents = $derived(new Set(roadmap.nodes.map((n) => n.parent)));
  const lookFor = (id: string) => lookOf(learners.get(id), frontier, !parents.has(id));
  const isDone = (id: string) => ['done', 'claimed'].includes(learners.get(id)?.state ?? '');
  const done = $derived(steps.filter((s) => isDone(s.id)).length);
  const next = $derived.by(() => {
    for (const s of view?.suggestedNext ?? []) { const step = steps.find((x) => x.id === s.id); if (step) return { ...step, difficulty: s.difficulty }; }
    return null;
  });
  // How many steps stand between a step and its milestone: 0 for a direct child.
  function depthOf(step: Step): number {
    let depth = 0;
    for (let up = step.node?.parent; up && up !== step.milestone && depth < 6; up = byId.get(up)?.parent) depth++;
    return depth;
  }
  const counts = $derived.by(() => {
    const c: Partial<Record<Look, number>> = {};
    for (const s of steps) { const l = lookFor(s.id); c[l] = (c[l] ?? 0) + 1; }
    return Object.entries(c) as [Look, number][];
  });
  // Filtering only shortens this list; the Map keeps its picture.
  let filter = $state<LearnFilter>(emptyFilter());
  const STATE_OF: Record<Look, string> = { locked: 'new', todo: 'new', learning: 'learning', claimed: 'done', done: 'done', due: 'due', rusty: 'due', skip: 'skip' };
  const itemOf = (s: Step) => ({ text: `${s.title} ${s.id} ${lookWord(lookFor(s.id))}`, tags: s.node?.tags ?? [], state: STATE_OF[lookFor(s.id)] });
  const tags = $derived(tagCounts(steps.map(itemOf)));
  const found = $derived(steps.filter((s) => matches(filter, itemOf(s))));
  const sections = $derived.by(() => {
    const list: { id: string | null; title: string; steps: Step[] }[] = [];
    for (const s of found) {
      if (!list.length || list[list.length - 1].id !== s.milestone) list.push({ id: s.milestone, title: s.milestone ? graph.node(s.milestone)?.title ?? s.milestone : 'Other steps', steps: [] });
      list[list.length - 1].steps.push(s);
    }
    return list;
  });

  let panel: HTMLElement | undefined = $state();
  let list: HTMLElement | undefined = $state();
  let mine: string | null = null;  // what this panel reported last, so it does not scroll under the pointer
  const report = (id: string | null) => { mine = id; onhover(id); };
  const rowOf = (id: string) => list?.querySelector<HTMLElement>(`[data-step="${CSS.escape(id)}"]`);
  const reveal = (id: string | null) => { if (id) rowOf(id)?.scrollIntoView({ block: 'nearest' }); };
  $effect(() => { const id = hovered; untrack(() => { if (id !== mine) reveal(id); }); });
  $effect(() => { const id = selected; untrack(() => reveal(id)); });

  // Back from the details, the keyboard returns to the row they were opened from.
  let wasOpen: string | null = null;
  $effect(() => {
    const now = openId, before = wasOpen;
    wasOpen = now;
    if (now) panel?.querySelector<HTMLElement>('.back')?.focus();
    else if (before) rowOf(before)?.querySelector<HTMLElement>('.go')?.focus();
  });

  function onRowKey(e: KeyboardEvent) {
    const rows = [...(list?.querySelectorAll<HTMLElement>('.go') ?? [])];
    const at = rows.indexOf(e.target as HTMLElement);
    if (at < 0) return;
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    rows[Math.max(0, Math.min(to, rows.length - 1))].focus();
  }
  function onEsc(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    if (openId) ondetails(null);
    else onclose();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<aside bind:this={panel} class="map-route" aria-label="Roadmap: {roadmap.title}" onkeydown={onEsc}>
  <header>
    <div class="line">
      <button type="button" class="back" onclick={onback}><i class="codicon codicon-arrow-left" aria-hidden="true"></i>All roadmaps</button>
      <button type="button" class="ico x" aria-label="Refresh roadmap" title="Refresh roadmap" onclick={onrefresh}><i class="codicon codicon-refresh" aria-hidden="true"></i></button>
      <button type="button" class="ico" aria-label="Close" title="Close this panel (Esc)" onclick={onclose}><i class="codicon codicon-close" aria-hidden="true"></i></button>
    </div>
    <h3>{roadmap.title}</h3>
    {#if view && steps.length}
      <div class="bar" aria-hidden="true"><span style="width:{(done / steps.length) * 100}%"></span></div>
      <p class="dim">{done} of {steps.length} topics done</p>
    {/if}
  </header>

  {#if openId && details}
    <div class="scroll">
      <button type="button" class="back" onclick={() => ondetails(null)}><i class="codicon codicon-arrow-left" aria-hidden="true"></i>All topics</button>
      {@render details(openId)}
    </div>
  {/if}
  <!-- Kept while the details are open, so the list comes back at the same place. -->
  <div class="scroll" class:away={openId && details}>
    {#if roadmap.summary}<p class="goal">{roadmap.summary}</p>{/if}
    {#if next}
      <button type="button" class="next" onclick={() => onnext(next.id)} onmouseenter={() => report(next.id)} onmouseleave={() => report(null)} onfocus={() => report(next.id)} onblur={() => report(null)}>
        <span class="dim">Next</span><span>{next.number}. {next.title}{#if !exercisesOfNode(next.id).some((i) => i.state !== 'done')}{' '}<span class="dim">(suggested level: {next.difficulty})</span>{/if}</span>
      </button>
    {/if}
    {#if view && steps.length}
      <div class="legend" aria-label="Legend">
        {#each counts as [l, n] (l)}<span><i class="codicon codicon-{LOOKS[l].icon} l-{l}" aria-hidden="true"></i> {n} {lookWord(l)}</span>{/each}
        {#if counts.some(([l]) => l === 'claimed')}<InfoTip label="Marked done" text="You marked this topic done yourself. It becomes Passed when you pass two different exercises on two different days, one of them harder than intro. One exercise needs only one pass." />{/if}
        {#if steps.some((s) => frontier.has(s.id))}<span title="Earlier topics are done: work on an outlined topic next. Not counted again here."><span class="swatch" aria-hidden="true"></span> outline = ready next</span>{/if}
        <span>Your level right now: {view.aim.difficulty} <InfoTip label="your level" text="Based on how often you passed on the first try in your last 6 exercises. More than 85% moves it up one level; under 70% moves it down one." /></span>
      </div>
    {/if}
    {#if prompts}<details class="checkin"><summary>Prompts for the whole roadmap</summary>{@render prompts()}</details>{/if}
    {#if checkin}<details class="checkin"><summary>Today's check-in</summary>{@render checkin()}</details>{/if}
    {#if steps.length > 5}
      <FilterBar bind:filter {tags} matchCount={found.length} foldTags onNext={() => found[0] && onselect(found[0].id)}
        states={['all', 'new', 'learning', 'done', 'due', 'skip']} searchLabel="Find a topic in this roadmap" placeholder="Find a topic" />
    {/if}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div bind:this={list} class="list" onkeydown={onRowKey}>
      {#each sections as sec, i (i)}
        <h4>{sec.title}</h4>
        <ol>
          {#each sec.steps as s (s.id)}
            {@const look = lookFor(s.id)}
            {@const note = s.node?.tailoring?.note}
            <li data-step={s.id} style:padding-left="{depthOf(s) * 14}px" class:hov={hovered === s.id} class:sel={selected === s.id} onmouseenter={() => report(s.id)} onmouseleave={() => report(null)}>
              <button type="button" class="go" aria-current={selected === s.id ? 'true' : undefined} title="Show on the Map" onclick={() => onselect(s.id)} onfocus={() => report(s.id)} onblur={() => report(null)}>
                <span class="num" class:ready={frontier.has(s.id)}>{s.number}</span>
                <span class="what">
                  <span>{s.title}</span>
                  {#if s.node?.tailoring?.priority === 'optional'}<span class="tag">Optional</span>{/if}
                  {#if s.node?.tailoring?.priority === 'skip'}<span class="tag">Skipped</span>{/if}
                  {#if note}<span class="note">{note}</span>{/if}
                </span>
                {#if view}<i class="codicon codicon-{LOOKS[look].icon} l-{look}" role="img" aria-label={lookWord(look)} title={lookWord(look)}></i>{/if}
              </button>
              {#if details}<button type="button" class="ico" aria-label="Details of {s.title}" title="Details" onclick={() => ondetails(s.id)} onfocus={() => report(s.id)} onblur={() => report(null)}><i class="codicon codicon-chevron-right" aria-hidden="true"></i></button>{/if}
            </li>
          {/each}
        </ol>
      {:else}
        <p class="dim">{steps.length ? 'No step matches.' : 'This roadmap has no steps yet.'}</p>
      {/each}
    </div>
  </div>
</aside>

<style>
  .map-route { display: flex; flex-direction: column; box-sizing: border-box; width: 340px; height: 100%; min-height: 0; font-size: 13px; line-height: 1.4; color: var(--fg, #d0d0d0); background: var(--bg, #1e1e1e); border-left: 1px solid var(--line, #383838); }
  header { flex: none; padding: 10px 12px; border-bottom: 1px solid var(--line, #383838); }
  .line { display: flex; align-items: center; font-size: 12px; }
  h3 { margin: 2px 0 0; font-size: 15px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
  p { margin: 0; overflow-wrap: anywhere; }
  header p { margin-top: 4px; font-size: 12px; }
  .dim { color: var(--dim, #a0a0a0); }
  .bar { height: 4px; margin-top: 8px; border-radius: 2px; background: var(--line, #383838); overflow: hidden; }
  .bar span { display: block; height: 100%; background: var(--accent, #58a6ff); }
  .scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px 12px; }
  .scroll.away { display: none; }
  .legend { display: flex; flex-wrap: wrap; gap: 3px 12px; margin: 8px 0; font-size: 12px; color: var(--dim, #a0a0a0); }
  .swatch { display: inline-block; width: 10px; height: 10px; border: 1px solid var(--accent, #58a6ff); border-radius: 3px; vertical-align: -1px; }
  .num.ready { outline: 1px solid var(--accent, #58a6ff); outline-offset: 1px; border-radius: 3px; }
  .goal { font-size: 12px; color: var(--dim, #a0a0a0); }
  .next { display: flex; gap: 8px; box-sizing: border-box; width: 100%; margin-top: 10px; padding: 6px 8px; font: inherit; text-align: left; color: var(--fg, #d0d0d0); background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 6px; cursor: pointer; }
  .next:hover { border-color: var(--accent, #58a6ff); }
  .checkin { margin-top: 10px; }
  summary { font-size: 12px; cursor: pointer; }
  h4 { margin: 14px 0 4px; font-size: 12px; font-weight: 600; color: var(--dim, #a0a0a0); }
  ol { margin: 0 -6px; padding: 0; list-style: none; }
  li { display: flex; align-items: stretch; margin: 0; scroll-margin: 32px 0; border-radius: 4px; box-shadow: inset 2px 0 transparent; }
  li.hov { background: var(--ctl, #2a2c2e); }
  li.sel { box-shadow: inset 2px 0 var(--accent, #58a6ff); }
  li.sel .num { color: var(--accent, #58a6ff); }
  .go { display: flex; align-items: baseline; flex: 1 1 auto; gap: 8px; min-width: 0; padding: 4px 4px 4px 6px; font: inherit; text-align: left; color: inherit; background: none; border: 0; border-radius: 4px; cursor: pointer; }
  .num { flex: none; min-width: 18px; text-align: right; font-size: 12px; font-variant-numeric: tabular-nums; color: var(--dim, #a0a0a0); }
  .what { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
  .tag { margin-left: 6px; font-size: 11px; color: var(--dim, #a0a0a0); }
  .note { display: block; margin-top: 2px; font-size: 12px; color: var(--dim, #a0a0a0); }
  .codicon { font-size: 13px; }
  .go .codicon { flex: none; align-self: flex-start; margin-top: 3px; color: var(--dim, #a0a0a0); }
  .go .l-done, .go .l-claimed { color: var(--accent, #58a6ff); }
  .go .l-learning, .go .l-due, .go .l-rusty { color: var(--warm, #e58520); }
  .ico { display: inline-flex; align-items: center; padding: 3px 5px; color: var(--dim, #a0a0a0); background: none; border: 0; border-radius: 4px; cursor: pointer; }
  .ico:hover { color: var(--fg, #d0d0d0); background: var(--hover, #272a2c); }
  li .ico { align-items: flex-start; padding-top: 7px; }
  .x { margin-left: auto; }
  .back { display: inline-flex; align-items: center; gap: 6px; margin-bottom: 10px; padding: 2px 0; font: inherit; color: var(--accent, #58a6ff); background: none; border: 0; cursor: pointer; }
  button:focus-visible, summary:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: -1px; }
</style>
