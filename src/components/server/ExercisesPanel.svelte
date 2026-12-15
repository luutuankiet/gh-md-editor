<script lang="ts">
  // Exercises activity view: every teaching-exercises/<topic>/<exercise>
  // under the workspace, with its state, and below it a file tree rooted at
  // the current exercise. Names are never cut: the list scrolls sideways.
  import { onMount, untrack } from 'svelte';
  import { exerciseDirOf } from '../../lib/teach.svelte';

  let { folder, visible = true, activePath = null, openPaths = [], onOpen, onShow }: {
    folder: string;
    visible?: boolean;
    // The focused tab and every open tab, to follow and remember the exercise.
    activePath?: string | null;
    openPaths?: string[];
    onOpen: (path: string, opts: { pinned: boolean }) => void;
    // Bring this view to the front, for a ?exercise= link.
    onShow?: () => void;
  } = $props();

  // Browser storage: the current exercise, and per exercise its expanded
  // folders and the files that were open in it.
  const lsGet = <T,>(k: string, d: T): T => {
    try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : d; } catch { return d; }
  };
  const lsSet = (k: string, v: unknown) => {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ }
  };
  const CUR_KEY = 'ghmd.exercise.current';
  const openKey = (dir: string) => `ghmd.exercise.open.${dir}`;
  const expKey = (dir: string) => `ghmd.exercise.expanded.${dir}`;

  const activeDir = $derived(activePath ? exerciseDirOf(activePath) : null);
  let current = $state<string | null>(lsGet<string | null>(CUR_KEY, null));
  $effect(() => { if (activeDir && activeDir !== untrack(() => current)) current = activeDir; });
  $effect(() => { lsSet(CUR_KEY, current); });
  $effect(() => {
    const dir = activeDir;
    if (!dir) return;
    const mine = openPaths.filter((p) => p.startsWith(`${dir}/`));
    if (mine.length) lsSet(openKey(dir), mine);
  });

  type FileNode = { name: string; path: string; dir: boolean };
  let children = $state<Record<string, FileNode[]>>({});
  let expanded = $state<Record<string, boolean>>({});

  async function loadDir(dir: string) {
    try {
      const r = await fetch(`/api/tree?path=${encodeURIComponent(dir)}&ws=${encodeURIComponent(folder)}`);
      if (!r.ok) return;
      const d = (await r.json()) as { entries: { name: string; type: string }[] };
      children[dir] = d.entries
        .filter((e) => e.name !== '.grade')
        .map((e) => ({ name: e.name, path: `${dir}/${e.name}`, dir: e.type === 'dir' }))
        // README.md (the concept and reading links) is pinned first.
        .sort((a, b) => Number(b.name === 'README.md') - Number(a.name === 'README.md'));
    } catch { /* offline: keep what is shown */ }
  }

  function loadTree(dir: string) {
    void loadDir(dir);
    for (const [p, open] of Object.entries(expanded)) if (open) void loadDir(p);
  }

  $effect(() => {
    const dir = current;
    if (!dir) return;
    untrack(() => {
      expanded = lsGet<Record<string, boolean>>(expKey(dir), {});
      children = {};
      loadTree(dir);
    });
  });

  function toggle(n: FileNode) {
    expanded[n.path] = !expanded[n.path];
    if (current) lsSet(expKey(current), expanded);
    if (expanded[n.path] && !children[n.path]) void loadDir(n.path);
  }

  // Open an exercise: the files left open in it last time, then its entrypoint.
  function openExercise(ex: Exercise) {
    current = ex.path;
    const saved = lsGet<string[]>(openKey(ex.path), []);
    for (const p of saved) if (p !== ex.exFile) onOpen(p, { pinned: true });
    if (ex.exFile) onOpen(ex.exFile, { pinned: true });
  }

  type Exercise = {
    name: string; path: string; exFile: string | null;
    state: 'new' | 'attempted' | 'done';
    lastVerdict: string | null; lastMessage: string | null; lastSessionId: string | null;
  };
  type Topic = { name: string; path: string; root: string; done: number; total: number; exercises: Exercise[] };

  let topics = $state<Topic[]>([]);
  let error = $state<string | null>(null);
  let loaded = $state(false);
  let folded = $state<Record<string, boolean>>({});
  let menu = $state<{ x: number; y: number; ex: Exercise } | null>(null);

  async function refresh() {
    try {
      const res = await fetch(`/api/exercises?folder=${encodeURIComponent(folder || '.')}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      topics = body.topics ?? [];
      error = null;
      if (current) loadTree(current);
    } catch (e) {
      error = String((e as Error)?.message ?? e);
    } finally {
      loaded = true;
    }
  }

  $effect(() => { if (visible) void refresh(); });

  // ?exercise=<topic>/<slug> or ?exercise=<slug>: show this view and open it.
  onMount(() => {
    const want = new URLSearchParams(location.search).get('exercise')?.replace(/^\/+|\/+$/g, '');
    if (!want) return;
    void refresh().then(() => {
      const ex = topics.flatMap((t) => t.exercises).find((e) => e.path === want || e.path.endsWith(`/${want}`));
      if (!ex) return;
      onShow?.();
      openExercise(ex);
    });
  });
  $effect(() => {
    const on = () => void refresh();
    window.addEventListener('gmd:exercises', on);
    return () => window.removeEventListener('gmd:exercises', on);
  });
  $effect(() => {
    if (!menu) return;
    const close = () => { menu = null; };
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  });

  const pct = (t: Topic) => (t.total ? Math.round((t.done / t.total) * 100) : 0);
  const icon = (ex: Exercise) => (ex.state === 'done' ? '✅' : ex.state === 'attempted' ? '🟡' : '⚪');

  function check(ex: Exercise) {
    window.dispatchEvent(new CustomEvent('gmd:grade', { detail: { path: ex.path, name: ex.name } }));
  }

  async function markComplete(ex: Exercise) {
    menu = null;
    await fetch('/api/exercises/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: ex.path }),
    }).catch(() => {});
    void refresh();
  }
</script>

{#snippet tree(dir: string, depth: number)}
  {#each children[dir] ?? [] as n (n.path)}
    <button
      type="button"
      class="frow"
      class:active={n.path === activePath}
      style="padding-left: {8 + depth * 12}px"
      title={n.path}
      onclick={() => (n.dir ? toggle(n) : onOpen(n.path, { pinned: true }))}
    >
      <span class="xchev" class:open={expanded[n.path]} class:blank={!n.dir}>▸</span>
      <span class="fname">{n.name}{n.dir ? '/' : ''}</span>
    </button>
    {#if n.dir && expanded[n.path]}{@render tree(n.path, depth + 1)}{/if}
  {/each}
{/snippet}

<div class="xpanel">
  <div class="xbar">
    <span class="xbar-label">Exercises</span>
    <span class="xbar-gap"></span>
    <button type="button" class="xbar-btn" title="Refresh" onclick={() => void refresh()}>↻</button>
  </div>
  <ul class="xlist">
    {#each topics as t (t.path)}
      <li>
        <button type="button" class="xrow topic" title={t.path} onclick={() => (folded[t.path] = !folded[t.path])}>
          <span class="xstat pct" class:full={t.done === t.total}>{pct(t)}%</span>
          <span class="xchev" class:open={!folded[t.path]}>▸</span>
          <span class="xname">{t.name}</span>
          <span class="xcount">{t.done}/{t.total}</span>
        </button>
        {#if !folded[t.path]}
          <ul>
            {#each t.exercises as ex (ex.path)}
              <li class="xex">
                <button
                  type="button"
                  class="xrow ex"
                  title={ex.lastMessage ? `${ex.name}\n\n${ex.lastMessage}` : ex.name}
                  class:cur={ex.path === current}
                  onclick={() => openExercise(ex)}
                  oncontextmenu={(e) => { e.preventDefault(); menu = { x: e.clientX, y: e.clientY, ex }; }}
                >
                  <span class="xstat">{icon(ex)}</span>
                  <span class="xname">{ex.name}</span>
                </button>
                <button type="button" class="xcheck" title="Check solution" onclick={() => check(ex)}>Check</button>
              </li>
            {/each}
          </ul>
        {/if}
      </li>
    {/each}
  </ul>
  {#if loaded && topics.length === 0}
    <div class="xempty">{error ?? 'No teaching-exercises/ folder in this workspace.'}</div>
  {/if}
  {#if current}
    <div class="xbar files-bar">
      <span class="xbar-label">Files</span>
      <span class="files-of">{current.split('/').pop()}</span>
    </div>
    <div class="xfiles">
      {@render tree(current, 0)}
    </div>
  {/if}
  {#if menu}
    <div class="xmenu" role="menu" style="left: {menu.x}px; top: {menu.y}px">
      <button type="button" role="menuitem" onclick={() => menu && check(menu.ex)}>Check solution</button>
      <button type="button" role="menuitem" onclick={() => menu && markComplete(menu.ex)}>Mark complete</button>
    </div>
  {/if}
</div>

<style>
  .xpanel { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .xbar { display: flex; align-items: center; padding: 6px 8px 4px 12px; }
  .xbar-label { font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #949494; }
  .xbar-gap { flex: 1 1 auto; }
  .xbar-btn { border: none; background: transparent; color: #949494; cursor: pointer; font-size: 14px; }
  .xbar-btn:hover { color: #c5c8c6; }
  .xlist, .xlist ul { margin: 0; padding: 0; list-style: none; }
  /* Names are never ellipsized: rows grow to their content and the list
     scrolls sideways instead. */
  .xlist { flex: 1 1 50%; min-height: 60px; overflow: auto; }
  .xlist > li, .xlist ul, .xex { width: max-content; min-width: 100%; }
  .xrow {
    display: flex; align-items: center; gap: 6px; width: 100%;
    padding: 3px 8px; border: none; background: transparent; color: #c5c8c6;
    font-size: 13px; text-align: left; cursor: pointer;
  }
  .xrow:hover { background: #272727; }
  .xrow.topic { font-weight: 600; }
  .xrow.ex { padding-left: 22px; flex: 1 1 auto; }
  .xstat { flex: 0 0 auto; width: 34px; text-align: left; font-size: 12px; }
  .xrow.ex .xstat { width: 18px; }
  .pct { color: #949494; font-variant-numeric: tabular-nums; font-weight: 400; }
  .pct.full { color: #3fb950; }
  .xchev { flex: 0 0 auto; width: 10px; color: #8a8a8a; transition: transform 0.1s linear; }
  .xchev.open { transform: rotate(90deg); }
  .xname { flex: 1 1 auto; white-space: nowrap; }
  .xrow.ex.cur { color: #fff; }
  .xrow.ex.cur .xname { text-decoration: underline; text-decoration-color: #3fb950; text-underline-offset: 3px; }
  .files-bar { border-top: 1px solid #333; gap: 6px; }
  .files-of { font-size: 11px; color: #c5c8c6; white-space: nowrap; }
  .xfiles { flex: 1 1 50%; min-height: 60px; overflow: auto; padding-bottom: 6px; }
  .frow {
    display: flex; align-items: center; gap: 4px; width: max-content; min-width: 100%;
    padding: 2px 8px; border: none; background: transparent; color: #c5c8c6;
    font-size: 13px; text-align: left; cursor: pointer; white-space: nowrap;
  }
  .frow:hover { background: #272727; }
  .frow.active { background: #04395e; }
  .xchev.blank { visibility: hidden; }
  .xcount { flex: 0 0 auto; color: #8a8a8a; font-size: 11px; font-weight: 400; }
  .xex { display: flex; align-items: center; }
  .xex:hover { background: #272727; }
  .xex:hover .xrow { background: transparent; }
  .xcheck {
    flex: 0 0 auto; margin-right: 6px; padding: 1px 7px; border: 1px solid #404040; border-radius: 5px;
    background: #2b2b2b; color: #c5c8c6; font-size: 11px; cursor: pointer; opacity: 0;
  }
  .xex:hover .xcheck { opacity: 1; }
  .xcheck:hover { border-color: #3fb950; }
  .xempty { padding: 12px; font-size: 12px; color: #949494; }
  .xmenu {
    position: fixed; z-index: 1000; display: flex; flex-direction: column; min-width: 150px; padding: 4px;
    background: #252526; border: 1px solid #404040; border-radius: 6px; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4);
  }
  .xmenu button { padding: 4px 10px; border: none; background: transparent; color: #c5c8c6; text-align: left; font-size: 12px; cursor: pointer; border-radius: 4px; }
  .xmenu button:hover { background: #04395e; }
</style>
