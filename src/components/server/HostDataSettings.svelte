<script lang="ts">
  // Which exercise folders this host leaves out, and taking this host's data out
  // of the sync service. Shown in the Settings tab and on the home's Sync page.
  import { onMount, tick, untrack } from 'svelte';
  import { ago, fleet, loadFleet } from '../../lib/exercises-home.svelte';
  import { fetchHostData, hostAsk, ignoreFolder, previewFolder, removeHostData, unignoreFolder, HOST_ENTRIES, type FolderPreview, type HostInfo, type HostPart } from '../../lib/host-data.svelte';

  let { active = true, answers = false, query = '', visible = $bindable(true), onChanged }: {
    // Loading asks the sync service, so a hidden page does not.
    active?: boolean;
    // The home's page answers the palette and menu entries; the Settings tab does not.
    answers?: boolean;
    query?: string;
    // Whether the query leaves this section on the page.
    visible?: boolean;
    onChanged?: () => void;
  } = $props();

  let info = $state<HostInfo | null>(null);
  let loadError = $state('');
  let folder = $state('');
  let busy = $state<'' | 'preview' | 'ignore' | 'unignore' | 'ask' | 'remove'>('');
  let note = $state('');
  let noteBad = $state(false);
  let removeNote = $state('');
  let preview = $state<FolderPreview | null>(null);
  let dialogError = $state('');
  let previewDialog: HTMLDialogElement;
  let removeDialog: HTMLDialogElement;
  let ignoredHead = $state<HTMLElement | null>(null);
  let removeHead = $state<HTMLElement | null>(null);
  let removeButton = $state<HTMLButtonElement | null>(null);
  // Where the focus goes back to when a dialog closes.
  let opener: HTMLElement | null = null;

  const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  const text = (e: unknown) => String((e as Error)?.message ?? e);
  const bare = (url: string) => url.trim().replace(/\/+$/, '');

  let seq = 0;
  async function load() {
    const mine = ++seq;
    try {
      const r = await fetchHostData();
      if (mine === seq) { info = r; loadError = ''; }
    } catch (e) {
      if (mine === seq) loadError = text(e);
    }
  }
  // Saving the sync form or a change on the server reloads `fleet`; this follows it.
  $effect(() => {
    void fleet.settings;
    if (active) untrack(() => void load());
  });
  // The rows of an ignored folder leave the service later, with a push; the server says when.
  $effect(() => {
    if (!active) return;
    const on = () => void loadFleet();
    window.addEventListener('gmd:exercises', on);
    return () => window.removeEventListener('gmd:exercises', on);
  });
  // Back with a dialog open: hidden with its page, it would still block every click.
  $effect(() => {
    if (!active) { previewDialog.close(); removeDialog.close(); }
  });
  // A removal still running (started before a reload, or in another window) ends without a message here.
  $effect(() => {
    if (!info?.removal?.running || busy === 'remove') return;
    const timer = setTimeout(() => void load().then(() => { if (!info?.removal?.running) refresh(); }), 1500);
    return () => clearTimeout(timer);
  });
  function refresh() {
    void loadFleet();
    onChanged?.();
  }

  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return !q || `exercises.ignoredFolders ${HOST_ENTRIES.map(([, label]) => label).join(' ')} exercise sync`.toLowerCase().includes(q);
  });
  $effect(() => { visible = shown; });

  // Svelte does not write the autofocus attribute, so showModal would focus the list of exercises.
  function open(dialog: HTMLDialogElement) {
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-cancel]')?.focus();
  }

  // ---- ignored folders
  async function openPreview(target: string, from: HTMLElement | null) {
    if (!target.trim() || busy) return;
    opener = from;
    busy = 'preview'; note = '';
    try {
      preview = await previewFolder(target.trim());
      dialogError = '';
      busy = ''; // Cancel is disabled while busy, and a disabled button takes no focus
      await tick();
      if (active) open(previewDialog);
    } catch (e) {
      note = text(e); noteBad = true;
    } finally { busy = ''; }
  }
  async function confirmIgnore() {
    if (!preview) return;
    busy = 'ignore'; dialogError = '';
    try {
      const gone = preview.total;
      info = await ignoreFolder(preview.folder);
      note = `Ignored ${preview.folder}. ${n(gone, 'exercise')} left the lists.`; noteBad = false;
      folder = '';
      opener = ignoredHead;
      previewDialog.close();
      refresh();
    } catch (e) {
      dialogError = text(e);
    } finally { busy = ''; }
  }
  async function unignore(f: string, count: number) {
    busy = 'unignore'; note = '';
    try {
      info = await unignoreFolder(f);
      note = `${f} is no longer ignored. ${n(count, 'exercise')} came back.`; noteBad = false;
      refresh();
    } catch (e) {
      note = text(e); noteBad = true;
    } finally {
      busy = '';
      await tick();
      ignoredHead?.focus();
    }
  }
  const noCopy = $derived(preview?.items.filter((i) => !i.archived && i.copyOf.length === 0) ?? []);
  const withCopy = $derived(preview?.items.filter((i) => i.archived || i.copyOf.length > 0) ?? []);
  // Without an answer from the service nobody knows what other hosts have.
  const copiesKnown = $derived(!!preview?.sync.configured && !preview.sync.error);

  // ---- remove this host's data
  const pending = $derived(info?.removal ?? null);
  const renamed = $derived(!!pending && !!info && pending.host !== info.sync.host);
  const whyNot = $derived.by(() => {
    if (!info) return '';
    if (!info.sync.configured) return `Not available: ${info.sync.error ?? 'no sync service is set up'}.`;
    if (!info.sync.error && !info.sync.known) return `Nothing is stored for ${info.sync.host} in the sync service.`;
    return '';
  });
  async function askRemove(from: HTMLElement | null) {
    if (busy) return;
    opener = from;
    busy = 'ask';
    // The dialog names counts, so they are read again right before it opens.
    await load();
    busy = '';
    await tick();
    if (!active || !info || loadError || whyNot || pending) return;
    removeNote = ''; dialogError = '';
    open(removeDialog);
  }
  async function remove(host: string) {
    busy = 'remove'; dialogError = ''; removeNote = '';
    try {
      const r = await removeHostData(host);
      if (r.ok) {
        const d = r.deleted ?? {};
        const parts = [d.exercises !== undefined && n(d.exercises, 'exercise entry', 'exercise entries'), d.copies && n(d.copies, 'exercise copy', 'exercise copies'), d.links && n(d.links, 'roadmap link')].filter(Boolean);
        removeNote = `Done. Sync is off on this host, and its data is gone from the sync service${parts.length ? `: ${parts.join(', ')} removed` : ''}.`;
      }
      await load();
      opener = removeHead;
      if (removeDialog.open) removeDialog.close();
      else removeHead?.focus();
      refresh();
    } catch (e) {
      // Refused or no answer: the page then shows what the server remembers.
      dialogError = text(e);
      await load();
      refresh();
    } finally { busy = ''; }
  }

  function back() {
    const to = opener?.isConnected && !(opener as HTMLButtonElement).disabled ? opener : removeHead;
    opener = null;
    to?.focus();
  }

  // ---- the palette and menu entries
  $effect(() => {
    const part = hostAsk.part;
    if (!answers || !active || !part || (!info && !loadError)) return;
    hostAsk.part = null;
    untrack(() => void answer(part));
  });
  async function answer(part: HostPart) {
    await tick();
    const head = part === 'ignored' ? ignoredHead : removeHead;
    head?.scrollIntoView({ block: 'start' });
    head?.focus({ preventScroll: true });
    if (part === 'remove') await askRemove(removeButton);
  }
  onMount(() => { if (answers && !fleet.settings) void loadFleet(); });
