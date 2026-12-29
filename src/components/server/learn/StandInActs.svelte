<script lang="ts">
  // The state and the buttons of an exercise done here for another host.
  import { finishHere, isBusy, keepHere, leftOutOf, progressLine } from '../../../lib/stand-in.svelte';

  import LeftOut from './LeftOut.svelte';

  let { host, id, sid, onopen }: { host: string; id: string; sid: string; onopen?: () => void } = $props();
  const line = $derived(progressLine({ host, id }, sid));
  const busy = $derived(isBusy({ host, id }));
</script>

<div class="stand">
  <span class="say" role="status"><span class="what"><span class="codicon codicon-remote" aria-hidden="true"></span> Doing {host}'s exercise here</span>
    <span class="at"><span class="codicon codicon-{line.icon}" aria-hidden="true"></span> {line.text}</span></span>
  <span class="btns">
    {#if onopen}<button type="button" class="b lead" onclick={onopen}><span class="codicon codicon-go-to-file" aria-hidden="true"></span> Open</button>{/if}
    {#if !line.back}
      <button type="button" class="b" disabled={busy} title={line.finished ? 'Go on working on it here' : `Send it to ${host} as finished; you can take this back until it is there`}
        onclick={() => void finishHere({ host, id }, sid, !line.finished)}><span class="codicon codicon-{line.finished ? 'discard' : 'check'}" aria-hidden="true"></span> {line.finished ? 'Take back' : 'Finish'}</button>
      <button type="button" class="b" disabled={busy} title="Make it an exercise of this computer. It no longer counts as {host}'s." onclick={() => void keepHere({ host, id }, sid)}><span class="codicon codicon-pinned" aria-hidden="true"></span> Keep it here</button>
    {/if}
  </span>
  {#each leftOutOf(host, id) as left (left.folder)}<LeftOut {left} />{/each}
</div>

<style>
  .stand { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; justify-content: space-between; font-size: 12px; }
  .what { display: inline-flex; align-items: center; gap: 6px; }
  .say, .at, .btns { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; } .say { gap: 4px 10px; } .at { flex-wrap: nowrap; color: var(--dim, #a0a0a0); }
  .b { display: inline-flex; align-items: center; gap: 5px; font: inherit; color: inherit; background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; white-space: nowrap; }
  .b.lead { background: #a85500; border-color: #a85500; color: #fff; } .b:hover { border-color: var(--accent, #58a6ff); } .b:disabled { opacity: .6; cursor: default; }
  .b:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; } .codicon { font-size: 14px; }
</style>
