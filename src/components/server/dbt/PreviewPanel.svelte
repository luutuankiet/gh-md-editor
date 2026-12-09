<script lang="ts">
  import { DBT_API } from '../../../lib/dbt/api';
  // dbt Preview tab: runs the model (or the selected fragment) against the warehouse with a row limit,
  // dbt show style, in the current run mode. Cancel lives on the progress toast. Results: ResultsGrid,
  // CSV and JSON download, Copy as CSV.
  import { dbt, dbtWaitText, dbtMode, dbtPreview } from '../../../lib/dbt/state.svelte';
  import { progress, choice, info as infoToast } from '../../../lib/toasts.svelte';
  import { errorParts, openErrorFile } from '../../../lib/dbt/errlinks';
  import ResultsGrid from './ResultsGrid.svelte';

  let res = $state<any>(null);
  let err = $state('');
  let limit = $state(500);
  let running = $state(false);
  let label = $state('');
  let seen = 0;
  $effect(() => { const n = dbtPreview.req; if (n && n !== seen) { seen = n; run(false); } });

  async function run(confirm: boolean) {
    if (dbt.state !== 'ready') { err = dbt.state === 'reparsing' ? dbtWaitText('') : 'dbt is not running: start it from the dbt panel.'; return; }
    if (dbt.engine === 'fusion') { err = 'Preview is not available on the dbt Fusion engine yet: point the dbt path at a dbt-core virtualenv to preview.'; return; }
    const p = { ...dbtPreview };
    if (!p.path) return;
    const mode = $state.snapshot(dbtMode);
    const name = p.path.split('/').pop()!.replace(/\.sql$/, '');
    err = ''; running = true;
    try {
      const r = await progress('Previewing ' + (p.what ? p.what + ' in ' : p.sql ? 'selection in ' : '') + name, async (signal) => {
        const x = await fetch(DBT_API + 'show', { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: p.path, text: p.text, sql: p.sql, mode, limit, confirm }) });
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
      label = name + (p.what ? ' (' + p.what + ')' : r.fragment ? ' (selection)' : '') + ' · incremental ' + mode.incremental + ' · defer ' + (r.defer ? 'on' : 'off') + ' · target ' + (r.target ?? '-');
    } catch (e) {
      err = (e as Error).name === 'AbortError' ? 'Preview cancelled; the warehouse was asked to stop the query.' : (e as Error).message;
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
  async function copyCsv() { await navigator.clipboard.writeText(toCsv()); infoToast('Copied ' + res.rows.length + ' rows as CSV'); }
  // Bytes as KB, MB or GB so a small scan does not read "0.0 GB".
  function sizeOf(b: number) { return b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB'; }
  if (import.meta.env.DEV) (globalThis as Record<string, unknown>).__gmdPreview = { toCsv: () => res && toCsv(), toJson: () => res && toJson() };
</script>

<div class="pv">
  <div class="bar">
    <button type="button" disabled={running || !dbtPreview.path} onclick={() => run(false)} title="Run the last previewed model again">{running ? 'Running...' : 'Run again'}</button>
    <label>Limit <input type="number" min="1" max="10000" bind:value={limit} /></label>
    {#if res && !running}
      <span class="muted">{label}</span>
      <span class="status">{res.truncated ? res.rows.length + ' of ' + (res.total != null ? res.total.toLocaleString() : 'more than ' + res.rows.length) : res.rows.length} rows in {(res.roundMs / 1000).toFixed(2)} s{res.bytes != null ? ' · ' + sizeOf(res.bytes) + ' scanned' : ''}</span>
      <span class="sp"></span>
      <button type="button" onclick={() => download(toCsv(), 'csv', 'text/csv')}>CSV</button>
      <button type="button" onclick={() => download(toJson(), 'json', 'application/json')}>JSON</button>
      <button type="button" onclick={copyCsv}>Copy as CSV</button>
    {/if}
  </div>
  {#if err}<div class="err">{#each errorParts(err) as p, i (i)}{#if p.path}<button type="button" class="lnk" onclick={() => openErrorFile(p.path!, p.line)}>{p.text}</button>{:else}{p.text}{/if}{/each}</div>{/if}
  {#if res}
    <div class="body"><ResultsGrid columns={res.columns} rows={res.rows} /></div>
  {:else if !err}
    <p class="muted">Open a dbt model and press Preview in its compiled view (or select SQL first to run just that part).</p>
  {/if}
</div>

<style>
  .pv { display: flex; flex-direction: column; height: 100%; font-size: 12px; }
  .bar { display: flex; gap: 8px; align-items: center; padding: 4px 8px; flex-wrap: wrap; border-bottom: 1px solid var(--border, #333); }
  .sp { flex: 1; }
  .body { flex: 1; min-height: 0; }
  button { font: inherit; padding: 1px 8px; background: var(--bg-2, #2a2d2e); color: inherit; border: 1px solid var(--border, #444); border-radius: 3px; cursor: pointer; }
  input { font: inherit; width: 64px; background: var(--bg-1, #1e1e1e); color: inherit; border: 1px solid var(--border, #444); }
  .muted { opacity: .7; padding: 0 8px; } .status { opacity: .85; }
  .err { color: #f48771; padding: 6px 8px; white-space: pre-wrap; font-family: var(--mono, monospace); }
  .lnk { background: none; border: none; padding: 0; color: inherit; text-decoration: underline; }
</style>
