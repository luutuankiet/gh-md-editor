<script lang="ts" module>
  const FIRST = 50;
  // The arrival already shown. Coming back to it keeps the reader's scroll place.
  const shown = { n: -1, id: '' };
</script>

<script lang="ts">
  import { offerForNode } from '../../../lib/stand-in.svelte';
  import { copyItemLink } from '../../../lib/item-link.svelte';
  // The Exercises page as an outline of the tree the Map draws. Only open
  // branches become rows. Folding never changes the current item.
  import { STATE_WORDS, doneKind } from '../../../lib/learn-words';
  import { tip } from '../../../lib/tip';
  import { getContext, tick, untrack } from 'svelte';
  import { ROW_MENU, type RowMenu } from '../../../lib/row-menu';
  import { home, fleet, openFromHome, remoteUrl, exerciseUrl, titleOf, treeHash, STATE_LOOK } from '../../../lib/exercises-home.svelte';
  import { copiesOf, fleetRowOf, landing, nodeOf, place, rowOf } from '../../../lib/learn-place.svelte';
  import { UNPLACED_ID, type GraphNode, type LearningGraph } from '../../../lib/learning-graph';
  import { goMap } from '../../../lib/reveal-item.svelte';
  import { pickedOf, picks } from '../../../lib/pick.svelte';
  import PickBox from './PickBox.svelte';
  import { foldOf, setAllFolds, setFold } from '../../../lib/group-folds.svelte';
  import { availableIn, hiddenWhenDone, picksInside } from '../../../lib/hide-done';
  import { doneHides, hideDone, liftHideDone } from '../../../lib/hide-setting.svelte';

  let { graph, keep = null, leaves, onclear }: {
    graph: LearningGraph;
    keep?: ((n: GraphNode) => boolean) | null;  // the page's filter; null when nothing is filtered
    leaves: (id: string) => string[];           // what picking a parent takes
    onclear: (what: 'route' | 'filter') => void;  // the linked roadmap or the filter hides the item to show
  } = $props();

  const KIND: Record<string, string> = { domain: 'Domain', area: 'Area', skill: 'Skill', topic: 'Topic', exercise: 'Exercise', unplaced: 'Not placed yet' };
  const kindOf = (n: GraphNode) => (n.kind === 'topic' && n.set ? 'Exercise set' : KIND[n.kind]);
  // The same shapes as on the Map.
  const SHAPE: Record<string, string> = { area: '8,2 13.2,5 13.2,11 8,14 2.8,11 2.8,5', skill: '8,2 14,8 8,14 2,8' };

  const current = $derived(nodeOf(graph, place.at));
  const path = $derived(new Set(current ? graph.upward(current) : []));
  const roots = $derived(graph.nodes.filter((n) => n.kind in KIND && n.id !== UNPLACED_ID && graph.upward(n.id).length === 1).map((n) => n.id));
  // With a filter: each match and everything above it.
  const kept = $derived.by(() => {
    if (!keep) return null;
    const ids = new Set<string>();
    for (const n of graph.nodes) if (n.kind === 'exercise' && keep(n)) for (const up of graph.upward(n.id)) ids.add(up);
    return ids;
  });
  // Levels that hold an exercise. The progress count cannot tell: it also counts skills.
  const filled = $derived.by(() => {
    const ids = new Set<string>();
    for (const n of graph.nodes) if (n.kind === 'exercise' && !n.archived) for (const up of graph.upward(n.id)) ids.add(up);
    return ids;
  });
  let shut = $state<Record<string, boolean>>({});  // folded by hand while filtering
  let all = $state<Record<string, boolean>>({});   // `Show all` was pressed
  let showEmpty = $state(false);
  const isOpen = (n: GraphNode) => (kept ? !shut[n.id] : foldOf('tree', n.id) ?? n.kind === 'domain');
  // Every branch the reader can open, for the two buttons in the toolbar.
  const parents = $derived(graph.nodes.filter((n) => n.kind in KIND && n.kind !== 'exercise' && (kept ? kept.has(n.id) : filled.has(n.id))));
  export const canFold = (open: boolean) => parents.some((n) => isOpen(n) !== open);
  export function foldAll(open: boolean) {
    if (kept) shut = open ? {} : Object.fromEntries(parents.map((n) => [n.id, true]));
    else setAllFolds('tree', open);
  }

  // `Hide done`: a parent goes when nothing is left in it, and says how many are left instead of 6/9.
  const inside = $derived(hideDone.on ? picksInside(graph, picks.ids.keys()) : undefined);
  const hides = $derived.by(() => {
    const done = doneHides();
    if (!done) return null;
    const { ids } = hiddenWhenDone(graph, picks.ids.keys(), { showEmpty, inside });
    return (n: GraphNode) => (n.kind === 'exercise' ? done(n.id) : ids.has(n.id));
  });

  type Row = { node: GraphNode; depth: number; open: boolean | null; more: number };
  const rows = $derived.by(() => {
    const out: Row[] = [];
    const listed = (id: string) => {
      const n = graph.node(id);
      if (!n || !(n.kind in KIND)) return false;
      if (hides?.(n)) return false;
      if (kept) return kept.has(id);
      if (path.has(id)) return true;
      return n.kind === 'exercise' ? !n.archived : showEmpty || filled.has(id);
    };
    const walk = (id: string, depth: number) => {
      const node = graph.node(id)!;
      if (node.kind === 'exercise') { out.push({ node, depth, open: null, more: 0 }); return; }
      const open = isOpen(node);
      out.push({ node, depth, open, more: 0 });
      if (!open) return;
      const kids = graph.children(id).filter(listed);
      const cut = kids.length > FIRST && !all[id] && !kids.slice(FIRST).some((k) => path.has(k));
      for (const k of cut ? kids.slice(0, FIRST) : kids) walk(k, depth + 1);
      if (cut) out.push({ node, depth: depth + 1, open: null, more: kids.length });
    };
    for (const id of [...roots, ...(graph.node(UNPLACED_ID) ? [UNPLACED_ID] : [])]) if (listed(id)) walk(id, 0);
    return out;
  });

  let box = $state<HTMLElement>();
  let focused = $state('');
  const stop = $derived(rows.some((r) => r.node.id === focused) ? focused : current && rows.some((r) => r.node.id === current) ? current : rows[0]?.node.id);
  const rowAt = (id: string) => box?.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`);

  // Arriving at an item opens its path, scrolls to it and marks it.
  $effect(() => {
    const n = landing.n;
    const id = current;
    if (!id || !box || (shown.n === n && shown.id === id)) return;
    shown.n = n;
    shown.id = id;
    untrack(() => void land(id));
  });
  async function land(id: string) {
    if (graph.node(id)?.kind === 'roadmap') return;   // a route has no row, and nothing hides it
    if (kept && !kept.has(id)) onclear('route');
    if (kept && !kept.has(id)) onclear('filter');
    // Only for an item asked for: a plain load lands on the last place with `landing.n` still 0.
    if (landing.n && graph.upward(id).some((up) => hides?.(graph.node(up)!))) liftHideDone();
    for (const up of graph.upward(id).slice(1)) { if (!foldOf('tree', up)) setFold('tree', up, true); shut[up] = false; }
    focused = id;
    // Opened before the list was read, the address still names a folder.
    if (/^#view=tree&at=/.test(location.hash)) markEntry(id);
    await tick();
    // After the page has put its own scroll place back.
    requestAnimationFrame(() => {
      const row = rowAt(id);
      row?.scrollIntoView({ block: 'center' });
      if (row && document.activeElement === document.body) row.focus({ preventScroll: true });
    });
  }

  // Back to a marked entry is a return, not an arrival. A pasted address has no mark.
  function markEntry(id: string) {
    history.replaceState({ ...history.state, gmdLanded: true }, '', `${location.pathname}${location.search}${treeHash(id)}`);
  }

  const rowMenu = getContext<RowMenu | undefined>(ROW_MENU);
  const checked = (n: GraphNode) => (n.kind === 'exercise' ? picks.ids.has(n.id) : ({ all: true, some: 'mixed', none: false } as const)[pickedOf(leaves(n.id))]);
  function toggle(r: Row) {
    if (kept) shut[r.node.id] = !!r.open;
    else setFold('tree', r.node.id, !r.open);
  }
  const whereIs = (n: GraphNode) => {
    const { here, away } = copiesOf(n);
    const row = !here && away ? fleetRowOf(away) : undefined;
    return { here, host: here ? null : away?.host ?? null, url: row ? remoteUrl(row) : null, offer: offerForNode(n) };
  };
  function act(r: Row) {
    if (r.more) { all[r.node.id] = true; return; }
    if (r.node.kind !== 'exercise') { toggle(r); return; }
    const { here, url, offer } = whereIs(r.node);
    const row = here ? rowOf(here) : undefined;
    if (row && !row.inWorkspace) window.open(exerciseUrl(row), '_blank', 'noopener');
    else if (here) {
      // Back from the exercise returns to its own row.
      markEntry(r.node.id);
      shown.id = r.node.id;
      openFromHome(here);
    } else if (offer?.main) offer.run();
    else if (url) window.open(url, '_blank', 'noopener');
  }
  function keys(e: KeyboardEvent, i: number) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target !== e.currentTarget) return;
    const r = rows[i];
    const go = (to: Row | undefined) => { if (to) { focused = to.node.id; rowAt(to.node.id)?.focus(); } };
    if (e.key === 'ArrowDown') go(rows[i + 1]);
    else if (e.key === 'ArrowUp') go(rows[i - 1]);
    else if (e.key === 'Home') go(rows[0]);
    else if (e.key === 'ArrowRight') { if (r.open === false) toggle(r); else if (r.open) go(rows[i + 1]); }
    else if (e.key === 'ArrowLeft') { if (r.open) toggle(r); else go(rows.slice(0, i).reverse().find((x) => x.depth < r.depth)); }
    else if (e.key === 'Enter' || e.key === ' ') act(r);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  const stateOf = (n: GraphNode) => (n.state === 'done' ? { icon: STATE_LOOK.done.icon, ...STATE_WORDS[doneKind(n.byHand)] }
    : n.state === 'attempted' ? { icon: STATE_LOOK.progress.icon, ...STATE_WORDS.progress } : { icon: STATE_LOOK.new.icon, ...STATE_WORDS.new });
</script>

<label class="empties" use:tip={'Also list areas, skills and topics that have no exercises yet.'}><input type="checkbox" bind:checked={showEmpty} /> Show empty</label>
<div class="tree" role="tree" aria-label="Exercises by map" bind:this={box}>
  {#each rows as r, i (r.more ? `more:${r.node.id}` : r.node.id)}
    {@const n = r.node}
    {#if r.more}
      <button type="button" class="more" style:margin-left="{r.depth * 18 + 24}px" onclick={() => act(r)}>Show all {r.more}</button>
    {:else}
      {@const leaf = n.kind === 'exercise'}
      {@const at = leaf ? whereIs(n) : null}
      {@const sum = leaf ? null : graph.rollUp(n.id)}
      {@const title = leaf ? n.title || titleOf(n.id) : n.id === UNPLACED_ID ? 'Not placed yet' : n.title}
      <div class="tr" class:xrow={leaf} class:head={!leaf} class:revealed={n.id === current} role="treeitem" data-node={n.id} data-pick={leaf ? n.id : undefined} data-pick-parent={leaf ? undefined : n.id}
        aria-checked={picks.showing ? checked(n) : undefined} data-path={at?.here ?? undefined}
        aria-level={r.depth + 1} aria-expanded={r.open ?? undefined} aria-selected={n.id === current} aria-current={n.id === current ? 'location' : undefined} tabindex={n.id === stop ? 0 : -1}
        style:padding-left="{r.depth * 18 + 4}px" onclick={() => act(r)} oncontextmenu={(e) => rowMenu?.(e, { node: n.id, item: at?.here ? home.items.find((x) => x.path === at.here) : undefined })} onkeydown={(e) => keys(e, i)} onfocus={() => (focused = n.id)}>
        <i class="codicon {leaf ? '' : r.open ? 'codicon-chevron-down' : 'codicon-chevron-right'} fold" aria-hidden="true"></i>
        {#if picks.showing}<PickBox id={n.id} leaves={leaf ? undefined : () => leaves(n.id)} folded={!r.open} name={title} />{/if}
        {#if leaf}
          {@const st = stateOf(n)}
          <i class="codicon codicon-{st.icon} st" class:done={n.state === 'done'} role="img" aria-label={st.word} use:tip={`${st.word}. ${st.means}`}></i>
        {:else}
          <svg width="14" height="14" viewBox="0 0 16 16" role="img" aria-label={kindOf(n)}><title>{kindOf(n)}</title>
            {#if SHAPE[n.kind]}<polygon points={SHAPE[n.kind]} />{:else if n.kind === 'topic'}<circle cx="8" cy="8" r="5.5" />{:else}<rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />{/if}</svg>
        {/if}
        <span class="title" {title}>{title}</span>
        {#if n.kind !== 'unplaced' && graph.pathUp(n.id).steps[1]?.by === 'suggested'}<em use:tip={'Guess: an agent proposed this link and you have not confirmed it. Click the item to see why.'}>Guess</em>{/if}
        {#if leaf && n.setTitle}<span class="dim set" title="Exercise set: {n.setTitle}">{n.setTitle}</span>{/if}
        {#if at?.host}<span class="dim" class:spare={at.offer?.main} title={at.offer?.main ? at.offer.line : at.url ? `Opens on ${at.host} in a new tab` : `Only on ${at.host}`}>{at.url || at.offer?.main ? 'on' : 'Only on'} {at.host}</span>{/if}
        {#if at?.offer}{@const offer = at.offer}<button type="button" class="tomap do" class:main={offer.main} tabindex="-1" aria-label="Do {title} here" use:tip={offer.line || `Do ${at.host}'s exercise on this computer.`} onclick={(e) => { e.stopPropagation(); offer.run(); }}><i class="codicon codicon-desktop-download" aria-hidden="true"></i>{offer.main ? ' Do it here' : ''}</button>{/if}
        {#if sum}{#if hides && (filled.has(n.id) || inside?.has(n.id))}{@const left = availableIn(graph, n.id)}{@const held = inside?.get(n.id)}<span class="dim count" title={held ? `${left} left, ${held} picked` : `${left} left to do`}>{left} left</span>{:else if filled.has(n.id)}<span class="dim count" title="{sum.passed + sum.selfDone} of {sum.total} done: {sum.passed} passed, {sum.selfDone} marked done">{sum.passed + sum.selfDone}/{sum.total}</span>{:else}<span class="dim">No exercises yet: ask your coding agent for one</span>{/if}{/if}
        <button type="button" class="tomap" tabindex="-1" aria-label="Copy link to {title}" use:tip={'Copy link'} onclick={(e) => { e.stopPropagation(); void copyItemLink('tree', n.id, title); }}><i class="codicon codicon-link" aria-hidden="true"></i></button><button type="button" class="tomap next" tabindex="-1" aria-label="Show {title} on Map" use:tip={'Go to this item on the Map, to see what is around it.'} onclick={(e) => { e.stopPropagation(); goMap({ item: n.id }); }}><i class="codicon codicon-type-hierarchy-sub" aria-hidden="true"></i></button>
      </div>
    {/if}
  {/each}
</div>

<style>
  .empties { display: inline-flex; align-items: center; gap: 5px; margin: 4px 0; font-size: 12px; color: var(--dim, #a0a0a0); }
  .tr { display: flex; align-items: center; gap: 7px; min-height: 26px; padding-right: 6px; border-radius: 4px; font-size: 13px; cursor: pointer; }
  .tr:hover { background: var(--hover, #2a2d2e); }
  .tr.revealed { background: color-mix(in srgb, var(--accent, #58a6ff) 16%, transparent); box-shadow: inset 2px 0 var(--accent, #58a6ff); }
  .tr:focus-visible, button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: -2px; }
  .head .title { font-weight: 600; }
  /* The branch being read stays on top; the next one takes its place. */
  .tr.head { position: sticky; top: calc(var(--menu-h, 0px) + var(--said-h, 0px)); z-index: 3; background: var(--bg, #1d1f21); }
  .tr.head:hover { background: var(--hover, #2a2d2e); }
  .tr.head.revealed { background: color-mix(in srgb, var(--accent, #58a6ff) 16%, var(--bg, #1d1f21)); }
  .tr { scroll-margin-top: calc(var(--menu-h, 0px) + var(--said-h, 0px) + 34px); }
  .fold { flex: none; width: 16px; }
  .st { flex: none; width: 14px; font-size: 14px; color: var(--dim, #a0a0a0); }
  .st.done { color: var(--ok, #3fb950); }
  svg { flex: none; fill: none; stroke: var(--dim, #a0a0a0); stroke-width: 1.5; }
  .title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dim, em { flex: none; font-size: 12px; font-style: normal; color: var(--dim, #a0a0a0); }
  .set { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  em { padding: 0 5px; border: 1px dashed currentColor; border-radius: 4px; }
  .count { font-variant-numeric: tabular-nums; }
  .tomap { margin-left: auto; padding: 2px 5px; color: inherit; background: none; border: 0; opacity: 0; cursor: pointer; }
  .tomap.next, .do ~ .tomap { margin-left: 0; }
  .tr:hover .tomap, .tr:focus-within .tomap { opacity: 1; }
  .more { padding: 3px 9px; font-size: 12px; }
  .tr .do.main { width: auto; padding: 1px 8px; font-size: 12px; white-space: nowrap; opacity: 1; visibility: visible; background: #a85500; color: #fff; border-radius: 4px; }
  /* The button needs the room; its tip and the line above the list still name the host. */
  @container (max-width: 480px) { .spare { display: none; } }
</style>
