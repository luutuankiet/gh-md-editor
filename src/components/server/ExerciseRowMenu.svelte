<script lang="ts">
  // The "more actions" button of one exercise row, with the usual menu keys.
  import { tip } from '../../lib/tip';
  import { tick } from 'svelte';

  let { name, items }: {
    name: string;
    items: { label: string; tip?: string; danger?: boolean; run: () => void }[];
  } = $props();

  let open = $state(false);
  let button: HTMLButtonElement;
  let menu = $state<HTMLElement | null>(null);

  const entries = () => [...(menu?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])];
  async function show() {
    open = true;
    await tick();
    menu?.scrollIntoView({ block: 'nearest' });
    entries()[0]?.focus();
  }
  function close(refocus = false) {
    open = false;
    if (refocus) button.focus();
  }
  function onkeydown(e: KeyboardEvent) {
    const all = entries();
    const at = all.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (at + 1) % all.length;
    else if (e.key === 'ArrowUp') next = (at - 1 + all.length) % all.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = all.length - 1;
    else if (e.key !== 'Escape' && e.key !== 'Tab') return;
    e.preventDefault();
    e.stopPropagation();
    if (next < 0) close(true);
    else all[next].focus();
  }
</script>

<span class="wrap" onfocusout={(e) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) open = false; }}>
  <button type="button" class="more" bind:this={button} aria-haspopup="menu" aria-expanded={open} aria-label="More actions for {name}" title="More actions" onclick={() => (open ? close() : void show())}>⋯</button>
  {#if open}
    <div class="menu" role="menu" tabindex="-1" aria-label="Actions for {name}" bind:this={menu} {onkeydown}>
      {#each items as i (i.label)}
        <button type="button" role="menuitem" tabindex="-1" class:danger={i.danger} use:tip={i.tip} onclick={() => { close(true); i.run(); }}>{i.label}</button>
      {/each}
    </div>
  {/if}
</span>

<style>
  .wrap { position: relative; }
  button { font: inherit; color: inherit; cursor: pointer; }
  .more { background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; padding: 3px 8px; }
  .more:hover { border-color: var(--accent); }
  .more:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .menu { position: absolute; z-index: 5; right: 0; top: calc(100% + 4px); min-width: 190px; padding: 4px; background: #252526; border: 1px solid var(--edge); border-radius: 5px; box-shadow: 0 4px 14px rgb(0 0 0 / 0.5); }
  .menu button { display: block; width: 100%; text-align: left; white-space: nowrap; background: none; border: 0; border-radius: 3px; padding: 5px 10px; }
  .menu button:hover, .menu button:focus { background: #094771; color: #fff; outline: none; }
  .menu .danger { color: #f48771; }
</style>
