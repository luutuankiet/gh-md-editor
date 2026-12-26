<script lang="ts">
  import { read } from '../../lib/live';
  import { dbt } from '../../lib/dbt/state.svelte';
  import { currentWorkspace, LSP_KINDS, lspLabel, lspListAllUrl, missingInstall, restartLanguageServer, sameWorkspace, setLspKinds, startLanguageServer, stopLanguageServer, type LspKind } from '../../lib/lsp-control.svelte';
  import { progress } from '../../lib/toasts.svelte';

  let { visible, folder }: { visible: boolean; folder: string } = $props();

  type Entry = {
    id: string;
    kind: string;
    language: string;
    folder: string;
    workspace: string;
    pid: number | null;
    rssMB: number | null;
    state: 'starting' | 'running' | 'exited' | 'stopped';
    status?: string;
    resolvedVia: string;
    command: string;
    exitCode?: number | null;
    script?: { name: string; state: string; error: string | null };
    custom?: { args: string[]; env: string[]; settings: boolean; active: boolean; changed: boolean } | null;
  };

  // Every workspace's servers. Each workspace still runs its own processes;
  // this panel only lists and controls them all from one place.
  let servers = $state<Entry[]>([]);
  // Servers stopped from this panel. The server forgets a stopped process, so
  // they are kept here (until the page reloads) to be started again.
  let stopped = $state<Entry[]>([]);
  // Start options in the user's settings that could not be used.
  let customProblems = $state<string[]>([]);
  let error = $state('');
  let busy = $state('');
  let kind = $state<LspKind>('tsgo');
  let install = $derived(missingInstall(LSP_KINDS.find((k) => k.kind === kind)));

  const here = (e: Entry) => sameWorkspace(e.workspace, currentWorkspace());
  const keyOf = (e: Entry) => `${e.kind}\0${e.folder}\0${e.workspace}`;
  const wsName = (w: string) => (sameWorkspace(w, '') ? '(served root)' : w);

  // This workspace first, then the others by name; within one, by folder.
  type Group = { workspace: string; here: boolean; rows: Entry[] };
  let groups = $derived.by(() => {
    const live = new Set(servers.map(keyOf));
    const all = [...servers, ...stopped.filter((e) => !live.has(keyOf(e)))];
    const by = new Map<string, Group>();
    for (const e of all) {
      const g = [...by.values()].find((x) => sameWorkspace(x.workspace, e.workspace));
      if (g) g.rows.push(e);
      else by.set(e.workspace, { workspace: e.workspace, here: here(e), rows: [e] });
    }
    const out = [...by.values()];
    for (const g of out) g.rows.sort((a, b) => a.folder.localeCompare(b.folder) || a.kind.localeCompare(b.kind));
    return out.sort((a, b) => Number(b.here) - Number(a.here) || a.workspace.localeCompare(b.workspace));
  });

  const customTitle = (c: NonNullable<Entry['custom']>) => [
    c.args.length ? `Extra arguments: ${c.args.join(' ')}` : '',
    c.env.length ? `Extra environment: ${c.env.join(', ')}` : '',
    c.settings ? 'Extra settings' : '',
    c.changed ? 'The start options in your settings changed. Restart to use them.' : '',
  ].filter(Boolean).join('\n');

  async function refresh() {
    try {
      const r = await read(lspListAllUrl(), { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      servers = d.servers ?? [];
      customProblems = d.customProblems ?? [];
      setLspKinds(d.kinds);
    } catch { /* keep the last list */ }
  }

  // Fetch once, and again whenever anything (palette, this panel) starts or
  // stops a server.
  $effect(() => {
    void refresh();
    const on = () => void refresh();
    window.addEventListener('gmd:lsp-changed', on);
    return () => window.removeEventListener('gmd:lsp-changed', on);
  });

  // Memory and state only move while a server runs, so poll only while shown.
  $effect(() => {
    if (!visible) return;
    void refresh();
    const t = setInterval(() => void refresh(), 3000);
    return () => clearInterval(t);
  });

  async function run(id: string, fn: () => Promise<string | null>) {
    busy = id;
    error = '';
    try {
      const e = await fn();
      if (e) error = e;
      return !e;
    } finally {
      busy = '';
    }
  }

  // A start that outlives 300 ms shows a toast whose Cancel stops it.
  const start = () => run('start', () => progress(`Starting ${lspLabel(kind)}`, (signal) => startLanguageServer(kind, folder, undefined, signal), { key: `lsp-start:${kind}` }));

  // Stopping here also forgets it for its workspace, so it stays off until
  // started again (from this list, or by hand).
  async function stop(e: Entry) {
    const wasLive = e.state !== 'exited';
    if (await run(e.id, () => stopLanguageServer(e.id, true)) && wasLive) {
      stopped = [...stopped.filter((x) => keyOf(x) !== keyOf(e)), { ...e, id: `stopped:${keyOf(e)}`, state: 'stopped', status: 'stopped', pid: null, rssMB: null }];
    }
  }

  // Starting again remembers it for its own workspace, as a start there would.
  async function startAgain(e: Entry) {
    if (await run(e.id, () => startLanguageServer(e.kind as LspKind, e.folder, e.workspace))) {
      stopped = stopped.filter((x) => keyOf(x) !== keyOf(e));
    }
  }

  const restart = (e: Entry) => run(e.id, () => restartLanguageServer(e.id));
  const dismiss = (e: Entry) => { stopped = stopped.filter((x) => keyOf(x) !== keyOf(e)); };
</script>

<div class="lsp">
  <div class="bar">
    <select bind:value={kind} title="Language server">
      {#each LSP_KINDS as k (k.kind)}<option value={k.kind}>{k.label}</option>{/each}
    </select>
    <span class="in">in <code>{folder || '(served root)'}</code></span>
    <button type="button" disabled={busy === 'start'} onclick={() => void start()}>{busy === 'start' ? 'Starting…' : 'Start'}</button>
    <button type="button" class="ghost" onclick={() => void refresh()}>Refresh</button>
    {#if error}<span class="err">{error}</span>{/if}
  </div>
  {#if install}
    <div class="hint">{lspLabel(kind)} is not on PATH and is never downloaded. Install it with <code>{install}</code>, then Refresh.</div>
  {/if}
  {#each customProblems as p (p)}<div class="hint problem">Settings: {p}</div>{/each}
  {#if dbt.present}
    <div class="ws dbt-row" title="dbt engine for this workspace (managed in the dbt panel)">
      <span class="ws-name">dbt{dbt.version ? ' ' + dbt.version : ''} (core engine)</span>
      <span class="ws-tag">{dbt.state}{dbt.target ? ' · target ' + dbt.target : ''}</span>
      <button type="button" class="dbt-open" onclick={() => { dbt.openPanel++; }}>Open dbt panel</button>
    </div>
  {/if}
  {#if !groups.length}
    <div class="empty">No language servers running in any workspace. Start one here or with the palette command "Start Language Server…". Nothing starts on its own.</div>
  {:else}
    <div class="list">
      <div class="row head">
        <span class="c-folder">Folder</span>
        <span class="c-lang">Language</span>
        <span class="c-kind">Server</span>
        <span class="c-via">Found via</span>
        <span class="c-mem">Memory</span>
        <span class="c-state">State</span>
        <span class="spacer"></span>
      </div>
      {#each groups as g (g.workspace)}
        <div class="ws" class:here={g.here} title="Workspace {wsName(g.workspace)}">
          <span class="ws-name">{wsName(g.workspace)}</span>
          {#if g.here}<span class="ws-tag">this workspace</span>{/if}
        </div>
        {#each g.rows as s (s.id)}
          <div class="row" class:here={g.here} title={s.script?.error ?? s.command}>
            <span class="c-folder">{s.folder || '(root)'}</span>
            <span class="c-lang">{s.language}</span>
            <span class="c-kind">{lspLabel(s.kind)}</span>
            <span class="c-via">{s.resolvedVia}</span>
            <span class="c-mem">{s.rssMB != null ? `${s.rssMB} MB` : '-'}</span>
            <span class="c-state st-{s.state}">{s.status ?? s.state}{s.state === 'exited' && s.exitCode != null ? ` (${s.exitCode})` : ''}{s.script?.error ? ', packages not installed' : ''}</span>
            {#if s.custom && s.state !== 'stopped'}<span class="ws-tag" title={customTitle(s.custom)}>{s.custom.changed ? 'restart to apply options' : 'custom options'}</span>{/if}
            <span class="spacer"></span>
            {#if s.state === 'stopped'}
              <button type="button" disabled={busy === s.id} title="Start it again for workspace {wsName(s.workspace)}" onclick={() => void startAgain(s)}>Start</button>
              <button type="button" title="Drop it from this list" onclick={() => dismiss(s)}>Dismiss</button>
            {:else}
              <button type="button" disabled={busy === s.id} title="Stop it and start a new process with the same settings" onclick={() => void restart(s)}>{s.state === 'exited' ? 'Start' : 'Restart'}</button>
              <button type="button" disabled={busy === s.id} title="Stop it and do not start it again for its workspace" onclick={() => void stop(s)}>{s.state === 'exited' ? 'Remove' : 'Stop'}</button>
            {/if}
          </div>
        {/each}
      {/each}
    </div>
    <div class="hint">Every workspace runs its own servers; this list shows them all, this workspace's first. One server per language and folder in a workspace, shared by its editor tabs. A server keeps running when its tabs close; stop it here.</div>
  {/if}
</div>

<style>
  .lsp {
    height: 100%;
    display: flex;
    flex-direction: column;
    background: #1e1e1e;
    color: #c5c8c6;
    font-size: 12px;
  }
  .bar {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-bottom: 1px solid #404040;
  }
  .bar select {
    background: #1e1e1e;
    border: 1px solid #404040;
    border-radius: 4px;
    color: #c5c8c6;
    font-size: 12px;
    padding: 1px 4px;
  }
  .in { color: #949494; }
  .in code { color: #c5c8c6; font-family: ui-monospace, 'SF Mono', Menlo, monospace; }
  .bar button {
    border: 1px solid #404040;
    background: #353535;
    color: #c5c8c6;
    border-radius: 4px;
    font-size: 11px;
    padding: 2px 8px;
    cursor: pointer;
  }
  .bar button:hover, .dbt-open:hover { background: #404040; }
  .dbt-row { display: flex; align-items: center; gap: 8px; }
  .dbt-open { margin-left: auto; background: #333; color: #ddd; border: 1px solid #444; border-radius: 3px; padding: 2px 8px; font-size: 11px; cursor: pointer; }
  .bar button.ghost { background: transparent; }
  .err { color: #f28b82; }
  .hint { padding: 4px 8px; color: #e5c07b; font-size: 12px; }
  .hint code { user-select: all; }
  .list {
    flex: 1 1 0;
    min-height: 0;
    overflow: auto;
    padding: 4px 0;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 3px 10px;
  }
  .row:hover:not(.head) { background: rgba(255, 255, 255, 0.05); }
  .row.head { color: #8a8a8a; font-size: 11px; }
  .c-folder {
    flex: 0 1 220px;
    min-width: 80px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    color: #79c0ff;
  }
  .row.head .c-folder { font-family: inherit; color: inherit; }
  .c-lang { flex: 0 0 80px; }
  .c-kind { flex: 0 0 90px; }
  .c-via { flex: 0 0 90px; color: #949494; }
  .c-mem { flex: 0 0 70px; text-align: right; }
  .c-state { flex: 0 0 80px; }
  .st-running { color: #81c995; }
  .st-stopped { color: #8a8a8a; }
  .ws {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px 2px;
    color: #8a8a8a;
    font-size: 11px;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
  }
  .ws.here { color: #c5c8c6; }
  .ws-tag {
    font-family: inherit;
    font-size: 10px;
    padding: 0 5px;
    border-radius: 3px;
    background: rgba(229, 133, 32, 0.15);
    color: #e58520;
  }
  .row.here { box-shadow: inset 2px 0 0 #e58520; }
  .row:not(.here):not(.head) { opacity: 0.8; }
  .st-starting { color: #e5c07b; }
  .st-exited { color: #f28b82; }
  .hint.problem { color: #e5c07b; }
  .row .ws-tag { white-space: nowrap; }
  .spacer { flex: 1 1 0; }
  .row button {
    border: 1px solid #404040;
    background: transparent;
    color: #949494;
    border-radius: 4px;
    font-size: 11px;
    padding: 1px 8px;
    cursor: pointer;
  }
  .row button:hover { color: #c5c8c6; background: #353535; }
  .empty {
    padding: 20px;
    text-align: center;
    color: #949494;
  }
  .hint {
    flex: 0 0 auto;
    padding: 4px 10px 6px;
    color: #8a8a8a;
    font-size: 11px;
  }
</style>
