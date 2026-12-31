<script lang="ts">
  // One line on the Exercises page, the Map and the left panel: a switch that
  // shows the current item in another view, and its main path on the Map.
  import { untrack } from 'svelte';
  import { copiesOf, nodeOf, place, rowOf, sameFolder } from '../../../lib/learn-place.svelte';
  import { map } from '../../../lib/map-store.svelte';
  import { labelSuffix } from '../../../lib/keybindings.svelte';
  import { openMove, titleAt, toList, toMap } from '../../../lib/place-moves.svelte';
  import { goTree } from '../../../lib/reveal-item.svelte';
  import { copyItemLink, refused } from '../../../lib/item-link.svelte';
  import LinkField from './LinkField.svelte';
  import MapPath from './MapPath.svelte';
  import WorkingOn from './WorkingOn.svelte';
  import StandInActs from './StandInActs.svelte';
  import { fleet } from '../../../lib/exercises-home.svelte';

  let { view, folder = '', compact = false, on = true, front = true, working = true, id: shown, onselect }: {
    view: 'list' | 'map' | 'exercise' | 'page'; folder?: string;  // 'page': another page of the Exercises tab
    compact?: boolean;                   // one short line beside the breadcrumbs, without the switch
    on?: boolean;                        // false while hidden: nothing is loaded
    front?: boolean;                     // false in the left panel while another page covers the exercise
    working?: boolean;                   // false where the page itself shows the active session
    id?: string | null;                  // the Map says what it has selected
    onselect?: (id: string) => void;     // where a path step goes; the Map when absent
  } = $props();

  const inExercise = $derived(view === 'exercise' && front);
  // The open exercise belongs to another host that is down: say so where the work is done.
  const doing = $derived(inExercise && !compact && place.at ? fleet.exercises.find((e) => e.host && e.standIn?.here && e.standIn.clientPath && sameFolder(e.standIn.clientPath, place.at!)) : undefined);
  let width = $state(0);
  const narrow = $derived(width > 0 && width < 600);
  const graph = $derived(map.graph);
  const id = $derived(shown !== undefined ? shown : nodeOf(graph, place.at));
  const node = $derived(id ? graph?.node(id) : null);
  const copies = $derived(copiesOf(node));
  const away = $derived(!copies.here && copies.away ? copies.away : null);

  // The Map loads its own data. Here it is loaded once, after the view has drawn,
  // and once more for an item too new to be in it.
  let asked = '';
  $effect(() => {
    const want = place.at;
    if (view === 'map' || !on || !want || map.loading || asked === want || (map.loaded && id)) return;
    const timer = setTimeout(() => { asked = want; untrack(() => void map.refresh(folder)); }, 300);
    return () => clearTimeout(timer);
  });

  // The Map has loaded and shows nothing, as after an address of a removed item: there is no place to wait for.
  const nowhere = $derived(shown === null && map.loaded && !map.loading);
  const open = $derived(openMove(id));
  const gone = $derived(!!graph && map.loaded && !map.loading && !id && !!place.at && shown === undefined && asked === place.at);
</script>

