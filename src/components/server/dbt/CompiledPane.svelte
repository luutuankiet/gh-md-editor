<script lang="ts">
  import { DBT_API } from '../../../lib/dbt/api';
  // Live compiled SQL for the open dbt model, beside the editor. Follows unsaved text: each edit is
  // compiled by the running engine (debounced 150 ms, 800 ms while a model that reads the warehouse at
  // compile time has a cold cache). The mode strip picks incremental, defer, target and warehouse access;
  // the header comment says which mode the SQL reflects.
  import { onMount } from 'svelte';
  import { EditorView } from '@codemirror/view';
  import { EditorState } from '@codemirror/state';
  import { sql } from '@codemirror/lang-sql';
  import { monokaiCodeBundle } from '../../../lib/monokai-dimmed';
  import { dbt, dbtWaitText, dbtMode, saveMode, switchTarget, refreshDbtInfo, requestPreview } from '../../../lib/dbt/state.svelte';
  import { errorParts, openErrorFile } from '../../../lib/dbt/errlinks';
  import { findCtes, cteQuery } from '../../../lib/dbt/cte';

  let { path, text, onclose, selection }: { path: string; text: string; onclose: () => void; selection?: () => string } = $props();

  let host: HTMLDivElement;
  let view: EditorView | null = null;
  let err = $state('');
  let blocked = $state<string[]>([]);
  let busy = $state(false);
  let introspective = $state(false);
  let warm = false;
  let meta = $state('');
  let ctes = $state<string[]>([]);
  let ctl: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function balanced(t: string) {
    const n = (re: RegExp) => (t.match(re) || []).length;
    return n(/\{\{/g) === n(/\}\}/g) && n(/\{%/g) === n(/%\}/g) && n(/\{#/g) === n(/#\}/g);
  }

  function setDoc(s: string) {
    if (!view) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: s } });
    ctes = findCtes(s)?.ctes.map((c) => c.name) ?? [];
  }
  // Preview CTE: run the compiled CTEs up to the chosen one and select from it, through the Preview tab.
  function previewCte(name: string) {
    const q = view && cteQuery(view.state.doc.toString(), name);
    if (q) requestPreview(path, text, q, 'CTE ' + name);
  }

  async function run(once?: 'allow') {
    if (dbt.state !== 'ready') { err = dbt.state === 'reparsing' ? dbtWaitText('') : 'dbt is not running: start it from the dbt panel.'; return; }
    ctl?.abort(); ctl = new AbortController();
    busy = true;
    const mode = { ...$state.snapshot(dbtMode), ...(once ? { warehouse: once } : {}) };
    const t0 = performance.now();
    try {
      const r = await fetch(DBT_API + 'compile', { method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path, text, mode }) });
      const j = await r.json();
      if (j.superseded) return;
      if (!r.ok) { err = j.error || r.statusText; blocked = []; return; }
      const calls = (j.introspection || []) as { method: string; ms?: number; cached?: boolean; blocked?: boolean }[];
      introspective = introspective || calls.length > 0;
      warm = calls.length === 0 || calls.every((c) => c.cached);
      if (j.blocked) { blocked = j.blocked; err = ''; return; }
      blocked = []; err = '';
      const ms = Math.round(performance.now() - t0);
      if (j.onSave) {
        // Fusion compiles the file on disk, so the view follows saves, not typing.
        meta = 'source: saved file (updates on save) | engine: Fusion ' + (j.dbtVersion || '?') + ' | target: ' + (j.target || 'default') + ' | ' + ms + ' ms';
        setDoc('-- ' + meta + '\n\n' + (j.sql ?? ''));
        return;
      }
      const inc = mode.incremental === 'auto' ? 'auto' : 'forced ' + mode.incremental;
      const wh = calls.length ? calls.map((c) => c.method + (c.cached ? ' (cached)' : c.ms != null ? ' ' + c.ms + ' ms' : '')).join(', ') : 'none';
      meta = 'source: unsaved buffer | engine: dbt-core ' + (j.dbtVersion || '?') + ' | target: ' + (j.target || '?') + ' | incremental: ' + inc
        + ' | defer: ' + (j.defer ? 'on' + (j.favorState ? ' (favor state)' : '') : j.deferNote ? 'on, not applied' : 'off') + ' | warehouse: ' + j.warehouse + ' | ' + ms + ' ms';
      const head = '-- ' + meta + '\n-- warehouse calls at compile time: ' + wh + (j.deferNote ? '\n-- note: ' + j.deferNote : '')
        + (mode.incremental === 'on' ? '\n-- note: forcing is_incremental() does not change {{ this }} for a model that is not incremental' : '') + '\n\n';
      setDoc(head + (j.sql ?? ''));
    } catch (e) {
      if ((e as Error).name !== 'AbortError') err = (e as Error).message;
    } finally { busy = false; }
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    if (!balanced(text)) return;
    timer = setTimeout(() => run(), introspective && !warm ? 800 : 150);
  }

  // Fusion compiles the saved file only: recompile on save (dbt.saved), never while typing.
  $effect(() => { if (dbt.engine === 'fusion') { void path; void dbt.state; void dbt.saved; if (timer) clearTimeout(timer); timer = setTimeout(() => run(), 50); return; } void text; void path; void dbt.state; schedule(); });

  function setMode<K extends keyof typeof dbtMode>(k: K, v: (typeof dbtMode)[K]) { dbtMode[k] = v; saveMode(); warm = false; void run(); }

  onMount(() => {
    if (dbt.state === 'ready' && !dbt.targets.length) void refreshDbtInfo();
    view = new EditorView({ parent: host, state: EditorState.create({ doc: '', extensions: [sql(), ...monokaiCodeBundle, EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping] }) });
    return () => { view?.destroy(); ctl?.abort(); if (timer) clearTimeout(timer); };
  });
