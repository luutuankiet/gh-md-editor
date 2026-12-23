<script lang="ts">
  // "Working on": the active focus session, its current exercise and one click back
  // to it. The same line in every view. Looking around never changes it.
  import { countOf, focus, loadFocus, nextOf, rowsOf, urlOfRow } from '../../../lib/focus.svelte';
  import { openFromHome } from '../../../lib/exercises-home.svelte';
  import { place, sameFolder, setWork } from '../../../lib/learn-place.svelte';
  import ActionIcon from './ActionIcon.svelte';

  let { on = true, inExercise = false }: { on?: boolean; inExercise?: boolean } = $props();
  $effect(() => { if (on && !focus.loaded) void loadFocus(); });

  const session = $derived(focus.active ? focus.sessions[focus.active] ?? null : null);
  const rows = $derived(session ? rowsOf(session) : []);
  const left = $derived(countOf(rows).left);
  const lastOpen = $derived(place.last ? rows.find((r) => r.here && (sameFolder(r.here.path, place.last!) || r.here.dir === place.last)) : undefined);
  // An exercise outside the session does not move it.
  $effect(() => { if (lastOpen) setWork(lastOpen.id); });
  const worked = $derived(lastOpen ?? rows.find((r) => r.id === place.work));
  const current = $derived(worked && (worked.state === 'progress' || worked.state === 'new') ? worked : rows.find((r) => r.id === nextOf(rows)));
  const isOpen = $derived(inExercise && !!current && lastOpen?.id === current.id);
  function back() {
    if (current?.here?.inWorkspace) return openFromHome(current.here.path);
    const url = current && urlOfRow(current);
    if (url) window.open(url, '_blank', 'noopener');
  }
</script>

{#if session}
  <div class="work" role="group" aria-label="Working on">
    <span class="tag"><ActionIcon name="focus" />Working on</span>
    <span class="name" title={session.title}>{session.title}</span>
    <span class="dim">{left ? `${left} left` : 'nothing left'}</span>
    {#if isOpen}<span class="now" title={current!.title}>{current!.title} <span class="dim">(open now)</span></span>
    {:else if current}<button type="button" title="Back to {current.title}" onclick={back}><ActionIcon name="back" /><span class="txt">Back to {current.title}</span></button>{/if}
  </div>
{/if}

<style>
  .work { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
  .tag { display: inline-flex; flex: none; align-items: center; gap: 4px; color: var(--warm, #e58520); font-weight: 600; }
  .name, .now, .txt { min-width: 0; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dim { flex: none; color: var(--dim, #a0a0a0); }
  button { display: inline-flex; align-items: center; gap: 5px; min-width: 0; max-width: 100%; padding: 1px 8px; font: inherit; color: var(--fg, #d0d0d0); background: none; border: 1px solid var(--line, #383838); border-radius: 4px; cursor: pointer; }
  button:hover { border-color: var(--accent, #58a6ff); }
  button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
</style>
