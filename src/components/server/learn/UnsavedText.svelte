<script lang="ts">
  // Text the reader typed for a session that was changed elsewhere before it was saved.
  import { focus, useUnsavedText } from '../../../lib/focus.svelte';
</script>

{#each Object.entries(focus.unsavedText) as [id, kept] (id)}
  <div role="alert">
    <p>"{kept.title}" was changed elsewhere, so your text was not saved:</p>
    {#each Object.values(kept.typed) as text}<blockquote>{text}</blockquote>{/each}
    <button type="button" onclick={() => void useUnsavedText(id)}>Save my text</button>
    <button type="button" onclick={() => delete focus.unsavedText[id]}>Discard</button>
  </div>
{/each}

<style>
  blockquote { margin: 0 0 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
  p { margin: 0 0 4px; }
</style>
