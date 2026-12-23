<!-- One line in the left panel that starts a timer on the open exercise. A timer that runs is
     shown by the title bar only, so the placer leaves this out then. -->
<script lang="ts">
  import TimerIcon from './TimerIcon.svelte';

  let { name, planned, connected, onstart }: {
    name: string;
    planned: number;                           // ms
    connected: boolean;
    onstart: () => void;
  } = $props();

  const minutes = $derived(Math.round(planned / 60_000));
</script>

<button type="button" class="start" disabled={!connected} title={connected ? `Start a ${minutes} min timer on ${name}. It counts down in the title bar, on every host you sync.` : 'The timer needs the server, which does not answer right now.'} onclick={onstart}>
  <TimerIcon name="timer" size={14} /><span>Start timer</span><span class="length">{minutes} min</span>
</button>

<style>
  .start {
    display: flex; align-items: center; gap: 6px; flex: none; box-sizing: border-box; height: 26px; margin: 4px 8px 2px;
    padding: 0 8px; border: 1px solid transparent; border-radius: 4px; background: #ffffff0a; color: var(--fg, #d0d0d0);
    font: inherit; font-size: 12px; white-space: nowrap; cursor: pointer;
  }
  .start:hover:not(:disabled) { background: #444; }
  .start:focus-visible { outline: 1px solid var(--focus, #007fd4); outline-offset: -1px; }
  .start:disabled { opacity: 0.6; cursor: default; }
  .length { margin-left: auto; color: var(--dim, #a0a0a0); font-variant-numeric: tabular-nums; }
</style>
