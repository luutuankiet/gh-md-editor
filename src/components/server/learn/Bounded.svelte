<script lang="ts">
  // Holds a body to a set height. Only a body that is taller gets a "Show more" button.
  import type { Snippet } from 'svelte';
  let { max = 160, children }: { max?: number; children: Snippet } = $props();
  let inner = $state(0);
  let open = $state(false);
  let box = $state<HTMLElement>();
  const tall = $derived(inner > max + 8);
  // The keyboard reached something below the cut: show all of it.
  function reached(e: FocusEvent) {
    if (open || !tall || !box) return;
    if ((e.target as HTMLElement).getBoundingClientRect().bottom > box.getBoundingClientRect().bottom || box.scrollTop) { box.scrollTop = 0; open = true; }
  }
</script>

<div class="bounded" class:cut={tall && !open} bind:this={box} style:max-height={open ? undefined : `${max}px`} onfocusin={reached}>
  <div bind:offsetHeight={inner}>{@render children()}</div>
</div>
{#if tall}<button type="button" class="showmore" aria-expanded={open} onclick={() => (open = !open)}>{open ? 'Show less' : 'Show more'}</button>{/if}

<style>
  .bounded { overflow: hidden; }
  .cut { mask-image: linear-gradient(#000 calc(100% - 28px), transparent); }
  .showmore { font: inherit; font-size: 12px; background: none; border: 0; padding: 2px 0; color: var(--accent, #58a6ff); cursor: pointer; }
  .showmore:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
</style>
