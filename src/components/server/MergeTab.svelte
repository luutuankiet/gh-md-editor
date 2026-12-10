<script lang="ts">
  import { untrack } from 'svelte';
  import { EditorView } from '@codemirror/view';
  import { Compartment, StateEffect, StateField } from '@codemirror/state';
  import type { Extension } from '@codemirror/state';
  import type { Chunk } from '@codemirror/merge';
  import CodeTab from './CodeTab.svelte';
  import MergePane from './MergePane.svelte';
  import { wrapFor, toggleWrapFor, patchTabView, tabViewOf } from '../../lib/tab-view-state.svelte';
  import { splitter } from '../../lib/split-handle';
  import { parseRegions, placeSpans, remap, applyRegion, contentOf, isUnhandled, stateLabel, chunksOf, mapPos, changedRanges, fillersFor } from '../../lib/merge-regions';
  import type { Region, Side, Span } from '../../lib/merge-regions';
  import { mergeDecorations, mergeTheme } from '../../lib/cm-merge-editor';
  import type { DecoInput, LensItem, LensRegion } from '../../lib/cm-merge-editor';

  let { repo, path, viewKey = '', onclose = undefined }: { repo: string; path: string; viewKey?: string; onclose?: () => void } = $props();

  // Git reports paths relative to its own checkout; the file and show
  // endpoints are anchored at the workspace root.
  const full = $derived(repo && repo !== '.' ? `${repo}/${path}` : path);

  type Slot = 'ours' | 'theirs' | 'base';

  let base = $state<string | null>(null);
  let ours = $state<string | null>(null);
  let theirs = $state<string | null>(null);
  let result = $state('');
  let saved = $state('');
  // The text `regions` currently describes. Plain, not reactive: the tab's own
  // actions set it before the buffer changes, so the watcher below only remaps
  // edits that came from somewhere else (typing, undo, paste).
  let tracked = '';
  let regions = $state.raw<Region[]>([]);
  let mtimeMs = 0;
  let error = $state('');
  let notice = $state('');
  let loading = $state(true);
  let current = $state(0);
  let busy = $state(false);
  let menuOpen = $state(false);
  let root = $state<HTMLDivElement | null>(null);
  let shas = $state<{ current: string; incoming: string; base: string } | null>(null);
  let branch = $state('');
  let showBase = $state(untrack(() => (viewKey ? tabViewOf(viewKey)?.showBase === true : false)));
  // Started from the clock, not zero: CodeTab remembers the last reveal it
  // applied per view key across remounts, and a counter restarting at zero
  // would collide with it and have the first jumps after a remount dropped.
  let revealSeq = Date.now();
  let reveal = $state<{ line: number; seq: number; select?: { from: number; to: number } } | null>(null);
  let resultTick = $state(0);

  const wrap = $derived(wrapFor(viewKey));
  const dirty = $derived(result !== saved);
  const leaf = $derived(path.slice(path.lastIndexOf('/') + 1));

  async function showStage(stage: number): Promise<string | null> {
    const r = await fetch(`/api/git/show?path=${encodeURIComponent(full)}&stage=${stage}`);
    const d = await r.json();
    if (!r.ok || !d.tracked || d.binary) return null;
    return d.content as string;
  }

  async function loadShas() {
    try {
      const r = await fetch(`/api/git/status?repo=${encodeURIComponent(repo)}`);
      const d = await r.json();
      if (!r.ok) return;
      shas = d.conflictShas ?? null;
      branch = typeof d.branch === 'string' ? d.branch : '';
    } catch {
      // Headers just go without the shas.
    }
  }

  async function load() {
    loading = true;
    error = '';
    notice = '';
    void loadShas();
    try {
      const [b, o, t, f] = await Promise.all([
        showStage(1),
        showStage(2),
        showStage(3),
        fetch(`/api/file?path=${encodeURIComponent(full)}`).then((r) => r.json()),
      ]);
      base = b;
      ours = o;
      theirs = t;
      if (f.binary) { error = 'This file is binary.'; return; }
      if (typeof f.content !== 'string') { error = f.error ?? 'cannot read the working copy'; return; }
      const rs = parseRegions(f.content);
      placeSpans(rs, f.content, o, t, b);
      // Before `result`, so the watcher sees nothing to remap.
      tracked = f.content;
      regions = rs;
      result = f.content;
      saved = f.content;
      mtimeMs = f.mtimeMs ?? 0;
      if (o === null && t === null) notice = 'This file is not in a merge conflict. The working copy is shown below.';
      const wanted = viewKey ? (tabViewOf(viewKey)?.conflict ?? -1) : -1;
      // The saved index only counts while that conflict is still open: a fresh
      // merge of the same file would otherwise reopen on an old position.
      const firstOpen = Math.max(0, rs.findIndex((r) => isUnhandled(r, f.content)));
      const first = wanted >= 0 && wanted < rs.length && isUnhandled(rs[wanted], f.content) ? wanted : firstOpen;
      current = first;
      // Two frames: the panes mount on this tick and measure on the next.
      if (rs.length) requestAnimationFrame(() => requestAnimationFrame(() => show(first)));
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void full;
    untrack(() => { void load(); });
  });

  // Edits that did not come from the tab's own actions.
  $effect(() => {
    const r = result;
    untrack(() => {
      if (r === tracked) return;
      regions = remap(tracked, r, regions);
      tracked = r;
      if (current >= regions.length) current = Math.max(0, regions.length - 1);
    });
  });

  $effect(() => {
    const i = current;
    const stillLoading = loading;
    untrack(() => { if (viewKey && !stillLoading) patchTabView(viewKey, { conflict: i }); });
  });

  const unhandled = $derived(regions.filter((r) => isUnhandled(r, result)).length);

  function resultView(): EditorView | null {
    const el = root?.querySelector('.result-editor .cm-editor');
    return el instanceof HTMLElement ? EditorView.findFromDOM(el) : null;
  }

  // Through the Result editor when it holds the text these offsets describe,
  // so every action lands in its undo history like a hand edit.
  function commit(old: string, next: string, changes: { from: number; to: number; insert: string }[]) {
    const v = resultView();
    if (v && v.state.doc.toString() === old) v.dispatch({ changes });
    else result = next;
  }

  function act(i: number, patch: Partial<Pick<Region, 'sel' | 'ignored' | 'manual'>>) {
    if (!regions[i]) return;
    const old = tracked;
    const out = applyRegion(old, regions, i, patch);
    tracked = out.result;
    regions = out.regions;
    current = i;
    commit(old, out.result, [out.change]);
  }

  // One transaction: changes stay in the old document's coordinates.
  function actAll(patchOf: (r: Region) => Partial<Pick<Region, 'sel' | 'ignored' | 'manual'>> | null) {
    const old = tracked;
    const before = regions;
    let text = old;
    let rs = regions;
    const changes: { from: number; to: number; insert: string }[] = [];
    before.forEach((r, i) => {
      const p = patchOf(r);
      if (!p) return;
      const out = applyRegion(text, rs, i, p);
      text = out.result;
      rs = out.regions;
      changes.push({ from: r.from, to: r.to, insert: out.change.insert });
    });
    if (!changes.length) return;
    tracked = text;
    regions = rs;
    commit(old, text, changes);
  }

  const toggle = (i: number, s: Side) => {
    const r = regions[i];
    if (!r) return;
    act(i, { sel: r.sel.includes(s) ? r.sel.filter((x) => x !== s) : [...r.sel, s], ignored: false });
  };

  function navList(): number[] {
    const open = regions.map((r, i) => (isUnhandled(r, tracked) ? i : -1)).filter((i) => i >= 0);
    return open.length ? open : regions.map((_, i) => i);
  }

  function go(delta: number) {
    const list = navList();
    if (!list.length) return;
    const next = delta > 0
      ? (list.find((i) => i > current) ?? list[0])
      : ([...list].reverse().find((i) => i < current) ?? list[list.length - 1]);
    show(next);
  }

  const paneViews = new Map<Slot, EditorView>();
  let navUntil = 0;

  // Every pane to the conflict, the Result selected on it, and scroll sync
  // held off while those programmatic scrolls settle, so no pane's echo can
  // drag the others off target.
  function show(i: number) {
    const r = regions[i];
    if (!r) return;
    current = i;
    navUntil = performance.now() + 400;
    for (const [slot, v] of paneViews) {
      const sp = r.spans[slot];
      if (sp) v.dispatch({ effects: EditorView.scrollIntoView(Math.min(sp[0], v.state.doc.length), { y: 'center' }) });
    }
    let line = 1;
    for (let k = 0; k < r.from && k < tracked.length; k++) if (tracked.charCodeAt(k) === 10) line++;
    reveal = { line, seq: ++revealSeq, select: { from: r.from, to: r.from } };
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'F3' && e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      go(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape' && menuOpen) menuOpen = false;
  }

  function toggleBase() {
    showBase = !showBase;
    if (viewKey) patchTabView(viewKey, { showBase });
  }

  // Codelens for a reference pane: every conflict gets its strip, not just
  // the selected one.
  function sideDeco(slot: Slot): DecoInput {
    const out: LensRegion[] = [];
    regions.forEach((r, i) => {
      const sp = r.spans[slot];
      if (!sp) return;
      const handled = !isUnhandled(r, result);
      let items: LensItem[] = [];
      if (slot !== 'base') {
        const s: Side = slot;
        const other: Side = s === 'theirs' ? 'ours' : 'theirs';
        const name = s === 'theirs' ? 'Incoming' : 'Current';
        const canIgnore = r.base !== null;
        items = [
          { label: '', title: `Include the ${name.toLowerCase()} side in the result`, checkbox: true, checked: r.sel.includes(s), run: () => toggle(i, s) },
          { label: `Accept ${name}`, title: `Replace this conflict with the ${name.toLowerCase()} version`, run: () => act(i, { sel: [s], ignored: false }) },
          { label: `Accept Combination (${name} First)`, title: `Keep both versions, ${name.toLowerCase()} first`, run: () => act(i, { sel: [s, other], ignored: false }) },
          { label: 'Ignore', title: canIgnore ? 'Take neither change: restore this region to the common ancestor' : 'No common ancestor is available for this region', disabled: !canIgnore, run: () => act(i, { sel: [], ignored: true }) },
        ];
      }
      out.push({ from: sp[0], to: sp[1], active: i === current, handled, items });
    });
    return { regions: out };
  }

  const changedOurs = $derived(base !== null && ours !== null ? changedRanges(base, ours) : []);
  const changedTheirs = $derived(base !== null && theirs !== null ? changedRanges(base, theirs) : []);
  // Fillers level Incoming with Current; the base pane is not aligned.
  const fillers = $derived(ours !== null && theirs !== null ? fillersFor(ours, theirs) : { a: [], b: [] });
  const decoOurs = $derived<DecoInput>({ ...sideDeco('ours'), changed: changedOurs, fillers: fillers.a });
  const decoTheirs = $derived<DecoInput>({ ...sideDeco('theirs'), changed: changedTheirs, fillers: fillers.b });
  const decoBase = $derived<DecoInput>(sideDeco('base'));

  // Faint marks only, for the overview ruler lane; the boxes and lenses on
  // the Result come from the compartment appended below.
  const marks = $derived(regions.map((r) => ({ from: r.from, to: r.to, cls: 'cm-mrgMark' })));

  // Appended to CodeTab's editor from outside rather than threaded through
  // its props, so the general code editor carries no merge-specific code.
  const resultComp = new Compartment();

  function resultDeco(text: string): Extension {
    const lens: LensRegion[] = regions.map((r, i) => {
      const open = isUnhandled(r, text);
      return {
        from: r.from,
        to: r.to,
        active: i === current,
        handled: !open,
        items: [
          { label: stateLabel(r, text), title: 'How this conflict is resolved so far', text: true, run: () => {} },
          { label: 'Reset', title: 'Put the conflict markers back', disabled: open && !r.manual && contentOf(r) === r.original, run: () => act(i, { sel: [], ignored: false }) },
        ],
      };
    });
    // A field, not a function of the view: CodeMirror refuses block widgets
    // (the lenses) from anything computed per view, and it maps them through
    // hand edits until the next reconfigure.
    const field = StateField.define({
      create: (s) => mergeDecorations(s.doc, { regions: lens }),
      update: (d, tr) => d.map(tr.changes),
      provide: (f) => EditorView.decorations.from(f),
    });
    return [mergeTheme, field];
  }

  let tickTries = 0;
  $effect(() => {
    const text = result;
    void regions;
    void current;
    void resultTick;
    if (loading) return;
    untrack(() => {
      const v = resultView();
      if (!v) {
        // CodeTab builds its editor a frame or two after it mounts.
        if (tickTries++ < 60) requestAnimationFrame(() => { resultTick++; });
        return;
      }
      tickTries = 0;
      const ext = resultDeco(text);
      if (resultComp.get(v.state) === undefined) v.dispatch({ effects: StateEffect.appendConfig.of(resultComp.of(ext)) });
      else v.dispatch({ effects: resultComp.reconfigure(ext) });
      watchResultScroll(v);
    });
  });

  // Line-aligned sync scroll. Current is the hub: every other version is
  // diffed against it once, and a position travels source -> Current ->
  // target through those diffs, so a line lands opposite its counterpart
  // however much the versions differ in length.
  const chunkCache = new Map<string, { a: string; b: string; chunks: readonly Chunk[] }>();
  function chunksTo(slot: string, hub: string, text: string): readonly Chunk[] {
    const c = chunkCache.get(slot);
    if (c && c.a === hub && c.b === text) return c.chunks;
    const chunks = chunksOf(hub, text);
    chunkCache.set(slot, { a: hub, b: text, chunks });
    return chunks;
  }

  function textOf(slot: string): string | null {
    if (slot === 'result') return tracked;
    return slot === 'ours' ? ours : slot === 'theirs' ? theirs : base;
  }

  function mapBetween(from: string, to: string, pos: number): number {
    const hub = ours ?? tracked;
    const src = textOf(from);
    const dst = textOf(to);
    if (src === null || dst === null) return pos;
    // Lines Current lacks (an Incoming-only block) have no hub position, so
    // between two non-Current versions diff them directly.
    if (from !== 'ours' && to !== 'ours' && src !== hub && dst !== hub) {
      return mapPos(chunksTo(`${from}>${to}`, src, dst), pos, true, dst.length);
    }
    const hubPos = from === 'ours' || src === hub ? pos : mapPos(chunksTo(from, hub, src), pos, false, hub.length);
    return to === 'ours' || dst === hub ? hubPos : mapPos(chunksTo(to, hub, dst), hubPos, true, dst.length);
  }

  let syncing = false;
  function syncFrom(srcSlot: string, src: EditorView) {
    if (syncing || performance.now() < navUntil) return;
    syncing = true;
    const rect = src.scrollDOM.getBoundingClientRect();
    const h = rect.top - src.documentTop;
    const b = src.lineBlockAtHeight(Math.max(0, h));
    const off = h - b.top;
    const targets: [string, EditorView][] = [...paneViews];
    const rv = resultView();
    if (rv) targets.push(['result', rv]);
    for (const [slot, tv] of targets) {
      if (tv === src) continue;
      const mapped = Math.min(tv.state.doc.length, mapBetween(srcSlot, slot, b.from));
      const blk = tv.lineBlockAt(mapped);
      const tr = tv.scrollDOM.getBoundingClientRect();
      const k = tv.documentTop - tr.top + tv.scrollDOM.scrollTop;
      tv.scrollDOM.scrollTop = k + blk.top + Math.min(Math.max(0, off), blk.height);
      tv.scrollDOM.scrollLeft = src.scrollDOM.scrollLeft;
    }
    // Two frames: the writes above fire scroll events of their own.
    requestAnimationFrame(() => requestAnimationFrame(() => { syncing = false; }));
  }

  let watchedResult: EditorView | null = null;
  const onResultScroll = () => { if (watchedResult) syncFrom('result', watchedResult); };
  function watchResultScroll(v: EditorView) {
    if (watchedResult === v) return;
    watchedResult?.scrollDOM.removeEventListener('scroll', onResultScroll);
    watchedResult = v;
    v.scrollDOM.addEventListener('scroll', onResultScroll, { passive: true });
  }
  $effect(() => () => { watchedResult?.scrollDOM.removeEventListener('scroll', onResultScroll); });

  function registerPane(v: EditorView | null, slot: Slot) {
    if (v) paneViews.set(slot, v);
    else paneViews.delete(slot);
    // Show Base mounts the pane after load: line it up with Current, else it
    // opens at the top of the file.
    if (v && !loading && slot !== 'ours') {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const hub = paneViews.get('ours');
        if (hub && paneViews.get(slot) === v) syncFrom('ours', hub);
      }));
    }
  }

  function acceptAll(s: Side) {
    menuOpen = false;
    actAll((r) => (isUnhandled(r, tracked) ? { sel: [s], ignored: false } : null));
  }

  function resetAll() {
    menuOpen = false;
    actAll((r) => (r.sel.length || r.ignored || r.manual ? { sel: [], ignored: false } : null));
  }

  function openFile() {
    window.dispatchEvent(new CustomEvent('gmd:open-request', { detail: { path: full } }));
  }

  async function save(): Promise<boolean> {
    busy = true;
    try {
      const r = await fetch('/api/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: full, content: result, baseMtimeMs: mtimeMs }),
      });
      const d = await r.json();
      if (!r.ok) {
        error = d.conflict ? 'This file changed on disk while it was open here. Reopen it before saving.' : (d.error ?? `HTTP ${r.status}`);
        return false;
      }
      mtimeMs = d.mtimeMs;
      saved = result;
      error = '';
      window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
      return true;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      return false;
    } finally {
      busy = false;
    }
  }

  // Staging is what clears the conflict as far as git is concerned: it
  // collapses the three index entries into one. Then the tab has done its job.
  async function complete() {
    const stray = /^(<<<<<<<|>>>>>>>)/m.test(result);
    if ((unhandled || stray) && !window.confirm(unhandled
      ? `${unhandled} conflict${unhandled > 1 ? 's remain' : ' remains'} unresolved in this file. Complete the merge anyway?`
      : 'Conflict markers are still in this file. Complete the merge anyway?')) return;
    if (!(await save())) return;
    busy = true;
    try {
      const r = await fetch('/api/git/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo, op: 'stage', paths: [path] }),
      });
      const d = await r.json();
      if (!r.ok) { error = d.error ?? `HTTP ${r.status}`; return; }
      window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
      // The next merge of this file starts from its first conflict.
      if (viewKey) patchTabView(viewKey, { conflict: -1 });
      if (onclose) onclose();
      else notice = 'Resolved and staged. Finish the merge from the Source Control panel.';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  const theirsLabel = $derived(regions[0]?.theirsLabel ?? '');
</script>

{#snippet pane(title: string, sha: string, label: string, text: string | null, deco: DecoInput, slot: Slot)}
  <div class="pane">
    <div class="pane-head">
      <span class="pane-title">{title}</span>
      {#if sha}<span class="sha">{sha}</span>{/if}
      <span class="pane-label" title={label}>{label}</span>
    </div>
    {#if text === null}
      <div class="pane-empty">not present in this version</div>
    {:else}
      <MergePane
        {text}
        filename={leaf}
        {wrap}
        {deco}
        onview={(v) => registerPane(v, slot)}
        onscroll={(v) => syncFrom(slot, v)}
      />
    {/if}
  </div>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="merge" bind:this={root} onkeydowncapture={onKey}>
  <div class="bar">
    <span class="file" title={full}>{leaf}</span>
    {#if regions.length}
      <button type="button" class="btn" onclick={() => go(-1)} title="Previous conflict (Shift+Alt+F3)"><i class="codicon codicon-arrow-up" aria-hidden="true"></i></button>
      <button type="button" class="btn" onclick={() => go(1)} title="Next conflict (Alt+F3)"><i class="codicon codicon-arrow-down" aria-hidden="true"></i></button>
      <span class="counter">Conflict {Math.min(current + 1, regions.length)} of {regions.length}</span>
    {/if}
    <span class="spacer"></span>
    <button type="button" class="btn" class:on={showBase} onclick={toggleBase} title="Show the common ancestor between Incoming and Current">Show Base</button>
    <button type="button" class="btn" class:on={wrap} onclick={() => toggleWrapFor(viewKey)} title="Word wrap in this tab, all panes (Alt/Opt+Z)">Wrap</button>
    <button type="button" class="btn" onclick={openFile} title="Open this file in the text editor">Open File</button>
    <div class="menu-wrap">
      <button type="button" class="btn" class:on={menuOpen} onclick={() => (menuOpen = !menuOpen)} title="More actions" aria-haspopup="menu" aria-expanded={menuOpen}>...</button>
      {#if menuOpen}
        <div class="menu" role="menu">
          <button type="button" role="menuitem" disabled={!unhandled} onclick={() => acceptAll('theirs')}>Accept All Incoming</button>
          <button type="button" role="menuitem" disabled={!unhandled} onclick={() => acceptAll('ours')}>Accept All Current</button>
          <button type="button" role="menuitem" disabled={!regions.length} onclick={resetAll}>Reset All</button>
        </div>
      {/if}
    </div>
  </div>
  {#if error}<div class="banner err">{error}</div>{/if}
  {#if notice}<div class="banner">{notice}</div>{/if}
  {#if loading}
    <div class="banner">Loading…</div>
  {:else}
    <div class="panes">
      {@render pane('Incoming', shas?.incoming ?? '', theirsLabel || 'being merged in', theirs, decoTheirs, 'theirs')}
      {#if showBase}
        <div class="gmd-split-handle x" use:splitter={{ axis: 'x', key: 'ghmd.merge.theirsBase' }}></div>
        {@render pane('Base', shas?.base ?? '', 'common ancestor', base, decoBase, 'base')}
      {/if}
      <div class="gmd-split-handle x" use:splitter={{ axis: 'x', key: 'ghmd.merge.baseOurs' }}></div>
      {@render pane('Current', shas?.current ?? '', branch || regions[0]?.oursLabel || 'this branch', ours, decoOurs, 'ours')}
    </div>
    <div
      class="gmd-split-handle y"
      use:splitter={{ axis: 'y', mode: 'basis', key: 'ghmd.merge.resultSplit', initial: 0.45 }}
    ></div>
    <div class="result">
      <div class="pane-head">
        <span class="pane-title">Result</span>
        <span class="pane-label" title={full}>{full}</span>
        {#if regions.length}
          <span class="remaining" class:clean={!unhandled}>{unhandled ? `${unhandled} Conflict${unhandled > 1 ? 's' : ''} Remaining` : 'No Conflicts Remaining'}</span>
        {/if}
      </div>
      <div class="result-editor">
        <CodeTab bind:value={result} filename={leaf} gitPath="" {reveal} {marks} {viewKey} />
      </div>
      <div class="foot">
        <span class="spacer"></span>
        <button type="button" class="btn" disabled={busy || !dirty} onclick={() => void save()}>{dirty ? 'Save' : 'Saved'}</button>
        <button type="button" class="btn complete" disabled={busy} onclick={() => void complete()} title="Save, stage the file (which clears the conflict in git) and close this tab">Complete Merge</button>
      </div>
    </div>
  {/if}
</div>

<style>
  .merge {
    /* The tab body is a block container, so a flex grow factor here would be
       ignored and the whole view would size to its own content. */
    height: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
    font-size: 12px;
    color: #c5c8c6;
  }
  .bar, .foot {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    background: #272727;
    border-bottom: 1px solid #404040;
  }
  .foot { border-bottom: none; border-top: 1px solid #404040; }
  .file { font-weight: 600; }
  .counter { color: #949494; }
  .spacer { flex: 1 1 auto; }
  .btn {
    font: inherit;
    padding: 1px 8px;
    border-radius: 3px;
    border: 1px solid #505050;
    background: #2d2d2d;
    color: #c5c8c6;
    cursor: pointer;
  }
  .btn:hover:not(:disabled) { background: #3a3a3a; }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .btn.on { border-color: #e58520; color: #e58520; }
  .btn.complete { background: #0e639c; border-color: #0e639c; color: #fff; padding: 3px 12px; }
  .btn.complete:hover:not(:disabled) { background: #1177bb; }
  .menu-wrap { position: relative; }
  .menu {
    position: absolute;
    right: 0;
    top: calc(100% + 2px);
    z-index: 20;
    display: flex;
    flex-direction: column;
    min-width: 180px;
    padding: 4px 0;
    background: #252526;
    border: 1px solid #454545;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
  }
  .menu button {
    font: inherit;
    text-align: left;
    padding: 3px 12px;
    background: transparent;
    border: none;
    color: #c5c8c6;
    cursor: pointer;
  }
  .menu button:hover:not(:disabled) { background: #04395e; }
  .menu button:disabled { color: #5a5a5a; cursor: default; }
  .banner {
    flex: 0 0 auto;
    padding: 3px 8px;
    background: #232323;
    border-bottom: 1px solid #404040;
    color: #949494;
  }
  .banner.err { color: #f28b82; }
  .panes {
    flex: 0 0 45%;
    min-height: 0;
    display: flex;
    gap: 1px;
    background: #404040;
  }
  .gmd-split-handle {
    flex: 0 0 5px;
    align-self: stretch;
    box-sizing: border-box;
    background: #2b2b2b;
    /* Without this the browser claims the gesture for panning and the drag
       never reaches the pointer handlers on a touch screen. */
    touch-action: none;
  }
  .gmd-split-handle.x { cursor: col-resize; }
  .gmd-split-handle.y { cursor: row-resize; }
  .gmd-split-handle:hover,
  .gmd-split-handle.active { background: #0e639c; }
  .pane {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    background: #1e1e1e;
  }
  .pane-head {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 2px 6px;
    background: #272727;
    border-bottom: 1px solid #404040;
  }
  .pane-title { font-weight: 600; }
  .sha { font-family: var(--gmd-editor-font-family, ui-monospace, monospace); color: #b0b0b0; }
  .pane-label {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #949494;
  }
  .remaining { color: #e58520; white-space: nowrap; }
  .remaining.clean { color: #81c995; }
  .pane-empty {
    flex: 1 1 0;
    padding: 8px;
    color: #949494;
  }
  .result {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .result-editor {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
  }
</style>
