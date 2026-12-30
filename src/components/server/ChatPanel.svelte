<script lang="ts">
  import { follow, read } from '../../lib/live';
  import { untrack } from 'svelte';
  import TerminalPanel from './TerminalPanel.svelte';
  import NewChatDialog from './NewChatDialog.svelte';
  import { teach } from '../../lib/teach.svelte';
  import { titleOf } from '../../lib/exercises-home.svelte';

  // Chat view of the right panel: the lists of chats above, the one on screen
  // below. The rows are the switcher. `startDir` prefills the New chat form.
  // Only what the server can show now is listed: a stopped chat leaves no row.
  // Its conversation goes too when it came from a grading; any other one stays.
  let { visible = true, folder = '', startDir = '' }: { visible?: boolean; folder?: string; startDir?: string } = $props();

  // What a grading said, for the row of the chat that continues it.
  type Graded = { sessionId: string; verdict: string | null };
  // A chat the server can show now. `created` is unix seconds.
  type Session = {
    id: string; mode: 'tmux' | 'direct'; name: string; title: string; pid: number; created: number;
    origin: 'grading' | 'panel' | 'elsewhere'; cwd: string; cwdLabel?: string; inWorkspace: boolean;
    exercise: { path: string; name: string; topic: string } | null; resume: string | null;
    state: 'running' | 'idle' | 'ended'; ended: { status: number | null; text: string } | null;
    viewers?: number; ours?: number;
  };
  type Row = { key: string; title: string; sub: string; tip: string; at: number; here: boolean; session: Session };

  let graded = $state<Graded[]>([]);
  let sessions = $state<Session[]>([]);
  let hidden = $state(0);
  let noTmux = $state(false);
  let ready = $state(false);
  let pollError = $state('');
  let actionError = $state('');
  let loading = $state(false);
  let forming = $state(false);
  let expanded = $state<string | null>(null);
  let activeId = $state<string | null>(null);
  let panel: ReturnType<typeof TerminalPanel> | undefined = $state();
  const listed = $derived(teach.settings['exercises.enabled']);

  const FOLD_KEY = 'ghmd.chat.fold';
  function storedFold(): { grading: boolean; other: boolean } {
    try { return { grading: false, other: false, ...JSON.parse(localStorage.getItem(FOLD_KEY) ?? '{}') }; }
    catch { return { grading: false, other: false }; }
  }
  let fold = $state(storedFold());
  function setFold(which: 'grading' | 'other', value: boolean) {
    fold[which] = value;
    try { localStorage.setItem(FOLD_KEY, JSON.stringify(fold)); } catch { /* private mode */ }
  }

  let gradedSeq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function loadGraded(fresh = false) {
    if (!listed) return;
    const mine = ++gradedSeq;
    loading = true;
    try {
      const res = await fetch(`/api/chats?${new URLSearchParams({ workspace: folder, fresh: fresh ? '1' : '0' })}`);
      if (res.ok && mine === gradedSeq) graded = (await res.json()).chats;
    } catch { /* the rows only lack their verdict */
    } finally {
      if (mine === gradedSeq) loading = false;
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
  const loadBoth = (fresh = false) => { void loadSessions(); void loadGraded(fresh); };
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
  const verdictOf = (c: Graded) => (c.verdict === 'pass' ? 'passed' : 'not yet');
  const elsewhere = (s: Session) => ((s.viewers ?? 0) > (s.ours ?? 0) ? 'also open elsewhere' : '');
  const line = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' · ');

  function sessionRow(s: Session): Row {
    const chat = graded.find((c) => c.sessionId === s.resume);
    const at = s.created * 1000;
    const exercise = s.exercise ? titleOf(s.exercise.name) : '';
    const grading = s.origin === 'grading';
    const sub = grading
      ? line(s.exercise?.topic, chat ? verdictOf(chat) : '', when(at), elsewhere(s))
      : line(exercise || s.cwdLabel || s.cwd, s.origin === 'panel' ? 'started here' : 'started in cc-web or a terminal', when(at), elsewhere(s));
    return { key: s.id, title: (grading && exercise) || s.name, sub, tip: `${s.name}\n${s.cwd}`, at, here: s.inWorkspace, session: s };
  }
  const grading = $derived(sessions.filter((s) => s.origin === 'grading').map(sessionRow)
    .sort((a, b) => Number(b.here) - Number(a.here) || b.at - a.at));
  const other = $derived(sessions.filter((s) => s.origin !== 'grading').map(sessionRow).sort((a, b) => b.at - a.at));

  const startChat = (detail: object) => window.dispatchEvent(new CustomEvent('gmd:new-chat', { detail }));
  function openRow(r: Row) {
    actionError = '';
    if (r.session.state === 'ended') expanded = expanded === r.key ? null : r.key;
    else startChat({ terminalId: r.session.id });
  }

  async function stop(r: Row) {
    const s = r.session;
    const ended = s.state === 'ended';
    const forGood = s.origin === 'grading' && !!s.resume;
    const stops = ended ? `Remove ${r.title}?` : `Stop ${r.title}? Everything running in it ends, in cc-web too, and it leaves this list.`;
    const then = forGood ? ' Its conversation is deleted and cannot be brought back. Your exercise and its results stay.'
      : s.resume ? ` Claude keeps the conversation: claude --resume in ${s.cwdLabel ?? s.cwd} opens it again.` : '';
    if ((forGood || !ended) && !confirm(stops + then)) return;
    actionError = '';
    let problem = '';
    try {
      const query = new URLSearchParams({ id: s.id, created: String(s.created), ...(forGood ? { conversation: 'delete' } : {}) });
      const res = await fetch(`/api/terminals?${query}`, { method: 'DELETE' });
      const body = await res.json().catch(() => null);
      // 404: it ended on its own meanwhile, before its conversation could be deleted.
      if (res.ok || res.status === 404) panel?.gone(s.id);
      else problem = body?.error ?? 'The chat could not be stopped.';
      if (forGood && res.status === 404) problem = `${r.title} had already ended, so its conversation was not deleted.`;
      else if (body?.kept) problem = `${r.title} is stopped, but its conversation was not deleted: ${body.kept}.`;
    } catch (e) {
      problem = `The chat could not be stopped: ${(e as Error)?.message ?? e}`;
    }
    actionError = problem;
    loadBoth();
  }

</script>

{#snippet rows(list: Row[])}
  {#each list as r (r.key)}
    {@const state = r.session.state}
    <li class:on={r.key === activeId}>
      <button type="button" class="crow" aria-current={r.key === activeId} aria-expanded={state === 'ended' ? expanded === r.key : undefined} title={r.tip} onclick={() => openRow(r)}>
        <span class="cname">{r.title}{#if state === 'running'}<b>running</b>{:else if state === 'idle'}<b class="quiet">claude has exited</b>{:else if state === 'ended'}<b class="bad">{r.session.ended?.status === 0 ? 'ended' : 'failed'}</b>{/if}</span>
        <span class="cwhen">{r.sub}</span>
      </button>
      <button type="button" class="cact" title={r.session.origin === 'grading' && r.session.resume ? 'Stop and delete this chat' : state === 'ended' ? 'Remove' : 'Stop this chat'} aria-label={`${state === 'ended' ? 'Remove' : 'Stop'} ${r.title}`} onclick={() => stop(r)}><i class="codicon codicon-{state === 'ended' ? 'close' : 'debug-stop'}" aria-hidden="true"></i></button>
    </li>
    {#if state === 'ended' && expanded === r.key}<li class="cended"><pre>{r.session.ended?.text || 'It printed nothing.'}</pre></li>{/if}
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
            {@render rows(grading)}
            {#if grading.length === 0}<li class="cnote">None is running. Check an exercise, then choose Start a chat.</li>{/if}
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
  {#each [actionError, pollError].filter(Boolean) as text (text)}<div class="cnote bad" role="alert">{text}</div>{/each}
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
  .cended pre { flex: 1; min-width: 0; max-height: 160px; margin: 0; padding: 4px 10px; overflow: auto; font-size: 11px; white-space: pre-wrap; color: #949494; }
  .cnote { padding: 4px 10px; font-size: 11px; color: #949494; }
</style>
