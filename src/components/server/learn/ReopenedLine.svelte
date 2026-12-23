<script lang="ts">
  // Said after Reopen on a page: the session is unfinished again, and not the active one.
  import { focus, type FocusSession } from '../../../lib/focus.svelte';

  let { session, paused, busy, onUndo, onContinue }: { session: FocusSession; paused: boolean; busy: boolean; onUndo: () => void; onContinue: () => void } = $props();

  const other = $derived(focus.active && focus.active !== session.id ? focus.sessions[focus.active] ?? null : null);
</script>

{#if !session.endedAt && focus.active !== session.id}
  <p role="status">Reopened. It is with your {paused ? 'paused' : 'planned'} sessions{other ? `, and "${other.title}" stays active` : ''}.
    <button type="button" class="undo" onclick={onUndo}>Undo</button>
    <button type="button" disabled={busy} title={`Makes this the active session and opens its next exercise.${other ? ` "${other.title}" is kept, and you can resume it later.` : ''}`} onclick={onContinue}>Continue</button></p>
{/if}

<style>
  p { margin: 4px 0; }
  button { font: inherit; padding: 2px 10px; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; }
</style>
