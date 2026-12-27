<script lang="ts">
  // Says that a row is already in a focus session; dimmer when that session is not the active one.
  import { focusFlagOf } from '../../../lib/focus-flag.svelte';
  import ActionIcon from './ActionIcon.svelte';

  let { ids, counted = false }: { ids: string[]; counted?: boolean } = $props();
  const flag = $derived(focusFlagOf(ids));
</script>

{#if flag}<span class="focus-flag" class:active={flag.active} title="Focus session: {flag.titles.join(', ')}"><ActionIcon name="focus" />{counted ? `${flag.count} of ${ids.length} ` : ''}{flag.active ? (counted ? 'in focus' : 'In focus') : (counted ? 'in another focus' : 'In another focus')}</span>{/if}

<style>
  .focus-flag { display: inline-flex; align-items: center; gap: 4px; margin-left: 8px; padding: 0 6px; font-size: 12px; font-weight: 400; line-height: 18px; white-space: nowrap; vertical-align: 1px; color: var(--dim, #a0a0a0); border: 1px solid var(--line, #383838); border-radius: 9px; }
  .active { color: var(--accent, #58a6ff); border-color: currentColor; }
</style>
