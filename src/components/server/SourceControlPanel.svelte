<script lang="ts">
  import { read } from '../../lib/live';
  import { setting } from '../../lib/settings-schema.svelte';
  // workbench.tree.indent, pixels per level.
  let treeIndent = $derived(setting<number>('workbench.tree.indent'));
  import { untrack } from 'svelte';
  import { fileIconUrl, folderIconUrl } from '../../lib/file-icons';

  let { visible = true, repo = '', onOpenDiff, onOpenMerge, onOpenFile, onOpenGraph }: {
    visible?: boolean;
    // The anchored repository, chosen once in the status bar and handed down.
    // This panel used to scan for repositories itself and pick its own
    // default, which is how its commit button could act on a repository the
    // status bar beside it was not naming.
    repo?: string;
    onOpenDiff: (repo: string, file: { path: string; staged: boolean; untracked?: boolean }) => void;
    onOpenMerge: (repo: string, path: string) => void;
    // The working-tree file itself rather than the change to it: clicking a row
    // answers "what did I do here", this answers "take me to it".
    onOpenFile: (repo: string, path: string) => void;
    // History for the repository this panel is currently showing.
    onOpenGraph: (repo: string) => void;
  } = $props();

  interface FileRow { path: string; status: string; untracked?: boolean; orig?: string | null }
  // `conflicts` is optional so a page left open against an older server still
  // renders the two groups it does know about.
  // `merging` and `mergeMessage` are optional for the same reason as
  // `conflicts`: a page left open against an older server still renders.
  // `operation` names whatever stopped half way (merge, rebase, cherry-pick,
  // revert, am), with `operationStep` as "2/5" for a rebase. Optional for the
  // same reason again; without it only a merge is ever shown.
  interface GitStatus { repo: string; branch: string; upstream: string; ahead: number; behind: number; empty: boolean; staged: FileRow[]; changes: FileRow[]; conflicts?: FileRow[]; merging?: boolean; mergeMessage?: string; operation?: string; operationStep?: string }

  let status = $state<GitStatus | null>(null);
  let error = $state('');
  let message = $state('');
  let amend = $state(false);
  let busy = $state(false);
  // Which merge message has already been offered. Plain let: the effect below
  // must not re-run when it is written.
  let prefilledFor = '';
  const folder = new URLSearchParams(location.search).get('folder') ?? '';

  // Once per merge, git's own default message is dropped into the commit box
  // so it is ready the moment the last conflict is resolved. Reading `message`
  // untracked keeps typing from re-running this, and the guard keeps a refresh
  // from overwriting something already typed.
  $effect(() => {
    const s = status;
    if (!s?.merging || !s.mergeMessage) return;
    const key = `${s.repo} :: ${s.mergeMessage}`;
    untrack(() => {
      if (prefilledFor === key) return;
      prefilledFor = key;
      if (!message.trim()) message = s.mergeMessage ?? '';
    });
  });

  // Replies can arrive out of order (a slow repository, then a switch to a
  // quick one), so only the newest request may change what is shown.
  let refreshTurn = 0;
  async function refresh() {
    const turn = ++refreshTurn;
    // One scan, one choice, one owner — the status bar's. With nothing
    // anchored this panel says so and does nothing else; it must not go
    // looking for a repository of its own to fill the silence, which is
    // exactly how it used to end up on a different one.
    if (!repo) {
      status = null;
      error = '';
      return;
    }
    try {
      const r = await read(`/api/git/status?repo=${encodeURIComponent(repo)}`);
      const d = await r.json();
      if (turn !== refreshTurn) return;
      if (!r.ok) { error = d.error ?? `HTTP ${r.status}`; status = null; return; }
      error = '';
      status = d;
    } catch (e) {
      if (turn !== refreshTurn) return;
      error = e instanceof Error ? e.message : String(e);
    }
  }

  async function action(body: Record<string, unknown>): Promise<boolean> {
    // An empty repo id does not fail server-side — it resolves to the served
    // root, so a request sent without one quietly succeeds against a
    // repository nobody chose. Refuse before the fetch, not after.
    if (!repo) {
      error = 'No repository is anchored — pick one from the repository button in the status bar.';
      return false;
    }
    busy = true;
    let ok = false;
    try {
      const r = await fetch('/api/git/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo, ...body }),
      });
      const d = await r.json();
      if (!r.ok) error = d.error ?? `HTTP ${r.status}`;
      else { error = ''; ok = true; }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    busy = false;
    await refresh();
    // The status bar and anything else watching git state update off this
    // event rather than polling for changes they cannot see.
    if (ok) window.dispatchEvent(new CustomEvent('gmd:git-changed'));
    return ok;
  }

  // The reverse direction: a branch switched from the status bar rewrites
  // every row in this panel.
  $effect(() => {
    const on = () => void refresh();
    window.addEventListener('gmd:git-changed', on);
    return () => window.removeEventListener('gmd:git-changed', on);
  });

  async function commit() {
    if (busy || (!message.trim() && !amend)) return;
    if (await action({ op: 'commit', message, amend })) {
      message = '';
      amend = false;
      amendStash = null;
    }
  }

  // Ticking amend with an empty box offers the commit being amended, as VS
  // Code does, so the edit starts from the old message instead of from
  // nothing. Whatever was in the box is kept aside and put back on untick,
  // unless it has been edited since, in which case the edit wins.
  let amendStash: { before: string; filled: string } | null = null;
  async function toggleAmend(on: boolean) {
    amend = on;
    if (!on) {
      if (amendStash && message === amendStash.filled) message = amendStash.before;
      amendStash = null;
      return;
    }
    if (message.trim() || !repo) return;
    try {
      // The log names HEAD; the commit endpoint holds its full message, body
      // included, which the log's subject line alone would cut off.
      const q = `repo=${encodeURIComponent(repo)}`;
      const lr = await fetch(`/api/git/log?${q}&limit=1`);
      const head = lr.ok ? (await lr.json()).head : '';
      if (!head) return;
      const cr = await fetch(`/api/git/commit?${q}&sha=${head}`);
      const c = cr.ok ? await cr.json() : null;
      const last = c ? [c.subject, c.body].filter(Boolean).join('\n\n') : '';
      // The box may have been typed into, or amend unticked, while this was
      // in flight; either way the answer is no longer wanted.
      if (!last || !amend || message.trim()) return;
      amendStash = { before: message, filled: last };
      message = last;
    } catch {
      // No message to offer; the empty box still amends with --no-edit.
    }
  }

  // Pull, push, fetch and sync. They can take seconds, so the panel says which
  // one is running rather than just greying out.
  let netOp = $state('');
  let menuOpen = $state(false);
  const NET_LABEL: Record<string, string> = { pull: 'Pulling', push: 'Pushing', fetch: 'Fetching', sync: 'Syncing' };
  async function remoteOp(op: 'pull' | 'push' | 'fetch' | 'sync') {
    menuOpen = false;
    if (busy) return;
    netOp = op;
    await action({ op });
    netOp = '';
  }

  // Continue and Abort for whatever stopped half way. A merge continues
  // through the commit box, because its message is the one in the box; the
  // others continue with the message git already prepared for that step.
  const OP_LABEL: Record<string, string> = { merge: 'Merging', rebase: 'Rebasing', 'cherry-pick': 'Cherry-picking', revert: 'Reverting', am: 'Applying patches' };
  function continueOp() {
    const op = status?.operation || (status?.merging ? 'merge' : '');
    if (op === 'merge') void commit();
    else if (op) void action({ op: 'continue', operation: op });
  }
  function abortOp() {
    const op = status?.operation || (status?.merging ? 'merge' : '');
    if (!op) return;
    const what = op === 'am' ? 'patch series' : op;
    if (window.confirm(`Abort the ${what} in progress? Changes made while resolving it are thrown away.`)) {
      void action({ op: 'abort', operation: op });
    }
  }

  function discard(f: FileRow) {
    const q = f.untracked ? `Delete untracked file ${f.path}?` : `Discard changes in ${f.path}? This cannot be undone.`;
    if (window.confirm(q)) void action({ op: 'discard', paths: [f.path] });
  }

  function stageAll() {
    const paths = (status?.changes ?? []).map((f) => f.path);
    if (paths.length) void action({ op: 'stage', paths });
  }

  function unstageAll() {
    const paths = (status?.staged ?? []).map((f) => f.path);
    if (paths.length) void action({ op: 'unstage', paths });
  }

  // Refresh channels: panel shown / repo switched (tracked below), a save
  // anywhere in the app (gmd:git-refresh), window refocus (user ran git in a
  // terminal). Listeners registered once — they read `visible` at fire time.
  $effect(() => {
    void repo; // track: switching repos refetches
    if (!visible) return;
    void refresh();
  });
  $effect(() => {
    const onRefresh = () => { if (visible) void refresh(); };
    window.addEventListener('gmd:git-refresh', onRefresh);
    window.addEventListener('focus', onRefresh);
    return () => {
      window.removeEventListener('gmd:git-refresh', onRefresh);
      window.removeEventListener('focus', onRefresh);
    };
  });

  const COLORS: Record<string, string> = { M: '#e2c08d', A: '#81c995', D: '#f28b82', R: '#79c0ff', C: '#79c0ff', U: '#81c995' };
  const color = (s: string) => COLORS[s] ?? '#c5c8c6';

  // --- tree view (default, explorer-style) ---------------------------------
  // Flat porcelain paths grouped into a dir tree; single-child dir chains
  // compacted VS Code-style ("src/components/server"). Rebuilt on every
  // status refresh via $derived — collapse state lives in a separate Set
  // (keyed side:path, default expanded) so it survives refreshes.
  interface DirNode { name: string; path: string; dirs: DirNode[]; files: FileRow[]; total: number }

  function buildTree(rows: FileRow[]): DirNode {
    const root: DirNode = { name: '', path: '', dirs: [], files: [], total: 0 };
    for (const f of rows) {
      const parts = f.path.split('/');
      let cur = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        let next = cur.dirs.find((d) => d.name === seg);
        if (!next) {
          next = { name: seg, path: cur.path ? `${cur.path}/${seg}` : seg, dirs: [], files: [], total: 0 };
          cur.dirs.push(next);
        }
        cur = next;
      }
      cur.files.push(f);
    }
    const finish = (n: DirNode): void => {
      n.dirs.sort((a, b) => a.name.localeCompare(b.name));
      n.files.sort((a, b) => a.path.localeCompare(b.path));
      for (let i = 0; i < n.dirs.length; i++) {
        let d = n.dirs[i];
        while (d.dirs.length === 1 && d.files.length === 0) {
          const child = d.dirs[0];
          d = { ...child, name: `${d.name}/${child.name}` };
          n.dirs[i] = d;
        }
        finish(d);
      }
      n.total = n.files.length + n.dirs.reduce((s, d) => s + d.total, 0);
    };
    finish(root);
    return root;
  }

  const stagedTree = $derived(buildTree(status?.staged ?? []));
  const changesTree = $derived(buildTree(status?.changes ?? []));

  function descPaths(n: DirNode): string[] {
    return [...n.files.map((f) => f.path), ...n.dirs.flatMap(descPaths)];
  }

  let collapsed = $state<Set<string>>(new Set());
  function toggleDir(key: string) {
    const s = new Set(collapsed);
    if (s.has(key)) s.delete(key); else s.add(key);
    collapsed = s;
  }

  function discardDir(d: DirNode) {
    const paths = descPaths(d);
    if (window.confirm(`Discard changes in ${paths.length} file(s) under ${d.name}? Untracked files are deleted. This cannot be undone.`)) {
      void action({ op: 'discard', paths });
    }
  }

  const leafName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
