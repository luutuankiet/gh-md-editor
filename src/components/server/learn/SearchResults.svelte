<script lang="ts">
  // The rows of the home's search page. Text from items is only ever text: a
  // match is marked by splitting the string, never by writing HTML.
  import { onMount } from 'svelte';
  import { home, groupOf, exerciseUrl } from '../../../lib/exercises-home.svelte';
  import { search, groupsOf, keywordRows, hashOfRow, itemOf, retry, retryMeaning, type SearchRow, type SearchWhy } from '../../../lib/learner-search.svelte';
  import { toClipboard } from '../../../lib/clipboard';
  import { practicePrompt } from '../../../../server/exercise-prompt.mjs';

  let { onOpen }: { onOpen: (row: SearchRow, e: MouseEvent) => void } = $props();

  const SHOWN = 3;
  const NEEDS_SHOWN = 3;
  const FIELD: Record<string, string> = {
    title: 'Title', topic: 'Topic', summary: 'Summary', principle: 'Principle', pattern: 'Pattern', tags: 'Tag', readme: 'Instructions',
    code: 'Code', blurb: 'Description', about: 'About', aliases: 'Also called', roadmap: 'Roadmap',
  };
  // [this row names the other item, the other item names this row]
  const RELATION: Record<string, [string, string]> = {
    topic: ['Practises', 'Practised by'], skill: ['Trains', 'Trained by'], buildsOn: ['Builds on', 'Leads to'],
    prerequisite: ['Needs', 'Needed for'], parent: ['Part of', 'Contains'],
  };
  const ITEM_STATE = { progress: 'In progress', new: 'Not started', done: 'Done', missing: 'Not available' } as const;
  const ROW_STATE: Record<string, string> = { new: 'Not started', attempted: 'In progress', learning: 'In progress', claimed: 'Done', done: 'Done', skip: 'Skipped' };
  const MISSING: Record<string, string> = { roadmaps: 'Roadmaps and skills', exercises: 'Exercises' };

  const rows = $derived(keywordRows());
  const groups = $derived(groupsOf(rows));
  const best = $derived(rows[0]);
  const meaning = $derived(search.meaning);
  const count = $derived(rows.length + (search.lead ? meaning?.results.length ?? 0 : 0));
  const title = $derived(search.found?.exactMatch ? 'Best match' : meaning?.none && meaning.state !== 'building' ? 'Nothing matched closely. Nearest results' : 'No exact match. Closest results');
  const names = (keys: string[]) => keys.map((k) => MISSING[k] ?? k).join(' and ');

  // The home's list is newer than an answer kept for Back.
  function stateOf(row: Pick<SearchRow, 'open' | 'state'>) {
    const item = itemOf(row);
    return item ? ITEM_STATE[groupOf(item)] : ROW_STATE[row.state ?? ''] ?? '';
  }
  // Odd parts are the matched ones. `matched` holds whole words as the item spells
  // them; the typed `words` can be only the start of one.
  function parts(text: string, { matched, words = [] }: SearchWhy) {
    const end = matched ? '(?![\\p{L}\\p{N}])' : '';
    const any = (matched ?? words).filter(Boolean).sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return any.length ? text.split(new RegExp(`(?<![\\p{L}\\p{N}])(${any.join('|')})${end}`, 'giu')) : [text];
  }
  function link(row: SearchRow) {
    const item = itemOf(row);
    if (item) return { href: exerciseUrl(item), away: !item.inWorkspace };
    return { href: row.open.type === 'exercise' ? `?${new URLSearchParams({ exercise: row.open.path })}` : hashOfRow(row), away: false };
  }

  let copied = $state('');
  async function copyPrompt() {
    copied = (await toClipboard(practicePrompt(search.answered ?? ''))) === false ? 'Could not copy.' : 'Copied. Paste it to your agent.';
  }

  let el = $state<HTMLElement | null>(null);
  const ACTS = ['keydown', 'pointermove', 'pointerdown', 'wheel'];
  // Rows that appear under a resting pointer can send a pointermove that moved nothing.
  const touch = (e: Event) => { if (e.type !== 'pointermove' || (e as PointerEvent).movementX || (e as PointerEvent).movementY) search.touched = true; };
  // Back lands on the row that was opened.
  onMount(() => {
    for (const act of ACTS) window.addEventListener(act, touch, { capture: true, passive: true });
    if (search.opened) el?.querySelector<HTMLElement>(`.hit[data-id="${CSS.escape(search.opened)}"]`)?.focus({ preventScroll: true });
    return () => { for (const act of ACTS) window.removeEventListener(act, touch, true); };
  });
</script>

