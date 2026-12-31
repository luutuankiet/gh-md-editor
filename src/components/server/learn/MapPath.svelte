<script lang="ts">
  // "Where am I" on the Map, on one line from domain to exercise. The item
  // itself is marked; every other step selects that item and opens nothing. A
  // step reached through a guess is dashed and says "guess".
  import type { Snippet } from 'svelte';
  import { GUESS_TIP } from './MapCard.svelte';
  import type { GraphKind, LearningGraph } from '../../../lib/learning-graph';

  let { graph, id, onselect, narrow = false, suffix = '', children }: { graph: LearningGraph; id: string | null; onselect: (id: string) => void; narrow?: boolean; suffix?: string; children?: Snippet } = $props();

  const KIND: Record<GraphKind, string> = { domain: 'Domain', area: 'Area', skill: 'Skill', topic: 'Topic', exercise: 'Exercise', unplaced: 'Not placed yet', roadmap: 'Roadmap', milestone: 'Milestone', principle: 'Principle' };
  const place = $derived(id ? graph.pathUp(id) : null);
  // `by` says how a step was reached from the one below it, so it stays with its step when reversed.
  const all = $derived(place ? [...place.steps].reverse().map((s) => (s.kind === 'unplaced' ? { ...s, title: 'Not placed yet' } : s)) : []);
  // Narrow: the last two steps stay, the wider ones fold into one button.
  const folded = $derived(narrow ? all.slice(0, -2) : []);
  const steps = $derived(all.slice(folded.length));
  let unfolded = $state(false);
  $effect(() => { void id; unfolded = false; });
</script>

<nav class="path" aria-label="Where it sits on the map">
  {#if !steps.length}
    <span class="dim">Select an item to see where it sits.</span>
  {:else}
    {#if folded.length}<button type="button" class="to" aria-expanded={unfolded} aria-label="Show the levels above" title={folded.map((s) => s.title).join(' › ')} onclick={() => (unfolded = !unfolded)}>...</button>{/if}
    <ol>
      {#each steps as s, i (s.id)}
        <li class:last={i === steps.length - 1}>
          {#if i === steps.length - 1}
            <span class="cur" aria-current="location" title="{KIND[s.kind]}: {s.title}"><i class="codicon codicon-location" aria-hidden="true"></i><span class="txt">{s.title}</span></span>{#if suffix}<span class="dim host">{suffix}</span>{/if}
          {:else}
            <button type="button" class="to" class:guess={s.by === 'suggested'} title="{KIND[s.kind]}: {s.title}{s.by === 'suggested' ? `\n${GUESS_TIP}` : ''}" onclick={() => onselect(s.id)}>
              <span class="txt">{s.title}</span>{#if s.by === 'suggested'}<em title={GUESS_TIP}>guess</em>{/if}
            </button>
          {/if}
        </li>
      {/each}
    </ol>
    {#if place?.stop}<span class="dim stop" title={place.stop}>{place.stop}</span>{/if}
  {/if}
  {@render children?.()}
</nav>
{#if unfolded && folded.length}
  <ol class="above" aria-label="Levels above">
    {#each folded as s (s.id)}<li><button type="button" class="to" class:guess={s.by === 'suggested'} title="{KIND[s.kind]}: {s.title}{s.by === 'suggested' ? `\n${GUESS_TIP}` : ''}" onclick={() => onselect(s.id)}><span class="txt">{s.title}</span>{#if s.by === 'suggested'}<em title={GUESS_TIP}>guess</em>{/if}</button></li>{/each}
  </ol>
{/if}

<style>
  /* One height with or without steps, so the canvas below never moves. */
  .path { display: flex; align-items: center; flex: 0 1 auto; height: 24px; min-height: 24px; gap: 8px; min-width: 0; font-size: 12px; line-height: 18px; white-space: nowrap; }
  ol { display: flex; gap: 6px; min-width: 0; margin: 0; padding: 2px; list-style: none; }
  li { display: flex; align-items: center; flex: 0 20 auto; min-width: 44px; margin: 0; }
  /* The item itself is cut last. Keep its shrink at 1 or more: below 1, once the other steps are at their minimum, a long title is only partly cut and runs off the edge. */
  li.last { flex-shrink: 1; min-width: 0; }
  li + li::before { content: '›'; color: var(--dim, #a0a0a0); margin-right: 6px; }
  ol.above { flex-direction: column; gap: 3px; font-size: 12px; }
  ol.above li::before { content: none; }
  .dim, em { color: var(--dim, #a0a0a0); }
  .txt, .stop { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .stop { flex: 0 1000 auto; }   /* the reason gives way before the path does */
  .cur { display: inline-flex; align-items: center; gap: 4px; min-width: 0; color: var(--accent, #58a6ff); font-weight: 600; }
  .cur .codicon { font-size: 12px; }
  .host { flex: none; margin-left: 8px; font-size: 11px; }
  .to { display: inline-flex; align-items: center; gap: 4px; min-width: 0; padding: 0 7px; font: inherit; color: var(--fg, #d0d0d0); background: none; border: 1px solid var(--line, #383838); border-radius: 4px; cursor: pointer; }
  .to:hover { border-color: var(--accent, #58a6ff); }
  .to:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .to.guess { border-style: dashed; }
</style>
