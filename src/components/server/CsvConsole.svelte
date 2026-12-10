<script lang="ts">
  // RBQL query console for a .csv/.tsv tab: a SQL-like query over the file's
  // rows (columns a1, a2, ... or a.name with a header), run in the browser by
  // the rbql package, results in the shared grid.
  import DataGrid, { type GridColumn } from './grid/DataGrid.svelte';
  import { tableOf } from '../../lib/rainbow-csv';
  import { RbqlRunner } from '../../lib/rbql-runner';

  let { getText, delim, onclose }: { getText: () => string; delim: string; onclose: () => void } = $props();

  let query = $state('SELECT * LIMIT 100');
  let header = $state(true);
  let busy = $state(false);
  let error = $state('');
  let status = $state('');
  let columns = $state<GridColumn[]>([]);
  let rows = $state.raw<unknown[][]>([]);
  // Copying a huge result back from the worker stalls the UI, and nobody reads 100k rows in a grid.
  const SHOW_MAX = 10_000;
  let input: HTMLInputElement;

  // Parsing is the slow half on a big file, so the table is kept until the text changes.
  let cache: { text: string; table: string[][]; keys: [object, object] } | null = null;
  const runner = new RbqlRunner();
  $effect(() => () => runner.dispose());

  async function run() {
    if (busy || !query.trim()) return;
    busy = true;
    error = '';
    status = 'Running…';
    try {
      const t0 = performance.now();
      const text = getText();
      if (!cache || cache.text !== text) cache = { text, table: tableOf(text, delim), keys: [{}, {}] };
      const table = cache.table;
      const names = header && table.length ? table[0] : null;
      const body = header ? table.slice(1) : table;
      await runner.load(cache.keys[header ? 1 : 0], body, names);
      const t1 = performance.now();
      const { out, total, warnings, outNames } = await runner.query(query, SHOW_MAX);
      const t2 = performance.now();
      const width = out.reduce((m, r) => Math.max(m, r.length), 0);
      columns = Array.from({ length: width }, (_, i) => ({ name: outNames[i] ?? `a${i + 1}` }));
      rows = out;
      status = `${total > out.length ? `showing ${out.length.toLocaleString()} of ` : ''}${total.toLocaleString()} rows from ${body.length.toLocaleString()} · query ${Math.round(t2 - t1)} ms, load ${Math.round(t1 - t0)} ms${warnings.length ? ' · ' + warnings.join('; ') : ''}`;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      error = msg;
      status = '';
    } finally {
      busy = false;
    }
  }

  $effect(() => { input?.focus(); });
</script>

<div class="rbql">
  <div class="bar">
    <span class="title">RBQL</span>
    <input
      bind:this={input}
      class="q"
      spellcheck="false"
      placeholder="Example: SELECT a1, a2 WHERE a2 != 'foobar' ORDER BY a1 LIMIT 10"
      bind:value={query}
      onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void run(); } else if (e.key === 'Escape') onclose(); }}
    />
    <button type="button" class="run" disabled={busy} onclick={() => void run()}>Run</button>
    <label class="hdr" title="Use the first line as column names (a.name, a['name'])"><input type="checkbox" bind:checked={header} /> Header</label>
    <a href="https://rbql.org/" target="_blank" rel="noreferrer" title="RBQL home and live demo">Docs</a>
    <a href="https://github.com/mechatroner/RBQL#rbql-query-syntax" target="_blank" rel="noreferrer" title="SELECT, WHERE, ORDER BY, GROUP BY, JOIN, UPDATE">Query syntax</a>
    <a href="https://github.com/mechatroner/RBQL#aggregate-functions-and-queries" target="_blank" rel="noreferrer" title="COUNT, SUM, MIN, MAX, AVG, ARRAY_AGG">Aggregates</a>
    <button type="button" class="close" title="Close the query console" aria-label="Close" onclick={onclose}><i class="codicon codicon-close"></i></button>
  </div>
  <div class="status" class:err={!!error}>{error || status || 'Columns are a1, a2, … (or a.name with Header on). Enter runs the query.'}</div>
  <div class="grid">
    {#if columns.length}<DataGrid {columns} {rows} />{/if}
  </div>
</div>

<style>
  .rbql { display: flex; flex-direction: column; height: 100%; background: #1e1e1e; color: #ccc; border-top: 1px solid #404040; font: 12px system-ui, sans-serif; }
  .bar { display: flex; align-items: center; gap: 8px; padding: 4px 8px; }
  .title { font-weight: 600; color: #e8e8e8; }
  .q { flex: 1; min-width: 120px; background: #2a2a2a; color: #e8e8e8; border: 1px solid #555; border-radius: 3px; padding: 3px 6px; font: 12px var(--cm-font, monospace); }
  .q:focus { outline: none; border-color: #d18616; }
  .run { background: #0e639c; color: #fff; border: 0; border-radius: 3px; padding: 3px 12px; cursor: pointer; }
  .run:disabled { opacity: 0.6; }
  .hdr { display: flex; align-items: center; gap: 3px; white-space: nowrap; }
  a { color: #4fc1ff; text-decoration: none; white-space: nowrap; }
  a:hover { text-decoration: underline; }
  .close { background: none; border: 0; color: #ccc; cursor: pointer; padding: 2px; }
  .status { padding: 0 8px 4px; color: #9a9a9a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .status.err { color: #f48771; white-space: normal; }
  .grid { flex: 1; min-height: 0; position: relative; }
</style>
