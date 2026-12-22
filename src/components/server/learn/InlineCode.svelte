<script lang="ts">
  // Plain text in which `backticked` parts show as code. Nothing else of
  // markdown is read, so grader text can never inject markup.
  let { text }: { text: string } = $props();
  const parts = $derived(text.split(/`([^`\n]+)`/));
</script>

{#each parts as part, i (i)}{#if i % 2}<code>{part}</code>{:else}{part}{/if}{/each}

<style>
  code { padding: 0 4px; border-radius: 3px; background: rgb(127 127 127 / 0.22); font: 0.92em ui-monospace, 'SF Mono', Menlo, monospace; }
</style>
