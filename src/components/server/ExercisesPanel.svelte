<script lang="ts">
  import UnsavedText from './learn/UnsavedText.svelte';
  // Exercises activity view: the focus session, or the set of the open exercise,
  // and below it a file tree rooted at the current exercise.
  import { onMount, tick, untrack } from 'svelte';
  import { arrangeExercise, exerciseDirOf, movedPath } from '../../lib/teach.svelte';
  import { home, titleOf, exerciseUrl, fetchExercise, goPage, loadFleet, loadHome, reportOpened, showHome, type HomeExercise } from '../../lib/exercises-home.svelte';
  import { setPlace } from '../../lib/learn-place.svelte';
  import { dropUnsaved, finishFocus, focus, leaveFocus, loadFocus, panelOn, reopenFocus, resumeFocus, rowsOf, saveWaiting, startFocus, unfinished, wayBack, type FocusRow } from '../../lib/focus.svelte';
  import FocusSessionPanel from './FocusSessionPanel.svelte';
  import { goMapFocus } from '../../lib/reveal-item.svelte';
  import ExerciseSetPanel, { type PanelExercise as Exercise, type PanelSet as Topic } from './ExerciseSetPanel.svelte';
  import { copyExerciseLink } from '../../lib/exercise-link';
  import FileTree from './FileTree.svelte';
  import PlaceBar from './learn/PlaceBar.svelte';
  import TimerStart from './learn/TimerStart.svelte';
  import { pomodoro } from '../../lib/pomodoro.svelte';
  import type { ComponentProps } from 'svelte';
  import ResultActions from './learn/ResultActions.svelte';
  import type { MenuExtra } from './learn/MapMenu.svelte';
  import { looseItem } from '../../lib/item-acts.svelte';
  import { nodeOfPath } from '../../lib/learn-place.svelte';

  let { folder, ready, pageShown = false, visible = true, activePath = null, openPaths = [], onOpen, onShowOnMap, onShow, onHome, treeProps }: {
    folder: string;
    // Settles once the saved tabs are back.
    ready: Promise<void>;
    visible?: boolean;
    // The Exercises tab is on screen and has the place bar itself.
    pageShown?: boolean;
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
    // The exercise shown last time may have moved since.
    const was = current;
    if (was) void movedPath(was).then((to) => { if (to && current === was) current = to; });
  });
  $effect(() => {
    const dir = activeDir;
    const files = openNow;
    if (!dir || !restored || opening || files === '[]' || sent.get(dir) === files) return;
    const timer = setTimeout(() => {
      sent.set(dir, files);
      reportOpened(dir, JSON.parse(files)).catch(async () => {
        sent.delete(dir);
        const to = await movedPath(dir);
        if (to && current === dir) current = to;
      });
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
      // A list read before a move still has the old place.
      if (item && item.path !== ex.path) { ex = item; current = item.path; }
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

  let topics = $state<Topic[]>([]);
  let error = $state<string | null>(null);
  let loaded = $state(false);
  type MenuTarget = { path: string; name: string };
  let itemMenu = $state<ReturnType<typeof ResultActions>>();

  // The session on screen: the active one, wherever it was changed. Only a session that
  // was just finished stays without being active, until it is closed or another one starts.
  let heldId = $state<string | null>(null);
  // An exercise of another project whose new tab the browser refused.
  let blocked = $state<{ url: string; title: string } | null>(null);
  let ended = $state<{ id: string; left: number } | null>(null);
  const session = $derived(heldId ? focus.sessions[heldId] ?? null : null);
  const offline = $derived(!!error || (!!focus.error && focus.available));
  const openId = $derived.by(() => { const [set, name] = (current ?? '').split('/').slice(-2); return name ? `ex:${set}/${name}` : null; });
  $effect(() => { panelOn.id = openId; });  // the card on Today offers the same Next

  async function loadRows() {
    if (unfinished().length || session) await Promise.all([loadHome(folder), loadFleet()]);
  }
  async function loadSessions() {
    await loadFocus();
    heldId = focus.active;
    await loadRows();
  }
  $effect(() => { if (visible) untrack(() => void loadSessions()); });
  $effect(() => {
    const active = focus.active;
    if (!focus.loaded) return;
    untrack(() => {
      if (active === heldId || (!active && session?.endedAt)) return;
      heldId = active;
      // Its Undo would push the session that is active now aside.
      if (active) ended = null;
      if (visible) void loadRows();
    });
  });
  $effect(() => { void heldId; blocked = null; });
  $effect(() => {
    if (!focus.shown) return;
    untrack(() => { heldId = focus.active; ended = null; onShow?.(); });
  });

  async function openRow(row: FocusRow | undefined) {
    if (row?.here?.inWorkspace) return openExercise(row.here);
    if (row?.start?.main) return row.start.run();
    const url = row?.here ? exerciseUrl(row.here) : row?.away.find((a) => a.url)?.url;
    if (!url) return;
    // With 'noopener' the call always returns null, which would hide a blocked tab.
    const tab = window.open(url, '_blank');
    if (tab) tab.opener = null;
    blocked = tab ? null : { url, title: row!.title };
  }
  // The states of the rows decide what comes first. This host's list is enough for
  // that when it has a row to open; a slow sync service must not hold up the start.
  async function openNext(id: string) {
    const next = () => { const rows = rowsOf(focus.sessions[id]); return rows.find((r) => r.id === wayBack(id, rows)); };
    const others = loadFleet();
    if (!next()?.here) await others;
    if (heldId === id) await openRow(next());
  }
  async function startSet(set: Topic, title: string, ids: string[]) {
    await loadHome(folder);
    const { session: s } = await startFocus({ kind: 'set', id: set.name }, title, ids);
    await tick();
    await openNext(s.id);
  }
  async function resume(id: string) {
    await loadHome(folder);
    const { session: s } = await resumeFocus(id);
    await tick();
    // Already on one of its exercises: stay there.
    if (!activeDir || !openId || !s.items.includes(openId)) await openNext(id);
  }
  // A discarded Leave or Finish brings its session back.
  function discard() {
    dropUnsaved();
    ended = null;
    if (!session) heldId = focus.active;
  }
  function leave() {
    if (session && !session.endedAt) void leaveFocus();
    heldId = null;
  }
  function finish(left: number) {
    if (!session) return;
    const id = session.id;
    void finishFocus(id);
    heldId = null;
    ended = { id, left };
    setTimeout(() => { if (ended?.id === id) ended = null; }, 10_000);
  }
  function reopen(id: string) {
    ended = null;
    void reopenFocus(id);
    heldId = id;
  }
  function openSessions() { goPage('sessions'); onHome?.(); }
  function sessionOnMap() { goMapFocus(session!.id); onHome?.(); }
  // Up and Down move between the rows of either list.
  function moveRow(e: KeyboardEvent) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('.fr-open:not(:disabled), .ffold')];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    rows[at + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
  }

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
    const want = new URLSearchParams(location.search).get('exercise')?.replace(/\/+$/, '');
    if (!want) return;
    // Restoring the saved tabs replaces every open tab, so open the link after it.
    const find = () => topics.flatMap((t) => t.exercises).find((e) => e.path === want || e.path.endsWith(`/${want.replace(/^\/+/, '')}`));
    // The current item is known before the scan ends, so a view pressed meanwhile shows it,
    // and the late opening must not cover that view.
    if (exerciseDirOf(want)) setPlace(want);
    let left = false;
    const leave = () => { left = true; };
    window.addEventListener('gmd:show-home', leave);
    void Promise.all([refresh(), ready]).then(async () => {
      // A full path needs no scan. A short name the cached scan does not know
      // may be newer than it, so look again once.
      let ex: Pick<Exercise, 'path' | 'exFile'> | null | undefined = find();
      if (!ex && exerciseDirOf(want)) ex = await fetchExercise(want, folder).catch(() => null);
      if (!ex) { await refresh(true); ex = find(); }
      // The link acts once: left in the address, every reload would open it again
      // over the place the reader has moved to since.
      const q = new URLSearchParams(location.search);
      q.delete('exercise');
      history.replaceState(history.state, '', `${location.pathname}${q.size ? `?${q}` : ''}${location.hash}`);
      if (!ex) return;
      if (left) { setPlace(ex.path); return; }
      onShow?.();
      await openExercise(ex);
      if (left) showHome();
    }).finally(() => window.removeEventListener('gmd:show-home', leave));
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
      if (visible) void loadRows();
    };
    window.addEventListener('gmd:exercises', on);
    return () => window.removeEventListener('gmd:exercises', on);
  });

  function check(ex: MenuTarget) {
    window.dispatchEvent(new CustomEvent('gmd:grade', { detail: { path: ex.path, name: ex.name } }));
  }
  const openItem = (i: HomeExercise) => (i.inWorkspace ? void openExercise(i) : openCopy(i));
  // What this panel adds to the shared menu. The copies elsewhere are extra only while there is one here.
  function openMenu(e: MouseEvent, ex: MenuTarget | null, row?: FocusRow) {
    const extra: MenuExtra[] = ex ? [
      { label: 'Check solution', icon: 'beaker', run: () => check(ex) },
      { label: 'Mark done', icon: 'check', hint: 'Not checked', loose: true, run: () => void markComplete(ex) },
      { label: 'Copy link', icon: 'link', loose: true, run: () => void copyExerciseLink(ex.path) },
      ...(row?.others ?? []).map((o) => ({ label: `Open the copy in ${o.projectName}`, icon: 'link-external', run: () => void openCopy(o) })),
      ...(row?.away ?? []).filter((a) => a.url).map((a) => ({ label: `Open the copy on ${a.host}`, icon: 'link-external', run: () => void window.open(a.url!, '_blank', 'noopener') })),
    ] : [];
    const far = row?.away.find((a) => a.url) ?? row?.away[0];
    const item = row?.here ?? (ex && home.items.find((i) => i.path === ex.path));
    void itemMenu?.openFor((g) => (row ? g?.resolve(row.id) : ex && nodeOfPath(g, ex.path)) ?? null, e, () => (item ? looseItem(item, openItem) : {
      title: row?.title ?? titleOf(ex?.name ?? ''), newTab: null, path: ex?.path ?? far?.path ?? null,
      open: far?.url ? { label: `Open on ${far.host}`, run: () => void window.open(far.url!, '_blank', 'noopener') } : null,
    }), extra);
  }
  const openCopy = (item: HomeExercise) => window.open(exerciseUrl(item), '_blank', 'noopener');

  async function markComplete(ex: MenuTarget) {
    await fetch('/api/exercises/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: ex.path }),
    }).catch(() => {});
    void refresh();
    void loadRows();
  }
