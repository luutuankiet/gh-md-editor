<script module lang="ts">
  import type { HomeExercise } from '../../../lib/exercises-home.svelte';
  export type Other = { item: HomeExercise; reason: string; /** Not part of the active focus session. */ outside: boolean };
</script>

<script lang="ts">
  // What Home offers beside its main card: at most two exercises, each with one reason.
  import { exerciseUrl, titleOf } from '../../../lib/exercises-home.svelte';

  let { others, onOpen }: { others: Other[]; onOpen: (i: HomeExercise) => void } = $props();
  function open(e: MouseEvent, i: HomeExercise) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || !i.inWorkspace) return;
    e.preventDefault();
    onOpen(i);
  }
</script>

{#if others.length}
  <section aria-label="Or">
    <h2>Or</h2>
    <ul>
      {#each others as { item, reason, outside } (item.path)}
        <li>
          <a href={exerciseUrl(item)} target={item.inWorkspace ? undefined : '_blank'} onclick={(e) => open(e, item)}>{titleOf(item.name)}{item.inWorkspace ? '' : ' ↗'}</a>
          <small>{#if outside}<b>Outside your focus.</b>{' '}{/if}{reason}</small>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  section { margin: 12px 0; } h2 { margin: 0 0 4px; font-size: 13px; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; flex-wrap: wrap; gap: 0 12px; align-items: baseline; padding: 5px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
  a { color: var(--accent); text-decoration: none; font-weight: 600; } a:hover { text-decoration: underline; }
  small { color: var(--dim); font-size: 12px; } b { font-weight: 600; color: var(--fg); }
</style>
