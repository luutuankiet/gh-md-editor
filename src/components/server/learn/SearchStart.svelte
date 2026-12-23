<script lang="ts">
  // What the empty search box offers while it has the focus. It lies over the page, so nothing moves.
  import { exerciseUrl, groupOf, home, openFromHome, titleOf, STATE_LOOK, type HomeExercise } from '../../../lib/exercises-home.svelte';

  let { next, step, recent, onStep, onPick }: {
    // "Do this next" is an exercise, or a roadmap topic when no exercise fits it.
    next?: HomeExercise; step: { name: string; place: string } | null; recent: HomeExercise[];
    onStep: () => void; onPick: () => void;
  } = $props();

  function open(i: HomeExercise, e: MouseEvent) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    onPick();
    // Another workspace: the link itself opens the new tab.
    if (!i.inWorkspace) return;
    e.preventDefault();
    openFromHome(i.path);
  }
</script>

{#snippet exercise(i: HomeExercise)}
  {@const look = STATE_LOOK[groupOf(i)]}
  <a class="pick" href={exerciseUrl(i)} target={i.inWorkspace ? undefined : '_blank'} onclick={(e) => open(i, e)}>
    <span class="codicon codicon-{look.icon}" class:done={look === STATE_LOOK.done}></span>
    <span><b>{titleOf(i.name)}{i.inWorkspace ? '' : ' ↗'}</b><small>{look.word} · {home.topicMeta[i.topicPath]?.title ?? titleOf(i.topic)}</small></span>
  </a>
{/snippet}

<!-- A press here must not take the focus from the box, or the list would close before the click. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="start" onmousedown={(e) => e.preventDefault()}>
  {#if next || step}
    <section aria-label="Do this next">
      <h2>Do this next</h2>
      {#if next}{@render exercise(next)}
      {:else if step}<button type="button" class="pick" onclick={() => { onPick(); onStep(); }}><span class="codicon codicon-milestone"></span><span><b>{step.name}</b><small>{step.place}</small></span></button>{/if}
    </section>
  {/if}
  {#if recent.length}
    <section aria-label="Recent">
      <h2>Recent</h2>
      {#each recent as i (i.path)}{@render exercise(i)}{/each}
    </section>
  {/if}
</div>

<style>
  .start { position: absolute; top: calc(100% + 4px); right: 0; z-index: 1; box-sizing: border-box; width: max(100%, 320px); max-width: calc(100cqw - 16px); padding: 4px 0 6px; background: var(--bg); border: 1px solid var(--edge); border-radius: 6px; box-shadow: 0 6px 20px #0008; overflow-wrap: anywhere; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--dim); margin: 6px 12px 2px; }
  .pick { display: flex; gap: 8px; box-sizing: border-box; width: 100%; padding: 5px 12px; border: 0; background: none; color: inherit; font: inherit; text-align: left; text-decoration: none; cursor: pointer; }
  .pick:hover { background: var(--hover); } .pick:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; background: var(--hover); }
  .pick > span:last-child { min-width: 0; } b { font-weight: 600; } small { display: block; font-size: 12px; color: var(--dim); } .codicon { font-size: 14px; line-height: 20px; color: var(--dim); } .codicon.done { color: #3fb950; }
</style>