</script>

<div class="host-data" hidden={!shown}>
  <section aria-labelledby={answers ? 'hd-ignored' : 'hd-ignored-set'}>
    <h2 data-cat="host-data" id={answers ? 'hd-ignored' : 'hd-ignored-set'} tabindex="-1" bind:this={ignoredHead}>Ignored folders</h2>
    <p class="muted">Exercises in these folders stay out of the lists and out of sync on this host. Their files and progress are kept.</p>
    {#if loadError}<p class="bad" role="alert">Could not load this: {loadError} <button type="button" onclick={() => void load()}>Try again</button></p>
    {:else if !info}<p class="muted">Loading…</p>{/if}
    {#if info}
      {#if info.ignored.length}
        <ul class="rows">
          {#each info.ignored as f (f.folder)}
            <li>
              <span class="what"><code>{f.folder}</code><small>{f.exists ? n(f.count, 'exercise') : 'Folder not found'}</small></span>
              <button type="button" disabled={!!busy} aria-label="Remove {f.folder} from the ignored folders" title="Its exercises come back" onclick={() => void unignore(f.folder, f.count)}>Remove</button>
            </li>
          {/each}
        </ul>
      {:else}<p class="muted">No folder is ignored.</p>{/if}
      <form onsubmit={(e) => { e.preventDefault(); void openPreview(folder, e.currentTarget.querySelector('input')); }}>
        <input aria-label="Folder to ignore" bind:value={folder} placeholder="/full/path or ~/path" spellcheck="false" autocomplete="off" />
        <button type="submit" disabled={!!busy || !folder.trim()}>{busy === 'preview' ? 'Looking…' : 'Preview'}</button>
      </form>
      {#if note}<p class:bad={noteBad} role="status">{note}</p>{/if}
      {#if info.suggestions.length}
        <h3>Suggested</h3>
        <ul class="rows">
          {#each info.suggestions as s (s.folder)}
            <li>
              <span class="what"><code>{s.folder}</code><small>{s.copies} of {n(s.total, 'exercise')} here are copies of ones {s.hosts.join(', ')} already {s.hosts.length === 1 ? 'syncs' : 'sync'}</small></span>
              <button type="button" disabled={!!busy} aria-label="Preview ignoring {s.folder}" onclick={(e) => void openPreview(s.folder, e.currentTarget)}>Preview</button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </section>

  <section aria-labelledby={answers ? 'hd-remove' : 'hd-remove-set'}>
    <h2 id={answers ? 'hd-remove' : 'hd-remove-set'} tabindex="-1" bind:this={removeHead}>This host's data in the cloud</h2>
    {#if info}
      {#if pending}
        <div class="failed" role="alert">
          {#if pending.running || busy === 'remove'}<p>Removing the data of {pending.host}…</p>
          {:else}
            <p><b>The removal of {pending.host} is not finished.</b> Sync is off on this host, but some of its data may still be in the sync service.</p>
            <p class="bad">{pending.error ?? 'Unknown error'} <small>({ago(pending.at)})</small></p>
            {#if renamed}<p>This host is now called {info.sync.host}. Set the host name back to {pending.host} in the sync settings to finish.</p>
            {:else}<button type="button" class="del" disabled={!!busy} onclick={() => void remove(pending.host)}>Try again</button>{/if}
          {/if}
          {#if dialogError && dialogError !== pending.error}<p class="bad">{dialogError}</p>{/if}
        </div>
      {:else}
        <p class="muted">{#if !info.sync.error && info.sync.known}The sync service holds {n(info.sync.rows, 'exercise entry', 'exercise entries')} for {info.sync.host}. Sync is {info.sync.enabled ? 'on' : 'off'}.{:else if info.sync.configured && info.sync.error}The sync service did not answer: {info.sync.error}{/if}</p>
        <button type="button" class="ask" bind:this={removeButton} disabled={!!busy || !!whyNot} aria-describedby={whyNot ? (answers ? 'hd-why' : 'hd-why-set') : undefined} onclick={(e) => void askRemove(e.currentTarget)}>Unsync and remove this host's exercise data from cloud</button>
        {#if whyNot && !removeNote}<p class="muted" id={answers ? 'hd-why' : 'hd-why-set'}>{whyNot}</p>{/if}
      {/if}
      {#if removeNote}<p role="status">{removeNote}</p>{/if}
    {/if}
  </section>
</div>

<dialog bind:this={previewDialog} aria-label="Preview of ignoring a folder" oncancel={(e) => { if (busy) e.preventDefault(); }} onclose={back}>
  {#if preview}
    <h2>Ignore this folder?</h2>
    <p><code>{preview.folder}</code></p>
    {#if preview.alreadyIgnored}<p class="warn">This folder is already ignored.</p>{/if}
    {#if !preview.exists}<p class="warn">Folder not found on this host.</p>{/if}
    {#if preview.holdsRoot}<p class="warn">The folder this editor serves is inside it, so every exercise here goes, and new ones will not show either.</p>{/if}
    <p>{preview.total ? `${n(preview.total, 'exercise')} would leave the lists on this host.` : 'No exercise in the lists is in this folder.'}
      {#if preview.total && copiesKnown}{preview.copies} of them {preview.copies === 1 ? 'is' : 'are'} also on another host.{/if}</p>
    {#if preview.total && !copiesKnown}<p class="warn">It is not known which of them other hosts have: {preview.sync.error ?? 'no sync service is set up'}.</p>
    {:else if noCopy.length}<p class="warn">{n(noCopy.length, 'exercise has', 'exercises have')} NO copy on another host. {noCopy.length === 1 ? 'It is' : 'They are'} first in the list.</p>{/if}
    {#if preview.items.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <ul class="items" tabindex="0" aria-label="Exercises that would go">
        {#each [...noCopy, ...withCopy] as i (i.id)}
          <li title={i.path}>{i.topic} / {i.name}{#if i.archived} <small>(archived)</small>{/if}
            {#if i.copyOf.length}<small>Also on {i.copyOf.join(', ')}</small>{:else if copiesKnown}<small class="warn">No copy on another host</small>{/if}</li>
        {/each}
      </ul>
    {/if}
    {#if copiesKnown}
      <p>{#if !preview.sync.rows}Nothing of it is stored in the sync service.
        {:else}{n(preview.sync.rows, 'entry', 'entries')} of {preview.sync.host} {preview.sync.rows === 1 ? 'goes' : 'go'} from the sync service {preview.sync.enabled ? 'now' : 'the next time this host syncs (sync is off)'}.{/if}</p>
      {#if preview.archivedKept}<p>{n(preview.archivedKept, 'archived exercise')} from this folder {preview.archivedKept === 1 ? 'stays' : 'stay'} in the sync service, because no other host has a copy.</p>{/if}
    {/if}
    <p>The files and your progress stay on this host. Remove the folder from the ignored list to bring the exercises back.</p>
    {#if dialogError}<p class="bad" role="alert">{dialogError}</p>{/if}
  {/if}
  <div class="btns">
    <button type="button" data-cancel disabled={!!busy} onclick={() => previewDialog.close()}>Cancel</button>
    <button type="button" class="go" disabled={!!busy || !preview || preview.alreadyIgnored} onclick={() => void confirmIgnore()}>{busy === 'ignore' ? 'Ignoring…' : 'Ignore this folder'}</button>
  </div>
</dialog>

<dialog bind:this={removeDialog} aria-label="Unsync and remove this host's exercise data from cloud" oncancel={(e) => { if (busy) e.preventDefault(); }} onclose={back}>
  {#if info}
    {@const s = info.sync}
    <h2>Remove the cloud data of {s.host}?</h2>
    {#if s.cloudOpenUrl && bare(s.cloudOpenUrl) !== bare(s.openUrl)}
      <p class="warn">Two machines may share the name {s.host}. The sync service has it at <code>{s.cloudOpenUrl}</code>; this host {#if s.openUrl}is <code>{s.openUrl}</code>{:else}has no address set{/if}. If they are two machines, the data of both goes.</p>
    {/if}
    <p><b>This goes from the sync service:</b></p>
    <ul class="plain">
      {#if s.error}<li class="warn">Everything stored for {s.host}. The service did not answer, so the counts are unknown: {s.error}</li>
      {:else}
        <li>{n(s.rows, 'exercise entry', 'exercise entries')} of {s.host}{s.archived ? `, ${s.archived} of them archived` : ''}</li>
        {#if s.lastCopies}<li class="warn">{s.lastCopies === 1 ? '1 archived exercise has its last copy there. Its finish dates and the option to restore it go too' : `${s.lastCopies} archived exercises have their last copy there. Their finish dates and the option to restore them go too`}.</li>{/if}
      {/if}
      <li>Links from roadmap items to this host's copies</li>
    </ul>
    <p><b>This stays:</b></p>
    <ul class="plain">
      <li>The files and progress on this host</li>
      <li>The entries of other hosts{s.otherHosts.length ? ` (${s.otherHosts.join(', ')})` : ''}</li>
    </ul>
    <p>Sync {s.enabled ? 'goes off' : 'stays off'} on this host.</p>
    {#if dialogError}<p class="bad" role="alert">{dialogError}</p>{/if}
    {#if busy === 'remove'}<p role="status">Removing… this can take a minute.</p>{/if}
    <div class="btns">
      <button type="button" data-cancel disabled={!!busy} onclick={() => removeDialog.close()}>Cancel</button>
      <button type="button" class="del" disabled={!!busy} onclick={() => void remove(s.host)}>{busy === 'remove' ? 'Removing…' : 'Unsync and remove'}</button>
    </div>
  {/if}
</dialog>

<style>
  .host-data, dialog { --hd-edge: var(--edge, #3c3c3c); --hd-dim: var(--dim, #a0a0a0); --hd-ctl: var(--ctl, #2a2c2e); --hd-accent: var(--accent, #58a6ff); }
  section { margin-top: 26px; max-width: 760px; scroll-margin-top: 48px; }
  h2 { font-size: 15px; margin: 0 0 6px; scroll-margin-top: 48px; } h2:focus { outline: none; }
  h3 { font-size: 13px; margin: 14px 0 6px; } p { margin: 8px 0; }
  .muted, small { color: var(--hd-dim); } small { font-size: 12px; } .bad { color: #f48771; } .warn, small.warn { color: #f0b070; }
  code { font-family: var(--mono, monospace); font-size: 12px; overflow-wrap: anywhere; }
  ul { margin: 0; padding: 0; list-style: none; }
  .rows { border: 1px solid var(--hd-edge); border-radius: 4px; }
  .rows li { display: flex; align-items: center; gap: 12px; padding: 6px 10px; } .rows li + li { border-top: 1px solid var(--hd-edge); }
  .what { flex: 1; min-width: 0; } .what small { display: block; }
  form { display: flex; gap: 8px; margin-top: 10px; } input { flex: 1; min-width: 0; font: inherit; background: var(--hd-ctl); color: inherit; border: 1px solid var(--hd-edge); border-radius: 4px; padding: 4px 8px; }
  button { font: inherit; background: var(--hd-ctl); color: inherit; border: 1px solid var(--hd-edge); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--hd-accent); } button:disabled { opacity: 0.6; cursor: default; }
  button:focus-visible, input:focus-visible, .items:focus-visible { outline: 2px solid var(--hd-accent); outline-offset: 1px; }
  .failed { border: 1px solid #b3261e; border-radius: 4px; padding: 4px 12px 10px; }
  dialog { width: min(540px, calc(100vw - 32px)); box-sizing: border-box; max-height: 85vh; overflow: auto; background: #252526; color: #d0d0d0; border: 1px solid #555; border-radius: 6px; padding: 16px 18px; font-size: 13px; }
  dialog::backdrop { background: rgb(0 0 0 / 0.5); }
  .items { max-height: 240px; overflow: auto; border: 1px solid #383838; border-radius: 4px; }
  .items li { padding: 5px 10px; overflow-wrap: anywhere; } .items li + li { border-top: 1px solid #383838; } .items small { margin-left: 6px; }
  .plain { list-style: disc; padding-left: 20px; } .plain li { margin: 4px 0; }
  .btns { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
  .del { background: #b3261e; border-color: #b3261e; color: #fff; } .go { background: #0e639c; border-color: #0e639c; color: #fff; }
</style>
