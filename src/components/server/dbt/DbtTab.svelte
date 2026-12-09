<script lang="ts">
  // The one dbt bottom tab, laid out like the dbt VS Code extension's: a header row (logo, engine and
  // version pill, state, start/stop, target) and a segmented switch over Lineage, Preview, Macro chain
  // and Info. A segment mounts the first time it is shown and then stays mounted (CSS-hidden), so a
  // preview result, a dragged layout or the logs survive switching; each gets `visible` only while it
  // is on screen, and each loads on becoming visible, so a session restored with the panel collapsed
  // still fills in once it is opened.
  import { DBT_API } from '../../../lib/dbt/api';
  import { dbt, dbtTab, setDbtSeg, startDbt, switchTarget, refreshDbtInfo, type DbtSeg } from '../../../lib/dbt/state.svelte';
  import DbtPanel from './DbtPanel.svelte';
  import LineageCanvas from './LineageCanvas.svelte';
  import PreviewPanel from './PreviewPanel.svelte';
  import MacroChain from './MacroChain.svelte';
  let { visible = false }: { visible?: boolean } = $props();

  const SEGS: [DbtSeg, string][] = [['lineage', 'Lineage'], ['preview', 'Preview'], ['macros', 'Macro chain'], ['info', 'Info']];
  let seen = $state<Record<string, boolean>>({});
  $effect(() => { seen[dbtTab.seg] = true; });

  // "Core 1.10.4" / "Fusion 2.0.1": engine name plus the version the engine reported.
  const pill = $derived((dbt.engine === 'fusion' ? 'Fusion' : dbt.engine ? 'Core' : 'dbt') + (dbt.version ? ' ' + dbt.version : ''));
  const busy = $derived(['detecting', 'deps', 'parsing'].includes(dbt.state));
  let acting = $state(false);
  async function act(fn: () => Promise<unknown>) { acting = true; try { await fn(); await refreshDbtInfo(); } finally { acting = false; } }
  async function stop() { await fetch(DBT_API + 'stop', { method: 'POST' }); dbt.state = 'off'; }
  $effect(() => { if (visible && dbt.state === 'ready' && !dbt.version) void refreshDbtInfo(); });
</script>

