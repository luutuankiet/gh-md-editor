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

  let { folder, exerciseDir, inHome, body, focusEditor }: {
    folder: string;
    exerciseDir: string | null;                // the exercise of the open file
    inHome: boolean;                           // the Exercises tab is in front
    body: HTMLElement | null;                  // what the finish nudge lifts
    focusEditor: () => void;                   // where the keyboard goes when there is no chip
  } = $props();

  let full = $state(false);
  let byMouse = $state(false);                 // the chip was last pressed with a pointer
  let bar = $state<HTMLElement>();
  let popover = $state<HTMLElement>();

  // On a project file the chip shows only while there is a timer to see. The rest of this
  // component stays: it runs the clock, the pop-up and the nudge, and places the title bar.
  const chip = $derived(!!exerciseDir || inHome || p.view.state !== 'ready');
  let hadChip = false;
  $effect(() => {
    if (hadChip && !chip && full) {            // opened without a chip, it stays
      const at = document.activeElement;       // body: the pressed button is already gone
      if (!at || at === document.body || popover?.contains(at)) focusEditor();
      full = false;
    }
    hadChip = chip;
  });

  $effect.pre(() => {
    const [topic, name] = exerciseDir?.split('/').slice(-2) ?? [];
    p.open = topic && name ? { id: exerciseNodeId(topic, name), name } : null;
  });
  $effect(() => { if (p.current?.object.id) keepColor(p.current.object.id); });

  onMount(() => {
    p.folder = () => folder;
    p.page = () => ({ overlayOpen: full || somethingOnTop() });
    p.colorOf = domainColor;
    const stop = untrack(() => p.start());
    return () => { stop(); p.open = null; p.title = null; p.popUp = false; };
  });

  $effect(() => {
    const open = () => { full = true; p.popUp = false; };
    window.addEventListener('gmd:timer-open', open);
    return () => window.removeEventListener('gmd:timer-open', open);
  });

  const under = () => `${(bar?.closest('header')?.getBoundingClientRect().bottom ?? 32) + 4}px`;
  function toggle(e: MouseEvent) {
    full = !full;
    byMouse = e.detail > 0;                    // 0 for Enter and Space
    p.popUp = false;
  }
  function outside(e: PointerEvent) {
    const at = e.target as Node;
    if (full && !popover?.contains(at) && !bar?.contains(at)) full = false;
  }
  function escape(e: KeyboardEvent) {
    // Esc after a click is not a reader moving by keyboard; any other key is.
    if (e.key !== 'Escape') byMouse = false;
    if (!full || e.key !== 'Escape' || e.defaultPrevented) return;
    if (popover?.contains(document.activeElement)) {
      const button = chip ? bar?.querySelector('button') : null;
      if (button) button.focus(); else focusEditor();
    }
    full = false;
  }
</script>

<svelte:window onpointerdown={outside} onkeydown={escape} />

<div class="bar" class:by-mouse={byMouse} class:no-chip={!chip} bind:this={bar}>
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
  .no-chip { visibility: hidden; }              /* keeps its space: the title bar does not jump */
  .by-mouse :global(.main:focus-visible) { outline: none; }
  .bar + :global(.layout-toggles) { margin-left: 0; }
  /* Fixed, so the title bar does not clip it; under the dialogs. */
  .over { position: fixed; right: 12px; z-index: 45; white-space: normal; }
</style>
