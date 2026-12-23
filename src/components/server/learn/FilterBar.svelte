<script lang="ts">
  // The one filter bar for the learning views (Exercises, Skill map,
  // Roadmaps). Props:
  //   filter      bindable LearnFilter { q, tags, state } (learn-filter.ts)
  //   tags        [tag, count][] from tagCounts(), most used first; top 12 show as chips
  //   matchCount  number of items that match now (shown in the bar)
  //   searchLabel aria-label of the search box (default "Search")
  //   colorBy     bindable 'progress' | 'focus' | null; null hides the switch (list views)
  //   onNext      optional; Enter in the search box calls it (graph views pan to the next match)
  //   foldTags    optional; keeps the tags behind a button, for narrow panels (picked tags stay visible)
  //   explain     optional; tooltips on the box and the state choice (the Exercises list)
  //   states      optional; which states to offer (default all five; exercises have no 'due')
  import { emptyFilter, isFiltering, toggleTag, type LearnFilter, type LearnState } from '../../../lib/learn-filter';
  import InfoTip from './InfoTip.svelte';
  import { tip } from '../../../lib/tip';
  import { typeWords } from '../../../lib/learner-search.svelte';

  let {
    filter = $bindable(), tags, matchCount, colorBy = $bindable(null), onNext = undefined, foldTags = false, explain = false, searchLabel = 'Search',
    states = ['all', 'new', 'learning', 'done', 'due'], placeholder = 'Search name, topic, pattern, tag',
  }: {
    filter: LearnFilter; tags: [string, number][]; matchCount: number;
    colorBy?: 'progress' | 'focus' | null; onNext?: () => void; foldTags?: boolean; explain?: boolean; states?: LearnState[]; searchLabel?: string; placeholder?: string;
  } = $props();

  const LABEL: Record<LearnState, string> = { all: 'All', new: 'Not started', learning: 'In progress', done: 'Done', due: 'Due review', skip: 'Skipped' };
  let allOpen = $state(false);
  let tagsOpen = $state(false);
  const folded = $derived(foldTags && !tagsOpen);
  let tagQ = $state('');
  const top = $derived(tags.slice(0, 12));
  // Picked tags stay visible even when they are not in the top 12.
  const shown = $derived(folded ? tags.filter(([t]) => filter.tags.includes(t)) : [...top, ...tags.filter(([t]) => filter.tags.includes(t) && !top.some(([o]) => o === t))]);
  const listed = $derived(tags.filter(([t]) => t.toLowerCase().includes(tagQ.trim().toLowerCase())));

  const pick = (t: string) => (filter = { ...filter, tags: toggleTag(filter.tags, t) });
</script>

<div class="fbar" role="group" aria-label={searchLabel}>
  <span class="codicon codicon-filter" aria-hidden="true"></span>
  <input class="narrow" type="search" {placeholder} aria-label={searchLabel} value={filter.q} use:tip={explain ? 'Hides every row that does not contain these words.' : ''}
    oninput={(e) => (filter = { ...filter, q: (e.currentTarget as HTMLInputElement).value })}
    onkeydown={(e) => { if (e.key === 'Enter' && onNext) { e.preventDefault(); onNext(); } }} />
  <select aria-label="State" value={filter.state} use:tip={explain ? 'Shows only exercises that are this far along.' : ''}
    onchange={(e) => (filter = { ...filter, state: (e.currentTarget as HTMLSelectElement).value as LearnState })}>
    {#each states as s (s)}<option value={s}>{LABEL[s]}</option>{/each}
  </select>
  {#if colorBy !== null}
    <span class="seg" role="group" aria-label="Color by">
      <span class="lbl">Color by</span>
      <button type="button" aria-pressed={colorBy === 'progress'} onclick={() => (colorBy = 'progress')}>Progress</button>
      <button type="button" aria-pressed={colorBy === 'focus'} onclick={() => (colorBy = 'focus')}>Recent practice</button>
      <InfoTip label="Color by" text="Progress colours items by how far you got. Recent practice colours them by how much you worked on them lately." />
    </span>
  {/if}
  <span class="count" aria-live="polite">{matchCount} {matchCount === 1 ? 'match' : 'matches'}</span>
  {#if filter.q.trim()}
    <button type="button" class="clear everywhere" onclick={() => typeWords(filter.q.trim())}>Search everything for "{filter.q.trim()}"</button>
  {/if}
  {#if isFiltering(filter)}
    <button type="button" class="clear" onclick={() => (filter = emptyFilter())}><span class="codicon codicon-close"></span> Clear</button>
  {/if}
  {#if foldTags && tags.length}
    <button type="button" aria-expanded={tagsOpen} onclick={() => { tagsOpen = !tagsOpen; allOpen = false; }}><span class="codicon codicon-tag"></span> Tags</button>
  {/if}
  {#if tags.length && (!folded || shown.length)}
    <div class="chips" aria-label="Tags">
      {#each shown as [t, n] (t)}
        <button type="button" class="chip" aria-pressed={filter.tags.includes(t)} onclick={() => pick(t)}>{t} <small>{n}</small></button>
      {/each}
      {#if tags.length > 12 && !folded}
        <button type="button" class="chip all" aria-expanded={allOpen} onclick={() => (allOpen = !allOpen)} title="All tags">
          <span class="codicon codicon-tag"></span> All {tags.length}</button>
      {/if}
      <InfoTip label="Tags" text="Click a tag to show only items that carry it. Several picked tags must all match." />
    </div>
  {/if}
  {#if allOpen}
    <div class="alltags">
      <input type="search" placeholder="Find a tag" aria-label="Find a tag" bind:value={tagQ} />
      <div class="chips">
        {#each listed as [t, n] (t)}
          <button type="button" class="chip" aria-pressed={filter.tags.includes(t)} onclick={() => pick(t)}>{t} <small>{n}</small></button>
        {:else}<span class="dim">No tag matches.</span>{/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .fbar { display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; margin-top: 12px; min-width: 0; }
  input, select, button { font: inherit; background: var(--ctl, #2a2c2e); color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 8px; }
  button { cursor: pointer; white-space: nowrap; }
  button:hover { border-color: var(--accent, #58a6ff); }
  button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  input[type=search] { flex: 1 1 180px; min-width: 0; }
  /* A filter stays smaller than the home's search box, so the two are not mistaken for each other. */
  input.narrow { flex: 0 1 220px; }
  input::placeholder { color: var(--dim, #a0a0a0); opacity: 1; }
  .seg { display: inline-flex; align-items: center; gap: 4px; } .lbl { color: var(--dim, #a0a0a0); font-size: 12px; }
  button[aria-pressed=true] { background: #3a3f44; border-color: var(--accent, #58a6ff); }
  .count { color: var(--dim, #a0a0a0); font-size: 12px; font-variant-numeric: tabular-nums; margin-left: auto; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; flex-basis: 100%; min-width: 0; }
  .chip { border-radius: 10px; padding: 0 8px; font-size: 12px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .chip small { color: var(--dim, #a0a0a0); }
  .chip[aria-pressed=true] { color: var(--accent, #58a6ff); }
  .alltags { flex-basis: 100%; border: 1px solid var(--line, #383838); border-radius: 6px; padding: 6px; display: grid; gap: 6px; max-height: 220px; overflow: auto; }
  .dim { color: var(--dim, #a0a0a0); font-size: 12px; }
  .codicon { font-size: 12px; vertical-align: -2px; }
</style>
