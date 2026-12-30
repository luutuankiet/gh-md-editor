<script lang="ts">
  import UnsavedText from './UnsavedText.svelte';
  // The page of one focus session (#focus=<id>). Opening it only shows the session:
  // the active one is shared by every host, so it changes on a click here, never on load.
  import { onMount, tick } from 'svelte';
  import { beginTyping, canBeNext, countOf, deleteFocus, duplicateFocus, finishFocus, focus, isCleared, loadFocus, openNext, renameFocus, reopenForLater, rowsOf, setFocusItems, setPurpose, todayNext, undoDelete, undoReopen, urlOfRow, workedSince, type FocusRow } from '../../../lib/focus.svelte';
  import { fleet, goFocus, goPage, home, loadFleet, loadHome, openFromHome } from '../../../lib/exercises-home.svelte';
  import { copyFocusLink } from '../../../lib/learn-link';
  import ExerciseRowMenu from '../ExerciseRowMenu.svelte';
  import FocusNotes from '../FocusNotes.svelte';
  import LinkField from './LinkField.svelte';
  import ReopenedLine from './ReopenedLine.svelte';
  import SessionGaps from './SessionGaps.svelte';
  import StateIcon from './StateIcon.svelte';
  import { goMapFocus } from '../../../lib/reveal-item.svelte';

  let { id, folder }: { id: string; folder: string } = $props();

  const session = $derived(focus.sessions[id] ?? null);
  const rows = $derived(session ? rowsOf(session) : []);
  const count = $derived(countOf(rows));
  const active = $derived(focus.active === id);
  const begun = $derived(active || rows.some((r) => isCleared(r) || r.state === 'progress'));
  // Only a planned session says these; any other keeps its page as it was.
  const planned = $derived(!!session?.purpose || !!session?.concepts?.length);
  const nextUp = $derived(planned && home.loaded && !session!.endedAt ? todayNext(id, rows)?.id ?? null : null);
  const conceptsOf = (item: string) => (session?.concepts ?? []).filter((c) => c.items.includes(item)).map((c) => c.title).join(', ');

  // Why a link shows no session: removed for good, or never seen here.
  let was = $state<{ id: string; removed: boolean } | null>(null);
  async function askWas(of: string) {
    const answer = await fetch(`/api/focus?was=${encodeURIComponent(of)}`).then((r) => (r.ok ? r.json() : null), () => null);
    if (of === id) was = { id: of, removed: answer?.was === 'removed' };
  }
  $effect(() => { if (focus.loaded && !focus.error && focus.available && !session) void askWas(id); });
  async function lookAgain() { await loadFocus(); if (!session) void askWas(id); }

  let busy = $state(false);
  let refused = $state<{ id: string; link: string } | null>(null);
  let blocked = $state<{ id: string; url: string; title: string } | null>(null);

  let reopened = $state<{ id: string; endedAt: string } | null>(null);
  function reopen() {
    reopened = { id, endedAt: session!.endedAt! };
    void reopenForLater(id);
    void focusOn(() => document.querySelector<HTMLElement>('.undo'));
  }
  function finishAgain() {
    void undoReopen(id, reopened!.endedAt);
    reopened = null;
    void focusOn(() => bar?.querySelector<HTMLElement>('.main'));
  }

  onMount(() => { void loadFocus(); void loadHome(folder); void loadFleet(); });

  const wordOf = (r: FocusRow) => ({
    passed: 'Passed', 'self-marked': 'Marked done', unconfirmed: `Done on ${r.doneOn || 'another host'}`, progress: 'In progress', new: 'Not started',
    archived: 'Archived', missing: 'Not found on any host', unknown: 'Looking on other hosts...',
  })[r.state];

  async function start() {
    const of = id;
    busy = true;
    blocked = null;
    try {
      const refusedTab = await openNext(of, () => id === of && home.page === 'focus');
      blocked = refusedTab && { id: of, ...refusedTab };
    } finally { busy = false; }
  }

  let list = $state<HTMLElement | null>(null);
  let bar = $state<HTMLElement | null>(null);
  let renaming = $state(false);
  let draft = $state('');
  let removed = $state<{ of: string; item: string; at: number; title: string } | null>(null);
  let dragged = $state<string | null>(null);
  let over = $state<string | null>(null);
  let purposeDraft = $state<string | null>(null);
  $effect(() => { void id; renaming = false; removed = null; purposeDraft = null; });
  const editable = $derived(!!session && !session.endedAt);

  const selectAll = (el: HTMLInputElement | HTMLTextAreaElement) => { el.focus(); el.select(); };
  async function focusOn(find: () => HTMLElement | null | undefined) { await tick(); find()?.focus(); }
  const moreOf = (item: string) => list?.querySelector<HTMLElement>(`[data-item="${CSS.escape(item)}"] .more`);
  function endRename(save: boolean, refocus: boolean) {
    if (!renaming) return;
    renaming = false;
    if (save && draft.trim() && draft.trim() !== session?.title) void renameFocus(id, draft);
    if (refocus) void focusOn(() => bar?.querySelector<HTMLElement>('.more'));
  }
  function endPurpose(save: boolean) {
    if (purposeDraft === null) return;
    const text = purposeDraft.trim();
    purposeDraft = null;
    if (save && text !== (session?.purpose ?? '')) void setPurpose(id, text);
    void focusOn(() => bar?.querySelector<HTMLElement>('.more'));
  }
  /** `to` is the place in the list without the item. */
  function place(item: string, to: number) {
    const rest = session!.items.filter((i) => i !== item);
    if (to < 0 || to > rest.length) return;
    rest.splice(to, 0, item);
    void setFocusItems(id, rest);
  }
  function move(item: string, by: number) {
    const on = document.activeElement as HTMLElement | null;
    const inRow = on?.closest('[data-item]') ? on : null;
    place(item, session!.items.indexOf(item) + by);
    // Moving a row in the page drops its keyboard focus.
    void focusOn(() => inRow ?? moreOf(item));
  }
  function drop(on: string) {
    if (dragged && dragged !== on) place(dragged, session!.items.indexOf(on));
    dragged = over = null;
  }
  function take(r: FocusRow) {
    removed = { of: id, item: r.id, at: session!.items.indexOf(r.id), title: r.title };
    void setFocusItems(id, session!.items.filter((i) => i !== r.id));
    void focusOn(() => document.querySelector<HTMLElement>('.putback'));
  }
  function putBack() {
    const { item, at } = removed!;
    removed = null;
    if (!session!.items.includes(item)) place(item, Math.min(at, session!.items.length));
    void focusOn(() => moreOf(item));
  }
  const rowActions = (r: FocusRow, at: number) => [
    ...(at > 0 ? [{ label: 'Move up', run: () => move(r.id, -1) }] : []),
    ...(at < rows.length - 1 ? [{ label: 'Move down', run: () => move(r.id, 1) }] : []),
    { label: 'Remove from session', run: () => take(r) },
  ];
  function rowKeys(e: KeyboardEvent, item: string) {
    if (!editable || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    e.stopPropagation();
    move(item, e.key === 'ArrowUp' ? -1 : 1);
  }
  const actions = $derived([
    { label: 'Rename', run: () => { beginTyping(id, 'title'); draft = session!.title; renaming = true; } },
    ...(planned && editable ? [{ label: 'Change purpose', run: () => { beginTyping(id, 'purpose'); purposeDraft = session!.purpose ?? ''; } }] : []),
    { label: 'Duplicate', run: () => goFocus(duplicateFocus(session!)) },
    ...(editable ? [{ label: 'Finish session', run: () => void finishFocus(id) }] : []),
    { label: 'Delete', danger: true, run: () => { deleteFocus(id); goPage('sessions'); } },
  ]);
  async function copy() {
    const of = id;
    const link = await copyFocusLink(of, session!.title);
    refused = link ? { id: of, link } : null;
  }
</script>

{#if session}
  <p><button type="button" class="open" onclick={() => goPage('sessions')}>All focus sessions</button></p>
  {#if focus.deleting[id]}<p role="status">Deleted. <button type="button" onclick={() => undoDelete(id)}>Undo</button></p>{/if}
  {#if renaming}
    <input class="name" aria-label="Session name" maxlength="300" bind:value={draft} use:selectAll onblur={() => endRename(true, false)}
      onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); endRename(true, true); } else if (e.key === 'Escape') { e.stopPropagation(); endRename(false, true); } }} />
  {/if}
  {#if purposeDraft !== null}
    <div class="purpose"><textarea aria-label="What this session is for" maxlength="1000" rows="3" bind:value={purposeDraft} use:selectAll
      onkeydown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); endPurpose(false); } }}></textarea>
      <div class="acts"><button type="button" class="main" onclick={() => endPurpose(true)}>Save</button><button type="button" onclick={() => endPurpose(false)}>Cancel</button></div></div>
  {:else if session.purpose}<p class="purpose"><span class="dim">For:</span> {session.purpose}</p>{/if}
  <p class="dim">{session.endedAt ? 'Finished' : active ? 'Active' : 'Not active'}{#if count.total}. {count.passed} of {count.total} passed{count.selfMarked ? `, ${count.selfMarked} marked done` : ''}{count.unconfirmed ? `, ${count.unconfirmed} done on another host` : ''}{/if}</p>
  <div class="acts" bind:this={bar}>
    {#if session.endedAt}
      <button type="button" class="main" onclick={reopen}>Reopen</button>
    {:else}
      <button type="button" class="main" disabled={busy || !home.loaded} onclick={() => void start()}>{begun ? 'Continue' : 'Start'}</button>
    {/if}
    <button type="button" aria-label="Show this session on Map" disabled={!home.loaded || !count.total} title={!home.loaded ? 'Loading...' : count.total ? 'Shows only the exercises of this session on the Map. It changes nothing in the session.' : 'None of its exercises are on the Map'} onclick={() => goMapFocus(id)}><i class="codicon codicon-map" aria-hidden="true"></i> Show on Map</button>
    <button type="button" onclick={() => void copy()}>Copy link</button>
    <ExerciseRowMenu name={session.title} items={actions} />
  </div>
  {#if reopened?.id === id}<ReopenedLine {session} paused={workedSince(session, rows)} busy={busy || !home.loaded} onUndo={finishAgain} onContinue={() => void start()} />{/if}
  {#if refused?.id === id}<LinkField link={refused.link} />{/if}
  {#if blocked?.id === id}<p role="alert">The browser blocked the new tab. <a href={blocked.url} target="_blank" rel="noopener">Open {blocked.title}</a></p>{/if}
  <UnsavedText />
  {#if focus.saveError}<p role="alert">Not saved yet: {focus.saveError}</p>{/if}

  {#if session.concepts?.length}{#key id}<SessionGaps {session} {rows} {folder} />{/key}{/if}

  <div class="notebox">{#key id}<FocusNotes {session} />{/key}</div>

  <h2>Exercises</h2>
  {#if editable && rows.length > 1}<p class="dim">Drag a row to reorder, or press Alt+Up and Alt+Down.</p>{/if}
  {#if removed?.of === id}<p role="status">Removed: {removed.title} <button type="button" class="putback" onclick={putBack}>Undo</button></p>{/if}
  {#if !home.loaded && !home.error}<p class="dim">Loading...</p>
  {:else if !rows.length}<p class="dim">No exercises in this session yet. Start it, then press Select on the Exercises page to add some.</p>
  {:else}
    <ul bind:this={list}>
      {#each rows as r, at (r.id)}
        {@const url = urlOfRow(r)}
        {@const far = r.here ? null : (r.away.find((a) => a.url) ?? r.away[0] ?? null)}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <li data-item={r.id} class:over={over === r.id && dragged !== r.id} draggable={editable} onkeydown={(e) => rowKeys(e, r.id)}
          ondragstart={(e) => { dragged = r.id; e.dataTransfer?.setData('text/plain', r.title); }} ondragend={() => (dragged = over = null)}
          ondragover={(e) => { if (dragged) { e.preventDefault(); over = r.id; } }} ondrop={(e) => { e.preventDefault(); drop(r.id); }}>
          <StateIcon state={r.state} />
          <div class="what" class:cleared={isCleared(r)}>
          {#if r.here?.inWorkspace}<button type="button" class="open" onclick={() => openFromHome(r.here!.path)}>{r.title}</button>
          {:else if r.start?.main}<button type="button" class="open" onclick={r.start.run}>{r.title}</button>
          {:else if url}<a href={url} target="_blank" rel="noopener">{r.title}</a>
          {:else}<span>{r.title}</span>{/if}
          <small class="dim">{r.setTitle}. {wordOf(r)}{r.start?.main ? `. ${r.start.line}` : far ? `. Only on ${far.host}${far.url ? '' : ', which has no address'}` : ''}</small>
          {#if conceptsOf(r.id)}<small class="dim">Teaches: {conceptsOf(r.id)}</small>{/if}
          </div>
          {#if r.start}<button type="button" class="do" class:main={r.start.main} onclick={r.start.run}><i class="codicon codicon-desktop-download" aria-hidden="true"></i> Do it here</button>{/if}
          {#if r.id === nextUp}<span class="next"><i class="codicon codicon-arrow-left" aria-hidden="true"></i> Next</span>{/if}
          {#if editable}<ExerciseRowMenu name={r.title} items={rowActions(r, at)} />{/if}
        </li>
      {/each}
    </ul>
    {#if !session.endedAt && count.left > 0 && !rows.some(canBeNext)}<p class="dim">Nothing left in this session can be opened from here.</p>{/if}
  {/if}
{:else if !focus.available}
  <p>This server has no focus sessions.</p>
{:else if focus.error}
  <p role="alert">Could not load the session: {focus.error} <button type="button" onclick={() => void loadFocus()}>Try again</button></p>
{:else if focus.loaded && was?.id !== id}<p class="dim">Loading...</p>
{:else if focus.loaded && was?.removed}
  <p>This session was removed. Its exercises and your progress in them are still there.</p>
  <div class="acts">
    <button type="button" onclick={() => goPage('sessions')}>All focus sessions</button>
    <button type="button" onclick={() => goPage('exercises')}>Exercises page</button>
  </div>
{:else if focus.loaded}
  <p>This session is not on this host. It may have been deleted, or sync has not brought it yet.</p>
  <p class="dim">{!fleet.enabled ? 'Sync is off on this host.' : fleet.error ? `Sync has a problem: ${fleet.error}` : 'Sync is on. The session shows here as soon as it arrives.'}</p>
  <div class="acts">
    <button type="button" onclick={() => void lookAgain()}>Look again</button>
    <button type="button" onclick={() => goPage('sync')}>Open Sync</button>
    <button type="button" onclick={() => goPage('exercises')}>Exercises page</button>
  </div>
{:else}<p class="dim">Loading...</p>{/if}

<style>
  .do { flex: none; white-space: nowrap; } .do.main { background: #a85500; border-color: #a85500; color: #fff; }
  .dim { color: var(--dim); }
  .acts { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
  button { font: inherit; padding: 4px 12px; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; }
  .main { background: #a85500; border-color: #a85500; color: #fff; }
  .acts .codicon { font-size: 14px; vertical-align: -2px; }
  .purpose { max-width: 640px; overflow-wrap: anywhere; white-space: pre-line; }
  textarea { box-sizing: border-box; width: 100%; padding: 8px; color: inherit; background: var(--ctl); border: 1px solid #757a80; border-radius: 4px; font: inherit; }
  .next { flex: none; color: var(--warm, #e58520); } .next .codicon { font-size: 14px; vertical-align: -2px; }
  h2 { font-size: 15px; margin: 24px 0 8px; }
  /* FocusNotes takes its look from the left panel, which is not around it here. */
  .notebox { max-width: 640px; margin-top: 24px; }
  .notebox :global(.fsec) { display: flex; flex-direction: column; gap: 8px; max-height: none; }
  .notebox :global(.fline) { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .notebox :global(.fgrow) { flex: 1 1 100px; min-width: 0; }
  .notebox :global(.ftext) { box-sizing: border-box; width: 100%; padding: 8px; color: inherit; background: var(--ctl); border: 1px solid #757a80; border-radius: 4px; font: inherit; }
  .notebox :global(.fb) { font: inherit; padding: 4px 12px; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; cursor: pointer; }
  .notebox :global(.fb.go) { background: #a85500; border-color: #a85500; color: #fff; }
  .notebox :global(.ffold) { align-self: flex-start; border: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 8px; padding: 8px 0; border-top: 1px solid var(--line); }
  li.over { border-top-color: var(--accent); }
  .what { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; overflow-wrap: anywhere; }
  .name { box-sizing: border-box; width: 100%; max-width: 420px; padding: 6px 8px; color: inherit; background: var(--ctl); border: 1px solid #757a80; border-radius: 4px; font: inherit; }
  .open { padding: 0; border: 0; background: none; text-align: left; }
  .open, a { color: var(--accent); } .cleared > :is(.open, a, span) { color: #8f959b; } .open:hover, a:hover { text-decoration: underline; }
</style>
