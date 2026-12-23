<script lang="ts">
  // Every setting of the Map. It shows `settings` over `defaults` and reports
  // each change at once; it keeps nothing. At full hold the tree fixes every
  // place, so the four forces have no effect and are greyed out.
  import { onMount, tick } from 'svelte';
  import type { MapSettings } from '../../../lib/map-types';

  let { settings, defaults, pins, onchange, onrestore, onunpinall, onclose }: {
    settings: Partial<MapSettings>; defaults: MapSettings;
    pins: number;                            // items the owner placed by hand
    onchange: (change: Partial<MapSettings>) => void;
    onrestore: (also: { pins: boolean }) => void;
    onunpinall: () => void;
    onclose: () => void;
  } = $props();

  type Numbers = 'hold' | 'center' | 'repel' | 'link' | 'linkDistance' | 'nodeSize' | 'linkThickness' | 'labelZoom';
  type Slider = { key: Numbers; label: string; hint: string; min: number; max: number };
  type Switch = { key: Exclude<keyof MapSettings, Numbers>; label: string; hint: string };
  const LOOSE = 0.7;

  const HOLD: Slider = { key: 'hold', label: 'Hold to the tree', hint: 'Full: every item keeps its place. Lower: items drift freely.', min: 0, max: 1 };
  const FORCES: Slider[] = [
    { key: 'center', label: 'Center force', hint: 'Pulls everything to the middle.', min: 0, max: 2 },
    { key: 'repel', label: 'Repel force', hint: 'Pushes items away from each other.', min: 0, max: 3 },
    { key: 'link', label: 'Link force', hint: 'How hard a link pulls its two ends together.', min: 0, max: 2 },
    { key: 'linkDistance', label: 'Link distance', hint: 'How long a link wants to be.', min: 0.5, max: 3 },
  ];
  const LOOK: Slider[] = [
    { key: 'nodeSize', label: 'Item size', hint: 'How big the dots are.', min: 0.5, max: 2 },
    { key: 'linkThickness', label: 'Link thickness', hint: 'How thick the lines are.', min: 0.5, max: 3 },
    { key: 'labelZoom', label: 'Topic names appear at zoom', hint: 'Lower: topic names show sooner, from further away.', min: 0.2, max: 3 },
  ];
  const SHOW: Switch[] = [
    { key: 'showGuesses', label: 'Guessed links', hint: 'Off: only links somebody wrote down.' },
    { key: 'showPrinciples', label: 'Principles', hint: 'Ideas that run across all domains.' },
    { key: 'onlyMatches', label: 'Only search matches', hint: 'Off: a search dims the rest instead of hiding it.' },
  ];

  const COLOURS: Switch = { key: 'practiceColours', label: 'Practice colours', hint: 'Stronger colour: more practice in the last 12 weeks, counting everything inside. Compared with items of the same kind.' };

  let asking = $state(false);
  let panel: HTMLElement;
  let back: HTMLElement | null = null;

  const now = $derived({ ...defaults, ...settings });
  const held = $derived(now.hold >= 1);
  const changed = $derived((Object.keys(defaults) as (keyof MapSettings)[]).some((k) => now[k] !== defaults[k]));
  const percent = (n: number) => `${Math.round(n * 100)}%`;
  const focusOn = async (what: string) => { await tick(); panel.querySelector<HTMLElement>(what)?.focus(); };

  function loosen() { onchange({ hold: LOOSE }); void focusOn('[data-key=hold]'); }
  function restore() {
    if (pins) { asking = true; void focusOn('[data-ask]'); } else { onrestore({ pins: false }); void focusOn('h2'); }
  }
  function answer(also: boolean | null) {
    asking = false;
    if (also !== null) onrestore({ pins: also });
    void focusOn(also === null ? '[data-restore]' : 'h2');
  }
  function close() { back?.focus(); onclose(); }
  function onkeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') { e.preventDefault(); if (asking) answer(null); else close(); }
    e.stopPropagation();   // arrows move a slider here, not the Map
  }
  onMount(() => { back = document.activeElement as HTMLElement | null; panel.querySelector('h2')?.focus(); });
</script>

