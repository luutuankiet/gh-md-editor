<script lang="ts">
  // "Leads to": the roadmap topics and skills an exercise or a topic counts
  // toward, one chip each with its state. A chip opens a peek (where it sits,
  // what it is, how far along) with one button that jumps to it on its map.
  // Always prints a line, so an exercise that leads nowhere says so.
  import { tick } from 'svelte';
  import { countOf, describe, linkKey, needMaps, type Link } from '../../../lib/leads-to.svelte';
  import { LOOKS } from '../../../lib/roadmaps.svelte';

  let { links, onJump, max = 4 }: { links: Link[]; onJump: (l: Link) => void; max?: number } = $props();

  let all = $state(false);
  const visible = $derived(all ? links : links.slice(0, max));
  $effect(() => needMaps(links));

  let peek = $state<Link | null>(null);
  let pop = $state<HTMLDivElement>();
  let pressedOpen = false;
  let chip: HTMLElement | null = null;
  let chipTop = 0;
  const id = `leads-${Math.random().toString(36).slice(2, 9)}`;
  const WIDTH = 340;

  // The browser closes the peek on a press outside it, the chip included, so
  // the chip remembers whether this press found its own peek open.
  function press(l: Link) { pressedOpen = !!peek && linkKey(peek) === linkKey(l); }
  async function show(e: MouseEvent, l: Link) {
    if (pressedOpen) { pressedOpen = false; pop?.hidePopover(); return; }
    chip = e.currentTarget as HTMLElement;
    const at = chip.getBoundingClientRect();
    chipTop = at.top;
    peek = l;
    await tick();
    if (!pop) return;
    pop.showPopover();
    const left = Math.max(8, Math.min(at.left, window.innerWidth - WIDTH - 8));
    const below = at.bottom + 6;
    const top = below + pop.offsetHeight > window.innerHeight - 8 ? Math.max(8, at.top - pop.offsetHeight - 6) : below;
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
    pop.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  }
  function jump(l: Link) { pop?.hidePopover(); onJump(l); }
  // The peek is pinned to the window, so it goes when its chip moves away under it.
  function onScroll() { if (peek && chip && Math.abs(chip.getBoundingClientRect().top - chipTop) > 4) pop?.hidePopover(); }
</script>

<svelte:window onscrollcapture={onScroll} />

<div class="leads">
  {#if links.length}
    <span class="label">Leads to</span>
    {#each visible as l (linkKey(l))}
      {@const d = describe(l)}
      {@const look = d.look ? LOOKS[d.look] : null}
      <button type="button" class="to {d.look ?? ''}" class:lost={d.known === false} aria-haspopup="dialog" aria-expanded={!!peek && linkKey(peek) === linkKey(l)}
        title={d.known === false ? `${l.id} is not on the map` : look?.label ?? ''} onpointerdown={() => press(l)} onclick={(e) => void show(e, l)}>
        <i class="codicon codicon-{d.known === false ? 'question' : look?.icon ?? (l.kind === 'skill' ? 'symbol-structure' : 'map')}" aria-hidden="true"></i>
        <span class="txt">{#if d.map}<span class="map">{d.map} ›</span>{' '}{/if}{d.title}</span>
        {#if d.known === false}<span class="map">not on the map</span>{:else if look}<span class="sr">, {look.label}</span>{/if}
      </button>
    {/each}
    {#if links.length > max}<button type="button" class="more" onclick={() => (all = !all)}>{all ? 'Show fewer' : `+${links.length - max} more`}</button>{/if}
  {:else}
    <span class="label">Not linked to a roadmap or skill yet</span>
  {/if}
</div>

{#if peek}
  {@const l = peek}
  {@const d = describe(l)}
  {@const n = countOf(l)}
  <div bind:this={pop} class="peek" popover="auto" role="dialog" aria-labelledby={id} style:width="{WIDTH}px" ontoggle={(e) => { if (e.newState === 'closed') peek = null; }}>
    <div class="kind">{l.kind === 'skill' ? 'Skill' : 'Roadmap topic'}</div>
    <h3 {id}>{d.title}</h3>
    {#if d.path.length > 1}
      <ol aria-label="Where it sits">{#each d.path as step, k (k)}<li style:padding-left="{k * 12}px" class:last={k === d.path.length - 1}>{step}</li>{/each}</ol>
    {/if}
    {#if d.known === false}<p>This id is not on {l.kind === 'skill' ? 'the skill map' : 'any of your roadmaps'}. It may have been renamed or removed.</p>
    {:else if d.known === null}<p>Its roadmap has not loaded yet, or could not be read.</p>
    {:else if d.about}<p>{d.about}</p>{/if}
    <div class="facts">
      {#if d.look}<span class="state {d.look}"><i class="codicon codicon-{LOOKS[d.look].icon}" aria-hidden="true"></i> {LOOKS[d.look].label}</span>{/if}
      <span>{n.done} of {n.total} {n.total === 1 ? 'exercise' : 'exercises'} done</span>
    </div>
    {#if d.known}<button type="button" class="jump" onclick={() => jump(l)}>{l.kind === 'skill' ? 'Show on the skill map' : 'Show on its roadmap'}</button>
    {:else}<button type="button" class="jump plain" onclick={() => pop?.hidePopover()}>Close</button>{/if}
  </div>
{/if}

<style>
  .leads { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin-top: 4px; font-size: 12px; min-width: 0; }
  .label { color: var(--dim, #a0a0a0); margin-right: 2px; }
  button { font: inherit; cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .to { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; min-width: 0; padding: 0 7px; line-height: 18px; border: 1px solid var(--line, #383838); border-radius: 4px; background: none; color: var(--fg, #d0d0d0); }
  .to:hover, .to[aria-expanded='true'] { border-color: var(--accent, #58a6ff); }
  .to .codicon { font-size: 12px; color: var(--dim, #a0a0a0); }
  .txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .map { color: var(--dim, #a0a0a0); }
  .lost { border-style: dashed; }
  :is(.done, .claimed) .codicon { color: #3fb950; } :is(.learning, .due, .rusty) .codicon { color: var(--warm, #e58520); }
  .more { border: 0; padding: 0 4px; background: none; color: var(--accent, #58a6ff); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .peek { position: fixed; inset: auto; margin: 0; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px); overflow: auto; box-sizing: border-box; padding: 12px 14px; font-size: 13px; line-height: 1.5; background: #252729; color: var(--fg, #d0d0d0); border: 1px solid var(--edge, #757a80); border-radius: 6px; box-shadow: 0 6px 24px rgb(0 0 0 / 0.4); }
  .kind { font-size: 12px; color: var(--dim, #a0a0a0); }
  h3 { margin: 0; font-size: 15px; overflow-wrap: anywhere; }
  ol { list-style: none; margin: 8px 0; padding: 0; font-size: 12px; color: var(--dim, #a0a0a0); } ol .last { color: var(--fg, #d0d0d0); font-weight: 600; }
  p { margin: 8px 0; }
  .facts { display: flex; flex-wrap: wrap; gap: 2px 14px; font-size: 12px; color: var(--dim, #a0a0a0); } .state .codicon { font-size: 12px; vertical-align: -2px; }
  .jump { margin-top: 10px; padding: 3px 10px; border: 1px solid #a85500; border-radius: 4px; background: #a85500; color: #fff; }
  .jump.plain { background: var(--ctl, #2a2c2e); border-color: var(--edge, #757a80); color: inherit; }
</style>
