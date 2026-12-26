<script lang="ts">
  import { DBT_API } from '../../../lib/dbt/api';
  // dbt Info view: what was detected, how dbt is launched, and the engine controls.
  import { dbt, runDeps, startDbt } from '../../../lib/dbt/state.svelte';
  import { errorParts, openErrorFile } from '../../../lib/dbt/errlinks';
  import { progress } from '../../../lib/toasts.svelte';
  let { visible = false }: { visible?: boolean } = $props();
  let info = $state<any>(null);
  let logs = $state<string[] | null>(null);
  let form = $state<Record<string, any>>({});
  let editing = $state(false);
  let saved = $state('');
  let loadError = $state('');
  const busy = ['detecting', 'deps', 'parsing'];

  async function load() {
    try {
      const r = await fetch(DBT_API + 'info', { cache: 'no-store' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      info = j; dbt.state = j.state; loadError = '';
    } catch (e) { loadError = (e as Error).message; }
    if (logs) await loadLogs();
  }
  async function loadLogs() { logs = (await (await fetch(DBT_API + 'logs?tail=400', { cache: 'no-store' })).json()).lines; }
  // One fetch on mount even while the bottom panel is collapsed, so the view never sits on
  // "Loading..." waiting for a visibility change; polling only runs while visible.
  $effect(() => { void dbt.state; if (!info) load(); });
  $effect(() => {
    if (!visible) return;
    void dbt.state; load();
  });
  // The log grows line by line while an engine starts, so it is asked for, and only then.
  const working = $derived(visible && busy.includes(info?.state));
  $effect(() => {
    if (!working) return;
    const t = setInterval(() => { if (!document.hidden) void load(); }, 1500);
    return () => clearInterval(t);
  });
  $effect(() => { if (dbt.openPanel && visible) { loadLogs(); } });
  async function act(fn: () => Promise<unknown>) { await fn(); await load(); }
  const post = (p: string) => fetch(DBT_API + p, { method: 'POST' });
  function edit() {
    const s = info?.settings || {};
    form = { launchPrefix: s.launchPrefix || '', pythonPath: s.pythonPath || '', dbtPath: s.dbtPath || '', profilesDir: s.profilesDir || '', target: s.target || '', profile: s.profile || '', envFile: s.envFile || '', targetPath: s.targetPath || '', deferStatePath: s.deferStatePath || '', liveCompile: s.liveCompile || '', previewLimit: String(s.previewLimit ?? ''), previewMaxGb: String(s.previewMaxGb ?? ''), loadEnv: s.loadEnv !== false, autoStart: !!s.autoStart };
    editing = true;
  }
  async function save() {
    const num = (v: unknown) => (String(v ?? '').trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v));
    const body = { ...form, previewLimit: num(form.previewLimit), previewMaxGb: num(form.previewMaxGb), loadEnv: form.loadEnv ? null : false, autoStart: form.autoStart || null };
    await fetch(DBT_API + 'settings', { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    editing = false; saved = 'Saved. Restart dbt to apply.'; await load();
  }
  const fields: [string, string, string][] = [
    ['launchPrefix', 'Launch prefix', 'e.g. gcpx personal --'], ['pythonPath', 'Python', 'default: .venv/bin/python'], ['dbtPath', 'dbt executable', 'default: next to Python'],
    ['profilesDir', 'Profiles dir', 'default: project, else ~/.dbt'], ['target', 'Target', 'from profiles.yml'], ['profile', 'Profile', 'from dbt_project.yml'],
    ['envFile', '.env file', 'default: .env'], ['targetPath', 'Target path', 'default: target/gh-md-editor'],
    ['deferStatePath', 'Defer state path', 'folder with a prod manifest.json'], ['liveCompile', 'Live compile warehouse access', 'cache (default) or block'],
    ['previewLimit', 'Preview row limit', 'default: 500'], ['previewMaxGb', 'Preview asks above (GB scanned)', 'default: 10, BigQuery only'],
  ];
</script>

<div class="dbt">
  {#if !info}
    <p class="muted">{loadError ? 'Could not read dbt status: ' + loadError : 'Loading...'}</p>
  {:else if !info.present}
    <p class="muted">No dbt_project.yml at the workspace root.</p>
  {:else}
    {#if info.missing}<p class="err">dbt not found: no <code>.venv</code> or <code>venv</code> with dbt in this project, and no <code>dbt</code> on PATH. Set <b>dbt executable</b> or <b>Python</b> in the launch settings, or a <b>Launch prefix</b> such as <code>uv run</code> for a uv or Makefile project. <button type="button" onclick={edit}>Launch settings</button></p>{/if}
    <div class="bar">
      <span class="state s-{info.state}">{info.state}</span>
      {#if info.state === 'ready' || info.state === 'error'}
        <button onclick={() => act(() => startDbt(true))}>Restart</button>
      {:else if info.state === 'off'}
        <button onclick={() => act(() => startDbt())}>Start dbt</button>
      {/if}
      {#if info.state === 'ready'}
        <button onclick={() => act(() => post('stop'))}>Stop</button>
      {/if}
      <!-- Fusion reparses on its own (save, branch move) and keeps no warehouse cache this server can clear. -->
      {#if info.state === 'ready' && info.engine !== 'fusion'}
        <button onclick={() => act(() => progress('Reparsing the dbt project', (signal) => fetch(DBT_API + 'reparse', { method: 'POST', signal })))}>Reparse</button>
        <button onclick={() => act(() => post('clear-cache'))} title="Forget cached warehouse metadata">Clear cache</button>
      {/if}
      <button onclick={() => act(runDeps)}>Run deps</button>
      <button onclick={() => (logs ? (logs = null) : loadLogs())}>{logs ? 'Hide logs' : 'Show logs'}</button>
      <button onclick={edit}>Launch settings</button>
      {#if saved}<span class="muted">{saved}</span>{/if}
    </div>
    {#if info.error}<p class="err">{#each errorParts(info.error) as p, i (i)}{#if p.path}<button type="button" class="lnk" title="Open {p.path}{p.line ? ':' + p.line : ''}" onclick={() => openErrorFile(p.path!, p.line)}>{p.text}</button>{:else}{p.text}{/if}{/each}</p>{/if}
    {#if editing}
      <form class="form" onsubmit={(e) => { e.preventDefault(); save(); }}>
        <p class="muted">Stored outside the workspace in {info.settingsFile}; a repo cannot change how dbt is launched.</p>
        {#each fields as [k, label, ph]}
          <label><span>{label}</span><input bind:value={form[k]} placeholder={ph} spellcheck="false" /></label>
        {/each}
        <label class="ck"><input type="checkbox" bind:checked={form.loadEnv} /> Load the .env file into dbt's environment</label>
        <label class="ck"><input type="checkbox" bind:checked={form.autoStart} /> Start dbt when this workspace opens</label>
        <div class="bar"><button type="submit">Save</button><button type="button" onclick={() => (editing = false)}>Cancel</button></div>
      </form>
    {/if}
    <div class="grid">
      <section>
        <h4>About</h4>
        <dl>
          <dt>Engine</dt><dd>{info.engine ?? 'not detected yet'}</dd>
          <dt>dbt</dt><dd>{info.dbtVersion ?? '-'}</dd>
          <dt>Adapter</dt><dd>{info.adapterType ?? '-'}</dd>
          <dt>Project</dt><dd>{info.project ?? '-'}</dd>
          <dt>Profile / target</dt><dd>{info.profile ?? '-'} / {info.target ?? '-'}</dd>
          {#if info.fusion}
            <dt>Fusion compile</dt><dd>{info.fusion.compile ? info.fusion.compile.models + ' models, ' + info.fusion.compile.errors + ' with errors' : 'waiting for the first compile'}</dd>
            <dt>Language features</dt><dd>{Object.entries(info.fusion.caps || {}).filter(([, v]) => v).map(([k]) => k).join(', ') || '-'}; {info.fusion.clients} mux client{info.fusion.clients === 1 ? '' : 's'}</dd>
            {#if info.fusion.sharesTargetLsp}<dt>Note</dt><dd class="muted">dbt lsp writes to target/.lsp, which other dbt editors on this project (VS Code dbt extension) share.</dd>{/if}
          {/if}
          {#if info.counts}<dt>Resources</dt><dd>{Object.entries(info.counts).map(([k, v]) => v + ' ' + k + (v === 1 ? '' : 's')).join(', ')}</dd>{/if}
        </dl>
      </section>
      <section>
        <h4>Configuration</h4>
        <dl>
          <dt>Python</dt><dd class="mono">{info.python ?? 'not found'}</dd>
          <dt>Command</dt><dd class="mono">{info.argv.join(' ')}</dd>
          <dt>.env</dt><dd>{info.envFile ? info.envFile + ' (' + info.envKeys.length + ' keys, values hidden)' : 'not loaded'}</dd>
          <dt>Google credentials</dt><dd>{info.adc ? info.adc.source + (info.adc.found ? '' : ' (missing)') : '-'}</dd>
          <dt>Packages</dt><dd>{info.needsDeps ? 'missing: run deps' : 'installed'}</dd>
          {#if info.ignored.length}<dt>Ignored</dt><dd class="err">{info.ignored.join(', ')} in .vscode/settings.json (launch settings are never read from the workspace)</dd>{/if}
        </dl>
      </section>
      <section>
        <h4>Engine</h4>
        <dl>
          <dt>Ready in</dt><dd>{info.readyMs != null ? (info.readyMs / 1000).toFixed(1) + ' s' : '-'}{info.loadMs != null ? ' (import ' + info.importMs + ' ms, parse ' + info.loadMs + ' ms)' : ''}</dd>
          <dt>Memory</dt><dd>{info.rssMb != null ? info.rssMb + ' MB' : '-'}</dd>
          <dt>PID</dt><dd>{info.pid ?? '-'}</dd>
        </dl>
      </section>
    </div>
    {#if logs}<pre class="logs">{logs.join('\n')}</pre>{/if}
  {/if}
</div>

<style>
  .dbt { padding: 6px 12px; overflow: auto; height: 100%; box-sizing: border-box; font-size: 12px; }
  .bar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-bottom: 6px; }
  button { font: inherit; padding: 2px 8px; background: var(--bg-2, #2a2d2e); color: inherit; border: 1px solid var(--border, #444); border-radius: 3px; cursor: pointer; }
  button:hover { background: var(--hover, #37373d); }
  .state { text-transform: uppercase; font-weight: 600; padding: 1px 6px; border-radius: 3px; background: #555; }
  .s-ready { background: #2e7d32; } .s-error { background: #b71c1c; } .s-parsing, .s-detecting, .s-deps { background: #8d6e00; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
  h4 { margin: 4px 0; font-size: 11px; text-transform: uppercase; opacity: .7; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 10px; margin: 0; }
  dt { opacity: .7; } dd { margin: 0; word-break: break-all; }
  .mono, .logs { font-family: var(--mono, monospace); }
  .muted { opacity: .7; } .err { color: #f48771; }
  .logs { max-height: 240px; overflow: auto; background: rgba(0,0,0,.25); padding: 6px; white-space: pre-wrap; }
  .form { display: grid; gap: 4px; max-width: 640px; margin-bottom: 8px; }
  .form label { display: grid; grid-template-columns: 130px 1fr; align-items: center; gap: 8px; }
  .form label.ck { display: flex; }
  input:not([type]) { font: inherit; background: var(--bg-1, #1e1e1e); color: inherit; border: 1px solid var(--border, #444); padding: 2px 6px; }
</style>
