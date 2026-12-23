<script lang="ts">
  // Exercises activity view: every teaching-exercises/<topic>/<exercise>
  // under the workspace, with its state, and below it a file tree rooted at
  // the current exercise. Names are never cut: the list scrolls sideways.
  import { onMount, tick, untrack } from 'svelte';
  import { arrangeExercise, exerciseDirOf } from '../../lib/teach.svelte';
  import { fetchExercise, reportOpened } from '../../lib/exercises-home.svelte';
  import { copyExerciseLink } from '../../lib/exercise-link';
  import FileTree from './FileTree.svelte';
  import type { ComponentProps } from 'svelte';

  let { folder, ready, visible = true, activePath = null, openPaths = [], onOpen, onShowOnMap, onShow, onHome, treeProps }: {
    folder: string;
    // Settles once the saved tabs are back.
    ready: Promise<void>;
    visible?: boolean;
    // The focused tab and every open tab, to follow and remember the exercise.
    activePath?: string | null;
    openPaths?: string[];
    onOpen: (path: string, opts: { pinned: boolean }) => Promise<void>;
    onShowOnMap: (path: string) => void;
    // Bring this view to the front, for a ?exercise= link.
    onShow?: () => void;
    // Open the home tab, which lists every workspace's exercises.
    onHome?: () => void;
    // What the file tree's menu needs from the shell, same as the Explorer's.
    treeProps: Omit<ComponentProps<typeof FileTree>, 'folder' | 'nested' | 'activePath' | 'onOpen'>;
  } = $props();

  // Browser storage: the current exercise, and per exercise its open
  // files. The file tree keeps its own open folders.
  const lsGet = <T,>(k: string, d: T): T => {
    try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : d; } catch { return d; }
  };
  const lsSet = (k: string, v: unknown) => {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ }
  };
  const CUR_KEY = 'ghmd.exercise.current';
  const openKey = (dir: string) => `ghmd.exercise.open.${dir}`;

  const activeDir = $derived(activePath ? exerciseDirOf(activePath) : null);
  let current = $state<string | null>(lsGet<string | null>(CUR_KEY, null));
  $effect(() => { if (activeDir && activeDir !== untrack(() => current)) current = activeDir; });
  $effect(() => { lsSet(CUR_KEY, current); });

  // The server remembers which files are open in an exercise, so any browser
  // can pick it up. Only a change is sent: tabs restored by a reload are old
  // news and must not replace what another browser left since. Nothing is sent
  // while an exercise is opening, or half of its files would be stored.
  let opening = $state(0);
  let restored = $state(false);
  const sent = new Map<string, string>();
  const openIn = (dir: string) => JSON.stringify(openPaths.filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)).slice(0, 20));
  const openNow = $derived(activeDir ? openIn(activeDir) : '[]');
  onMount(() => {
    void ready.then(() => tick()).then(() => {
      for (const p of openPaths) { const dir = exerciseDirOf(p); if (dir) sent.set(dir, openIn(dir)); }
      restored = true;
    });
  });
  $effect(() => {
    const dir = activeDir;
    const files = openNow;
    if (!dir || !restored || opening || files === '[]' || sent.get(dir) === files) return;
    const timer = setTimeout(() => {
      sent.set(dir, files);
      reportOpened(dir, JSON.parse(files)).catch(() => { sent.delete(dir); });
    }, 1000);
    return () => clearTimeout(timer);
  });

  // Open an exercise: the files left open in it last time, then its entrypoint.
  // One at a time: the last file to finish loading becomes the active tab.
  async function openExercise(ex: Pick<Exercise, 'path' | 'exFile'>) {
    current = ex.path;
    opening += 1;
    sent.delete(ex.path);
    try {
      const item = await fetchExercise(ex.path, folder).catch(() => null);
      // Older versions kept the list in this browser only. Use that copy once.
      const saved = item?.openFiles.length ? item.openFiles.map((f) => `${ex.path}/${f}`) : lsGet<string[]>(openKey(ex.path), []);
      // Older versions opened task.md themselves, so a saved one is not the learner's choice.
      const task = `${ex.path}/.grade/task.md`;
      for (const p of saved) if (p !== ex.exFile && p !== task) await onOpen(p, { pinned: true });
      if (ex.exFile) await onOpen(ex.exFile, { pinned: true });
      // No code file: show the challenge, so the click still opens something.
      else if (await fetch(`/api/file?path=${encodeURIComponent(task)}`).then((r) => r.ok, () => false)) await onOpen(task, { pinned: true });
      if (item) try { localStorage.removeItem(openKey(ex.path)); } catch { /* private mode */ }
    } finally {
      opening -= 1;
    }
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

  async function refresh(fresh = false) {
    try {
      const res = await fetch(`/api/exercises?folder=${encodeURIComponent(folder || '.')}${fresh ? '&fresh=1' : ''}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      topics = body.topics ?? [];
      error = null;
      window.dispatchEvent(new CustomEvent('gmd:sync-explorer'));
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
    // Restoring the saved tabs replaces every open tab, so open the link after it.
    const find = () => topics.flatMap((t) => t.exercises).find((e) => e.path === want || e.path.endsWith(`/${want}`));
    void Promise.all([refresh(), ready]).then(async () => {
      // A full path needs no scan. A short name the cached scan does not know
      // may be newer than it, so look again once.
      let ex: Pick<Exercise, 'path' | 'exFile'> | null | undefined = find();
      if (!ex && exerciseDirOf(want)) ex = await fetchExercise(want, folder).catch(() => null);
      if (!ex) { await refresh(true); ex = find(); }
      if (!ex) return;
      onShow?.();
      void openExercise(ex);
    });
  });
  // The home tab asks for an exercise to be opened in this window.
  $effect(() => {
    const on = async (e: Event) => {
      const ex = await fetchExercise((e as CustomEvent).detail.path, folder).catch(() => null);
      if (!ex) return void refresh(true);
      onShow?.();
      await openExercise(ex);
    };
    window.addEventListener('gmd:open-exercise', on);
    return () => window.removeEventListener('gmd:open-exercise', on);
  });
  $effect(() => {
    const on = (e: Event) => {
      const deleted: string[] = (e as CustomEvent).detail?.deleted ?? [];
      if (current && deleted.includes(current)) current = null;
      void refresh();
    };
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

<div class="xpanel">
  <div class="xbar">
    <span class="xbar-label">Exercises</span>
    <span class="xbar-gap"></span>
    {#if onHome}<button type="button" class="xbar-btn" title="All exercises on this server" aria-label="Open exercises home" onclick={onHome}><i class="codicon codicon-home" aria-hidden="true"></i></button>{/if}
    <button type="button" class="xbar-btn" title="Refresh" aria-label="Refresh exercises" onclick={() => void refresh(true)}><i class="codicon codicon-refresh" aria-hidden="true"></i></button>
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
    {#key current}
      <div class="xfiles">
        <FileTree
          {...treeProps}
          folder={current}
          nested={{ title: `Files: ${current.split('/').pop()}`, workspace: folder, visible, arrange: arrangeExercise }}
          activePath={activePath?.startsWith(`${current}/`) ? activePath : ''}
          {onOpen}
        />
      </div>
    {/key}
  {/if}
  {#if menu}
    <div class="xmenu" role="menu" style="left: {menu.x}px; top: {menu.y}px">
      <button type="button" role="menuitem" onclick={() => menu && check(menu.ex)}>Check solution</button>
      <button type="button" role="menuitem" onclick={() => menu && markComplete(menu.ex)}>Mark complete</button>
      <button type="button" role="menuitem" onclick={() => menu && onShowOnMap(menu.ex.path)}>Show on Map</button>
      <button type="button" role="menuitem" onclick={() => menu && void copyExerciseLink(menu.ex.path)}>Copy link</button>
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
  .xfiles { flex: 1 1 50%; min-height: 60px; overflow: hidden; border-top: 1px solid #333; }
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
