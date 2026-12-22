<script lang="ts">
  import { fileIconUrl, folderIconUrl } from '../../lib/file-icons';
  import RefPicker, { type RefInfo } from './RefPicker.svelte';

  let { visible = false, repo = '', onOpenDiff, onOpenFile, onOpenAtRef, onOpenCommit }: {
    visible?: boolean;
    // The anchored repository, chosen once in the status bar and handed down.
    repo?: string;
    onOpenDiff: (repo: string, file: { path: string; from?: string; staged: boolean; untracked?: boolean; base?: string; baseLabel?: string; to?: string; toLabel?: string }) => void;
    onOpenFile?: (repo: string, rel: string) => void;
    onOpenAtRef?: (repo: string, rel: string, sha: string, label: string) => void;
    onOpenCommit?: (repo: string, sha: string) => void;
  } = $props();

  // `from` is set on a rename (R) or copy (C): the path on the base side.
  interface FileRow { path: string; status: string; from?: string }
  interface CommitRow { sha: string; short: string; author: string; when: string; subject: string }

  let refs = $state<string[]>([]);
  let details = $state<RefInfo[]>([]);
  let recentPicks = $state<string[]>([]);
  let commits = $state<CommitRow[]>([]);
  let ahead = $state(0);
  let behind = $state(0);
  let commitsTruncated = $state(false);
  let commitsOpen = $state(true);
  let head = $state('');
  let base = $state('');
  // The incoming side. '' means the working tree — the historical behaviour,
  // and the only shape where a file can be restored from the base. With a ref
  // pinned here both sides are commits, so every diff opened is read-only.
  let incoming = $state('');
  let resolvedHead = $state('');
  // Merge-base by default — the PR view: only this branch's own work. Direct
  // compares the trees head-on, differences from BOTH sides included.
  let direct = $state(false);
  let files = $state<FileRow[]>([]);
  // The sha the server pinned the list to. Every diff tab opened from a row
  // carries this sha, so list and diff always describe the same tree even if
  // HEAD moves in between.
  let resolved = $state('');
  let error = $state('');
  let loading = $state(false);
  const folder = new URLSearchParams(location.search).get('folder') ?? '';
  const baseKey = (r: string) => `ghmd.compareBase:${folder}:${r}`;
  const incomingKey = (r: string) => `ghmd.compareIncoming:${folder}:${r}`;
  const recentKey = (r: string) => `ghmd.compareRecent:${folder}:${r}`;
  // The last few refs picked on either side, newest first, per repository.
  function remember(v: string) {
    if (!v) return;
    recentPicks = [v, ...recentPicks.filter((x) => x !== v)].slice(0, 5);
    try { localStorage.setItem(recentKey(repo), JSON.stringify(recentPicks)); } catch { /* private mode */ }
  }
  const recent = $derived([...new Set([head, ...recentPicks].filter((x) => x && x !== 'HEAD'))]);
  // Anything shaped like an abbreviated object name is kept exactly as typed
  // and handed to the server — resolveRef there is the only thing that can
  // actually say whether it names a commit.
  const isSha = (s: string) => /^[0-9a-f]{7,40}$/i.test(s);

  // Replies can arrive out of order (a slow repository, then a switch to a
  // quick one), so only the newest request may change what is shown.
  let refsTurn = 0;
  let compareTurn = 0;
  async function loadRefs() {
    const turn = ++refsTurn;
    compareTurn++;
    loading = false;
    // One scan, one choice, one owner — the status bar's. Nothing anchored
    // means nothing to compare, and every field below has to be emptied so no
    // stale ref pair survives into a workspace it does not belong to.
    if (!repo) {
      refs = [];
      head = '';
      base = '';
      files = [];
      resolved = '';
      error = '';
      return;
    }
    try {
      const r = await fetch(`/api/git/refs?repo=${encodeURIComponent(repo)}`);
      const d = await r.json();
      if (turn !== refsTurn) return;
      if (!r.ok) { error = d.error ?? `HTTP ${r.status}`; return; }
      refs = d.refs ?? [];
      details = d.details ?? [];
      head = d.head ?? '';
      try { recentPicks = JSON.parse(localStorage.getItem(recentKey(repo)) ?? '[]'); } catch { recentPicks = []; }
      let saved = '';
      let savedIn = '';
      try {
        saved = localStorage.getItem(baseKey(repo)) ?? '';
        savedIn = localStorage.getItem(incomingKey(repo)) ?? '';
      } catch { /* private mode */ }
      // A remembered sha is never in `refs`; only a remembered BRANCH that has
      // since disappeared should be dropped.
      // Otherwise the repo's mainline as the server sees it (origin's HEAD,
      // then main/master, then upstream). Never "the other ref that moved
      // last": that is a scratch branch as often as not.
      const def = d.defaultBase && d.defaultBase !== head ? d.defaultBase : d.upstream && d.upstream !== head ? d.upstream : '';
      base = saved && (refs.includes(saved) || isSha(saved)) ? saved : def || (refs.find((x) => x !== head) ?? refs[0] ?? '');
      incoming = savedIn && (refs.includes(savedIn) || isSha(savedIn)) ? savedIn : '';
      await refresh();
    } catch (e) {
      if (turn !== refsTurn) return;
      error = e instanceof Error ? e.message : String(e);
    }
  }

  async function refresh() {
    const turn = ++compareTurn;
    if (!repo || !base) { files = []; resolved = ''; return; }
    loading = true;
    try {
      const qs = new URLSearchParams({ repo, base, ...(incoming ? { head: incoming } : {}), ...(direct ? { mode: 'direct' } : {}) });
      const r = await fetch(`/api/git/compare?${qs}`);
      const d = await r.json();
      if (turn !== compareTurn) return;
      if (!r.ok) { error = d.error ?? `HTTP ${r.status}`; files = []; commits = []; ahead = behind = 0; }
      else {
        error = '';
        files = d.files ?? [];
        resolved = d.resolved ?? '';
        resolvedHead = d.resolvedHead ?? '';
        commits = d.commits ?? [];
        ahead = d.ahead ?? 0;
        behind = d.behind ?? 0;
        commitsTruncated = !!d.commitsTruncated;
      }
    } catch (e) {
      if (turn !== compareTurn) return;
      error = e instanceof Error ? e.message : String(e);
    }
    loading = false;
  }

  function pickBase(b: string) {
    if (!b) return;
    base = b;
    remember(b);
    try { localStorage.setItem(baseKey(repo), b); } catch { /* private mode */ }
    void refresh();
  }

  function pickIncoming(b: string) {
    incoming = b;
    remember(b);
    try { localStorage.setItem(incomingKey(repo), b); } catch { /* private mode */ }
    void refresh();
  }

  // Only meaningful when both sides are refs: the working tree cannot become a
  // base. Written as one transaction — routing through pickBase/pickIncoming
  // would read the value the other one just overwrote.
  function swapSides() {
    if (!incoming) return;
    const b = base;
    base = incoming;
    incoming = b;
    try {
      localStorage.setItem(baseKey(repo), base);
      localStorage.setItem(incomingKey(repo), incoming);
    } catch { /* private mode */ }
    void refresh();
  }

  // The file as it stood on one side of the compare, rather than what changed
  // between them. Two refs are in play here, unlike a commit's file list where
  // a row belongs to exactly one commit -- so a row can offer two of these,
  // and the sha, not the label, is what gets read.
  function openAt(f: FileRow, sha: string, label: string) {
    if (!sha) return;
    // The base side of a rename still has the file under its old name.
    onOpenAtRef?.(repo, sha === resolved && f.from ? f.from : f.path, sha, label);
  }

  function open(f: FileRow) {
    onOpenDiff(repo, {
      path: f.path,
      ...(f.from ? { from: f.from } : {}),
      staged: false,
      untracked: f.status === 'U',
      base: resolved,
      baseLabel: direct ? base : `${base} ⤴`,
      ...(incoming ? { to: resolvedHead, toLabel: incoming } : {}),
    });
  }


  $effect(() => {
    void repo; // track: switching repos refetches refs + files
    if (!visible) return;
    void loadRefs();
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

  // Same explorer-style grouping as the git panel: flat paths into a dir
  // tree, single-child chains compacted VS Code-style.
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

  const tree = $derived(buildTree(files));

  let collapsed = $state<Set<string>>(new Set());
  function toggleDir(key: string) {
    const s = new Set(collapsed);
    if (s.has(key)) s.delete(key); else s.add(key);
    collapsed = s;
  }

  const leafName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
</script>

{#snippet cmpTree(node: DirNode, depth: number)}
  {#each node.dirs as d (d.path)}
    <div
      class="filerow dirrow"
      role="button"
      tabindex="0"
      title={d.path}
      style="padding-left: {6 + depth * 14}px"
      onclick={() => toggleDir(d.path)}
      onkeydown={(e) => { if (e.key === 'Enter') toggleDir(d.path); }}
    >
      {#each Array(depth) as _, i}
        <span class="guide" style="left: {12 + i * 14}px"></span>
      {/each}
      <span class="chevron">{collapsed.has(d.path) ? '▸' : '▾'}</span>
      <img class="ficon" alt="" aria-hidden="true" src={folderIconUrl(leafName(d.name), !collapsed.has(d.path))} />
      <span class="fname dirname">{d.name}</span>
      <span class="dcount">{d.total}</span>
    </div>
    {#if !collapsed.has(d.path)}
      {@render cmpTree(d, depth + 1)}
    {/if}
  {/each}
  {#each node.files as f (f.path)}
    <div
      class="filerow"
      role="button"
      tabindex="0"
      title={f.from ? `${f.from} -> ${f.path}` : f.path}
      style="padding-left: {6 + depth * 14}px"
      onclick={() => open(f)}
      onkeydown={(e) => { if (e.key === 'Enter') open(f); }}
    >
      {#each Array(depth) as _, i}
        <span class="guide" style="left: {12 + i * 14}px"></span>
      {/each}
      <span class="chevron"></span>
      <img class="ficon" alt="" aria-hidden="true" src={fileIconUrl(leafName(f.path))} />
      <span class="fname">{#if f.from}<span class="from">{f.from} &rarr; </span>{/if}{leafName(f.path)}</span>
      <span class="badge" style="color: {color(f.status)}">{f.status}</span>
      <span class="factions">
        {#if onOpenAtRef && f.status !== 'A' && f.status !== 'U'}
          <button
            type="button"
            class="fact"
            title="Open this file as it was at {base}"
            aria-label="Open at {base}"
            onclick={(e) => { e.stopPropagation(); openAt(f, resolved, direct ? base : `${base} ⤴`); }}
          >&#9719;</button>
        {/if}
        {#if onOpenAtRef && incoming && resolvedHead && f.status !== 'D'}
          <button
            type="button"
            class="fact incoming"
            title="Open this file as it was at {incoming}"
            aria-label="Open at {incoming}"
            onclick={(e) => { e.stopPropagation(); openAt(f, resolvedHead, incoming); }}
          >&#9719;</button>
        {/if}
        {#if onOpenFile && f.status !== 'D'}
          <button
            type="button"
            class="fact"
            title="Open the current file"
            aria-label="Open current file"
            onclick={(e) => { e.stopPropagation(); onOpenFile?.(repo, f.path); }}
          >&#8599;</button>
        {/if}
      </span>
    </div>
  {/each}
{/snippet}

<div class="tcmp">
  <div class="tcmp-top">
    <!-- A display, not a control: the one repository picker lives in the
         status bar, so this panel can never be comparing a repository other
         than the one the rest of the window is showing. -->
    <span
      style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#949494"
      title={repo ? 'Anchored repository — change it in the status bar' : 'No repository is anchored for this workspace'}
    >{repo || 'no repository'}</span>
    <button type="button" class="icon-btn" title="Refresh" onclick={() => void loadRefs()}><i class="codicon codicon-refresh" aria-hidden="true"></i></button>
  </div>
  <div class="tcmp-top">
    <span class="sidelbl" title="Base — the side everything is compared against">base</span>
    <RefPicker value={base} refs={details} {recent} label="Base ref" title="Base branch, tag, ref or commit to compare against" onPick={pickBase} />
  </div>
  <div class="tcmp-top">
    <span class="sidelbl" title="Incoming — the side being compared">into</span>
    <RefPicker value={incoming} refs={details} {recent} workingTree label="Incoming ref" title="Incoming side. Working tree includes uncommitted changes; pinning a ref makes both sides commits, so the diffs open read-only" onPick={pickIncoming} />
    <button type="button" class="icon-btn" title="Swap base and incoming" disabled={!incoming} onclick={swapSides}><i class="codicon codicon-arrow-swap" aria-hidden="true"></i></button>
  </div>
  <div class="tcmp-top">
    <label class="direct" title="Compare trees directly instead of against the merge-base (PR view)">
      <input type="checkbox" bind:checked={direct} onchange={() => void refresh()} /> direct
    </label>
  </div>
  {#if head}
    <div class="headline" title={resolvedHead || resolved}><i class="codicon codicon-git-branch ci-inline" aria-hidden="true"></i> {incoming || head} vs {base}{direct ? '' : ' (merge-base)'}{incoming ? ' · read-only' : ''}</div>
  {/if}
  {#if error}<div class="tcmp-error">{error}</div>{/if}
  <div class="rows">
    {#if repo && base && !error && (ahead || behind)}
      <div
        class="sect"
        role="button"
        tabindex="0"
        title="Commits on {incoming || head} not on {base}, and how far {base} has moved since"
        onclick={() => (commitsOpen = !commitsOpen)}
        onkeydown={(e) => { if (e.key === 'Enter') commitsOpen = !commitsOpen; }}
      >
        <span class="chevron">{commitsOpen ? '▾' : '▸'}</span>
        Commits <span class="dcount">{ahead} ahead, {behind} behind</span>
      </div>
      {#if commitsOpen}
        {#each commits as c (c.sha)}
          <div
            class="filerow commitrow"
            role="button"
            tabindex="0"
            title={`${c.sha}\n${c.author}, ${c.when}\n${c.subject}${onOpenCommit ? '\n\nOpen in the commit graph' : ''}`}
            onclick={() => onOpenCommit?.(repo, c.sha)}
            onkeydown={(e) => { if (e.key === 'Enter') onOpenCommit?.(repo, c.sha); }}
          >
            <span class="sha">{c.short}</span>
            <span class="subj">{c.subject}</span>
            <span class="meta">{c.author}, {c.when}</span>
          </div>
        {/each}
        {#if commitsTruncated}<div class="more">first {commits.length} of {ahead} shown</div>{/if}
      {/if}
      <div class="sect static">Files <span class="dcount">{files.length}</span></div>
    {/if}
    {#if loading && !files.length}
      <div class="empty">Loading…</div>
    {:else if !repo || !base}
      <!-- "No differences" is a result. Printing it when the compare never ran
           is a claim about work that was never done. -->
      <div class="empty">{repo ? 'Nothing to compare yet.' : 'No repository is anchored — pick one from the repository button in the status bar.'}</div>
    {:else if !files.length}
      <div class="empty">{error ? '' : 'No differences.'}</div>
    {:else}
      {@render cmpTree(tree, 0)}
    {/if}
  </div>
</div>

<style>
  .tcmp {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    font-size: 12px;
  }
  .tcmp-top {
    flex: 0 0 auto;
    display: flex;
    gap: 4px;
    padding: 4px 8px 0;
    align-items: center;
  }
  .sect {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 8px 2px;
    color: #c5c8c6;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    cursor: pointer;
    user-select: none;
  }
  .sect.static { cursor: default; padding-left: 10px; }
  .sect .dcount { text-transform: none; font-weight: 400; letter-spacing: 0; }
  .commitrow { gap: 8px; font-size: 11.5px; }
  .commitrow .sha { color: #79c0ff; font-family: ui-monospace, 'SF Mono', Menlo, monospace; flex: none; }
  .commitrow .subj { flex: 0 1 auto; }
  .commitrow .meta { color: #6e7681; flex: none; }
  .more { padding: 2px 10px; color: #6e7681; font-size: 11px; }
  .from { color: #949494; }
  .sidelbl {
    flex: 0 0 26px;
    color: #949494;
    font-size: 11px;
  }
  .direct {
    color: #949494;
    display: flex;
    align-items: center;
    gap: 4px;
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
  }
  .headline {
    flex: 0 0 auto;
    padding: 4px 10px 0;
    color: #949494;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 11px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tcmp-error {
    flex: 0 0 auto;
    margin: 4px 8px;
    padding: 4px 6px;
    background: rgba(248, 81, 73, 0.15);
    border: 1px solid rgba(248, 81, 73, 0.4);
    border-radius: 4px;
    color: #f28b82;
    font-size: 11px;
    word-break: break-word;
  }
  .rows {
    flex: 1 1 0;
    min-height: 0;
    overflow: auto;
    margin-top: 4px;
  }
  .filerow {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 2px 10px;
    cursor: pointer;
    white-space: nowrap;
    width: max-content;
    min-width: 100%;
    box-sizing: border-box;
  }
  .filerow:hover { background: rgba(110, 118, 129, 0.12); }
  /* The action group holds its width at all times rather than appearing on
     hover: a row that reflows under the cursor moves the thing being clicked.
     Only its contents fade in. */
  .factions {
    flex: none;
    display: flex;
    align-items: center;
    padding-right: 4px;
    visibility: hidden;
  }
  .filerow:hover .factions,
  .filerow:focus-within .factions { visibility: visible; }
  .fact {
    border: 0;
    background: none;
    color: #6e7681;
    cursor: pointer;
    padding: 0 3px;
    font: inherit;
    font-size: 12px;
    line-height: 1;
  }
  .fact:hover { color: #c5c8c6; }
  /* Two clocks on one row otherwise say the same thing twice. Blue is the
     incoming side throughout this panel, so it reads without a legend. */
  .fact.incoming { color: #4d7ea8; }
  .fact.incoming:hover { color: #79c0ff; }
  .guide {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    background: #353535;
    pointer-events: none;
  }
  .fname {
    flex: 1 0 auto;
    text-align: left;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 11.5px;
  }
  .badge {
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
  .icon-btn:disabled { opacity: 0.35; cursor: default; background: transparent; }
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
</style>