<div class="dbtab">
  <div class="hd">
    <span class="logo" title="dbt">
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M21.6 2.4c.5.5.6 1.3.3 1.9-.9 1.6-2.4 3.6-4 5.2l-1.3 1.3c-.2.2-.2.5 0 .7l1.3 1.3c1.6 1.6 3.1 3.6 4 5.2.3.6.2 1.4-.3 1.9s-1.3.6-1.9.3c-1.6-.9-3.6-2.4-5.2-4l-1.3-1.3a.5.5 0 0 0-.7 0l-1.3 1.3c-1.6 1.6-3.6 3.1-5.2 4-.6.3-1.4.2-1.9-.3s-.6-1.3-.3-1.9c.9-1.6 2.4-3.6 4-5.2l1.3-1.3a.5.5 0 0 0 0-.7L7.8 9.5C6.2 7.9 4.7 5.9 3.8 4.3c-.3-.6-.2-1.4.3-1.9s1.3-.6 1.9-.3c1.6.9 3.6 2.4 5.2 4l1.3 1.3c.2.2.5.2.7 0l1.3-1.3c1.6-1.6 3.6-3.1 5.2-4 .6-.3 1.4-.2 1.9.3Z"/></svg>
      <b>dbt</b>
    </span>
    <span class="pill" title="Engine and version">{pill}</span>
    <span class="dot s-{dbt.state}" title="dbt is {dbt.state}"></span><span class="st">{dbt.state}</span>
    {#if dbt.state === 'off' || dbt.state === 'error'}
      <button type="button" disabled={acting || dbt.missing} onclick={() => act(() => startDbt(dbt.state === 'error'))} title={dbt.missing ? 'dbt not found: see Info' : 'Start the dbt engine'}>Start</button>
    {:else if dbt.state === 'ready'}
      <button type="button" disabled={acting} onclick={() => act(stop)} title="Stop the dbt engine">Stop</button>
    {:else if busy}<span class="st">...</span>{/if}
    {#if dbt.targets.length}
      <label class="tg" title="Target: switching restarts dbt on it">target
        <select value={dbt.target ?? ''} disabled={acting || busy} onchange={(e) => act(() => switchTarget(e.currentTarget.value))}>
          {#each dbt.targets as t (t)}<option value={t}>{t}</option>{/each}
        </select>
      </label>
    {:else if dbt.target}<span class="st">target {dbt.target}</span>{/if}
    <div class="segs" role="tablist">
      {#each SEGS as [id, name] (id)}
        <button type="button" role="tab" aria-selected={dbtTab.seg === id} class:on={dbtTab.seg === id} onclick={() => setDbtSeg(id)}>{name}</button>
      {/each}
    </div>
  </div>
  <div class="body">
    {#if seen.lineage}<div class="seg" class:hidden={dbtTab.seg !== 'lineage'}><LineageCanvas visible={visible && dbtTab.seg === 'lineage'} /></div>{/if}
    {#if seen.preview}<div class="seg" class:hidden={dbtTab.seg !== 'preview'}><PreviewPanel /></div>{/if}
    {#if seen.macros}<div class="seg" class:hidden={dbtTab.seg !== 'macros'}><MacroChain visible={visible && dbtTab.seg === 'macros'} /></div>{/if}
    {#if seen.info}<div class="seg" class:hidden={dbtTab.seg !== 'info'}><DbtPanel visible={visible && dbtTab.seg === 'info'} /></div>{/if}
  </div>
</div>

<style>
  .dbtab { display: flex; flex-direction: column; height: 100%; font-size: 12px; }
  .hd { display: flex; align-items: center; gap: 8px; min-height: 38px; box-sizing: border-box; padding: 4px 12px; border-bottom: 1px solid var(--border, #444); flex-wrap: wrap; }
  .logo { display: inline-flex; align-items: center; gap: 4px; opacity: .75; padding-right: 8px; border-right: 1px solid var(--border, #444); }
  .logo b { font-size: 13px; }
  .pill { padding: 2px 6px; border-radius: 6px; font-weight: 500; background: var(--bg, transparent); box-shadow: 0 0 .5px #0006, 0 1px 2px #0000001f; border: 1px solid color-mix(in srgb, currentColor 30%, transparent); font-family: var(--mono, monospace); font-size: 11px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: color-mix(in srgb, currentColor 40%, transparent); }
  .dot.s-ready { background: #2e9d48; } .dot.s-error { background: #d0453a; } .dot.s-parsing, .dot.s-detecting, .dot.s-deps { background: #c99a06; }
  .st { opacity: .7; }
  button, select { font: inherit; padding: 1px 8px; background: var(--bg-2, #2a2d2e); color: inherit; border: 1px solid var(--border, #444); border-radius: 3px; cursor: pointer; }
  button:disabled, select:disabled { opacity: .5; cursor: default; }
  .tg { display: inline-flex; align-items: center; gap: 4px; opacity: .85; }
  .segs { display: inline-flex; margin-left: 8px; padding: 0; gap: 4px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 18%, transparent); }
  .segs button { border: 1px solid transparent; background: none; border-radius: 8px; padding: 2px 8px; font-weight: 500; opacity: .7; }
  .segs button:hover { opacity: 1; }
  .segs button.on { opacity: 1; border-color: color-mix(in srgb, currentColor 45%, transparent); background: var(--bg, color-mix(in srgb, currentColor 8%, transparent)); box-shadow: 0 0 .5px #0006, 0 1px 2px #0000002e; }
  .body { flex: 1; min-height: 0; position: relative; }
  .seg { position: absolute; inset: 0; overflow: auto; }
  .seg.hidden { display: none; }
</style>
