<script lang="ts">
  // One line on the Exercises page, the Map and the left panel: a switch that
  // shows the current item in another view, and its main path on the Map.
  import { untrack } from 'svelte';
  import { exerciseUrl, goPage, openFromHome, remoteUrl, showHome, titleOf } from '../../../lib/exercises-home.svelte';
  import { copiesOf, fleetRowOf, nodeOf, place, rowOf, sameFolder } from '../../../lib/learn-place.svelte';
  import { map } from '../../../lib/map-store.svelte';
  import { goMap, revealItem } from '../../../lib/reveal-item.svelte';
  import MapPath from './MapPath.svelte';

  let { view, folder = '', on = true, front = true, id: shown, onselect }: {
    view: 'list' | 'map' | 'exercise'; folder?: string;
    on?: boolean;                        // false while hidden: nothing is loaded
    front?: boolean;                     // false in the left panel while another page covers the exercise
    id?: string | null;                  // the Map says what it has selected
    onselect?: (id: string) => void;     // where a path step goes; the Map when absent
  } = $props();

  const inExercise = $derived(view === 'exercise' && front);
  let width = $state(0);
  const narrow = $derived(width > 0 && width < 600);
  const graph = $derived(map.graph);
  const id = $derived(shown !== undefined ? shown : nodeOf(graph, place.at));
  const node = $derived(id ? graph?.node(id) : null);
  const copies = $derived(copiesOf(node));
  const away = $derived(!copies.here && copies.away ? copies.away : null);
  const awayRow = $derived(away ? fleetRowOf(away) : undefined);
  const awayUrl = $derived(awayRow ? remoteUrl(awayRow) : null);
  // Only a folder reads as a name; an id such as skills.de.x waits for the Map.
  const titleAt = (path: string) => titleOf(path.split('/').pop() ?? path);

  // The Map loads its own data. Here it is loaded once, after the view has drawn,
  // and once more for an item too new to be in it.
  let asked = '';
  $effect(() => {
    const want = place.at;
    if (view === 'map' || !on || !want || map.loading || asked === want || (map.loaded && id)) return;
    const timer = setTimeout(() => { asked = want; untrack(() => void map.refresh(folder)); }, 300);
    return () => clearTimeout(timer);
  });

  const open = $derived.by((): { off?: boolean; title: string; run: () => void } => {
    if (away) return awayUrl
      ? { title: `Open exercise on ${away.host}`, run: () => window.open(awayUrl, '_blank') }
      : { off: true, title: `Only on ${away.host}`, run: () => {} };
    const path = node?.kind === 'exercise' && copies.here ? copies.here : place.last;
    if (!path) return { off: true, title: 'Open an exercise first', run: () => {} };
    return { title: `Open exercise: ${titleAt(path)}`, run: () => {
      const row = rowOf(path);
      if (row && !row.inWorkspace && !(place.last && sameFolder(place.last, path))) window.open(exerciseUrl(row), '_blank');
      else openFromHome(path);
    } };
  });
  function toMap(to: string | null) {
    if (to) goMap(to.startsWith('skills.') ? { skill: to.slice(7) } : { item: to });
    else if (place.at) goMap({ item: place.at });
    else goPage('map');
    showHome();
  }
  function toList() {
    const set = node?.kind === 'topic' ? node.set : null;
    if (copies.here || away) void revealItem('exercise', copies.here ?? away!.id);
    else if (set) void revealItem('topic', set);
    else if (!node && place.at && rowOf(place.at)) void revealItem('exercise', place.at);
    else goPage('exercises');
    showHome();
  }
  // Said on the list, which is where the reader lands.
  const unlisted = $derived(view === 'list' && node && node.kind !== 'exercise' && !(node.kind === 'topic' && node.set)
    ? `${{ domain: 'Domains', area: 'Areas', skill: 'Skills', topic: 'Topics without exercises' }[node.kind as string] ?? 'These items'} are not listed here yet.` : '');
  const gone = $derived(!!graph && map.loaded && !map.loading && !id && !!place.at && shown === undefined && asked === place.at);
</script>

<div class="place" class:narrow bind:clientWidth={width}>
  <div class="switch" role="group" aria-label="Show the current item in">
    <button type="button" aria-label="Show in Exercises" title="Show in Exercises" aria-pressed={view === 'list'} onclick={() => view !== 'list' && toList()}>Exercises</button>
    <button type="button" aria-label="Show on Map" title="Show on Map" aria-pressed={view === 'map'} onclick={() => view !== 'map' && toMap(id)}>Map</button>
    <button type="button" aria-label="Open exercise" title={open.title} disabled={open.off && !inExercise} aria-pressed={inExercise} onclick={() => !inExercise && open.run()}>Exercise</button>
  </div>
  {#if graph && (id || !place.at)}
    <MapPath {graph} {id} {narrow} suffix={away ? `on ${away.host}` : ''} onselect={onselect ?? toMap} />
  {:else if gone}
    <span class="dim">This item is no longer here. It may have been renamed or removed.</span>
  {:else if place.at}
    <span class="wait">{#if rowOf(place.at) || place.at.includes('/')}<span>{titleAt(place.at)}</span>{/if}
      {#if map.loaded && !map.loading && !graph}<button type="button" onclick={() => void map.refresh(folder)}>Retry</button>{:else}<i aria-label="Loading its place on the Map"></i>{/if}</span>
  {:else}
    <span class="dim">Open an exercise to see where it sits.</span>
  {/if}
  {#if unlisted}<span class="dim" role="status">{unlisted}</span>{/if}
</div>

<style>
  .place { display: flex; align-items: center; flex: none; gap: 4px 10px; min-width: 0; font-size: 12px; line-height: 18px; }
  .place.narrow { flex-direction: column; align-items: stretch; }
  .switch { display: inline-flex; flex: none; align-self: flex-start; border: 1px solid var(--line, #383838); border-radius: 5px; overflow: hidden; }
  .switch button { padding: 2px 9px; font: inherit; color: var(--fg, #d0d0d0); background: none; border: 0; border-radius: 0; cursor: pointer; }
  .switch button + button { border-left: 1px solid var(--line, #383838); }
  .switch button[aria-pressed='true'] { color: var(--accent, #58a6ff); font-weight: 600; cursor: default; }
  .switch button:disabled { opacity: 0.55; cursor: default; }
  .switch button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: -2px; }
  .dim { color: var(--dim, #a0a0a0); }
  .wait { display: inline-flex; align-items: center; gap: 8px; min-width: 0; min-height: 24px; }
  .wait i { width: 90px; height: 6px; border-radius: 3px; background: var(--line, #383838); }
</style>
