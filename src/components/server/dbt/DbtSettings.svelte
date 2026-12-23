<script lang="ts">
  // dbt launch settings inside the app Settings tab. Same store and routes as the dbt panel's Info
  // "Launch settings" form (GET/PUT /api/dbt/settings, one file per workspace outside the repo), so
  // the two forms always show the same values. Each field saves on change, and says whether it
  // applies now or only after a dbt restart: the server reads the preview and live-compile keys on
  // every request, the rest only when it launches dbt.
  import { DBT_API } from '../../../lib/dbt/api';
  import { dbt, startDbt } from '../../../lib/dbt/state.svelte';

  type When = 'now' | 'restart' | 'open';
  type Field = { key: string; label: string; ph: string; when: When; kind?: 'num' | 'bool'; desc?: string };
  // Keep in step with the fields of DbtPanel.svelte's Launch settings form.
  const FIELDS: Field[] = [
    { key: 'launchPrefix', label: 'Launch prefix', ph: 'e.g. gcpx personal --', when: 'restart', desc: 'Command words put before Python or dbt, such as gcpx personal -- or uv run.' },
    { key: 'pythonPath', label: 'Python', ph: 'default: .venv/bin/python', when: 'restart' },
    { key: 'dbtPath', label: 'dbt executable', ph: 'default: next to Python', when: 'restart' },
    { key: 'profilesDir', label: 'Profiles dir', ph: 'default: project, else ~/.dbt', when: 'restart' },
    { key: 'target', label: 'Target', ph: 'from profiles.yml', when: 'restart' },
    { key: 'profile', label: 'Profile', ph: 'from dbt_project.yml', when: 'restart' },
    { key: 'envFile', label: '.env file', ph: 'default: .env', when: 'restart' },
    { key: 'loadEnv', label: 'Load the .env file', ph: '', when: 'restart', kind: 'bool', desc: "Load the .env file into dbt's environment." },
    { key: 'targetPath', label: 'Target path', ph: 'default: target/gh-md-editor', when: 'restart' },
    { key: 'deferStatePath', label: 'Defer state path', ph: 'folder with a prod manifest.json', when: 'now', desc: 'Used when defer is on in the compiled view or preview.' },
    { key: 'liveCompile', label: 'Live compile warehouse access', ph: 'cache (default) or block', when: 'now' },
    { key: 'previewLimit', label: 'Preview row limit', ph: 'default: 500', when: 'now', kind: 'num' },
    { key: 'previewMaxGb', label: 'Preview asks above (GB scanned)', ph: 'default: 10, BigQuery only', when: 'now', kind: 'num' },
    { key: 'autoStart', label: 'Start dbt when this workspace opens', ph: '', when: 'open', kind: 'bool', desc: 'Start dbt when this workspace opens.' },
  ];
  const TAG: Record<When, [string, string]> = {
    now: ['applies now', 'Read on every compile or preview; no restart needed'],
    restart: ['needs dbt restart', 'Read only when dbt starts; restart dbt to use the new value'],
    open: ['next workspace open', 'Checked when the workspace opens'],
  };

  let { query = '', visible = $bindable(true) }: { query?: string; visible?: boolean } = $props();
  let present = $state<boolean | null>(null);
  let settings = $state<Record<string, any>>({});
  let file = $state('');
  let ignored = $state<string[]>([]);
  let err = $state<Record<string, string>>({});
  let loadError = $state('');
  // Keys saved since dbt last started that only a restart applies.
  let pending = $state<string[]>([]);
  let busy = $state(false);

  async function refresh() {
    try {
      const st = await (await fetch(DBT_API + 'status', { cache: 'no-store' })).json();
      present = !!st.present;
      if (st.state) dbt.state = st.state;
      if (!present) return;
      const r = await fetch(DBT_API + 'settings', { cache: 'no-store' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      settings = j.settings || {}; file = j.file || ''; ignored = j.ignored || []; loadError = '';
    } catch (e) { loadError = (e as Error).message; }
  }
  $effect(() => {
    void refresh();
    const again = () => void refresh();
    window.addEventListener('focus', again);
    window.addEventListener('gmd:settings-changed', again);
    return () => { window.removeEventListener('focus', again); window.removeEventListener('gmd:settings-changed', again); };
  });

  async function put(f: Field, value: unknown) {
    busy = true;
    try {
      const r = await fetch(DBT_API + 'settings', { method: 'PUT', body: JSON.stringify({ [f.key]: value }), headers: { 'content-type': 'application/json' } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { err = { ...err, [f.key]: j.error || 'HTTP ' + r.status }; return; }
      const { [f.key]: _gone, ...rest } = err; err = rest;
      settings = j.settings || settings;
      if (f.when === 'restart' && dbt.state !== 'off' && !pending.includes(f.key)) pending = [...pending, f.key];
    } finally { busy = false; }
  }
  function commitText(f: Field, raw: string) {
    const t = raw.trim();
    if (f.kind === 'num') {
      if (t && (!Number.isFinite(Number(t)) || Number(t) <= 0)) { err = { ...err, [f.key]: 'Needs a positive number.' }; return; }
      const v = t ? Number(t) : null;
      if ((settings[f.key] ?? null) === v) return;
      return void put(f, v);
    }
    if (f.key === 'liveCompile' && t && t !== 'cache' && t !== 'block') { err = { ...err, [f.key]: 'Use cache or block.' }; return; }
    if ((settings[f.key] ?? '') === t) return;
    void put(f, t || null);
  }
  // loadEnv is stored only when off, autoStart only when on, as the dbt panel's form does.
  const checked = (f: Field) => (f.key === 'loadEnv' ? settings.loadEnv !== false : !!settings[f.key]);
  const commitBool = (f: Field, on: boolean) => void put(f, f.key === 'loadEnv' ? (on ? null : false) : on || null);

  async function restart() {
    busy = true;
    try { await startDbt(dbt.state !== 'off'); pending = []; await refresh(); } finally { busy = false; }
  }

  const matches = (f: Field) => {
    const q = query.replace('@modified', '').trim().toLowerCase();
    if (query.includes('@modified') && !(f.key in settings)) return false;
    return !q || ('dbt ' + f.label + ' ' + f.key + ' ' + (f.desc || '') + ' ' + TAG[f.when][0]).toLowerCase().includes(q);
  };
  let shown = $derived(FIELDS.filter(matches));
  $effect(() => { visible = !!present && shown.length > 0; });
  const running = $derived(['ready', 'error', 'detecting', 'deps', 'parsing', 'reparsing'].includes(dbt.state));
</script>

{#if present && shown.length}
  <!-- The dbt panel's form writes the same file without telling this view: re-read on pointer entry too. -->
  <div class="dbt-wrap" role="group" aria-label="dbt launch settings" onpointerenter={() => void refresh()}>
  <h2 class="cat-h" data-cat="dbt">dbt</h2>
  <div class="dbt-note">
    Launch settings for this workspace, shared with the dbt panel's <b>Launch settings</b> form. Stored outside the workspace{file ? ' in ' : ''}<code>{file}</code>; the User and Workspace tabs above do not apply to them, and a repo cannot change how dbt is launched.
  </div>
  <div class="dbt-bar">
    <span class="state">dbt: {dbt.state}</span>
    {#if running}
      <button type="button" class="act" disabled={busy} onclick={restart}>Restart dbt</button>
    {:else}
      <button type="button" class="act" disabled={busy} onclick={restart}>Start dbt</button>
    {/if}
    {#if pending.length}<span class="warn">Restart dbt to apply: {pending.map((k) => FIELDS.find((f) => f.key === k)?.label).join(', ')}</span>{/if}
  </div>
  {#if loadError}<div class="err">Cannot read dbt settings: {loadError}</div>{/if}
  {#if ignored.length}<div class="err">{ignored.join(', ')} in .vscode/settings.json ignored: launch settings are never read from the workspace.</div>{/if}
  {#each shown as f (f.key)}
    <section class="item dbt-item" class:modified={f.key in settings} data-dbt-key={f.key}>
      <div class="title">
        <span class="cat">dbt: </span><b>{f.label}</b>
        <span class="tag when-{f.when}" title={TAG[f.when][1]}>{TAG[f.when][0]}</span>
        {#if f.key in settings}<button type="button" class="link" disabled={busy} onclick={() => void put(f, null)} title="Back to the default">Reset</button>{/if}
      </div>
      <div class="key">dbt.{f.key}</div>
      {#if f.kind === 'bool'}
        <label class="check"><input type="checkbox" checked={checked(f)} disabled={busy} onchange={(e) => commitBool(f, (e.currentTarget as HTMLInputElement).checked)} /><span class="desc">{f.desc}</span></label>
      {:else}
        {#if f.desc}<div class="desc">{f.desc}</div>{/if}
        <div class="ctl">
          <input class={f.kind === 'num' ? 'num' : 'str'} class:bad={!!err[f.key]} type="text" inputmode={f.kind === 'num' ? 'decimal' : undefined} spellcheck="false"
            placeholder={f.ph} value={settings[f.key] == null ? '' : String(settings[f.key])} disabled={busy}
            onchange={(e) => commitText(f, (e.currentTarget as HTMLInputElement).value)}
            onkeydown={(e) => { if (e.key === 'Enter') commitText(f, (e.currentTarget as HTMLInputElement).value); }} />
        </div>
      {/if}
      {#if err[f.key]}<div class="err">{err[f.key]}</div>{/if}
    </section>
  {/each}
  </div>
{/if}

<style>
  .cat-h { font-size: 18px; font-weight: 600; color: #e7e7e7; margin: 18px 0 4px 14px; }
  .dbt-note { color: #9d9d9d; margin: 0 14px 6px; max-width: 880px; line-height: 1.4; font-size: 12px; }
  .dbt-note code { font-family: var(--mono, monospace); font-size: 11px; }
  .dbt-bar { display: flex; gap: 10px; align-items: center; margin: 0 14px 6px; }
  .state { color: #bbb; font-size: 12px; text-transform: uppercase; }
  .act { background: #0e639c; color: #fff; border: 0; border-radius: 3px; padding: 3px 10px; font-size: 12px; cursor: pointer; }
  .act:hover:not(:disabled) { background: #1177bb; }
  .act:disabled { opacity: 0.5; }
  .warn { color: #cca700; font-size: 12px; }
  .item { position: relative; padding: 10px 14px 12px; border-left: 2px solid transparent; max-width: 900px; }
  .item:hover { background: rgba(255, 255, 255, 0.03); }
  .item.modified { border-left-color: #0c7d9d; }
  .title { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; color: #e7e7e7; }
  .title .cat { color: #bbb; margin-right: -6px; }
  .key { color: #777; font-family: var(--mono, monospace); font-size: 11px; margin-top: 2px; }
  .desc { color: #9d9d9d; margin: 4px 0 8px; line-height: 1.4; }
  .tag { padding: 0 5px; border: 1px solid #3c3c3c; border-radius: 3px; color: #999; font-size: 10px; }
  .tag.when-now { color: #89d185; border-color: #3a5a38; }
  .tag.when-restart { color: #cca700; border-color: #5a4d1a; }
  .check { display: flex; gap: 8px; align-items: flex-start; cursor: pointer; }
  .check input { margin-top: 5px; }
  .ctl { display: flex; gap: 10px; align-items: center; }
  input { background: #2a2a2a; color: #ddd; border: 1px solid #3c3c3c; border-radius: 3px; padding: 3px 6px; font: inherit; font-size: 13px; }
  input:focus { outline: 1px solid #007fd4; border-color: #007fd4; }
  input.bad { border-color: #be1100; }
  .str { width: 360px; max-width: 100%; }
  .num { width: 90px; }
  .link { background: transparent; border: 0; color: #4daafc; padding: 0 4px; font-size: 12px; cursor: pointer; }
  .err { color: #f48771; font-size: 12px; margin: 6px 14px 0; white-space: pre-wrap; }
</style>
