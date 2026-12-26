<script lang="ts">
  // The state of one exercise in a focus session, told by shape first and colour second.
  // The row says the same in words, so a screen reader skips the icon.
  import type { FocusRow } from '../../../lib/focus.svelte';

  let { state }: { state: FocusRow['state'] } = $props();

  const ICON: Record<FocusRow['state'], string> = {
    passed: 'pass-filled', 'self-marked': 'check', unconfirmed: 'pass', progress: 'color-mode', new: 'circle-large-outline',
    archived: 'archive', missing: 'circle-slash', unknown: 'question',
  };
</script>

<i class="codicon codicon-{ICON[state]} st-{state}" data-state={state} aria-hidden="true"></i>

<style>
  i { flex: none; font-size: 16px; color: #8b9198; }
  .st-passed, .st-unconfirmed { color: #3fb950; }
  .st-progress { color: var(--warm, #e58520); }
  .st-new { color: #b4bac0; }
</style>
