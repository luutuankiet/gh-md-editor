<script lang="ts">
  import { DBT_API } from '../../../lib/dbt/api';
  // dbt Preview tab: runs the model (or the selected fragment) against the warehouse with a row limit,
  // dbt show style, in the current run mode. Cancel lives on the progress toast. Results: the shared DataGrid,
  // CSV and JSON download, Copy as CSV.
  import { dbt, dbtWaitText, dbtMode, dbtPreview, saveMode } from '../../../lib/dbt/state.svelte';
  import { progress, choice, info as infoToast } from '../../../lib/toasts.svelte';
  import { errorParts, openErrorFile } from '../../../lib/dbt/errlinks';
  import DataGrid from '../grid/DataGrid.svelte';

  let res = $state<any>(null);
  let err = $state('');
  // The Limit box starts from the saved "Preview row limit" (dbt launch settings) and is sent only once
  // the user changes it; until then the server applies the saved value, so a settings change reaches
  // every preview (Query, CTE, lineage) without a reload.
  let limit = $state(500);
  let limitSet = $state(false);
  async function loadSavedLimit() {
    try { const j = await (await fetch(DBT_API + 'info', { cache: 'no-store' })).json(); if (!limitSet) limit = Number(j?.settings?.previewLimit) || 500; } catch {}
  }
  void loadSavedLimit();
  // Run mode switches, shared with the compiled pane (same saved dbtMode); they apply on the next run.
  function setMode<K extends keyof typeof dbtMode>(k: K, v: (typeof dbtMode)[K]) { dbtMode[k] = v; saveMode(); }
  let running = $state(false);
  let label = $state('');
  let seen = 0;
  $effect(() => { const n = dbtPreview.req; if (n && n !== seen) { seen = n; run(false); } });

  async function run(confirm: boolean) {
    if (dbt.state !== 'ready') { err = dbt.state === 'reparsing' ? dbtWaitText('') : 'dbt is not running: start it from the dbt panel.'; return; }
    const p = { ...dbtPreview };
    if (!p.path) return;
    const mode = $state.snapshot(dbtMode);
    const name = p.path.split('/').pop()!.replace(/\.sql$/, '');
    err = ''; running = true;
    try {
      const r = await progress('Previewing ' + (p.what ? p.what + ' in ' : p.sql ? 'selection in ' : '') + name, async (signal) => {
        const x = await fetch(DBT_API + 'show', { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: p.path, text: p.text, sql: p.sql, mode, limit: limitSet ? limit : undefined, confirm }) });
        const j = await x.json();
        if (!x.ok) throw new Error(j.error || x.statusText);
        return j;
      }, { key: 'dbt-preview' });
      if (r.needsConfirm) {
        const gb = sizeOf(r.bytes);
        if ((await choice('This preview scans about ' + gb + '. Run it?', ['Run', 'Cancel'])) === 'Run') return run(true);
        err = 'Preview not run: it would scan about ' + gb + ' GB.'; return;
      }
      res = r;
      if (!limitSet && r.limit) limit = r.limit;
      label = name + (p.what ? ' (' + p.what + ')' : r.fragment ? ' (selection)' : '') + (r.engine === 'fusion' ? ' · dbt Fusion' : ' · incremental ' + mode.incremental + ' · defer ' + (r.defer ? 'on' : 'off') + ' · target ' + (r.target ?? '-') + (r.deferNote ? ' (' + r.deferNote + ')' : ''));
    } catch (e) {
      err = (e as Error).name === 'AbortError' ? (dbt.engine === 'fusion' ? 'Preview cancelled.' : 'Preview cancelled; the warehouse was asked to stop the query.') : (e as Error).message;
    } finally { running = false; }
  }

  const csvCell = (v: unknown) => { if (v == null) return ''; const s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  function toCsv() { return [res.columns.map((c: any) => csvCell(c.name)).join(','), ...res.rows.map((r: unknown[]) => r.map(csvCell).join(','))].join('\n') + '\n'; }
  function toJson() { return JSON.stringify(res.rows.map((r: unknown[]) => Object.fromEntries(res.columns.map((c: any, i: number) => [c.name, r[i]]))), null, 2); }
  function download(text: string, ext: string, type: string) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = (dbtPreview.path.split('/').pop() || 'preview').replace(/\.sql$/, '') + '.' + ext;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  // Results as an unsaved editor tab (CSV), to search, edit or Save As like any buffer.
  function openInEditor() { window.dispatchEvent(new CustomEvent('gmd:open-untitled', { detail: { content: toCsv(), lang: 'CSV' } })); }
  async function copyCsv() { await navigator.clipboard.writeText(toCsv()); infoToast('Copied ' + res.rows.length + ' rows as CSV'); }
  // Bytes as KB, MB or GB so a small scan does not read "0.0 GB".
  function sizeOf(b: number) { return b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB'; }
  if (import.meta.env.DEV) (globalThis as Record<string, unknown>).__gmdPreview = { toCsv: () => res && toCsv(), toJson: () => res && toJson() };
</script>

<div class="pv">
  <div class="bar">
    <button type="button" disabled={running || !dbtPreview.path} onclick={() => run(false)} title="Run the last previewed model again">{running ? 'Running...' : 'Run again'}</button>
    <label title="Rows to fetch. Starts from the saved Preview row limit in the dbt settings">Limit <input type="number" min="1" max="10000" bind:value={limit} oninput={() => (limitSet = true)} /></label>
    {#if dbt.engine !== 'fusion'}
      <label title="Incremental mode for the next run: auto follows the model's is_incremental()">Incremental <select value={dbtMode.incremental} onchange={(e) => setMode('incremental', (e.currentTarget as HTMLSelectElement).value as 'auto')}>
        <option value="auto">auto</option><option value="on">on</option><option value="off">off (full refresh)</option></select></label>
      <label title="Defer refs to the saved state manifest on the next run"><input type="checkbox" checked={dbtMode.defer} onchange={(e) => setMode('defer', (e.currentTarget as HTMLInputElement).checked)} /> Defer</label>
      {#if dbtMode.defer}<label><input type="checkbox" checked={dbtMode.favorState} onchange={(e) => setMode('favorState', (e.currentTarget as HTMLInputElement).checked)} /> favor state</label>{/if}
    {/if}
    {#if res && !running}
      <span class="muted">{label}</span>
      <span class="status">{res.truncated ? res.rows.length + ' of ' + (res.total != null ? res.total.toLocaleString() : 'more than ' + res.rows.length) : res.rows.length} rows in {(res.roundMs / 1000).toFixed(2)} s{res.bytes != null ? ' · ' + sizeOf(res.bytes) + ' scanned' : ''}</span>
      <span class="sp"></span>
      <button type="button" onclick={() => download(toCsv(), 'csv', 'text/csv')}>CSV</button>
      <button type="button" onclick={() => download(toJson(), 'json', 'application/json')}>JSON</button>
      <button type="button" onclick={copyCsv}>Copy as CSV</button>
      <button type="button" title="Open the results as CSV in a new unsaved editor tab" onclick={openInEditor}>Open in editor</button>
    {/if}
  </div>
  {#if err}<div class="err">{#each errorParts(err) as p, i (i)}{#if p.path}<button type="button" class="lnk" onclick={() => openErrorFile(p.path!, p.line)}>{p.text}</button>{:else}{p.text}{/if}{/each}</div>{/if}
  {#if res}
    <div class="body"><DataGrid columns={res.columns} rows={res.rows} /></div>
  {:else if !err}
    <p class="muted">Nothing previewed yet. Open a dbt model and press Query in its tab bar, or Preview in its compiled view (select SQL first to run just that part).</p>
  {/if}
</div>

<style>
  .pv { display: flex; flex-direction: column; height: 100%; font-size: 12px; }
  .bar { display: flex; gap: 8px; align-items: center; padding: 4px 8px; flex-wrap: wrap; border-bottom: 1px solid var(--border, #333); }
  .sp { flex: 1; }
  .body { flex: 1; min-height: 0; }
  button { font: inherit; padding: 1px 8px; background: var(--bg-2, #2a2d2e); color: inherit; border: 1px solid var(--border, #444); border-radius: 3px; cursor: pointer; }
  select { font: inherit; background: var(--bg-1, #1e1e1e); color: inherit; border: 1px solid var(--border, #444); }
  input[type="checkbox"] { width: auto; }
  input { font: inherit; width: 64px; background: var(--bg-1, #1e1e1e); color: inherit; border: 1px solid var(--border, #444); }
  .muted { opacity: .7; padding: 0 8px; } .status { opacity: .85; }
  .err { color: #f48771; padding: 6px 8px; white-space: pre-wrap; font-family: var(--mono, monospace); }
  .lnk { background: none; border: none; padding: 0; color: inherit; text-decoration: underline; }
</style>