{#snippet marked(text: string, w: SearchWhy)}{#each parts(text, w) as part, i}{#if i % 2}<mark>{part}</mark>{:else}{part}{/if}{/each}{/snippet}

{#snippet why(row: SearchRow)}
  {@const w = row.why}
  {#if w.via}{(RELATION[w.via.relation] ?? ['Linked to', 'Linked from'])[w.via.forward ? 0 : 1]}: {w.via.title}
  {:else if w.how === 'meaning'}Related by meaning
  {:else}
    {#if w.how === 'typo'}Similar spelling in {(FIELD[w.field ?? ''] ?? 'text').toLowerCase()}{:else if w.how === 'alias'}Another name for it in {(FIELD[w.field ?? ''] ?? 'text').toLowerCase()}{:else}{FIELD[w.field ?? ''] ?? 'Text'}{/if}{#if w.snippet && w.field !== 'title'}: {@render marked(w.snippet, w)}{:else if w.how === 'exact' || w.how === 'prefix'}{' matches'}{/if}
  {/if}
{/snippet}

{#snippet hit(row: SearchRow)}
  {@const to = link(row)}
  {@const state = stateOf(row)}
  <li>
    <a class="hit" data-id={row.id} href={to.href} target={to.away ? '_blank' : undefined} onclick={(e) => onOpen(row, e)}>
      <span class="line"><span class="name">{@render marked(row.title, row.why)}{#if to.away}<span title="Opens its workspace in a new tab"> ↗</span>{/if}</span>{#if state}<span class="state" class:done={state === 'Done'}>{state}</span>{/if}</span>
      <span class="line sub"><span class="place">{row.place}</span><span class="why">{@render why(row)}</span></span>
      {#if row.needs?.length}<span class="line sub needs">Needs: {row.needs.slice(0, NEEDS_SHOWN).map((n) => { const s = stateOf(n); return s ? `${n.title} (${s.toLowerCase()})` : n.title; }).join(', ')}{row.needs.length > NEEDS_SHOWN ? `, +${row.needs.length - NEEDS_SHOWN} more` : ''}</span>{/if}
    </a>
  </li>
{/snippet}

{#snippet near()}
  <div class="meaning" data-meaning={meaning?.state ?? 'looking'}>
    {#if !meaning}<p class="muted">Looking for related items…</p>
    {:else if meaning.state === 'off'}<p class="muted">Word matches only. Search by meaning is not set up.</p>
    {:else if meaning.state === 'building'}<p class="muted">Preparing search by meaning{meaning.total ? `: ${meaning.done ?? 0} of ${meaning.total}` : ''}…</p>
    {:else if meaning.state === 'unavailable'}<p class="muted">Related search is unavailable. Showing word matches. <button type="button" title={meaning.reason} onclick={retryMeaning}>Retry</button></p>
    {:else if meaning.results.length}
      <section data-group="meaning">
        <h2>Related by meaning ({meaning.results.length})</h2>
        <ul>{#each meaning.results as row (row.id)}{@render hit(row)}{/each}</ul>
      </section>
    {:else}<p class="muted">Nothing more is related by meaning.</p>{/if}
  </div>
{/snippet}

<div class="results" bind:this={el}>
  <div class="sr" role="status">{#if search.answered !== null && !search.error}{count ? `${count} ${count === 1 ? 'result' : 'results'}` : 'No results'}{count && !search.found?.exactMatch ? ', no exact match' : ''}{#if meaning?.state === 'ready' && meaning.results.length}, {meaning.results.length} related by meaning{/if}{/if}</div>
  {#if !search.words.trim()}
    <p class="muted">Type to search exercises, roadmap topics and skills.</p>
  {:else}
    {#if search.error}
      <p class="notice bad" role="alert">Search did not work: {search.error} <button type="button" onclick={retry}>Try again</button></p>
    {/if}
    {#if search.found?.missing.length}
      <p class="notice">{names(search.found.missing)} could not be searched yet. <button type="button" onclick={retry}>Search again</button></p>
    {:else if search.found?.stale.length}
      <p class="notice">{names(search.found.stale)} come from the last saved copy.</p>
    {/if}

    {#if search.lead}{@render near()}{/if}
    {#if best}
      <section data-group="best">
        <h2>{title}</h2>
        <ul>{@render hit(best)}</ul>
      </section>
      {#each groups as g (g.key)}
        <section data-group={g.key}>
          <h2>{g.label} ({g.rows.length})</h2>
          <ul>{#each search.unfolded[g.key] ? g.rows : g.rows.slice(0, SHOWN) as row (row.id)}{@render hit(row)}{/each}</ul>
          {#if g.rows.length > SHOWN}
            <button type="button" class="more" aria-expanded={!!search.unfolded[g.key]} onclick={() => (search.unfolded[g.key] = !search.unfolded[g.key])}>{search.unfolded[g.key] ? 'Show fewer' : `Show all ${g.rows.length}`}</button>
          {/if}
        </section>
      {/each}
    {:else if search.found && !search.lead}
      <div class="nothing">
        <p>Nothing matches "{search.answered}".</p>
        <button type="button" onclick={() => void copyPrompt()}>Copy a prompt to make an exercise about this</button>
        <span role="status">{copied}</span>
      </div>
    {/if}

    {#if search.answered !== null && !search.lead}{@render near()}{/if}
  {/if}
</div>

<style>
  .results { margin-top: 8px; overflow-wrap: anywhere; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--dim); margin: 18px 0 4px; }
  ul { list-style: none; margin: 0; padding: 0; } p { margin: 8px 0; } .muted { color: var(--dim); }
  .hit { display: block; padding: 6px 10px; border: 1px solid transparent; border-bottom-color: var(--line); color: inherit; text-decoration: none; }
  .hit:hover { background: var(--hover); } .hit:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; background: var(--hover); }
  [data-group=best] .hit { border-color: var(--edge); border-radius: 6px; }
  .line { display: flex; gap: 12px; justify-content: space-between; } .name { min-width: 0; font-weight: 600; }
  .state { flex: none; font-size: 12px; color: var(--dim); } .state.done { color: #3fb950; }
  .sub { flex-wrap: wrap; justify-content: flex-start; gap: 0 12px; font-size: 12px; color: var(--dim); }
  .why { min-width: 0; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; }
  mark { background: none; color: #ffb86b; font-weight: 600; }
  .more { margin-top: 6px; } .nothing { padding: 24px 0; } .meaning { min-height: 3em; margin-top: 18px; }
  .notice { border: 1px solid var(--line); border-left: 3px solid var(--warm); border-radius: 4px; padding: 8px 10px; } .notice.bad { border-left-color: var(--bad); }
  button { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
  button:hover { border-color: var(--accent); } button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
