<script lang="ts">
  // The rows of the home's search page. Text from items is only ever text: a
  // match is marked by splitting the string, never by writing HTML.
  import { onMount } from 'svelte';
  import { ago, groupOf, exerciseUrl, STATE_LOOK, type HomeExercise } from '../../../lib/exercises-home.svelte';
  import { search, groupsOf, keywordRows, hashOfRow, itemOf, retry, retryMeaning, type SearchRow, type SearchWhy } from '../../../lib/learner-search.svelte';
  import { toClipboard } from '../../../lib/clipboard';
  import { nodeOfRow } from '../../../lib/item-acts.svelte';
  import { map } from '../../../lib/map-store.svelte';
  import { leavesUnder, pickId } from '../../../lib/pick.svelte';
  import FocusFlag from './FocusFlag.svelte';
  import ResultActions from './ResultActions.svelte';
  import Lineage from './Lineage.svelte';
  import { itemOfNode, type Item } from '../../../lib/lineage';
  import { practicePrompt } from '../../../../server/exercise-prompt.mjs';

  let { folder, onOpen, onSettings, onOpenExercise, onDelete, onLeave }: { folder: string; onOpenExercise: (i: HomeExercise) => void; onLeave: () => void; onDelete: (path: string, answer: (deleted: string[]) => void) => void; onSettings: () => void; onOpen: (row: Pick<SearchRow, 'id' | 'open'>, e: MouseEvent) => void } = $props();

  const SHOWN = 3;
  const NEEDS_SHOWN = 3;
  const FIELD: Record<string, string> = {
    title: 'Title', topic: 'Exercise set', topicTitle: 'Exercise set title', summary: 'Summary', principle: 'Principle', pattern: 'Pattern', tags: 'Tag', readme: 'Instructions',
    code: 'Code', blurb: 'Description', about: 'About', aliases: 'Also called', roadmap: 'Roadmap',
  };
  // [this row names the other item, the other item names this row]
  const RELATION: Record<string, [string, string]> = {
    topic: ['Practises', 'Practised by'], skill: ['Trains', 'Trained by'], buildsOn: ['Builds on', 'Leads to'],
    prerequisite: ['Needs', 'Needed for'], parent: ['Part of', 'Contains'],
  };
  type Look = { icon: string; word: string };
  const SKIPPED: Look = { icon: 'circle-slash', word: 'Skipped' };
  const { new: NEW, progress: PROGRESS, done: DONE, missing: GONE } = STATE_LOOK;
  const ROW_STATE: Record<string, Look> = { new: NEW, attempted: PROGRESS, learning: PROGRESS, claimed: DONE, done: DONE, skip: SKIPPED, missing: GONE };
  // The server's whole reason for a match in code; there are no matched words in it to mark.
  const PLACE_ONLY = ['Found in the starter code', 'Found in the instructions'];
  const MISSING: Record<string, string> = { roadmaps: 'Roadmaps and skills', exercises: 'Exercises', 'other computers': 'Exercises on your other computers' };

  const rows = $derived(keywordRows());
  const groups = $derived(groupsOf(rows));
  const best = $derived(rows[0]);
  const weaker = $derived(rows.filter((r) => r.weaker));
  // It belongs to the server's first row, so it goes when that row stands elsewhere.
  const next = $derived(best && best.id === search.found?.results[0].id ? search.found.next : null);
  const meaning = $derived(search.meaning);
  const others = $derived(meaning?.state === 'ready' ? meaning.otherHosts : undefined);
  const count = $derived(rows.length + (search.lead ? meaning?.results.length ?? 0 : 0));
  const title = $derived(search.found?.nameMatch ? 'Best match' : search.found?.exactMatch ? 'Contains all these words' : meaning?.none && meaning.state !== 'building' ? 'Nothing matched closely. Nearest results' : 'No exact match. Closest results');
  const capped = $derived((search.found?.total ?? 0) > (search.found?.results.length ?? 0));
  const nameOf = (item: { title: string; displayTitle?: string }) => item.displayTitle ?? item.title;
  const names = (keys: string[]) => keys.map((k) => MISSING[k] ?? k).join(' and ');

  // The home's list is newer than an answer kept for Back.
  function stateOf(row: Pick<SearchRow, 'open' | 'state'>): Look | undefined {
    const item = itemOf(row);
    return item ? STATE_LOOK[groupOf(item)] : ROW_STATE[row.state ?? ''];
  }
  // What to do before this item, or that nothing is left to do. A finished item needs neither.
  function readiness(row: SearchRow) {
    const own = stateOf(row);
    if (!row.needs?.length || own === DONE || own === SKIPPED) return '';
    const open = row.needs.map((n) => ({ title: nameOf(n), look: stateOf(n) })).filter((n) => n.look !== DONE && n.look !== SKIPPED);
    if (!open.length) return 'Ready: prerequisites done';
    const more = open.length > NEEDS_SHOWN ? `, +${open.length - NEEDS_SHOWN} more` : '';
    return `Do first: ${open.slice(0, NEEDS_SHOWN).map((n) => (n.look ? `${n.title} (${n.look.word.toLowerCase()})` : n.title)).join(', ')}${more}`;
  }
  // Odd parts are the matched ones. `matched` holds whole words as the item spells
  // them; the typed `words` can be only the start of one.
  function parts(text: string, { matched, words = [] }: SearchWhy) {
    const end = matched ? '(?![\\p{L}\\p{N}])' : '';
    const any = (matched ?? words).filter(Boolean).sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return any.length ? text.split(new RegExp(`(?<![\\p{L}\\p{N}])(${any.join('|')})${end}`, 'giu')) : [text];
  }
  function link(row: Pick<SearchRow, 'open'>) {
    const item = itemOf(row);
    if (item) return { href: exerciseUrl(item), away: !item.inWorkspace };
    if (row.open.type === 'remote' && row.open.url) return { href: row.open.url, away: true };
    return { href: row.open.type === 'exercise' ? `?${new URLSearchParams({ exercise: row.open.path })}` : hashOfRow(row), away: false };
  }

  // The exercises a row stands for: itself, or those under a topic, skill or roadmap once the Map is loaded.
  function exercisesOf(row: SearchRow): string[] {
    const item = itemOf(row);
    if (item) return [pickId(item)];
    if (row.open.type === 'remote') return [pickId({ topic: row.place, name: row.title })];
    const id = nodeOfRow(map.graph, row);
    return !id ? [] : row.open.type === 'exercise' ? [id] : leavesUnder(map.graph!, id);
  }
  let actions = $state<ReturnType<typeof ResultActions>>();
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
    if (search.opened) el?.querySelector<HTMLElement>(`[data-id="${CSS.escape(search.opened)}"]`)?.focus({ preventScroll: true });
    return () => { for (const act of ACTS) window.removeEventListener(act, touch, true); };
  });
  const sits = (row: SearchRow): Item | null =>
    row.open.type === 'exercise' ? { kind: 'exercise', id: itemOf(row)?.path ?? row.open.path } : row.open.type === 'node' ? itemOfNode(row.open.node) : null;
