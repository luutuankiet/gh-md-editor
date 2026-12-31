<script lang="ts">
  // The right-click menu of the code editor and the search editor: placed at
  // the click in viewport coordinates, moved to stay on screen, closed by
  // Escape, a press outside it, or the window losing focus. The items are the
  // caller's: buttons with role="menuitem", and .ctx-sep between groups.
  import type { Snippet } from 'svelte';

  let { x, y, onclose, children }: { x: number; y: number; onclose: () => void; children: Snippet } = $props();

  const EDGE = 4;
  let el: HTMLDivElement;
  $effect(() => {
    el.style.left = `${Math.max(EDGE, Math.min(x, window.innerWidth - el.offsetWidth - EDGE))}px`;
    const below = y + el.offsetHeight + EDGE <= window.innerHeight;
    el.style.top = `${below ? y : Math.max(EDGE, y - el.offsetHeight)}px`;
  });

  $effect(() => {
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (e.type === 'mousedown' && (e.target as Element | null)?.closest?.('.ctx-menu')) return;
      // This Escape is for the menu: whatever is open under it stays.
      if (e instanceof KeyboardEvent) { e.preventDefault(); e.stopPropagation(); }
      onclose();
    };
    window.addEventListener('mousedown', close, true);
    window.addEventListener('keydown', close, true);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('mousedown', close, true);
      window.removeEventListener('keydown', close, true);
      window.removeEventListener('blur', close);
    };
  });
</script>

<div class="ctx-menu" role="menu" bind:this={el}>{@render children()}</div>

<style>
  .ctx-menu {
    position: fixed;
    z-index: 1000;
    min-width: 220px;
    padding: 4px 0;
    display: flex;
    flex-direction: column;
    background: #252526;
    color: #ccc;
    border: 1px solid #454545;
    border-radius: 6px;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
    font: 13px system-ui, sans-serif;
  }
  .ctx-menu :global(button) {
    display: flex;
    justify-content: space-between;
    gap: 16px;
    padding: 4px 14px;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .ctx-menu :global(button:hover) { background: rgba(77, 170, 252, 0.25); }
  .ctx-menu :global(kbd) { opacity: 0.6; font: inherit; }
  .ctx-menu :global(.ctx-sep) { height: 1px; margin: 4px 0; background: #454545; }
</style>
