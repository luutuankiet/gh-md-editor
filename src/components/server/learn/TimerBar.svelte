<!-- The timer of the whole page: the compact form in the title bar, and what it opens over the
     page. Mounted once, and only while exercises are on. -->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { exerciseNodeId } from '../../../lib/learning-graph';
  import { pomodoro as p } from '../../../lib/pomodoro.svelte';
  import { domainColor, keepColor, somethingOnTop, timerButtons } from '../../../lib/timer-page.svelte';
  import FinishNudge from './FinishNudge.svelte';
  import TimerCompact from './TimerCompact.svelte';
  import TimerFull from './TimerFull.svelte';

  let { folder, exerciseDir, panelShows, body }: {
    folder: string;
    exerciseDir: string | null;                // the exercise of the open file
    panelShows: boolean;                       // the left panel shows the timer
    body: HTMLElement | null;                  // what the finish nudge lifts
  } = $props();

  let full = $state(false);
  let bar = $state<HTMLElement>();
  let popover = $state<HTMLElement>();

  $effect.pre(() => {
    const [topic, name] = exerciseDir?.split('/').slice(-2) ?? [];
    p.open = topic && name ? { id: exerciseNodeId(topic, name), name } : null;
  });
  $effect(() => { if (p.current?.object.id) keepColor(p.current.object.id); });

  onMount(() => {
    p.folder = () => folder;
    p.page = () => ({ panelShows, overlayOpen: full || somethingOnTop() });
    p.colorOf = domainColor;
    const stop = untrack(() => p.start());
    return () => { stop(); p.open = null; p.title = null; p.popUp = false; };
  });

  const under = () => `${(bar?.closest('header')?.getBoundingClientRect().bottom ?? 32) + 4}px`;
  function toggle() {
    full = !full;
    p.popUp = false;
  }
  function outside(e: PointerEvent) {
    const at = e.target as Node;
    if (full && !popover?.contains(at) && !bar?.contains(at)) full = false;
  }
  function escape(e: KeyboardEvent) {
    if (!full || e.key !== 'Escape' || e.defaultPrevented) return;
    if (popover?.contains(document.activeElement)) bar?.querySelector('button')?.focus();
    full = false;
  }
</script>

<svelte:window onpointerdown={outside} onkeydown={escape} />

<div class="bar" bind:this={bar}>
  <TimerCompact timer={p.view} now={p.now} wide={p.wide} expanded={full} ontoggle={toggle} onopenitem={timerButtons.onopenitem} />
</div>
{#if full}
  <div class="over" bind:this={popover} style:top={under()}>
    <TimerFull timer={p.view} now={p.now} offer={p.offer} switches={p.switches} {...timerButtons} />
  </div>
{:else if p.popUp}
  <div class="over" role="status" style:top={under()}>
    <TimerFull timer={p.view} now={p.now} brief switches={p.switches} {...timerButtons} onfold={p.onfold} />
  </div>
{/if}
{#if p.nudge}{#key p.nudge}<FinishNudge target={body} ondone={p.onnudged} />{/key}{/if}

<style>
  .bar { flex: none; margin-left: auto; }
  .bar + :global(.layout-toggles) { margin-left: 0; }
  /* Fixed, so the title bar does not clip it; under the dialogs. */
  .over { position: fixed; right: 12px; z-index: 45; white-space: normal; }
</style>