{#if compact}
  <div class="compact">
    <WorkingOn {on} {inExercise} />
    {#if id || place.at}
      {@const name = node?.title ?? titleAt(place.at ?? '')}
      <span class="look"><span class="dim tag">Looking at</span><button type="button" title="Show on Map: {name}" onclick={() => toMap(id)}>{name}</button></span>
    {/if}
  </div>
{:else}
{#if working}<WorkingOn {on} {inExercise} {narrow} />{/if}
{#if doing?.standIn}<div class="doing"><StandInActs host={doing.host!} id={doing.id} sid={doing.standIn.sid} /></div>{/if}
<div class="place" class:narrow bind:clientWidth={width}>
  <div class="switch" role="group" aria-label="Show the current item in">
    <button type="button" aria-label="Show in Exercises" title={`Show in Exercises${labelSuffix('gmd.exercises.showInList')}`} aria-pressed={view === 'list'} onclick={() => view !== 'list' && toList(id)}>Exercises</button>
    <button type="button" aria-label="Show on Map" title={`Show on Map${labelSuffix('gmd.exercises.showOnMap')}`} aria-pressed={view === 'map'} onclick={() => view !== 'map' && toMap(id)}>Map</button>
    <button type="button" aria-label="Open exercise" title={`${open.title}${labelSuffix('gmd.exercises.openCurrent')}`} disabled={open.off && !inExercise} aria-pressed={inExercise} onclick={() => !inExercise && open.run()}>Exercise</button>
  </div>
  {#if id || (place.at && !nowhere)}<span class="dim tag">Looking at</span>{/if}
  {#if graph && (id || !place.at || nowhere)}
    <MapPath {graph} {id} {narrow} suffix={away ? `on ${away.host}` : ''} onselect={onselect ?? (view === 'list' ? goTree : toMap)}>
      {#if id}<button type="button" class="copy" aria-label="Copy link" title="Copy link" onclick={() => void copyItemLink(view === 'list' ? 'tree' : 'map', id, node?.title ?? id)}><i class="codicon codicon-link" aria-hidden="true"></i></button>{/if}
    </MapPath>
  {:else if gone}
    <span class="dim">This item is no longer here. It may have been renamed or removed.</span>
  {:else if place.at}
    <span class="wait">{#if rowOf(place.at) || place.at.includes('/')}<span>{titleAt(place.at)}</span>{/if}
      {#if map.loaded && !map.loading && !graph}<button type="button" onclick={() => void map.refresh(folder)}>Retry</button>{:else}<i aria-label="Loading its place on the Map"></i>{/if}</span>
  {:else}
    <span class="dim none">Open an exercise to see where it sits.</span>
  {/if}
</div>
{#if refused.link && front}<div class="refused" role="alert"><LinkField link={refused.link} /> <button type="button" onclick={() => (refused.link = '')}>Close</button></div>{/if}
{/if}

<style>
  .doing { padding: 8px; border-bottom: 1px solid var(--line, #333); }
  .place { display: flex; align-items: center; flex: none; gap: 4px 10px; min-width: 0; font-size: 12px; line-height: 18px; }
  .compact { display: flex; align-items: center; justify-content: flex-end; gap: 14px; min-width: 0; font-size: 12px; line-height: 18px; white-space: nowrap; }
  .look { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
  .look button { min-width: 0; max-width: 220px; padding: 0; overflow: hidden; text-overflow: ellipsis; font: inherit; font-weight: 600; color: var(--accent, #58a6ff); background: none; border: 0; cursor: pointer; }
  .look button:hover { text-decoration: underline; }
  .look button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .place.narrow { flex-direction: column; align-items: stretch; }
  .switch { display: inline-flex; flex: none; align-self: flex-start; border: 1px solid var(--line, #383838); border-radius: 5px; overflow: hidden; }
  .switch button { padding: 2px 9px; font: inherit; color: var(--fg, #d0d0d0); background: none; border: 0; border-radius: 0; cursor: pointer; }
  .switch button + button { border-left: 1px solid var(--line, #383838); }
  .switch button[aria-pressed='true'] { color: var(--accent, #58a6ff); font-weight: 600; cursor: default; }
  .switch button:disabled { opacity: 0.55; cursor: default; }
  .switch button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: -2px; }
  .tag { flex: none; }
  .dim { color: var(--dim, #a0a0a0); }
  .none { line-height: 24px; }   /* as high as the path, which takes its place once the Map has loaded */
  .wait { display: inline-flex; align-items: center; gap: 8px; min-width: 0; min-height: 24px; }
  .wait i { width: 90px; height: 6px; border-radius: 3px; background: var(--line, #383838); }
  .copy { flex: none; padding: 2px 5px; color: inherit; background: none; border: 0; cursor: pointer; }
  .refused { display: flex; align-items: end; gap: 8px; padding: 4px 8px; }
</style>