</script>

<div class="xpanel">
  {#if !pageShown}<div style="padding: 6px 8px 2px"><PlaceBar view="exercise" {folder} on={visible} front={!!activeDir} /></div>{/if}
  {#if activeDir && pomodoro.open && pomodoro.loaded && !pomodoro.counting}
    <TimerStart name={pomodoro.nameOf(pomodoro.open)} planned={pomodoro.planned} connected={pomodoro.view.connected} onstart={pomodoro.onstartopen} />
  {/if}
  <div class="xbar">
    <span class="xbar-label">Exercises</span>
    <span class="xbar-gap"></span>
    {#if onHome}<button type="button" class="xbar-btn" title="All exercises on this server" aria-label="Open exercises home" onclick={onHome}><i class="codicon codicon-home" aria-hidden="true"></i></button>{/if}
    <button type="button" class="xbar-btn" title="Refresh" aria-label="Refresh exercises" onclick={() => { void refresh(true); void loadSessions(); }}><i class="codicon codicon-refresh" aria-hidden="true"></i></button>
  </div>
  <UnsavedText />
  {#if focus.saveError}
    <div class="fnote" role="status">Not saved: {focus.saveError}. <button type="button" class="fb" onclick={() => void saveWaiting()}>Retry</button> <button type="button" class="fb" onclick={discard}>Discard</button></div>
  {/if}
  {#if offline}
    <div class="fnote" role="status">Server not reachable. <button type="button" class="fb" onclick={() => { void refresh(); void loadSessions(); }}>Retry</button></div>
  {/if}
  {#if blocked}
    <div class="fnote" role="status">The browser blocked a new tab. <a href={blocked.url} target="_blank" rel="noopener" onclick={() => (blocked = null)}>Open {blocked.title}</a> <button type="button" class="fb" onclick={() => (blocked = null)}>Close</button></div>
  {/if}
  {#if focus.replaced && session && focus.replaced.by === session.id && focus.active === session.id}
    <div class="fnote" role="status">Working on "{session.title}". "{focus.replaced.title}" is kept, and you can resume it later. <button type="button" class="fb" onclick={() => (focus.replaced = null)}>Close</button></div>
  {/if}
  {#if ended}
    {@const done = ended}
    <div class="fnote" role="status">Session finished.{done.left ? ` ${done.left} ${done.left === 1 ? 'was' : 'were'} left.` : ''} <button type="button" class="fb" onclick={() => reopen(done.id)}>Undo</button></div>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="xview" onkeydown={moveRow}>
    {#if session}
      <FocusSessionPanel {session} {openId} {visible} {offline} onOpen={(r) => void openRow(r)} onCheck={(r) => r.here && check(r.here)}
        onMenu={(e, r) => openMenu(e, r.here, r)} onArchived={() => { goPage('sync'); onHome?.(); }} onLeave={leave} onFinish={finish}
        onReopen={() => session && reopen(session.id)} onSwitch={openSessions} onShowOnMap={sessionOnMap} onShowOneOnMap={(row) => onShowOnMap(row.here?.path ?? row.id)} />
    {:else if topics.length}
      <ExerciseSetPanel sets={topics} {current} {visible} {offline} onOpen={(ex) => void openExercise(ex)} onCheck={check} onMenu={openMenu}
        onStart={(set, title, ids) => void startSet(set, title, ids)} onResume={(id) => void resume(id)} onSwitch={openSessions} />
    {:else if !loaded}
      <div class="fghost" aria-label="Loading"><i></i><i></i><i></i></div>
    {:else if !error}
      <div class="fsec">{activeDir?.startsWith('/') ? 'The open exercise is in another folder, so it is not listed here. This folder has no exercises.' : 'No exercises in this folder yet. Ask your coding agent to make one.'}{#if onHome}<div><button type="button" class="fb" onclick={onHome}>All exercises on this server</button></div>{/if}</div>
    {/if}
  </div>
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
  <ResultActions bind:this={itemMenu} {folder} onOpenExercise={openItem} onLeave={() => onHome?.()} />
</div>

<style>
  .xpanel { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .xbar { display: flex; align-items: center; padding: 6px 8px 4px 12px; }
  .xbar-label { font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #949494; }
  .xbar-gap { flex: 1 1 auto; }
  .xbar-btn { border: none; background: transparent; color: #949494; cursor: pointer; font-size: 14px; }
  .xbar-btn:hover { color: #c5c8c6; }
  .xview { flex: 1 1 60%; min-height: 60px; display: flex; flex-direction: column; color: #c5c8c6; font-size: 13px; }
  /* Shared by the two views, which hold only markup. */
  .xpanel :global(.fview) { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
  .xpanel :global(.fsec) { display: flex; flex-direction: column; gap: 5px; padding: 6px 12px; }
  .xpanel :global(.fline) { display: flex; flex-direction: row; flex-wrap: wrap; align-items: center; gap: 6px; }
  .xpanel :global(.fgrow) { flex: 1 1 100px; min-width: 0; overflow-wrap: anywhere; }
  .xpanel :global(small) { color: #a0a0a0; font-size: 11px; }
  .xpanel :global(h3) { margin: 0; font-size: 14px; overflow-wrap: anywhere; }
  .xpanel :global(h4) { margin: 6px 12px 2px; font-size: 12px; color: #a0a0a0; }
  .xpanel :global(.ftitle) { flex: 1 1 100px; min-width: 0; padding: 0; border: none; background: transparent; color: inherit; font: inherit; font-size: 14px; font-weight: 600; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
  .xpanel :global(.ftitle.plain) { font-size: 13px; font-weight: 400; }
  .xpanel :global(.ftext) { flex: 1 1 100px; box-sizing: border-box; width: 100%; min-width: 0; padding: 4px 8px; border: 1px solid #757a80; border-radius: 4px; background: #2a2c2e; color: inherit; font: inherit; }
  .xpanel :global(.fsec > .ftext) { flex: none; }
  .xpanel :global(.fb) { padding: 2px 8px; border: 1px solid #757a80; border-radius: 4px; background: #2a2c2e; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
  .xpanel :global(.fb.go) { background: #a85500; border-color: #a85500; color: #fff; }
  .xpanel :global(.fb:hover:not(:disabled)) { border-color: #58a6ff; }
  .xpanel :global(:is(button:disabled, .fr-open[aria-disabled='true'])) { opacity: 0.6; cursor: default; }
  .xpanel :global(:is(button, input):focus-visible) { outline: 2px solid #58a6ff; outline-offset: -1px; }
  .xpanel :global(.fbar) { display: flex; height: 6px; border-radius: 3px; overflow: hidden; background: #3a3a3a; }
  .xpanel :global(.fbar i) { background: #3fb950; } .xpanel :global(.fbar b) { background: #8a8a8a; }
  .xpanel :global(.flist) { flex: 1 1 auto; min-height: 0; margin: 0; padding: 0; overflow: auto; list-style: none; }
  .xpanel :global(.flist ul) { margin: 0; padding: 0; list-style: none; }
  .xpanel :global(.fr) { display: flex; align-items: center; gap: 6px; padding-right: 8px; border-left: 3px solid transparent; }
  .xpanel :global(.fr:hover) { background: #272a2c; }
  .xpanel :global(.fr.cur) { border-left-color: #58a6ff; background: #272a2c; }
  .xpanel :global(.fr-open) { display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; padding: 4px 6px 4px 9px; border: none; background: transparent; color: inherit; font: inherit; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
  /* A focus session's row: its state icon stands before both lines. */
  .xpanel :global(.fr-open.state) { display: grid; grid-template-columns: 16px minmax(0, 1fr); column-gap: 8px; align-items: center; }
  .xpanel :global(.fr-open.state > i) { grid-row: 1 / span 2; }
  .xpanel :global(.fr-open.state > *:not(i)) { grid-column: 2; }
  .xpanel :global(.fr-open.cleared > span) { color: #8f959b; }
  .xpanel :global(.fr .fb) { flex: 0 0 auto; }
  /* A card's title has the full width and two lines at most; its button goes under it. */
  .xpanel :global(.fr) { flex-wrap: wrap; row-gap: 0; }
  .xpanel :global(.fr-open) { flex: 1 1 100%; }
  .xpanel :global(.fr > .fb) { margin: 0 0 5px 33px; }
  .xpanel :global(.fr-open > span), .xpanel :global(.ftitle), .xpanel :global(.ftwo) { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
  .xpanel :global(.fr-open > small) { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .xpanel :global(.fhead .ftitle), .xpanel :global(.fhead .ftext) { flex: 1 1 100%; }
  .xpanel :global(.ffold) { display: block; width: 100%; padding: 5px 12px; border: none; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .xpanel :global(.ffold.in) { padding-left: 22px; }
  .xpanel :global(.fnext) { border-top: 1px solid #383838; }
  .xpanel :global(.fempty) { margin: 0; padding: 8px 12px; color: #a0a0a0; }
  .xpanel :global(.fmenu-at) { position: relative; }
  .xpanel :global(.fmenu) { position: absolute; right: 0; top: 100%; z-index: 20; display: flex; flex-direction: column; min-width: 140px; padding: 4px; background: #252526; border: 1px solid #404040; border-radius: 6px; }
  .xpanel :global(.fmenu button) { padding: 4px 10px; border: none; background: transparent; color: inherit; font-size: 12px; text-align: left; white-space: nowrap; cursor: pointer; }
  .xpanel :global(.fmenu button:hover) { background: #04395e; }
  .fnote { padding: 6px 12px; font-size: 12px; color: #c5c8c6; background: #272a2c; }
  .fnote a, .fnote a:visited { color: #8ab4f8; }
  .fghost { display: grid; gap: 8px; padding: 8px 12px; } .fghost i { height: 24px; border-radius: 4px; background: #2b2b2b; }
  .xfiles { flex: 1 1 50%; min-height: 60px; overflow: hidden; border-top: 1px solid #333; }
</style>
