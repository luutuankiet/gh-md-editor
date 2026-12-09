<script lang="ts">
  // Header strip of a compiled SQL tab: which model it came from, the run mode it compiles with
  // (incremental, defer, target, warehouse; the same settings as the Alt+click side pane), and the
  // scratch state of its text. Changing a switch recompiles every open compiled tab.
  import { onMount } from 'svelte';
  import { dbt, dbtMode, saveMode, switchTarget, refreshDbtInfo } from '../../../lib/dbt/state.svelte';

  let { src, busy, edited, onrevert, onopen }: { src: string; busy: boolean; edited: boolean; onrevert: () => void; onopen: () => void } = $props();

  function setMode<K extends keyof typeof dbtMode>(k: K, v: (typeof dbtMode)[K]) { dbtMode[k] = v; saveMode(); }
  onMount(() => { if (dbt.state === 'ready' && !dbt.targets.length) void refreshDbtInfo(); });
</script>

<div class="chdr" aria-label="Compiled SQL run mode">
  <button type="button" class="src" title="Open the source model" onclick={onopen}>{src}</button>
  {#if busy}<span class="busy">compiling ...</span>{/if}
  {#if dbt.state !== 'ready'}<span class="badge">dbt is {dbt.state}: start it from the dbt panel</span>
  {:else if dbt.engine === 'fusion'}
    <span class="badge" title="dbt Fusion compiles the file as saved on disk">updates on save</span>
    <label>Target <select value={dbt.target ?? ''} onchange={(e) => switchTarget((e.currentTarget as HTMLSelectElement).value)}>
      {#each dbt.targets.length ? dbt.targets : [dbt.target ?? ''] as t (t)}<option value={t}>{t}</option>{/each}</select></label>
  {:else}
    <label>Incremental <select value={dbtMode.incremental} onchange={(e) => setMode('incremental', (e.currentTarget as HTMLSelectElement).value as 'auto')}>
      <option value="auto">auto</option><option value="on">on</option><option value="off">off (full refresh)</option></select></label>
    <label><input type="checkbox" checked={dbtMode.defer} onchange={(e) => setMode('defer', (e.currentTarget as HTMLInputElement).checked)} /> Defer</label>
    {#if dbtMode.defer}<label><input type="checkbox" checked={dbtMode.favorState} onchange={(e) => setMode('favorState', (e.currentTarget as HTMLInputElement).checked)} /> favor state</label>{/if}
    <label>Target <select value={dbt.target ?? ''} onchange={(e) => switchTarget((e.currentTarget as HTMLSelectElement).value)}>
      {#each dbt.targets.length ? dbt.targets : [dbt.target ?? ''] as t (t)}<option value={t}>{t}</option>{/each}</select></label>
    <label>Warehouse <select value={dbtMode.warehouse} onchange={(e) => setMode('warehouse', (e.currentTarget as HTMLSelectElement).value as '')}>
      <option value="">default</option><option value="cache">cache</option><option value="block">block</option></select></label>
  {/if}
  {#if edited}
    <span class="scratch" title="Your edits stay in this tab only; the compiled output is not refreshed over them">edited scratch copy, not saved</span>
    <button type="button" class="rev" title="Drop your edits and show the latest compiled SQL" onclick={onrevert}>Discard edits</button>
  {:else}<span class="hint" title="Edits stay in this tab and are never written to disk">scratch: editable, never saved</span>{/if}
</div>

<style>
  .chdr { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; padding: 3px 8px; border-bottom: 1px solid #333; background: #1e1e1e; color: #ccc; font: 12px system-ui, sans-serif; flex: 0 0 auto; }
  .chdr select { background: #2a2a2a; color: #ddd; border: 1px solid #444; font: inherit; }
  .src { background: none; border: 0; padding: 0; color: #8cc4ff; cursor: pointer; font: inherit; font-weight: 600; }
  .src:hover { text-decoration: underline; }
  .busy { color: #999; }
  .badge { background: #5a4a1a; color: #f0d080; padding: 0 6px; border-radius: 8px; }
  .scratch { margin-left: auto; background: #3a2a4a; color: #d8c0f0; padding: 0 6px; border-radius: 8px; }
  .hint { margin-left: auto; color: #888; }
  .rev { font: inherit; padding: 0 8px; cursor: pointer; }
</style>
