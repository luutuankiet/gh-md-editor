<script lang="ts">
  // The timer in the title bar: 22 px high, with its progress as a line on the lower edge.
  // Two controls: the main part asks for the full form, the small one is a real link to the item.
  // `wide` adds where the timer was started, for a reader who is typing and gets no pop-up;
  // the placer turns it off again after 8 seconds.
  import TimerIcon from './TimerIcon.svelte';
  import {
    barInk, countdown, doneOf, hostName, itemIcon, itemInk, itemName, leftOf, openLink, percentOf, progressWords,
    type TimerView,
  } from './timer-view';

  let { timer, now, wide = false, expanded = false, ontoggle, onopenitem }: {
    timer: TimerView;
    now: number;                               // the page's one clock; a new value each second
    wide?: boolean;
    expanded?: boolean;                        // the full form is open
    ontoggle: (e: MouseEvent) => void;
    onopenitem?: (e: MouseEvent) => void;      // a plain click; preventDefault to open it in the page
  } = $props();

  const counting = $derived(timer.state === 'running' || timer.state === 'paused');
  const link = $derived(openLink(timer));
  const from = $derived(timer.startedOn === null ? '' : `Started on ${hostName(timer.startedOn)}`);
  const tooltip = $derived(
    [
      timer.state === 'ready' ? 'Start timer' : itemName(timer),
      timer.state === 'ready' ? '' : from,
      timer.synced ? '' : 'Saved on this host, not synced yet',
      timer.connected ? '' : 'Not connected',
    ].filter(Boolean).join('. '),
  );
  const spoken = $derived(
    timer.state === 'ready' ? tooltip
      : [tooltip, timer.state === 'finished' ? 'Done' : timer.state === 'paused' ? 'Paused' : '',
        counting ? progressWords(timer, now) : ''].filter(Boolean).join('. '),
  );

  function plainClick(e: MouseEvent) {
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) onopenitem?.(e);
  }
</script>

<div class="chip" class:paused={timer.state === 'paused'} style:--ink={itemInk(timer)} style:--bar={barInk(timer)}>
  <button type="button" class="main" title={tooltip} aria-label={spoken} aria-expanded={expanded} onclick={ontoggle}>
    {#if timer.state === 'ready'}
      <TimerIcon name="timer" /><span>Start timer</span>
    {:else}
      {#if wide && from}<span class="from">{from}</span>{/if}
      <span class="mark"><TimerIcon name={itemIcon(timer)} /></span>
      <span class="name">{itemName(timer)}</span>
      <span class="state" class:tick={!counting}>
        {#if timer.state === 'paused'}<TimerIcon name="pause" size={14} />{:else if !counting}<TimerIcon name="done" />{/if}
      </span>
      {#if counting}
        <span class="time count">{countdown(leftOf(timer, now))}</span>
        <span class="percent">{percentOf(timer, now)}%</span>
      {:else}
        <span class="time end">Done</span>
      {/if}
    {/if}
    {#if !timer.synced}<span class="ring"></span>{/if}
  </button>
  {#if link && timer.state !== 'ready'}
    <a class="open" href={link.href} title={link.label} aria-label={link.label} onclick={plainClick}
      target={link.away ? '_blank' : undefined} rel={link.away ? 'noopener' : undefined}>
      <TimerIcon name="open" size={14} />
    </a>
  {/if}
  {#if counting}
    <span class="track" aria-hidden="true"><i style:transform="scaleX({doneOf(timer, now)})"></i></span>
  {/if}
</div>

<style>
  .chip {
    position: relative; display: flex; align-items: center; flex: none; width: max-content; height: 22px;
    overflow: hidden; border-radius: 4px; background: #ffffff0a; color: var(--dim, #a0a0a0);
    font-size: 12px; line-height: 1.4; font-variant-numeric: tabular-nums; white-space: nowrap;
  }
  .main, .open {
    display: flex; align-items: center; gap: 6px; height: 22px; padding: 0 7px; border: 0;
    background: none; color: inherit; font: inherit; cursor: pointer;
  }
  .open { padding: 0 5px; }
  .main { position: relative; }
  .main:hover, .open:hover { background: #444; color: var(--fg, #d0d0d0); }
  .main:focus-visible, .open:focus-visible { outline: 1px solid var(--focus, #007fd4); outline-offset: -1px; }
  .mark { color: var(--ink); }
  .name, .from { overflow: hidden; text-overflow: ellipsis; }
  .name { max-width: 150px; }
  .from { max-width: 220px; color: var(--fg, #d0d0d0); }
  .time { color: var(--fg, #d0d0d0); font-weight: 600; }
  /* Room for two digits, so the title bar does not move when one drops or comes. */
  .count { min-width: 2.75em; text-align: right; }
  .percent { min-width: 2.1em; text-align: right; }
  /* One width while running, paused and done: the mark keeps its place, "Done" fills time and percent. */
  .state { display: grid; place-items: center; flex: none; width: 16px; height: 16px; }
  .end { min-width: calc(4.85em + 6px); text-align: left; }
  .tick { color: var(--ok, #89d185); }
  /* In the button's padding, so the chip keeps its width when it comes and goes. */
  .ring { position: absolute; top: 2px; right: 1px; box-sizing: border-box; width: 6px; height: 6px; border: 1.5px solid var(--warn, #cca700); border-radius: 50%; }
  .track { position: absolute; inset: auto 0 0; height: 2px; background: #ffffff1f; pointer-events: none; }
  .track i { display: block; height: 100%; background: var(--bar); transform-origin: left; transition: transform 1s linear; }
  .paused .track i { background: var(--edge, #757a80); transition: none; }
  @media (prefers-reduced-motion: reduce) { .track i { transition: none; } }
</style>