</script>

{#snippet marked(text: string, w: SearchWhy)}{#each parts(text, w) as part, i}{#if i % 2}<mark>{part}</mark>{:else}{part}{/if}{/each}{/snippet}

{#snippet why(row: SearchRow)}
  {@const w = row.why}
  {#if w.via}{(RELATION[w.via.relation] ?? ['Linked to', 'Linked from'])[w.via.forward ? 0 : 1]}: {nameOf(w.via)}
  {:else if w.how === 'meaning'}Related by meaning
  {:else if w.field === 'title' && (w.how === 'exact' || w.how === 'prefix') && parts(nameOf(row), w).length > 1}<!-- the marked title says it -->
  {:else if w.field === 'summary' && row.summary && parts(row.summary, w).length > 1}<!-- the marked summary says it -->
  {:else if (w.how === 'exact' || w.how === 'prefix') && PLACE_ONLY.includes(w.snippet ?? '')}{w.snippet}
  {:else}
    {#if w.how === 'typo'}Similar spelling in {(FIELD[w.field ?? ''] ?? 'text').toLowerCase()}{:else if w.how === 'alias'}Another name for it in {(FIELD[w.field ?? ''] ?? 'text').toLowerCase()}{:else}{FIELD[w.field ?? ''] ?? 'Text'}{/if}{#if w.snippet && w.field !== 'title' && !PLACE_ONLY.includes(w.snippet)}: {@render marked(w.snippet, w)}{:else if w.how === 'exact' || w.how === 'prefix'}{' matches'}{/if}
  {/if}
{/snippet}

{#snippet hit(row: SearchRow)}
  {@const to = link(row)}
  {@const look = stateOf(row)}
  {@const ready = readiness(row)}
  <li>
    <a class="hit" data-id={row.id} href={to.href} target={to.away ? '_blank' : undefined} onclick={(e) => onOpen(row, e)} data-link-menu oncontextmenu={(e) => void actions?.open(row, e)}>
      <span class="state" class:done={look === DONE}>{#if look}<span class="codicon codicon-{look.icon}"></span> {look.word}{/if}</span>
      <span class="text">
      <span class="name" title={row.open.type === 'exercise' ? `Folder: ${row.open.path}` : undefined}>{@render marked(nameOf(row), row.why)}{#if to.away}<span title={row.open.type === 'remote' ? `Opens on ${row.open.host} in a new tab` : 'Opens its workspace in a new tab'}> ↗</span>{/if}<FocusFlag ids={exercisesOf(row)} counted={row.open.type !== 'exercise' && row.open.type !== 'remote'} /></span>
      {#if row.nameBy === 'folder'}<span class="summary">Folder: {row.place}/{row.title}</span>{/if}
      {#if row.outsideFilter}<span class="summary">Shown because its name matches; your filter leaves it out.</span>{/if}
      {#if row.summary}<span class="summary">{#if row.why.field === 'summary'}{@render marked(row.summary, row.why)}{:else}{row.summary}{/if}</span>{/if}
      <span class="line sub"><span class="place">{row.displayPlace ?? row.place}{#if row.open.type === 'remote'}{' '}· on host {row.open.host}{/if}</span><span class="why">{@render why(row)}</span></span>
      {#if ready}<span class="line sub needs">{ready}</span>{/if}
      </span>
    </a>
    {#if sits(row)}<Lineage item={sits(row)!} />{/if}
  </li>
{/snippet}

{#snippet near()}
  {#if meaning?.state === 'ready' && meaning.results.length}
    <section data-group="meaning">
      <h2>Related by meaning ({meaning.results.length})</h2>
      {#if !best}{@render ask()}{/if}
      <ul>{#each meaning.results as row (row.id)}{@render hit(row)}{/each}</ul>
    </section>
  {/if}
{/snippet}

{#snippet ask()}
  <div class="ask"><button type="button" onclick={() => void copyPrompt()}>Copy a prompt to make an exercise about this</button><span role="status">{copied}</span></div>
{/snippet}

<div class="results" bind:this={el}>
  <ResultActions bind:this={actions} {folder} {onOpenExercise} {onDelete} {onLeave} />
  <div class="sr" role="status">{#if search.answered !== null && !search.error}{capped ? `Showing the closest ${search.found?.results.length ?? 0}` : count ? `${count} ${count === 1 ? 'result' : 'results'}` : 'No results'}{#if weaker.length && !search.unfolded.weaker}, {weaker.length} weaker {weaker.length === 1 ? 'match' : 'matches'} hidden{/if}{count && !search.found?.exactMatch ? ', no exact match' : ''}{#if meaning?.state === 'ready' && meaning.results.length}, {meaning.results.length} related by meaning{/if}{/if}</div>
  <!-- One line that is always there, so the rows under it never move when its text changes. -->
  <p class="status muted" data-meaning={!search.words.trim() ? undefined : meaning?.state ?? 'looking'}>
    {#if !search.words.trim()}<span>Type to search exercises, roadmap topics and skills.</span>
    {:else if search.off}<span>Search is switched off.</span>
    {:else if !meaning}<span>Looking for related items…</span>
    {:else if meaning.state === 'off'}<span>Word matches only. Search by meaning is off.</span> <button type="button" onclick={onSettings}>Set it up</button>
    {:else if meaning.state === 'building'}<span>Preparing search by meaning{meaning.total ? `: ${meaning.done ?? 0} of ${meaning.total}` : ''}…</span>
    {:else if meaning.state === 'unavailable'}<span>Search by meaning is unavailable. Word matches only.</span> <button type="button" title={meaning.reason} onclick={retryMeaning}>Retry</button> <button type="button" onclick={onSettings}>Settings</button>
    {:else if meaning.results.length}<span>{meaning.results.length} related by meaning{!best ? '' : search.lead ? ', shown first' : ', below the word matches'}.</span>
    {:else}<span>Nothing {best ? 'more ' : ''}is related by meaning.</span>{/if}
  </p>
  {#if search.words.trim()}
    {#if search.off}
      <p class="notice" role="alert">{search.error}</p>
    {:else if search.error}
      <p class="notice bad" role="alert">Search did not work: {search.error} <button type="button" onclick={retry}>Try again</button></p>
    {/if}
    {#if search.found?.loading}
      <p class="notice">Still loading from the sync service. More matches may be added here.</p>
    {:else if search.found?.missing.length}
      <p class="notice">{names(search.found.missing)} could not be searched yet, so matches may be missing. <button type="button" onclick={retry}>Search again</button></p>
    {:else if search.found?.stale.length}
      <p class="notice">{names(search.found.stale)} come from the last saved copy and may be out of date.</p>
    {/if}

    {#if search.found?.noSuchName}<p class="notice">No exercise is named "{search.found.noSuchName}". If an agent suggested it, it may not be made yet.</p>{/if}
    {#if search.lead}{@render near()}{/if}
    {#if best}
      <section data-group="best">
        <div class="head"><h2>{title}</h2>{#if !search.found?.exactMatch}{@render ask()}{/if}</div>
        <ul>{@render hit(best)}</ul>
        {#if next}
          {@const to = link(next)}
          {@const id = `next:${next.id}`}
          <a class="next" data-id={id} href={to.href} target={to.away ? '_blank' : undefined} title={next.title} onclick={(e) => onOpen({ id, open: next.open }, e)} data-link-menu oncontextmenu={(e) => void actions?.open(next, e)}>Next: <b>{nameOf(next)}</b> ({stateOf(next)?.word.toLowerCase()}){#if to.away} ↗{/if}</a>
        {/if}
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
      {#if weaker.length}
        <section data-group="weaker">
          <button type="button" class="more" aria-expanded={!!search.unfolded.weaker} onclick={() => (search.unfolded.weaker = !search.unfolded.weaker)}>{search.unfolded.weaker ? 'Hide' : 'Show'} weaker matches ({weaker.length})</button>
          {#if search.unfolded.weaker}<ul>{#each weaker as row (row.id)}{@render hit(row)}{/each}</ul>{/if}
        </section>
      {/if}
    {:else if search.found && !search.found.loading && !search.lead}
      <div class="nothing">
        <p>Nothing matches "{search.answered}".</p>
        {@render ask()}
      </div>
    {/if}

    {#if search.answered !== null && !search.lead}{@render near()}{/if}
    {#if search.found?.late?.more}<p class="notice">Newer matches came in: {search.found.late.more}. <button type="button" onclick={retry}>Show them</button></p>{/if}
    {#if search.found?.late?.stale.length}<p class="notice">{names(search.found.late.stale)} come from the last saved copy and may be out of date.</p>{/if}
    {#if others?.notCovering.length}
      <p class="notice" data-uncovered>Search by meaning does not cover {others.notCovering.map((h) => `${h.host} (${h.reason})`).join(', ')}. Word search does.{#if others.loading}{' '}<button type="button" onclick={retryMeaning}>Search again</button>{/if}</p>
    {/if}
    {#if others?.old}<p class="notice">Search by meaning used a copy of your other computers' vectors read {ago(others.readAt)}.</p>{/if}
  {/if}
</div>

<style>
  .results { margin-top: 8px; overflow-wrap: anywhere; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--dim); margin: 18px 0 4px; }
  ul { list-style: none; margin: 0; padding: 0; } p { margin: 8px 0; } .muted { color: var(--dim); }
  .head { display: flex; flex-wrap: wrap; align-items: end; justify-content: space-between; gap: 0 12px; margin-bottom: 4px; } .ask { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; } .ask span:empty { margin-left: -8px; }
  .status { display: flex; align-items: center; gap: 8px; height: 28px; margin: 0; white-space: nowrap; } .status span { overflow: hidden; text-overflow: ellipsis; }
  .hit { display: flex; gap: 12px; padding: 6px 10px; border: 1px solid transparent; border-bottom-color: var(--line); color: inherit; text-decoration: none; }
  .hit:hover { background: var(--hover); } .hit:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; background: var(--hover); }
  /* The line goes under the strip, or the strip reads as part of the next result. */
  [data-group]:not([data-group=best]) li:has(> :global(.lineage)) { padding-bottom: 6px; border-bottom: 1px solid var(--line); } [data-group]:not([data-group=best]) li:has(> :global(.lineage)) > .hit { border-bottom-color: transparent; }
  li > :global(.lineage) { margin-left: 115px; } /* under the result's text */
  [data-group=best] .hit { border-color: var(--edge); border-radius: 6px; }
  .text { flex: 1; min-width: 0; } .line { display: flex; } .name { display: block; font-weight: 600; } .summary { display: block; }
  .next { display: inline-block; margin: 4px 0 0 105px; padding: 3px 10px; color: inherit; } .next:hover { background: var(--hover); } .next:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  [data-group=weaker] { margin-top: 12px; }
  .state { flex: 0 0 92px; font-size: 12px; line-height: 20px; color: var(--dim); } .state .codicon { font-size: 14px; vertical-align: -2px; } .state.done { color: #3fb950; }
  .sub { flex-wrap: wrap; justify-content: flex-start; gap: 0 12px; font-size: 12px; color: var(--dim); }
  .why { min-width: 0; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; }
  mark { background: none; color: #ffb86b; font-weight: 600; }
  .more { margin-top: 6px; } .nothing { padding: 24px 0; }
  .notice { border: 1px solid var(--line); border-left: 3px solid var(--warm); border-radius: 4px; padding: 8px 10px; } .notice.bad { border-left-color: var(--bad); }
  button { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
  button:hover { border-color: var(--accent); } button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