</script>

<div class="compiled">
  <div class="strip" aria-label="dbt run mode">
    <span class="ttl">Compiled{busy ? ' ...' : ''}</span>
    {#if dbt.engine === 'fusion'}<span class="badge" title="dbt Fusion compiles the file as saved on disk">updates on save</span>{:else}
    <label>Incremental <select value={dbtMode.incremental} onchange={(e) => setMode('incremental', (e.currentTarget as HTMLSelectElement).value as 'auto')}>
      <option value="auto">auto</option><option value="on">on</option><option value="off">off (full refresh)</option></select></label>
    <label><input type="checkbox" checked={dbtMode.defer} onchange={(e) => setMode('defer', (e.currentTarget as HTMLInputElement).checked)} /> Defer</label>
    {#if dbtMode.defer}<label><input type="checkbox" checked={dbtMode.favorState} onchange={(e) => setMode('favorState', (e.currentTarget as HTMLInputElement).checked)} /> favor state</label>{/if}
    <label>Target <select value={dbt.target ?? ''} onchange={(e) => switchTarget((e.currentTarget as HTMLSelectElement).value)}>
      {#each dbt.targets.length ? dbt.targets : [dbt.target ?? ''] as t (t)}<option value={t}>{t}</option>{/each}</select></label>
    <label>Warehouse <select value={dbtMode.warehouse} onchange={(e) => setMode('warehouse', (e.currentTarget as HTMLSelectElement).value as '')}>
      <option value="">default</option><option value="cache">cache</option><option value="block">block</option></select></label>
    {/if}
    {#if introspective}<span class="badge" title="This model reads the warehouse while it compiles (for example to list columns)">uses warehouse at compile time</span>{/if}
    <button type="button" class="pv" title="Run against the warehouse with a row limit: the selection if there is one, else the whole model" onclick={() => requestPreview(path, text, selection?.() || '')}>Preview</button>
    {#if ctes.length}<select class="cte" title="Preview one CTE of the compiled SQL: runs the CTEs up to it with the row limit" value="" onchange={(e) => { const s = e.currentTarget as HTMLSelectElement; const v = s.value; s.value = ''; if (v) previewCte(v); }}>
      <option value="">Preview CTE...</option>{#each ctes as c (c)}<option value={c}>{c}</option>{/each}</select>{/if}
    <button type="button" class="x" title="Close compiled view" aria-label="Close compiled view" onclick={onclose}><i class="codicon codicon-close" aria-hidden="true"></i></button>
  </div>
  {#if blocked.length}
    <div class="banner">Block mode stopped a warehouse call: {blocked.join(', ')}.
      <button type="button" onclick={() => run('allow')}>Compile once with warehouse access</button>
      <button type="button" onclick={() => setMode('warehouse', 'cache')}>Switch to cache mode</button></div>
  {/if}
  {#if err}
    <div class="err">{#each errorParts(err) as p, i (i)}{#if p.path}<button type="button" class="lnk" onclick={() => openErrorFile(p.path!, p.line)}>{p.text}</button>{:else}{p.text}{/if}{/each}</div>
  {/if}
  <div class="cm" bind:this={host}></div>
</div>

<style>
  .compiled { display: flex; flex-direction: column; height: 100%; min-width: 0; border-left: 1px solid #3c3c3c; background: #1e1e1e; color: #ccc; font: 12px system-ui, sans-serif; }
  .strip { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; padding: 3px 8px; border-bottom: 1px solid #333; }
  .strip select { background: #2a2a2a; color: #ddd; border: 1px solid #444; font: inherit; }
  .ttl { font-weight: 600; }
  .badge { background: #5a4a1a; color: #f0d080; padding: 0 6px; border-radius: 8px; }
  .pv { margin-left: auto; font: inherit; padding: 0 8px; cursor: pointer; }
  .pv + .x { margin-left: 4px; }
  .x { margin-left: auto; background: none; border: 0; color: #aaa; font-size: 16px; cursor: pointer; }
  .banner { padding: 4px 8px; background: #4a3a10; color: #f5dd9a; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .banner button { font: inherit; }
  .err { padding: 4px 8px; background: #4a1d1d; color: #f3b0b0; white-space: pre-wrap; max-height: 40%; overflow: auto; font-family: ui-monospace, monospace; }
  .lnk { background: none; border: 0; padding: 0; color: #8cc4ff; text-decoration: underline; cursor: pointer; font: inherit; }
  .cm { flex: 1; min-height: 0; }
  .cm :global(.cm-editor) { height: 100%; }
  .cm :global(.cm-scroller) { overflow: auto; }
</style>
