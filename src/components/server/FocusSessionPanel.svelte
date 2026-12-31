<script lang="ts">
  // The left panel while a focus session is shown: its queue only, what comes
  // next, and leaving or finishing it. Opening is always the reader's click.
  import { tick, untrack } from 'svelte';
  import { beginTyping, canBeNext, countOf, focus, isCleared, panelNext, renameFocus, rowsOf, setFocusItems, wayBack, type FocusRow, type FocusSession } from '../../lib/focus.svelte';
  import { place } from '../../lib/learn-place.svelte';
  import { ago, fleet, home } from '../../lib/exercises-home.svelte';
  import { toClipboard } from '../../lib/clipboard';
  import { tip } from '../../lib/tip';
  import { STATE_WORDS } from '../../lib/learn-words';
  import { copyFocusLink } from '../../lib/learn-link';
  import FocusNotes from './FocusNotes.svelte';
  import LinkField from './learn/LinkField.svelte';
  import StateIcon from './learn/StateIcon.svelte';

  let { session, openId, visible, offline, onOpen, onCheck, onMenu, onArchived, onLeave, onFinish, onReopen, onSwitch, onShowOnMap, onShowOneOnMap }: {
    session: FocusSession;
    /** Node id of the exercise open in the editor. */
    openId: string | null;
    visible: boolean;
    offline: boolean;
    onOpen: (row: FocusRow) => void;
    onCheck: (row: FocusRow) => void;
    onMenu: (e: MouseEvent, row: FocusRow) => void;
    onArchived: () => void;
    onLeave: () => void;
    onFinish: (left: number) => void;
    onReopen: () => void;
    onSwitch: () => void;
    onShowOnMap: () => void;
    onShowOneOnMap: (row: FocusRow) => void;
  } = $props();

  const rows = $derived(rowsOf(session));
  const count = $derived(countOf(rows));
  const cleared = $derived(rows.filter(isCleared));
  // A pass must not hide the row being read: the open one folds away when another is opened.
  const folded = $derived(cleared.filter((r) => r.id !== openId));
  const queue = $derived(rows.filter((r) => !isCleared(r) || r.id === openId));
  const openRow = $derived(rows.find((r) => r.id === openId) ?? null);
  // An exercise that was already open when it was queued is not where the reader is in this session.
  const at = $derived(openRow && openRow.id === place.work[session.id] ? openRow.id : null);
  const currentId = $derived(at ?? wayBack(session.id, rows));
  const current = $derived(rows.find((r) => r.id === currentId) ?? null);
  const next = $derived(panelNext(session.id, rows));
  const nextHost = $derived(next && !next.here && !next.start?.main ? next.away.find((a) => a.url)?.host : null);
  const skipped = $derived(queue.filter((r) => r.away.length > 0 && !r.here && !canBeNext(r)));
  const doneHosts = $derived([...new Set(cleared.flatMap((r) => (r.state === 'unconfirmed' && r.doneOn ? [r.doneOn] : [])))]);
  // Made after the session started, or left out of it. Only a set can be read without the Map's data.
  const more = $derived(session.source.kind !== 'set' ? [] : [...new Set(
    home.items.filter((i) => !i.missing && i.topic === session.source.id).map((i) => `ex:${i.topic}/${i.name}`),
  )].filter((id) => !session.items.includes(id)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));

  let showCleared = $state(false);
  let menuOpen = $state(false);
  let renaming = $state(false);
  let draft = $state('');
  let copied = $state('');
  let refused = $state<string | null>(null);
  let root: HTMLElement;

  function rename() { menuOpen = false; beginTyping(session.id, 'title'); draft = session.title; renaming = true; }
  function endRename(save: boolean) {
    if (!renaming) return;
    renaming = false;
    if (save && draft.trim() && draft.trim() !== session.title) void renameFocus(session.id, draft);
  }
  const focusField = (el: HTMLInputElement) => { el.focus(); el.select(); };

  // Follow the current exercise, never a refresh of the same rows.
  $effect(() => {
    if (!visible || !currentId || !session.id) return;
    void tick().then(() => root?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' }));
  });
  $effect(() => { void session.id; untrack(() => { renaming = false; menuOpen = false; showCleared = false; refused = null; }); });
  $effect(() => {
    if (!menuOpen) return;
    const close = () => { menuOpen = false; };
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  });

  const wordOf = (r: FocusRow) => ({
    passed: 'Passed', 'self-marked': 'Marked done', unconfirmed: `Done on ${r.doneOn || 'another host'}`, progress: 'In progress', new: 'Not started',
    archived: 'Archived', missing: 'Not found on any host', unknown: 'Looking on other hosts...',
  })[r.state];
  const STATE_KEY = { passed: 'passed', 'self-marked': 'marked', unconfirmed: 'done', progress: 'progress', new: 'new', archived: 'archived', missing: 'missing' } as const;
  const meansOf = (r: FocusRow) => (r.state === 'unknown' ? 'Not found on this host. Your other hosts are still being asked.' : STATE_WORDS[STATE_KEY[r.state]].means);
  async function copyLink() {
    const id = session.id;
    const link = await copyFocusLink(id, session.title);
    if (id === session.id) refused = link;
  }
  async function copyPath(r: FocusRow) {
    if (await toClipboard(r.away[0].path)) copied = r.id;
  }
  const remove = (r: FocusRow) => void setFocusItems(session.id, session.items.filter((id) => id !== r.id));
</script>

{#snippet line(r: FocusRow)}
  {@const far = !r.here && r.away.length > 0}
  {@const url = r.away.find((a) => a.url)}
  {@const full = `${r.title}. ${meansOf(r)} Folder: ${r.id.slice(3)}`}
  {@const shut = !r.here && !url && !r.start?.main}
  <li class="fr" class:cur={r.id === currentId}>
    <button type="button" class="fr-open state" class:cleared={isCleared(r)} aria-current={r.id === currentId ? 'true' : undefined} title={shut ? full : undefined} use:tip={shut ? null : full}
      disabled={shut} onclick={() => onOpen(r)} oncontextmenu={(e) => { e.preventDefault(); if (r.here) onMenu(e, r); }}>
      <StateIcon state={r.state} />
      <span>{r.title}</span>
      <small>{r.setTitle} · {wordOf(r)}{far ? ` · on ${(url ?? r.away[0]).host}` : ''}</small>
    </button>
    {#if r.id === currentId && r.here?.inWorkspace && !session.endedAt}
      <button type="button" class="fb" disabled={offline} aria-label="Check solution" use:tip={'The grader agent reads your saved work in this exercise and answers with a pass or a hint.'} onclick={() => onCheck(r)}>Check</button>
    {:else if r.start?.main}
      <button type="button" class="fb" disabled={offline} use:tip={r.start.line} onclick={() => onOpen(r)}>Do it here</button>
    {:else if far && url}
      <button type="button" class="fb" use:tip={'This exercise is on another host. It opens there, in a new tab.'} onclick={() => onOpen(r)}>Open on {url.host}</button>
    {:else if far}
      <button type="button" class="fb" use:tip={`${r.title}. This exercise is on ${r.away[0].host}, which has no address to open. Copies its folder path.`} onclick={() => copyPath(r)}>{copied === r.id ? 'Copied' : 'Copy path'}</button>
    {:else if r.state === 'archived'}
      <button type="button" class="fb" use:tip={'Its folder was deleted. Sync kept a copy you can read or restore.'} onclick={onArchived}>Read or restore</button>
    {:else if r.state === 'missing'}
      <button type="button" class="fb" use:tip={'Takes it off this list only. No files are deleted.'} onclick={() => remove(r)}>Remove from session</button>
    {/if}
  </li>
{/snippet}

<section class="fview" aria-label="Focus session" bind:this={root}>
  <div class="fsec">
    <small>{session.endedAt ? 'Finished session' : 'Focus session'}</small>
    <div class="fline fhead">
      {#if renaming}
        <input class="ftext" aria-label="Session title" maxlength="300" bind:value={draft} use:focusField onblur={() => endRename(true)}
          onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); endRename(true); } else if (e.key === 'Escape') { e.stopPropagation(); endRename(false); } }} />
      {:else}
        <button type="button" class="ftitle" title={`${session.title}\nClick to rename`} onclick={rename} onkeydown={(e) => { if (e.key === 'F2') { e.preventDefault(); rename(); } }}>{session.title}</button>
      {/if}
      {#if session.endedAt}<button type="button" class="fb" use:tip={'Makes this session active again, with the same exercises and notes.'} onclick={onReopen}>Reopen</button>{/if}
      <button type="button" class="fb" use:tip={session.endedAt ? 'Goes back to your exercise sets. The session stays on the Focus sessions page.' : 'Hides this session. Its list, notes and progress are kept, so you can resume it.'} onclick={onLeave}>{session.endedAt ? 'Close' : 'Leave'}</button>
      <div class="fmenu-at">
        <button type="button" class="fb" aria-label="More actions" use:tip={'Rename, share, switch or finish this session.'} aria-expanded={menuOpen} onclick={(e) => { e.stopPropagation(); menuOpen = !menuOpen; }}>...</button>
        {#if menuOpen}
          <div class="fmenu" role="menu">
            <button type="button" role="menuitem" title="Give this session another name" onclick={rename}>Rename</button>
            {#if current}<button type="button" role="menuitem" title={`See where "${current.title}" belongs in your skills`} onclick={() => onShowOneOnMap(current)}>Show this exercise on Map</button>{/if}
            <button type="button" role="menuitem" title="Copy an address that opens this session" onclick={() => void copyLink()}>Copy link</button>
            <button type="button" role="menuitem" title="Pick another one on the Focus sessions page" onclick={onSwitch}>Switch session</button>
            {#if !session.endedAt}<button type="button" role="menuitem" use:tip={'Ends the session. Your work, notes and results are kept, and you can reopen it.'} onclick={() => onFinish(count.left)}>Finish session</button>{/if}
          </div>
        {/if}
      </div>
    </div>
    {#if refused}<LinkField link={refused} />{/if}
    {#if count.total}
      <div class="fbar" aria-hidden="true"><i style="width: {(count.passed / count.total) * 100}%"></i><b style="width: {(count.selfMarked / count.total) * 100}%"></b></div>
    {/if}
    <div class="fline">
      <span class="fgrow">{#if count.total}{count.passed} of {count.total} passed{count.selfMarked ? `, ${count.selfMarked} marked done` : ''}{count.unconfirmed ? `, ${count.unconfirmed} done on ${doneHosts.join(', ') || 'another host'}` : ''}{/if}</span>
      <button type="button" class="fb" aria-label="Show this session on Map" disabled={!count.total} title={count.total ? 'Shows only the exercises of this session on the Map. It changes nothing in the session.' : 'None of its exercises are on the Map'} onclick={onShowOnMap}><i class="codicon codicon-map ci-inline" aria-hidden="true"></i> Show on Map</button>
    </div>
    {#if fleet.enabled && fleet.error}<small>Other hosts not reachable.{fleet.settings?.lastPush?.at ? ` Last synced ${ago(fleet.settings.lastPush.at)}.` : ''}</small>{/if}
  </div>

  {#key session.id}<FocusNotes {session} />{/key}

  <ul class="flist">
    {#if folded.length}
      <li><button type="button" class="ffold" aria-expanded={showCleared} use:tip={'Shows or hides the exercises of this session that are done.'} onclick={() => (showCleared = !showCleared)}>{showCleared ? '▾' : '▸'} {folded.length} done</button></li>
      {#if showCleared}{#each folded as r (r.id)}{@render line(r)}{/each}{/if}
    {/if}
    {#each queue as r (r.id)}{@render line(r)}{/each}
  </ul>

  {#if !session.endedAt}
    <div class="fsec fnext">
      {#if more.length}
        <div class="fline"><span class="fgrow">{more.length} new in this exercise set.</span>
          <button type="button" class="fb" onclick={() => void setFocusItems(session.id, [...session.items, ...more.slice(0, 20)])}>{more.length > 20 ? 'Add the next 20' : 'Add'}</button></div>
      {/if}
      {#each skipped as r (r.id)}<small class="ftwo" title={r.title}>Next skips one that is only on {r.away[0].host}, which has no address: {r.title}</small>{/each}
      {#if count.total === 0 || count.left === 0}
        <div class="fline">
          <span class="fgrow">{count.total === 0 ? (session.items.length ? 'Nothing left in this session.' : 'No exercises yet. An agent can build one.')
            : count.selfMarked || count.unconfirmed ? `All done: ${[`${count.passed} passed`, count.selfMarked && `${count.selfMarked} marked done`, count.unconfirmed && `${count.unconfirmed} done on another host`].filter(Boolean).join(', ')}`
            : `All ${count.total} passed`}</span>
          <button type="button" class="fb go" use:tip={'Ends the session. Your work, notes and results are kept, and you can reopen it.'} onclick={() => onFinish(0)}>Finish session</button>
        </div>
      {:else if next}
        <div class="fline">
          <span class="fgrow ftwo" title={next.title}>{openRow && isCleared(openRow) ? `${wordOf(openRow)}. ` : ''}Next{nextHost ? ` on ${nextHost}` : ''}: {next.title}</span>
          <button type="button" class="fb go" disabled={offline || !!focus.error} use:tip={next.start?.main ? `${next.title}. ${next.start.line} This makes it on this computer and opens it.` : `${next.title}. Opens the next exercise that is not done. It does not mark this one.`} onclick={() => onOpen(next)}>Next</button>
        </div>
      {/if}
    </div>
  {:else}
    <div class="fsec fnext">This session is finished. Reopen it to go on, or close it to pick another exercise.</div>
  {/if}
</section>
