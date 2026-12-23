<script lang="ts">
  // The page of one focus session (#focus=<id>). Opening it only shows the session:
  // the active one is shared by every host, so it changes on a click here, never on load.
  import { onMount } from 'svelte';
  import { canBeNext, countOf, focus, isCleared, loadFocus, nextOf, reopenFocus, resumeFocus, rowsOf, type FocusRow } from '../../../lib/focus.svelte';
  import { exerciseUrl, fleet, goPage, home, loadFleet, loadHome, openFromHome } from '../../../lib/exercises-home.svelte';
  import { copyFocusLink } from '../../../lib/learn-link';
  import FocusNotes from '../FocusNotes.svelte';
  import LinkField from './LinkField.svelte';

  let { id, folder }: { id: string; folder: string } = $props();

  const session = $derived(focus.sessions[id] ?? null);
  const rows = $derived(session ? rowsOf(session) : []);
  const count = $derived(countOf(rows));
  const active = $derived(focus.active === id);
  const begun = $derived(active || rows.some((r) => isCleared(r) || r.state === 'progress'));
  let busy = $state(false);
  let refused = $state<{ id: string; link: string } | null>(null);
  let blocked = $state<{ id: string; url: string; title: string } | null>(null);

  onMount(() => { void loadFocus(); void loadHome(folder); void loadFleet(); });

  const wordOf = (r: FocusRow) => ({
    passed: 'Passed', 'self-marked': 'Marked done', unconfirmed: `Done on ${r.doneOn || 'another host'}`, progress: 'In progress', new: 'Not started',
    archived: 'Archived', missing: 'Not found on any host', unknown: 'Looking on other hosts...',
  })[r.state];
  const urlOf = (r: FocusRow) => (r.here ? exerciseUrl(r.here) : r.away.find((a) => a.url)?.url ?? null);

  async function start() {
    const of = id;
    busy = true;
    blocked = null;
    try {
      await resumeFocus(of);
      const next = () => { const now = rowsOf(focus.sessions[of]); return now.find((r) => r.id === nextOf(now)); };
      if (!next()?.here) await loadFleet();
      const row = next();
      // The reader may have moved to another session while this waited.
      if (!row || id !== of) return;
      if (row.here?.inWorkspace) return openFromHome(row.here.path);
      const url = urlOf(row);
      if (!url) return;
      const tab = window.open(url, '_blank');
      if (tab) tab.opener = null;
      else blocked = { id: of, url, title: row.title };
    } finally { busy = false; }
  }
  async function copy() {
    const of = id;
    const link = await copyFocusLink(of, session!.title);
    refused = link ? { id: of, link } : null;
  }
</script>

{#if session}
  <p class="dim">{session.endedAt ? 'Finished' : active ? 'Active' : 'Not active'}{#if count.total}. {count.passed} of {count.total} passed{count.selfMarked ? `, ${count.selfMarked} marked done` : ''}{count.unconfirmed ? `, ${count.unconfirmed} done on another host` : ''}{/if}</p>
  <div class="acts">
    {#if session.endedAt}
      <button type="button" class="main" onclick={() => void reopenFocus(id)}>Reopen</button>
    {:else}
      <button type="button" class="main" disabled={busy || !home.loaded} onclick={() => void start()}>{begun ? 'Continue' : 'Start'}</button>
    {/if}
    <button type="button" onclick={() => void copy()}>Copy link</button>
  </div>
  {#if refused?.id === id}<LinkField link={refused.link} />{/if}
  {#if blocked?.id === id}<p role="alert">The browser blocked the new tab. <a href={blocked.url} target="_blank" rel="noopener">Open {blocked.title}</a></p>{/if}
  {#if focus.saveError}<p role="alert">Not saved yet: {focus.saveError}</p>{/if}

  <div class="notebox">{#key id}<FocusNotes {session} />{/key}</div>

  <h2>Exercises</h2>
  {#if !home.loaded && !home.error}<p class="dim">Loading...</p>
  {:else if !rows.length}<p class="dim">No exercises in this session yet.</p>
  {:else}
    <ul>
      {#each rows as r (r.id)}
        {@const url = urlOf(r)}
        {@const far = r.here ? null : (r.away.find((a) => a.url) ?? r.away[0] ?? null)}
        <li>
          {#if r.here?.inWorkspace}<button type="button" class="open" onclick={() => openFromHome(r.here!.path)}>{r.title}</button>
          {:else if url}<a href={url} target="_blank" rel="noopener">{r.title}</a>
          {:else}<span>{r.title}</span>{/if}
          <small class="dim">{r.setTitle}. {wordOf(r)}{far ? `. Only on ${far.host}${far.url ? '' : ', which has no address'}` : ''}</small>
        </li>
      {/each}
    </ul>
    {#if !session.endedAt && count.left > 0 && !rows.some(canBeNext)}<p class="dim">Nothing left in this session can be opened from here.</p>{/if}
  {/if}
{:else if !focus.available}
  <p>This server has no focus sessions.</p>
{:else if focus.error}
  <p role="alert">Could not load the session: {focus.error} <button type="button" onclick={() => void loadFocus()}>Try again</button></p>
{:else if focus.loaded}
  <p>This session is not on this host. It may have been deleted, or sync has not brought it yet.</p>
  <p class="dim">{!fleet.enabled ? 'Sync is off on this host.' : fleet.error ? `Sync has a problem: ${fleet.error}` : 'Sync is on. The session shows here as soon as it arrives.'}</p>
  <div class="acts">
    <button type="button" onclick={() => void loadFocus()}>Look again</button>
    <button type="button" onclick={() => goPage('sync')}>Open Sync</button>
    <button type="button" onclick={() => goPage('exercises')}>Exercises page</button>
  </div>
{:else}<p class="dim">Loading...</p>{/if}

<style>
  .dim { color: var(--dim); }
  .acts { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
  button { font: inherit; padding: 4px 12px; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; }
  .main { background: #a85500; border-color: #a85500; color: #fff; }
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
  li { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 8px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
  .open { padding: 0; border: 0; background: none; text-align: left; }
  .open, a { color: var(--accent); } .open:hover, a:hover { text-decoration: underline; }
</style>
