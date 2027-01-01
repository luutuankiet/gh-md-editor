<script lang="ts">
  import UnsavedText from './UnsavedText.svelte';
  // Every focus session (#view=focus): find, start, rename, copy, finish, delete.
  // Its groups are read from `active` and `endedAt`; no status is stored.
  import { onMount, tick } from 'svelte';
  import { beginTyping, countOf, deleteFocus, doneSince, duplicateFocus, dropUnsaved, finishFocus, focus, loadFocus, openNext, renameFocus, reopenForLater, saveForLater, rowsOfAll, saveWaiting, undoDelete, undoReopen, workedSince, type FocusSession } from '../../../lib/focus.svelte';
  import { ago, goFocus, home, loadFleet, loadHome, titleOf } from '../../../lib/exercises-home.svelte';
  import { copyFocusLink, focusHash } from '../../../lib/learn-link';
  import { places } from '../../../lib/reveal-item.svelte';
  import ExerciseRowMenu from '../ExerciseRowMenu.svelte';
  import LinkField from './LinkField.svelte';
  import ReopenedLine from './ReopenedLine.svelte';
  import { goMapFocus } from '../../../lib/reveal-item.svelte';

  let { folder }: { folder: string } = $props();

  let words = $state(sessionStorage.getItem('gmd.focus.words') ?? '');
  let showFinished = $state(sessionStorage.getItem('gmd.focus.finished') === '1');
  let renaming = $state<string | null>(null);
  let draft = $state('');
  let refused = $state<{ id: string; link: string } | null>(null);
  let list = $state<HTMLElement | null>(null);

  $effect(() => { sessionStorage.setItem('gmd.focus.words', words); });
  $effect(() => { sessionStorage.setItem('gmd.focus.finished', showFinished ? '1' : ''); });
  onMount(() => {
    void loadHome(folder);
    void loadFleet();
    void loadFocus().then(restoreScroll);
    const keep = () => sessionStorage.setItem('gmd.focus.at', String(places.sessions ?? 0));
    window.addEventListener('pagehide', keep);
    return () => window.removeEventListener('pagehide', keep);
  });
  // `places` lasts until a reload; this carries the scroll place over one, once.
  async function restoreScroll() {
    const at = Number(sessionStorage.getItem('gmd.focus.at'));
    sessionStorage.removeItem('gmd.focus.at');
    if (!at || places.sessions) return;
    await tick();
    list?.closest('.home')?.scrollTo(0, at);
  }

  let making = $state(false);
  let name = $state('');
  let setId = $state('');
  let busy = $state(false);
  let blocked = $state<{ id: string; url: string; title: string } | null>(null);
  const sets = $derived.by(() => {
    const by = new Map<string, { title: string; items: string[] }>();
    for (const i of home.items) {
      if (i.missing) continue;
      const set = by.get(i.topic) ?? { title: home.topicMeta[i.topicPath]?.title ?? titleOf(i.topic), items: [] };
      set.items.push(`ex:${i.topic}/${i.name}`);
      by.set(i.topic, set);
    }
    for (const set of by.values()) set.items.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return by;
  });
  async function start(id: string) {
    busy = true;
    blocked = null;
    try {
      const refusedTab = await openNext(id, () => home.page === 'sessions');
      blocked = refusedTab && { id, ...refusedTab };
    } finally { busy = false; }
  }
  function make(now: boolean) {
    const set = sets.get(setId);
    if (!set) return;
    const id = saveForLater(name.trim() || set.title, set.items);
    making = false;
    name = '';
    words = '';
    if (now) void start(id);
    else void focusRow(id);
  }


  const all = $derived(Object.values(focus.sessions).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
  const rows = $derived(rowsOfAll(all));
  const found = $derived.by(() => {
    const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
    if (!wanted.length) return all;
    return all.filter((s) => {
      const text = [s.title, s.purpose ?? '', s.notes, ...rows.get(s.id)!.map((r) => r.title)].join('\n').toLowerCase();
      return wanted.every((w) => text.includes(w));
    });
  });
  const groups = $derived([
    { name: 'Active', all: found.filter((s) => !s.endedAt && s.id === focus.active) },
    { name: 'Paused', all: found.filter((s) => !s.endedAt && s.id !== focus.active && begun(s)) },
    { name: 'Planned', all: found.filter((s) => !s.endedAt && s.id !== focus.active && !begun(s)) },
    { name: 'Finished', all: found.filter((s) => s.endedAt) },
  ]);
  const finishedOpen = $derived(showFinished || !!words.trim());

  const begun = (s: FocusSession) => workedSince(s, rows.get(s.id)!);
  const lineOf = (notes: string) => notes.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/\*\*|`/g, '').trim()).find(Boolean) ?? '';

  // Moving or removing a row drops the keyboard focus, so it is put back by session id.
  async function focusRow(id: string | undefined) {
    await tick();
    const row = id && list?.querySelector<HTMLElement>(`[data-session="${id}"]`);
    (row ? row.querySelector<HTMLElement>('.undo, .open') : document.querySelector<HTMLElement>('#find-session'))?.focus();
  }
  function neighbour(id: string) {
    const shown = [...(list?.querySelectorAll<HTMLElement>('[data-session]') ?? [])].map((el) => el.dataset.session!);
    const at = shown.indexOf(id);
    return shown[at + 1] ?? shown[at - 1];
  }
  function rename(s: FocusSession) { beginTyping(s.id, 'title'); draft = s.title; renaming = s.id; }
  function endRename(s: FocusSession, save: boolean, refocus: boolean) {
    if (renaming !== s.id) return;
    renaming = null;
    if (save && draft.trim() && draft.trim() !== s.title) void renameFocus(s.id, draft);
    if (refocus) void focusRow(s.id);
  }
  const selectAll = (el: HTMLInputElement) => { el.focus(); el.select(); };
  function finish(s: FocusSession) {
    const near = finishedOpen ? s.id : neighbour(s.id);
    void finishFocus(s.id);
    void focusRow(near);
  }
  let reopened = $state<{ id: string; endedAt: string } | null>(null);
  function reopen(s: FocusSession) {
    reopened = { id: s.id, endedAt: s.endedAt! };
    void reopenForLater(s.id);
    void focusRow(s.id);
  }
  function finishAgain(id: string) {
    void undoReopen(id, reopened!.endedAt);
    reopened = null;
    void focusRow(id);
  }
  function remove(s: FocusSession) { deleteFocus(s.id); void focusRow(s.id); }
  function restore(id: string) { undoDelete(id); void focusRow(id); }
  // The delete is sent while the reader may still be on its Undo button.
  $effect.pre(() => {
    const now = focus.sessions; // read first, or this never runs again
    const on = document.activeElement?.closest<HTMLElement>('[data-session]')?.dataset.session;
    if (on && !now[on]) void focusRow(neighbour(on));
  });
  async function copy(s: FocusSession) {
    const link = await copyFocusLink(s.id, s.title);
    refused = link ? { id: s.id, link } : null;
  }
  const actions = (s: FocusSession) => [
    { label: 'Rename', run: () => rename(s) },
    { label: 'Duplicate', run: () => void focusRow(duplicateFocus(s)) },
    ...(s.endedAt ? [] : [{ label: 'Finish session', run: () => finish(s) }]),
    { label: 'Copy link', run: () => void copy(s) },
    { label: 'Delete', danger: true, run: () => remove(s) },
  ];
  function show(e: MouseEvent, id: string) {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    goFocus(id);
  }
</script>

{#if !focus.available}<p>This server has no focus sessions.</p>
{:else if !focus.loaded}<p class="dim">Loading...</p>
{:else}
  {#if focus.error}<p role="alert">Could not load the sessions: {focus.error} <button type="button" onclick={() => void loadFocus()}>Try again</button></p>{/if}
  <UnsavedText />
  {#if focus.saveError}<p role="alert">Not saved: {focus.saveError}. <button type="button" onclick={() => void saveWaiting()}>Retry</button> <button type="button" onclick={dropUnsaved}>Discard</button></p>{/if}
  {#if !all.length && !focus.error}
    <p>A focus session is a named list of exercises to work through, with your own notes. Press New session and choose an exercise set to make one.</p>
  {/if}
  {#if making}
    <form class="new" onsubmit={(e) => { e.preventDefault(); make(false); }}>
      <label>Exercise set <select bind:value={setId} required><option value="" disabled>Choose one</option>{#each sets as [id, set] (id)}<option value={id}>{set.title} ({set.items.length})</option>{/each}</select></label>
      <label>Session name <input maxlength="300" bind:value={name} placeholder={sets.get(setId)?.title ?? ''} use:selectAll /></label>
      <div class="line"><button type="submit" class="main" disabled={!setId}>Save for later</button> <button type="button" disabled={!setId || busy} onclick={() => make(true)}>Start now</button> <button type="button" onclick={() => (making = false)}>Cancel</button></div>
    </form>
  {:else}<p><button type="button" onclick={() => (making = true)}>New session</button></p>{/if}
  {#if all.length}
    <input id="find-session" type="search" bind:value={words} aria-label="Find a session" placeholder="Find by name, purpose, note or exercise" autocomplete="off" spellcheck="false" />
    <div bind:this={list}>
      {#if !found.length}<p class="dim" role="status">No session matches. <button type="button" onclick={() => (words = '')}>Clear</button></p>{/if}
      {#each groups as g (g.name)}
        {#if g.all.length}
          <h2>{#if g.name === 'Finished'}<button type="button" class="fold" aria-expanded={finishedOpen} onclick={() => (showFinished = !showFinished)}><i class="codicon codicon-chevron-{finishedOpen ? 'down' : 'right'}" aria-hidden="true"></i> Finished ({g.all.length})</button>{:else}{g.name}{g.name === 'Planned' || g.name === 'Paused' ? ` (${g.all.length})` : ''}{/if}</h2>
          {#if g.name !== 'Finished' || finishedOpen}
            <ul aria-label={g.name}>
              {#each g.all as s (s.id)}
                {@const n = countOf(rows.get(s.id)!)}
                <li data-session={s.id}>
                  {#if focus.deleting[s.id]}
                    <span class="what" role="status">Deleted: {s.title}</span>
                    <button type="button" class="undo" onclick={() => restore(s.id)}>Undo</button>
                  {:else}
                    <div class="what">
                      {#if renaming === s.id}
                        <input aria-label="Session name" maxlength="300" bind:value={draft} use:selectAll onblur={() => endRename(s, true, false)}
                          onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); endRename(s, true, true); } else if (e.key === 'Escape') { e.stopPropagation(); endRename(s, false, true); } }} />
                      {:else}<a class="open" href={focusHash(s.id)} onclick={(e) => show(e, s.id)}>{s.title}</a>{/if}
                      {#if s.purpose}<small class="note" title={s.purpose}>For: {s.purpose}</small>{/if}
                      <small class="dim">{#if !home.loaded}Loading...{:else if !n.total}No exercises on the Map{:else}{n.total - n.left} of {n.total} done{#if doneSince(s, rows.get(s.id)!)} · {doneSince(s, rows.get(s.id)!)} since you made it{/if}{/if} · changed {ago(s.updatedAt > (s.notesAt ?? '') ? s.updatedAt : s.notesAt!)}{s.by ? ` · made by ${s.by.name}` : ''}</small>
                      <!-- always there, so rows keep their height when progress loads and a reload lands on the same row -->
                      <span class="bar" aria-hidden="true"><i style:width="{home.loaded && n.total ? ((n.total - n.left) / n.total) * 100 : 0}%"></i></span>
                      {#if lineOf(s.notes)}<small class="note">{lineOf(s.notes)}</small>{/if}
                      {#if reopened?.id === s.id}<ReopenedLine session={s} paused={begun(s)} busy={busy || !home.loaded} onUndo={() => finishAgain(s.id)} onContinue={() => void start(s.id)} />{/if}
                      {#if refused?.id === s.id}<LinkField link={refused.link} />{/if}
                      {#if blocked?.id === s.id}<span role="alert">The browser blocked the new tab. <a class="open" href={blocked.url} target="_blank" rel="noopener">Open {blocked.title}</a></span>{/if}
                    </div>
                    <button type="button" aria-label="Show on Map: {s.title}" disabled={!home.loaded || !n.total} title={!home.loaded ? 'Loading...' : n.total ? 'Shows only the exercises of this session on the Map. It changes nothing in the session.' : 'None of its exercises are on the Map'} onclick={() => goMapFocus(s.id)}><i class="codicon codicon-map" aria-hidden="true"></i> Show on Map</button>
                    {#if s.endedAt}<button type="button" onclick={() => reopen(s)}>Reopen</button>
                    {:else}<button type="button" class="main" disabled={busy || !home.loaded} onclick={() => void start(s.id)}>{s.id === focus.active || begun(s) ? 'Continue' : 'Start'}</button>{/if}
                    <ExerciseRowMenu name={s.title} items={actions(s)} />
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        {/if}
      {/each}
    </div>
  {/if}
{/if}

<style>
  .dim { color: var(--dim); }
  button { font: inherit; padding: 4px 12px; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; cursor: pointer; }
  .main { background: #a85500; border-color: #a85500; color: #fff; }
  input { box-sizing: border-box; width: 100%; max-width: 420px; padding: 6px 8px; color: inherit; background: var(--ctl); border: 1px solid #757a80; border-radius: 4px; font: inherit; }
  button:disabled { opacity: 0.6; cursor: default; }
  .new { display: flex; flex-direction: column; gap: 8px; max-width: 420px; margin: 12px 0; }
  .new label { display: flex; flex-direction: column; gap: 4px; }
  .line { display: flex; gap: 8px; }
  select { padding: 6px 8px; color: inherit; background: var(--ctl); border: 1px solid #757a80; border-radius: 4px; font: inherit; }
  h2 { font-size: 15px; margin: 24px 0 8px; }
  .fold { padding: 0; border: 0; background: none; font-weight: inherit; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 8px; padding: 8px 0; border-top: 1px solid var(--line); }
  .what { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; overflow-wrap: anywhere; }
  .open { color: var(--accent); text-decoration: none; } .open:hover { text-decoration: underline; }
  li .codicon { font-size: 14px; vertical-align: -2px; }
  .bar { width: 160px; height: 4px; background: var(--ctl); border-radius: 2px; overflow: hidden; }
  .bar i { display: block; height: 100%; background: var(--accent); }
  .note { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
