<script lang="ts">
  // What the practice colours mean. It lies over the Map's corner and lets clicks through.
  import { activity } from '../../../lib/activity.svelte';
  import { PRACTICE_INK } from '../../../lib/map-practice';

  let { dark, any }: { dark: boolean; any: boolean } = $props();
</script>

<div class="legend" role="note" aria-label="Practice colours">
  {#if !activity.data && activity.error}Your practice could not be loaded: {activity.error}
  {:else if !activity.data && activity.loading}Loading your practice…
  {:else if !any}No practice in the last 12 weeks
  {:else}
    <span>Colour: practice in the last 12 weeks, own work plus everything inside</span>
    <span class="scale">less {#each PRACTICE_INK[dark ? 'dark' : 'light'] as ink (ink)}<i style:background={ink}></i>{/each} more</span>
  {/if}
</div>

<style>
  .legend { position: absolute; left: 8px; bottom: 8px; display: flex; flex-wrap: wrap; gap: 2px 10px; max-width: calc(100% - 16px); box-sizing: border-box; padding: 4px 9px; border: 1px solid var(--line, #383838); border-radius: 4px; background: var(--bg, #1e1e1e); color: var(--fg, #d0d0d0); font-size: 12px; line-height: 16px; pointer-events: none; }
  .scale { display: inline-flex; align-items: center; gap: 3px; color: var(--dim, #a0a0a0); }
  i { width: 12px; height: 12px; border-radius: 50%; }
</style>
