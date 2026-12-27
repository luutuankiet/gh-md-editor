<script lang="ts">
  // The Map's menu and details card for a search result, over the search page.
  import { tick } from 'svelte';
  import { copyItemLink } from '../../../lib/item-link.svelte';
  import type { HomeExercise } from '../../../lib/exercises-home.svelte';
  import { focus } from '../../../lib/focus.svelte';
  import { itemActs, nodeOfRow } from '../../../lib/item-acts.svelte';
  import { retry, type SearchRow } from '../../../lib/learner-search.svelte';
  import { localPath } from '../../../lib/map-actions';
  import { focusEntries, focusLine, focusScope } from '../../../lib/map-focus';
  import { map } from '../../../lib/map-store.svelte';
  import { leavesUnder, pickEntry, togglePick } from '../../../lib/pick.svelte';
  import { goMap } from '../../../lib/reveal-item.svelte';
  import ActionIcon from './ActionIcon.svelte';
  import MapCard from './MapCard.svelte';
  import MapMenu from './MapMenu.svelte';

  let { folder, onOpenExercise, onDelete, onLeave }: {
    folder: string; onOpenExercise: (i: HomeExercise) => void; onLeave: () => void;   // onLeave: the page changed to the Map
    onDelete: (path: string, answer: (deleted: string[]) => void) => void;
  } = $props();

  const graph = $derived(map.graph);
  let card = $state<string | null>(null);
  let menu = $state<{ id: string; x: number; y: number; start?: 'parent'; opener: HTMLElement } | null>(null);
  let anchor = $state({ x: 0, y: 0, r: 4 });
  let gone = $state('');
  let layer = $state<HTMLElement>();
  let shown = $state(false);   // the card measures the layer when it mounts, so the layer shows first
  let asked = 0;

  function openCard(id: string) { if (menu) anchor = { x: menu.x, y: menu.y, r: 4 }; card = id; }
  const acts = itemActs({ graph: () => graph, card: () => card, menu: () => menu?.id ?? null, openCard, onOpenExercise: (i) => onOpenExercise(i) });
  $effect(() => {
    if (!card || !layer) return;
    layer.showPopover();
    shown = true;
    return () => { shown = false; layer?.hidePopover(); };
  });

  /** Opens the menu for a result. A result the Map does not have keeps the browser's own menu. */
  export async function open(row: Pick<SearchRow, 'open'>, e: MouseEvent) {
    if (e.button === 2 && e.shiftKey) return;   // Shift gives the browser's own menu, as everywhere
    const opener = e.currentTarget as HTMLElement, box = opener.getBoundingClientRect();
    const at = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: box.left + 8, y: box.bottom };   // the menu key has no point
    const turn = ++asked;
    if (graph && !nodeOfRow(graph, row as SearchRow)) return;
    e.preventDefault();
    if (!graph) await map.refresh(folder);
    // Another load can overtake this one; its answer is the one to wait for.
    while (!map.graph && map.loading && turn === asked) await new Promise((done) => setTimeout(done, 100));
    if (turn !== asked || !opener.isConnected) return;
    const id = nodeOfRow(map.graph, row as SearchRow);
    if (!id) { acts.problem = 'This result is not on the Map, so there are no actions for it.'; return; }
    card = null;
    await tick();
    menu = { id, ...at, opener };
  }

  const leavesOf = (id: string) => (graph!.node(id)?.kind === 'exercise' ? null : leavesUnder(graph!, id));
  const offerOf = (id: string) => (focus.available ? pickEntry(graph!.node(id)?.title ?? '', id, leavesOf(id)) : null);
  const pick = (id: string) => togglePick(id, leavesOf(id));
  function menuFromCard(id: string, from: HTMLElement, start?: 'parent') {
    const box = from.getBoundingClientRect();
    menu = { id, x: box.left, y: box.bottom + 4, start, opener: from };
  }
  function deleteExercise(id: string) {
    const node = graph?.node(id), path = node && localPath(node);
    if (!path) return;
    card = null;   // it would cover the question
    gone = '';
    onDelete(path, (deleted) => {
      if (!deleted.length) return;
      gone = `Deleted ${node.title} from disk.`;
      void map.refresh();
      retry();
    });
  }
  function showOnMap(id: string) {
    goMap(id.startsWith('roadmap:') ? { roadmap: id.slice('roadmap:'.length) } : { at: id });
    onLeave();
  }

  // Before the page's own keys: Esc there clears the search.
  function onkeydown(e: KeyboardEvent) {
    if (!card || menu) return;
    const inside = e.target instanceof Element && !!e.target.closest('.map-card');
    if (e.key === 'Escape' && !inside) card = null;
    else if (e.key === 'x' && inside && focus.available && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) pick(card);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  function onpress(e: Event) {
    if (card && !(e.target instanceof Element && e.target.closest('.map-card, [popover]'))) card = null;
  }
</script>

<svelte:window onkeydowncapture={onkeydown} onpointerdowncapture={onpress} />

{#if gone}<p class="line" role="status">{gone} <button type="button" class="fact" onclick={() => (gone = '')}>Close</button></p>{/if}
{#if acts.problem}<p class="line bad" role="alert">{acts.problem} <button type="button" class="fact" onclick={() => (acts.problem = '')}>Close</button></p>{/if}

<div class="layer" popover="manual" bind:this={layer}>
  {#if shown && card && graph?.node(card)}
    <MapCard {graph} id={card} {anchor} own={acts.own?.id === card ? acts.own.entry : null} said={acts.cardNote} onmark={acts.mark} ondelete={deleteExercise}
      onkeep={acts.keepPlace} onmove={(id, from) => menuFromCard(id, from, 'parent')} onunguess={acts.removeGuess} onmore={(id, from) => menuFromCard(id, from)}
      onselect={(id) => (card = id)} onopen={acts.openExercise} onclose={() => (card = null)}>
      {#snippet main(node)}
        {@const scope = focusScope(graph, node)}
        {@const offer = offerOf(node.id)}
        {#each focusEntries(scope, node) as f (f.act)}
          <button type="button" class="fact" class:lead={f.lead} title={f.title} onclick={() => void acts.doFocus(node.id, f.act)}><ActionIcon name={f.act === 'start' ? 'focus' : f.act} />{f.label}</button>
        {/each}
        {#if offer && !offer.off}<button type="button" class="fact" title={offer.title} onclick={() => pick(node.id)}><i class="codicon codicon-{offer.out ? 'close' : 'check'}" aria-hidden="true"></i>{offer.label}</button>{/if}
        {#if focusLine(scope, node)}<span class="fline">{focusLine(scope, node)}</span>{/if}
      {/snippet}
    </MapCard>
  {/if}
</div>

{#if menu && graph}
  {@const id = menu.id}
  <MapMenu {graph} {id} own={acts.menuOwn} x={menu.x} y={menu.y} start={menu.start} opener={menu.opener} onclose={() => (menu = null)} offMap={showOnMap}
    view={{ pinned: false, pins: 0, canOpen: false, canFold: false, only: null, light: { kind: 'none' }, pick: offerOf(id) }}
    actions={{
      details: openCard, openExercise: acts.openExercise, copy: (i, text, what) => void acts.copyPrompt(i, text, what), deleteExercise,
      link: (i) => void copyItemLink('map', i, graph.node(i)?.title ?? i),
      focus: (i, act) => void acts.doFocus(i, act), mark: (i, to) => { openCard(i); acts.mark(i, to); },
      // The card opens for these: nothing else on this page shows what they did.
      pick: (i) => { openCard(i); pick(i); },
      moveTo: (i, parent) => { openCard(i); acts.moveTo(i, parent); }, removeGuess: (link) => { openCard(link.from); acts.removeGuess(link); },
      light: () => {}, only: () => {}, hide: () => {}, openAll: () => {}, foldAll: () => {}, unpin: () => {}, unpinAll: () => {},
    }} />
{/if}

<style>
  .layer { position: fixed; inset: 0; box-sizing: border-box; width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; padding: 0; overflow: visible; color: inherit; background: none; border: 0; pointer-events: none; }
  .layer :global(.map-card) { pointer-events: auto; }
  .fact { display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; font: inherit; color: var(--fg, #d0d0d0); background: none; border: 1px solid var(--edge, #757a80); border-radius: 4px; cursor: pointer; }
  .fact.lead { color: var(--bg, #1e1e1e); font-weight: 600; background: var(--accent, #58a6ff); border-color: transparent; }
  .fact:hover { border-color: var(--accent, #58a6ff); }
  .fact:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .fline { color: var(--dim, #a0a0a0); }
  .line { margin: 8px 0; padding: 8px 10px; border: 1px solid var(--line); border-left: 3px solid var(--warm); border-radius: 4px; } .line.bad { border-left-color: var(--bad); }
</style>
