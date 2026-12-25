<script lang="ts">
  // The Map's `Select` button, how many are picked, and the line a screen reader
  // speaks after a change. The picks are the ones of the exercise list.
  import { PICK_KEY, picks, selectMode, undoPicks } from '../../../lib/pick.svelte';
  import ActionIcon from './ActionIcon.svelte';

  let button: HTMLButtonElement;
  let spoken = $state('');
  let before = picks.ids.size;
  $effect(() => {
    const n = picks.ids.size, by = n - before;
    before = n;
    if (by) spoken = `${Math.abs(by)} ${by > 0 ? 'added' : 'taken out'}, ${n} picked`;
  });
  function keys(e: KeyboardEvent) {
    if (e.defaultPrevented || !button?.offsetParent || e.altKey) return;
    if ((e.target as HTMLElement).closest?.('input, textarea, select, [contenteditable]:not([contenteditable=false])') || document.querySelector('dialog[open], [aria-modal="true"]')) return;
    const key = e.key.toLowerCase(), command = e.metaKey || e.ctrlKey;
    if (key === 's' && !command && !e.shiftKey) selectMode(!picks.on);
    else if (key === 'z' && command && !e.shiftKey && picks.canUndo) undoPicks();
    else return;
    e.preventDefault();
  }
</script>

<svelte:window onkeydown={keys} />
<button type="button" bind:this={button} aria-pressed={picks.on} onclick={() => selectMode(!picks.on)}
  title={picks.on ? 'Stop picking with a plain click (Esc)' : `Pick by click or by dragging a box (s). Or hold Shift and drag. ${PICK_KEY} click picks one.`}><i class="codicon codicon-checklist" aria-hidden="true"></i> Select</button>
{#if picks.ids.size}<span class="count">{picks.ids.size.toLocaleString('en')} picked</span>{/if}
{#if picks.canUndo}<button type="button" title="Undo the last change to the picks ({PICK_KEY}+Z)" onclick={undoPicks}><ActionIcon name="clear" /> Undo</button>{/if}
{#if picks.told}<span class="count">{picks.told.text}</span>{/if}
<span class="vh" role="status">{picks.told?.text ?? spoken}</span>

<style>
  button { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border: 1px solid var(--line); border-radius: 4px; background: transparent; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }   /* as the other buttons of the bar: its styles stop at the component */
  button:hover { background: var(--hover, rgba(128, 128, 128, 0.15)); }
  button[aria-pressed="true"] { border-color: var(--accent, #58a6ff); }
  .count { white-space: nowrap; }
  .vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
</style>
