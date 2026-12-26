<script lang="ts">
  import { follow, read } from '../../lib/live';
  import { untrack } from 'svelte';
  import TerminalPanel from './TerminalPanel.svelte';
  import NewChatDialog from './NewChatDialog.svelte';
  import { teach } from '../../lib/teach.svelte';
  import { titleOf } from '../../lib/exercises-home.svelte';

  // Chat view of the right panel: the lists of chats above, the one on screen
  // below. The rows are the switcher. `startDir` prefills the New chat form.
  let { visible = true, folder = '', startDir = '' }: { visible?: boolean; folder?: string; startDir?: string } = $props();

  // A conversation file on disk, running or not.
  type Saved = {
    sessionId: string; ts: string; verdict: string | null;
    cwd: string; exercise: string; topic: string; inWorkspace: boolean;
  };
  // A chat the server can show now. `created` is unix seconds.
  type Session = {
    id: string; mode: 'tmux' | 'direct'; name: string; title: string; pid: number; created: number;
    origin: 'grading' | 'panel' | 'elsewhere'; cwd: string; cwdLabel?: string; inWorkspace: boolean;
    exercise: { path: string; name: string; topic: string } | null; resume: string | null;
    state: 'running' | 'idle' | 'ended'; ended: { status: number | null; text: string } | null;
    viewers?: number; ours?: number;
  };
  type Row = { key: string; title: string; sub: string; tip: string; at: number; here: boolean; session: Session | null; saved: Saved | null };

  let saved = $state<Saved[]>([]);
  let sessions = $state<Session[]>([]);
  let hidden = $state(0);
  let noTmux = $state(false);
  let ready = $state(false);
  let savedError = $state('');
  let pollError = $state('');
  let actionError = $state('');
  let loading = $state(false);
  let forming = $state(false);
  let showAll = $state(false);
  let expanded = $state<string | null>(null);
  let activeId = $state<string | null>(null);
  let panel: ReturnType<typeof TerminalPanel> | undefined = $state();
  const listed = $derived(teach.settings['exercises.enabled']);

  const FOLD_KEY = 'ghmd.chat.fold';
  const SAVED_SHOWN = 5;
  function storedFold(): { grading: boolean; other: boolean } {
    try { return { grading: false, other: false, ...JSON.parse(localStorage.getItem(FOLD_KEY) ?? '{}') }; }
    catch { return { grading: false, other: false }; }
  }
  let fold = $state(storedFold());
  function setFold(which: 'grading' | 'other', value: boolean) {
    fold[which] = value;
    try { localStorage.setItem(FOLD_KEY, JSON.stringify(fold)); } catch { /* private mode */ }
  }

  let savedSeq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function loadSaved(fresh = false) {
    if (!listed) return;
    const mine = ++savedSeq;
    loading = true;
    try {
      const res = await fetch(`/api/chats?${new URLSearchParams({ workspace: folder, fresh: fresh ? '1' : '0' })}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      if (mine === savedSeq) { saved = body.chats; savedError = body.partial ? 'Some folders were not searched.' : ''; }
    } catch (e) {
      if (mine === savedSeq) savedError = String((e as Error)?.message ?? e);
    } finally {
      if (mine === savedSeq) loading = false;
    }
  }

  let pollSeq = 0;
  let failures = 0;
  async function loadSessions() {
    const mine = ++pollSeq;
    try {
      const res = await read('/api/terminals?ns=chat');
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      if (mine !== pollSeq) return;
      sessions = body.terminals ?? [];
      hidden = body.hidden ?? 0;
      noTmux = body.tmux?.ok === false;
      ready = true;
      failures = 0;
      pollError = '';
    } catch (e) {
      // One missed answer is noise; the last list stays either way.
      if (mine === pollSeq && ++failures >= 2) pollError = `The list may be out of date: ${(e as Error)?.message ?? e}`;
      return mine !== pollSeq;
    }
  }
  const loadBoth = (fresh = false) => { void loadSessions(); void loadSaved(fresh); };
  // Several events can report one change, so they share one request.
  const soon = () => { clearTimeout(timer); if (visible) timer = setTimeout(() => loadBoth(), 150); };
  $effect(() => {
    if (!visible) return;
    void listed;
    untrack(() => loadBoth());
    return follow('chats', loadSessions);
  });
  $effect(() => {
    const names = ['gmd:exercises', 'gmd:effect', 'focus'];
    const onChats = () => { if (visible) void loadSessions(); };
    const onForm = () => { forming = true; };
    const onStart = (e: Event) => { if ((e as CustomEvent).detail?.origin === 'grading') setFold('grading', false); };
    for (const n of names) window.addEventListener(n, soon);
    window.addEventListener('gmd:chats', onChats);
    window.addEventListener('gmd:new-chat-form', onForm);
    window.addEventListener('gmd:new-chat', onStart);
    return () => {
      clearTimeout(timer);
      for (const n of names) window.removeEventListener(n, soon);
      window.removeEventListener('gmd:chats', onChats);
      window.removeEventListener('gmd:new-chat-form', onForm);
      window.removeEventListener('gmd:new-chat', onStart);
    };
  });

  const when = (at: number) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const verdictOf = (c: Saved) => (c.verdict === 'pass' ? 'passed' : 'not yet');
  const elsewhere = (s: Session) => ((s.viewers ?? 0) > (s.ours ?? 0) ? 'also open elsewhere' : '');
  const line = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' · ');

  function sessionRow(s: Session): Row {
    const chat = saved.find((c) => c.sessionId === s.resume) ?? null;
    const at = s.created * 1000;
    const exercise = s.exercise ? titleOf(s.exercise.name) : '';
    const grading = s.origin === 'grading';
    const sub = grading
      ? line(s.exercise?.topic, chat ? verdictOf(chat) : '', when(at), elsewhere(s))
      : line(exercise || s.cwdLabel || s.cwd, s.origin === 'panel' ? 'started here' : 'started in cc-web or a terminal', when(at), elsewhere(s));
    return { key: s.id, title: (grading && exercise) || s.name, sub, tip: `${s.name}\n${s.cwd}`, at, here: s.inWorkspace, session: s, saved: chat };
  }
  function savedRow(c: Saved): Row {
    const at = Date.parse(c.ts);
    return { key: c.cwd + c.sessionId, title: titleOf(c.exercise), sub: line(c.topic, verdictOf(c), `saved, ${when(at)}`), tip: `Resume this chat\n${c.cwd}`, at, here: c.inWorkspace, session: null, saved: c };
  }
  const isOpen = $derived(new Set(sessions.map((s) => s.resume).filter(Boolean)));
  const grading = $derived([
    ...sessions.filter((s) => s.origin === 'grading').map(sessionRow),
    ...saved.filter((c) => !isOpen.has(c.sessionId)).map(savedRow),
  ].sort((a, b) => Number(b.here) - Number(a.here) || Number(!!b.session) - Number(!!a.session) || b.at - a.at));
  const savedCount = $derived(grading.filter((r) => !r.session).length);
  const gradingShown = $derived.by(() => {
    if (showAll) return grading;
    const first = new Set(grading.filter((r) => !r.session).slice(0, SAVED_SHOWN));
    return grading.filter((r) => r.session || first.has(r));
  });
  const other = $derived(sessions.filter((s) => s.origin !== 'grading').map(sessionRow).sort((a, b) => b.at - a.at));

  const startChat = (detail: object) => window.dispatchEvent(new CustomEvent('gmd:new-chat', { detail }));
  function openRow(r: Row) {
    actionError = '';
    if (r.session?.state === 'ended') expanded = expanded === r.key ? null : r.key;
    else if (r.session) startChat({ terminalId: r.session.id });
    else if (r.saved) startChat({ resume: r.saved.sessionId, cwd: r.saved.cwd, label: `chat: ${r.saved.exercise}`, origin: 'grading' });
  }

  async function stop(r: Row) {
    const s = r.session;
    if (!s) return;
    // The delete stops the chat first. Stopping alone would leave it here as a saved row.
    if (r.saved) return remove(r);
    const question = `Stop ${s.name}? Everything running in it ends, in cc-web too. It leaves this list.${s.resume ? ` A Claude conversation can still be resumed from a terminal in ${s.cwdLabel ?? s.cwd}.` : ''}`;
    if (s.state !== 'ended' && !confirm(question)) return;
    actionError = '';
    try {
      const res = await fetch(`/api/terminals?${new URLSearchParams({ id: s.id, created: String(s.created) })}`, { method: 'DELETE' });
      // 404: it ended on its own meanwhile, which is what was asked for.
      if (res.ok || res.status === 404) panel?.gone(s.id);
      else actionError = (await res.json().catch(() => null))?.error ?? 'The chat could not be stopped.';
    } catch (e) {
      actionError = `The chat could not be stopped: ${(e as Error)?.message ?? e}`;
    }
    loadBoth();
  }

  async function remove(r: Row) {
    const c = r.saved;
    const what = r.session && r.session.state !== 'ended'
      ? `Stop and delete the chat about ${r.title}? It also ends in cc-web.`
      : `Delete the saved chat about ${r.title} from ${when(r.at)}?`;
    if (!c || !confirm(`${what} The conversation file is removed. This cannot be undone. Your exercise and its results stay.`)) return;
    actionError = '';
    const res = await fetch('/api/chats/delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: c.cwd, sessionId: c.sessionId }),
    }).catch(() => null);
    const body = await res?.json().catch(() => null);
    if (res?.ok) panel?.forget(c.sessionId);
    loadBoth();
    if (!res?.ok) actionError = body?.error ?? 'The chat could not be deleted.';
    else if (!body?.fileDeleted) actionError = 'Removed from the list. No chat file of this exercise was found to delete.';
  }
</script>

{#snippet rows(list: Row[])}
  {#each list as r (r.key)}
    {@const state = r.session?.state}
    <li class:on={!!r.session && r.key === activeId}>
      <button type="button" class="crow" aria-current={!!r.session && r.key === activeId} aria-expanded={state === 'ended' ? expanded === r.key : undefined} title={r.tip} onclick={() => openRow(r)}>
        <span class="cname">{r.title}{#if state === 'running'}<b>running</b>{:else if state === 'idle'}<b class="quiet">claude has exited</b>{:else if state === 'ended'}<b class="bad">{r.session?.ended?.status === 0 ? 'ended' : 'failed'}</b>{/if}</span>
        <span class="cwhen">{r.sub}</span>
      </button>
      {#if r.session}
        <button type="button" class="cact" title={state === 'ended' ? 'Remove' : r.saved ? 'Stop and delete this chat' : 'Stop this chat'} aria-label={`${state === 'ended' ? 'Remove' : 'Stop'} ${r.title}`} onclick={() => stop(r)}><i class="codicon codicon-{state === 'ended' ? 'close' : 'debug-stop'}" aria-hidden="true"></i></button>
      {:else}
        <button type="button" class="cact" title="Delete this saved chat" aria-label={`Delete the saved chat about ${r.title}`} onclick={() => remove(r)}><i class="codicon codicon-trash" aria-hidden="true"></i></button>
      {/if}
    </li>
    {#if state === 'ended' && expanded === r.key}<li class="cended"><pre>{r.session?.ended?.text || 'It printed nothing.'}</pre></li>{/if}
  {/each}
{/snippet}

{#snippet heading(which: 'grading' | 'other', text: string, count: number)}
  <h3>
    <button type="button" class="cfold" aria-expanded={!fold[which]} onclick={() => setFold(which, !fold[which])}><i class="codicon codicon-chevron-{fold[which] ? 'right' : 'down'}" aria-hidden="true"></i>{text} · {count}</button>
    {#if which === 'grading'}<button type="button" class="cact" title="Refresh the lists" aria-label="Refresh the lists" disabled={loading} onclick={() => loadBoth(true)}><i class="codicon codicon-refresh" aria-hidden="true"></i></button>{/if}
  </h3>
{/snippet}

<div class="cpanel">
  {#if noTmux}<div class="cnote" role="status">tmux is not installed on this host, so chats stop when the server restarts and cannot be continued in cc-web.</div>{/if}
  {#if ready}
    <div class="clists">
      {#if listed}
        {@render heading('grading', 'From grading', grading.length)}
        {#if !fold.grading}
          <ul>
            {@render rows(gradingShown)}
            {#if savedCount > SAVED_SHOWN}<li><button type="button" class="cmore" onclick={() => (showAll = !showAll)}>{showAll ? 'Show fewer' : `Show all ${grading.length}`}</button></li>{/if}
            {#if grading.length === 0 && !loading}<li class="cnote">Check an exercise, then choose Start a chat.</li>{/if}
          </ul>
        {/if}
      {/if}
      {@render heading('other', 'Other chats', other.length)}
      {#if !fold.other}
        <ul>
          {@render rows(other)}
          {#if other.length === 0}<li class="cnote">No other chats are running. Start one with +.</li>{/if}
          {#if hidden > 0}<li class="cnote">{hidden} hidden in cc-web</li>{/if}
        </ul>
      {/if}
    </div>
  {/if}
  {#each [actionError, savedError, pollError].filter(Boolean) as text (text)}<div class="cnote bad" role="alert">{text}</div>{/each}
  <TerminalPanel bind:this={panel} bind:activeId {visible} ns="chat" autoSpawn={false} label="Chat" onnew={() => (forming = true)} onchange={soon} />
</div>

{#if forming}
  <NewChatDialog {startDir} onclose={() => (forming = false)} onstarted={(chat) => { setFold('other', false); void panel?.open(chat); }} onopen={(id) => startChat({ terminalId: id })} />
{/if}

<style>
  .cpanel { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; }
  .clists { flex: 0 1 auto; max-height: 40%; overflow-y: auto; border-bottom: 1px solid #404040; }
  button { border: none; background: transparent; color: #c5c8c6; cursor: pointer; }
  h3 { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; margin: 0; padding: 4px 6px 2px 4px; background: #1e1e1e; }
  .cfold { flex: 1; display: flex; align-items: center; gap: 4px; text-align: left; font-size: 11px; font-weight: 400; color: #949494; }
  .cfold:hover { color: #c5c8c6; }
  ul { margin: 0; padding: 0 0 4px; list-style: none; }
  li { display: flex; align-items: center; padding-right: 6px; border-left: 2px solid transparent; }
  li.on { border-left-color: #e58520; background: #272727; }
  li:hover { background: #272727; }
  .crow { flex: 1; min-width: 0; display: flex; flex-direction: column; padding: 3px 10px; text-align: left; }
  .cname, .cwhen { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cname { font-size: 12px; }
  .cname b { margin-left: 8px; font-size: 10px; font-weight: 400; color: #3fb950; }
  .cname .quiet { color: #949494; }
  .cname .bad, .cnote.bad { color: #f48771; }
  .cwhen { font-size: 10px; color: #949494; }
  .cact { flex: 0 0 auto; padding: 3px 5px; color: #949494; }
  .cact:hover { color: #c5c8c6; }
  .cmore { padding: 3px 10px; font-size: 11px; color: #949494; }
  .cended pre { flex: 1; min-width: 0; max-height: 160px; margin: 0; padding: 4px 10px; overflow: auto; font-size: 11px; white-space: pre-wrap; color: #949494; }
  .cnote { padding: 4px 10px; font-size: 11px; color: #949494; }
</style>