{#snippet slider(s: Slider)}
  <label class="row">
    <span class="name">{s.label}</span><output>{percent(now[s.key])}</output>
    <input type="range" data-key={s.key} min={s.min} max={s.max} step="0.05" value={now[s.key]} aria-valuetext={percent(now[s.key])}
      oninput={(e) => onchange({ [s.key]: e.currentTarget.valueAsNumber })} />
    <span class="hint">{s.hint}</span>
  </label>
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section class="forces" aria-label="Map settings" bind:this={panel} {onkeydown}>
  <header>
    <h2 tabindex="-1">Map settings</h2>
    <button type="button" class="x" aria-label="Close map settings" title="Close (Esc)" onclick={close}><i class="codicon codicon-close" aria-hidden="true"></i></button>
  </header>

  <h3>Show</h3>
  {#each SHOW as s (s.key)}{@render toggle(s)}{/each}

  {#snippet toggle(s: Switch)}
    <label class="switch">
      <input type="checkbox" data-key={s.key} checked={now[s.key]} onchange={(e) => onchange({ [s.key]: e.currentTarget.checked })} />
      <span class="name">{s.label}</span><span class="hint">{s.hint}</span>
    </label>
  {/snippet}

  <h3>Look</h3>
  {@render toggle(COLOURS)}
  {#each LOOK as s (s.key)}{@render slider(s)}{/each}

  <h3>Forces</h3>
  {@render slider(HOLD)}
  {#if held}
    <div class="note">
      <p>At full hold the tree decides every place, so these four do nothing.</p>
      <button type="button" data-loosen onclick={loosen}>Loosen the tree</button>
    </div>
  {/if}
  <fieldset disabled={held} aria-label="Free forces">
    {#each FORCES as s (s.key)}{@render slider(s)}{/each}
  </fieldset>

  <footer>
    {#if asking}
      <p role="alert">You placed {pins === 1 ? '1 item' : `${pins} items`} by hand. Unpin {pins === 1 ? 'it' : 'them'} too?</p>
      <button type="button" data-ask onclick={() => answer(false)}>Restore, keep pins</button>
      <button type="button" onclick={() => answer(true)}>Restore and unpin</button>
      <button type="button" onclick={() => answer(null)}>Cancel</button>
    {:else}
      <button type="button" data-restore disabled={!changed && !pins} onclick={restore}>Restore defaults</button>
      {#if pins}<button type="button" onclick={() => { onunpinall(); void focusOn('h2'); }}>Unpin {pins === 1 ? '1 item' : `all ${pins} items`}</button>{/if}
    {/if}
  </footer>
</section>

<style>
  /* scroll-padding: a focused control never stops under the fixed header or footer */
  .forces { scroll-padding: 52px 0 72px; box-sizing: border-box; width: 100%; max-height: 100%; padding: 0 14px; overflow: auto; background: var(--bg, #1e1e1e); color: var(--fg, #d0d0d0); border: 1px solid var(--edge, #757a80); border-radius: 6px; font-size: 13px; line-height: 18px; accent-color: var(--accent, #58a6ff); }
  header { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; justify-content: space-between; margin: 0 -14px; padding: 8px 8px 8px 14px; background: var(--bg, #1e1e1e); border-bottom: 1px solid var(--line, #383838); }
  h2 { margin: 0; font-size: 14px; } h2:focus { outline: none; }
  h3 { margin: 14px 0 4px; font-size: 12px; font-weight: 600; color: var(--dim, #a0a0a0); }
  .row { display: grid; grid-template-columns: 1fr auto; margin: 8px 0; }
  .row input, .row .hint { grid-column: 1 / -1; }
  .row input { width: 100%; margin: 2px 0; cursor: pointer; }
  output { font-variant-numeric: tabular-nums; color: var(--dim, #a0a0a0); }
  .switch { display: grid; grid-template-columns: auto 1fr; gap: 0 8px; align-items: center; margin: 6px 0; cursor: pointer; }
  .switch input { margin: 0; } .switch .hint { grid-column: 2; }
  .hint { font-size: 12px; line-height: 16px; color: var(--dim, #a0a0a0); }
  .note { margin: 8px 0; padding: 8px 10px; background: var(--ctl, #2a2c2e); border-radius: 4px; }
  .note p, footer p { margin: 0 0 6px; }
  fieldset { min-width: 0; margin: 0; padding: 0; border: 0; } fieldset:disabled { opacity: 0.45; } fieldset:disabled input { cursor: default; }
  button { padding: 3px 10px; font: inherit; color: inherit; background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 4px; cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--accent, #58a6ff); } button:disabled { opacity: 0.5; cursor: default; }
  .x { display: grid; padding: 4px; background: none; border-color: transparent; }
  button:focus-visible, input:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  footer { position: sticky; bottom: 0; display: flex; flex-wrap: wrap; gap: 6px; margin: 14px -14px 0; padding: 10px 14px; background: var(--bg, #1e1e1e); border-top: 1px solid var(--line, #383838); }
  footer p { flex: 1 0 100%; }
</style>