</script>

{#snippet gitTree(node: DirNode, depth: number, isStaged: boolean)}
  {#each node.dirs as d (d.path)}
    {@const key = (isStaged ? 'S:' : 'W:') + d.path}
    <div
      class="filerow dirrow"
      role="button"
      tabindex="0"
      title={d.path}
      style="padding-left: {6 + depth * treeIndent}px"
      onclick={() => toggleDir(key)}
      data-depth={depth}
      onkeydown={(e) => { if (e.key === 'Enter') toggleDir(key); }}
    >
      {#each Array(depth) as _, i}
        <span class="guide" style="left: {12 + i * 14}px"></span>
      {/each}
      <span class="chevron">{collapsed.has(key) ? '▸' : '▾'}</span>
      <img class="ficon" alt="" aria-hidden="true" src={folderIconUrl(leafName(d.name), !collapsed.has(key))} />
      <span class="fname dirname">{d.name}</span>
      <span class="actions">
        {#if isStaged}
          <button type="button" class="icon-btn" title="Unstage folder" onclick={(e) => { e.stopPropagation(); void action({ op: 'unstage', paths: descPaths(d) }); }}><i class="codicon codicon-remove" aria-hidden="true"></i></button>
        {:else}
          <button type="button" class="icon-btn" title="Discard folder" onclick={(e) => { e.stopPropagation(); discardDir(d); }}><i class="codicon codicon-discard" aria-hidden="true"></i></button>
          <button type="button" class="icon-btn" title="Stage folder" onclick={(e) => { e.stopPropagation(); void action({ op: 'stage', paths: descPaths(d) }); }}>+</button>
        {/if}
      </span>
      <span class="dcount">{d.total}</span>
    </div>
    {#if !collapsed.has(key)}
      {@render gitTree(d, depth + 1, isStaged)}
    {/if}
  {/each}
  {#each node.files as f (f.path + (isStaged ? ':S' : ':W'))}
    <div
      class="filerow"
      role="button"
      tabindex="0"
      title={isStaged && f.orig ? `${f.orig} → ${f.path}` : f.path}
      style="padding-left: {6 + depth * treeIndent}px"
      onclick={() => onOpenDiff(repo, { path: f.path, staged: isStaged, untracked: f.untracked })}
      onkeydown={(e) => { if (e.key === 'Enter') onOpenDiff(repo, { path: f.path, staged: isStaged, untracked: f.untracked }); }}
    >
      {#each Array(depth) as _, i}
        <span class="guide" style="left: {12 + i * 14}px"></span>
      {/each}
      <span class="chevron"></span>
      <img class="ficon" alt="" aria-hidden="true" src={fileIconUrl(leafName(f.path))} />
      <span class="fname">{leafName(f.path)}</span>
      <span class="actions">
        <button
          type="button"
          class="icon-btn"
          title="Open file"
          onclick={(e) => { e.stopPropagation(); onOpenFile(repo, f.path); }}
        ><i class="codicon codicon-link-external" aria-hidden="true"></i></button>
        {#if isStaged}
          <button type="button" class="icon-btn" title="Unstage" onclick={(e) => { e.stopPropagation(); void action({ op: 'unstage', paths: [f.path] }); }}><i class="codicon codicon-remove" aria-hidden="true"></i></button>
        {:else}
          <button type="button" class="icon-btn" title={f.untracked ? 'Delete file' : 'Discard changes'} onclick={(e) => { e.stopPropagation(); discard(f); }}><i class="codicon codicon-discard" aria-hidden="true"></i></button>
          <button type="button" class="icon-btn" title="Stage" onclick={(e) => { e.stopPropagation(); void action({ op: 'stage', paths: [f.path] }); }}>+</button>
        {/if}
      </span>
      <span class="badge" style="color: {color(f.untracked ? 'U' : f.status)}">{f.untracked ? 'U' : f.status}</span>
    </div>
  {/each}
{/snippet}

<div class="scm">
  <div class="scm-top">
    <!-- A display, not a control. Two pickers for one workspace is how this
         panel and the status bar came to disagree about which repository was
         open; there is one picker now, and it is in the status bar. -->
    <span
      style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#949494"
      title={repo ? 'Anchored repository — change it in the status bar' : 'No repository is anchored for this workspace'}
    >{repo || 'no repository'}</span>
    <button type="button" class="icon-btn" title="Git Graph" disabled={!repo} onclick={() => onOpenGraph(repo)}><i class="codicon codicon-git-commit" aria-hidden="true"></i></button>
    <button type="button" class="icon-btn" title="Refresh" onclick={() => window.dispatchEvent(new CustomEvent('gmd:git-changed'))}><i class="codicon codicon-refresh" aria-hidden="true"></i></button>
    <div class="more">
      <button type="button" class="icon-btn" title="More actions: pull, push, fetch" disabled={!repo} onclick={() => (menuOpen = !menuOpen)}><i class="codicon codicon-ellipsis" aria-hidden="true"></i></button>
      {#if menuOpen}
        <!-- A click anywhere outside closes it; the backdrop is that click. -->
        <div class="more-backdrop" role="presentation" onclick={() => (menuOpen = false)}></div>
        <div class="more-menu" role="menu">
          <button type="button" role="menuitem" disabled={busy} onclick={() => void remoteOp('pull')}>Pull</button>
          <button type="button" role="menuitem" disabled={busy} onclick={() => void remoteOp('push')}>{status?.upstream ? 'Push' : 'Publish branch'}</button>
          <button type="button" role="menuitem" disabled={busy} onclick={() => void remoteOp('fetch')}>Fetch</button>
          <button type="button" role="menuitem" disabled={busy} onclick={() => void remoteOp('sync')}>Sync (pull, then push)</button>
        </div>
      {/if}
    </div>
  </div>
  {#if status}
    <div class="branchline" title={status.upstream ? `upstream ${status.upstream}` : 'no upstream'}>
      <span class="branch"><i class="codicon codicon-git-branch ci-inline" aria-hidden="true"></i> {status.branch || '(detached)'}</span>
      <!-- The counts are the sync button, as in VS Code: they are the reason
           to press it. With no upstream the same spot publishes the branch. -->
      <button
        type="button"
        class="sync-btn"
        disabled={busy || !status.branch || status.branch === 'HEAD (no branch)'}
        title={status.upstream
          ? `Sync with ${status.upstream}: pull, then push`
          : 'Publish this branch to its remote'}
        onclick={() => void remoteOp('sync')}
      >
        {#if netOp}{NET_LABEL[netOp]}…{:else if !status.upstream}<i class="codicon codicon-cloud-upload ci-inline" aria-hidden="true"></i> publish{:else}<i class="codicon codicon-sync ci-inline" aria-hidden="true"></i>{#if status.behind}<i class="codicon codicon-arrow-down ci-inline" aria-hidden="true"></i>{status.behind}{/if}{#if status.ahead}<i class="codicon codicon-arrow-up ci-inline" aria-hidden="true"></i>{status.ahead}{/if}{/if}
      </button>
    </div>
  {/if}
  {#if status?.operation || status?.merging}
    {@const op = status.operation || 'merge'}
    {@const left = status.conflicts?.length ?? 0}
    <div class="mergeline">
      <span class="mergetag">{OP_LABEL[op] ?? op}{status.operationStep ? ` ${status.operationStep}` : ''}</span>
      <span class="mergehint">
        {left ? `${left} conflict${left > 1 ? 's' : ''} left` : 'all conflicts resolved'}
      </span>
      <button
        type="button"
        class="continue-btn"
        disabled={busy || !!left || (op === 'merge' && !message.trim())}
        title={left
          ? 'Resolve every conflict first, from the list below'
          : op === 'merge'
            ? 'Commit the merge with the message below'
            : `Continue the ${op} with the message git prepared for this step`}
        onclick={continueOp}
      >Continue</button>
      <button
        type="button"
        class="continue-btn"
        disabled={busy}
        title="Abort the {op} and return to where it started"
        onclick={abortOp}
      >Abort</button>
    </div>
  {/if}
  <!-- Never over a repository nobody chose. With no anchor the commit button
       used to enable itself the moment `amend` was ticked, and the empty repo
       id it posted resolved server-side to the served root. -->
  {#if repo}
  <div class="commitbox">
    <textarea
      rows="3"
      placeholder={amend ? 'Amend message' : 'Commit message (Ctrl+Enter to commit)'}
      bind:value={message}
      onkeydown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void commit(); } }}
    ></textarea>
    <div class="commit-row">
      <label class="amend"><input type="checkbox" checked={amend} onchange={(e) => void toggleAmend(e.currentTarget.checked)} /> amend</label>
      <button
        type="button"
        class="commit-btn"
        disabled={busy || !repo || (!amend && (!message.trim() || !(status?.staged.length)))}
        onclick={() => void commit()}
      >✓ Commit{status?.staged.length ? ` (${status.staged.length})` : ''}</button>
    </div>
  </div>
  {/if}
  {#if error}<div class="scm-error">{error}</div>{/if}
  <div class="scm-lists">
    {#if status}
      {#if status.conflicts?.length}
        <div class="section">
          <div class="section-head">
            <span>Merge changes</span>
            <span class="count">{status.conflicts.length}</span>
          </div>
          <!-- Flat, and without the stage and discard buttons the other groups
               carry: a conflicted file has one useful action, and burying it
               among verbs that would silently pick a side is how people end up
               committing half a merge. -->
          {#each status.conflicts as f (f.path)}
            <div
              class="filerow"
              role="button"
              tabindex="0"
              title="{f.path} — resolve in the merge editor"
              style="padding-left: 6px"
              onclick={() => onOpenMerge(repo, f.path)}
              onkeydown={(e) => { if (e.key === 'Enter') onOpenMerge(repo, f.path); }}
            >
              <span class="chevron"></span>
              <img class="ficon" alt="" aria-hidden="true" src={fileIconUrl(leafName(f.path))} />
              <span class="fname">{leafName(f.path)}</span>
              <span class="badge conflict">{f.status}</span>
            </div>
          {/each}
        </div>
      {/if}
      <div class="section">
        <div class="section-head">
          <span>Staged changes</span>
          <span class="count">{status.staged.length}</span>
          {#if status.staged.length}
            <button type="button" class="icon-btn" title="Unstage all" onclick={unstageAll}><i class="codicon codicon-remove" aria-hidden="true"></i></button>
          {/if}
        </div>
        {@render gitTree(stagedTree, 0, true)}
      </div>
      <div class="section">
        <div class="section-head">
          <span>Changes</span>
          <span class="count">{status.changes.length}</span>
          {#if status.changes.length}
            <button type="button" class="icon-btn" title="Stage all" onclick={stageAll}>+</button>
          {/if}
        </div>
        {@render gitTree(changesTree, 0, false)}
      </div>
    {:else if !error}
      <div class="empty">{repo ? 'Nothing to show yet.' : 'No repository is anchored — pick one from the repository button in the status bar.'}</div>
    {/if}
  </div>
</div>

<style>
  .scm {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    font-size: 12px;
  }
  .scm-top {
    flex: 0 0 auto;
    display: flex;
    gap: 4px;
    padding: 4px 8px 0;
  }
  .scm-top select {
    flex: 1 1 0;
    min-width: 0;
    background: #1e1e1e;
    color: #c5c8c6;
    border: 1px solid #404040;
    border-radius: 4px;
    font-size: 12px;
    padding: 2px 4px;
  }
  .badge.conflict { color: #f28b82; }
  .branchline {
    flex: 0 0 auto;
    display: flex;
    gap: 8px;
    padding: 4px 10px 0;
    color: #949494;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 11px;
    white-space: nowrap;
    overflow: hidden;
  }
  .branch { overflow: hidden; text-overflow: ellipsis; }
  .commitbox {
    flex: 0 0 auto;
    padding: 6px 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .commitbox textarea {
    resize: vertical;
    background: #1e1e1e;
    color: #c5c8c6;
    border: 1px solid #404040;
    border-radius: 4px;
    font-family: inherit;
    font-size: 12px;
    padding: 4px 6px;
  }
  .commitbox textarea:focus { outline: 1px solid #e58520; }
  .commit-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .amend {
    color: #949494;
    display: flex;
    align-items: center;
    gap: 4px;
    cursor: pointer;
    user-select: none;
  }
  .commit-btn {
    background: #238636;
    color: #fff;
    border: none;
    border-radius: 4px;
    padding: 3px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .commit-btn:disabled { opacity: 0.45; cursor: default; }
  .scm-error {
    flex: 0 0 auto;
    margin: 0 8px 4px;
    padding: 4px 6px;
    background: rgba(248, 81, 73, 0.15);
    border: 1px solid rgba(248, 81, 73, 0.4);
    border-radius: 4px;
    color: #f28b82;
    font-size: 11px;
    /* Pull and push failures are git's own words over a few lines. */
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .scm-lists {
    flex: 1 1 0;
    min-height: 0;
    overflow: auto;
  }
  /* Pinned to the left edge so the section a row belongs to stays readable
     once the list is scrolled sideways to a long path. */
  .section-head {
    position: sticky;
    left: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px 2px;
    font-size: 11px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #949494;
  }
  .section-head .count {
    background: #404040;
    border-radius: 8px;
    padding: 0 6px;
    font-size: 10px;
  }
  .section-head .icon-btn { margin-left: auto; }
  .filerow {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 2px 10px;
    cursor: pointer;
    white-space: nowrap;
    width: 100%;
    box-sizing: border-box;
  }
  .filerow:hover { background: rgba(110, 118, 129, 0.12); }
  .guide {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    background: #353535;
    pointer-events: none;
  }
  /* The status letter is what the row exists to report, so it holds its place
     and the name gives way — the trade every git sidebar makes. Widening the
     row instead pushed the letter past the right edge, where only a sideways
     scroll found it. Clipped names are recovered from the row's title. */
  .fname {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    text-align: left;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 11.5px;
  }
  .actions { display: none; gap: 2px; }
  .filerow:hover .actions { display: flex; }
  .badge {
    flex: 0 0 12px;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-weight: 700;
    font-size: 11px;
    width: 12px;
    text-align: center;
  }
  .icon-btn {
    border: none;
    background: transparent;
    color: #949494;
    cursor: pointer;
    border-radius: 4px;
    padding: 1px 5px;
    font-size: 13px;
    line-height: 1.2;
  }
  .icon-btn:hover { background: #444444; color: #c5c8c6; }
  .icon-btn:disabled { opacity: 0.5; cursor: default; }
  .more { position: relative; }
  .more-backdrop { position: fixed; inset: 0; z-index: 20; }
  .more-menu {
    position: absolute;
    right: 0;
    top: 100%;
    z-index: 21;
    min-width: 170px;
    display: flex;
    flex-direction: column;
    padding: 4px 0;
    background: #252526;
    border: 1px solid #454545;
    border-radius: 4px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
  }
  .more-menu button {
    border: none;
    background: transparent;
    color: #c5c8c6;
    text-align: left;
    padding: 4px 12px;
    font-size: 12px;
    cursor: pointer;
  }
  .more-menu button:hover:not(:disabled) { background: #04395e; }
  .more-menu button:disabled { opacity: 0.5; cursor: default; }
  .sync-btn {
    border: none;
    background: transparent;
    color: #e58520;
    font: inherit;
    padding: 0 4px;
    border-radius: 3px;
    cursor: pointer;
  }
  .sync-btn:hover:not(:disabled) { background: #444444; }
  .sync-btn:disabled { opacity: 0.6; cursor: default; }
  .empty {
    padding: 16px;
    color: #949494;
    text-align: center;
  }
  .chevron {
    width: 12px;
    flex: 0 0 12px;
    display: inline-block;
    color: #949494;
    font-size: 10px;
  }
  .ficon {
    width: 16px;
    height: 16px;
    flex: 0 0 16px;
  }
  .dirname {
    font-weight: 600;
    direction: ltr;
  }
  .dcount {
    color: #949494;
    font-size: 11px;
    margin-left: 2px;
  }
  .mergeline {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    background: rgba(229, 133, 32, 0.1);
    border-bottom: 1px solid rgba(229, 133, 32, 0.35);
  }
  .mergetag {
    font-weight: 600;
    color: #e58520;
  }
  .mergehint {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #949494;
  }
  .continue-btn {
    font: inherit;
    padding: 1px 8px;
    border-radius: 3px;
    border: 1px solid #e58520;
    background: #2d2d2d;
    color: #c5c8c6;
    cursor: pointer;
  }
  .continue-btn:hover:not(:disabled) { background: #3a3a3a; }
  .continue-btn:disabled { opacity: 0.5; cursor: default; }
</style>
