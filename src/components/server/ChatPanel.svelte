<script lang="ts">
  import { untrack } from 'svelte';
  import TerminalPanel from './TerminalPanel.svelte';
  import { teach } from '../../lib/teach.svelte';

  // Chat view of the right panel: every exercise chat the server knows above,
  // the running chats (terminals in the 'chat' namespace) below.
  // `exercise` is the exercise folder of the active file, if it is in one.
  let { visible = true, folder = '', exercise = null }: { visible?: boolean; folder?: string; exercise?: string | null } = $props();
  // With pair programming on, New Chat is about the open exercise, not the workspace.
  const newIn = $derived(exercise && teach.settings['chat.pairProgramming'] === true
    ? { cwd: exercise, name: exercise.split('/').pop() ?? exercise } : null);

  type Chat = {
    sessionId: string; ts: string; verdict: string | null; live: boolean; terminalId: string | null;
    cwd: string; exercise: string; topic: string; projectName: string; inWorkspace: boolean;
  };
  let chats = $state<Chat[]>([]);
  let open = $state(true);
  let error = $state('');
  let loading = $state(false);
  let panel: ReturnType<typeof TerminalPanel> | undefined = $state();
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listed = $derived(teach.settings['exercises.enabled']);

  async function load(fresh = false) {
    if (!listed) return;
    const mine = ++seq;
    loading = true;
    try {
      const res = await fetch(`/api/chats?${new URLSearchParams({ workspace: folder, fresh: fresh ? '1' : '0' })}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      if (mine === seq) { chats = body.chats; error = body.partial ? 'Some folders were not searched.' : ''; }
    } catch (e) {
      if (mine === seq) error = String((e as Error)?.message ?? e);
    } finally {
      if (mine === seq) loading = false;
    }
  }
  // Several events can report one change, so they share one request.
  const soon = () => { clearTimeout(timer); if (visible) timer = setTimeout(() => void load(), 150); };
  $effect(() => { if (visible && listed) untrack(() => void load()); });
  $effect(() => {
    const names = ['gmd:exercises', 'gmd:effect', 'focus'];
    for (const n of names) window.addEventListener(n, soon);
    return () => { clearTimeout(timer); for (const n of names) window.removeEventListener(n, soon); };
  });

  const when = (ts: string) => new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const openChat = (c: Chat) => window.dispatchEvent(new CustomEvent('gmd:new-chat', {
    detail: { terminalId: c.live ? c.terminalId : undefined, resume: c.sessionId, cwd: c.cwd, label: `chat: ${c.exercise}` },
  }));

  async function remove(c: Chat) {
    if (!confirm(`Delete the chat for ${c.exercise} from ${when(c.ts)}?${c.live ? ' It is running and will be stopped.' : ''} This cannot be undone.`)) return;
    const res = await fetch('/api/chats/delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: c.cwd, sessionId: c.sessionId }),
    }).catch(() => null);
    const body = await res?.json().catch(() => null);
    if (res?.ok) panel?.forget(c.sessionId);
    await load();
    if (!res?.ok) error = body?.error ?? 'The chat could not be deleted.';
    else if (!body.fileDeleted) error = 'Removed from the list. No chat file of this exercise was found to delete.';
  }
</script>

<div class="cpanel">
  {#if listed}
    <div class="chead">
      <button type="button" class="cfold" aria-expanded={open} onclick={() => (open = !open)}>{open ? '▾' : '▸'} Sessions <span>{chats.length}</span></button>
      <button type="button" class="cact" title="Refresh sessions" aria-label="Refresh sessions" disabled={loading} onclick={() => load(true)}><i class="codicon codicon-refresh"></i></button>
    </div>
    {#if open}
      <ul class="clist">
        {#each chats as c (c.cwd + c.sessionId)}
          <li class:here={c.inWorkspace}>
            <button type="button" class="crow" title={`${c.live ? 'Show' : 'Resume'} this chat\n${c.cwd}`} onclick={() => openChat(c)}>
              <span class="cname">{c.exercise}{#if c.live}<b>running</b>{/if}</span>
              <span class="cwhen">{c.projectName} / {c.topic}{c.inWorkspace ? ' (this workspace)' : ''} · {c.verdict === 'pass' ? 'passed' : 'not yet'} · {when(c.ts)}</span>
            </button>
            <button type="button" class="cact" title="Delete chat" aria-label={`Delete chat for ${c.exercise}`} onclick={() => remove(c)}><i class="codicon codicon-trash"></i></button>
          </li>
        {/each}
        {#if chats.length === 0 && !loading}<li class="cnote">Grade an exercise to start one.</li>{/if}
      </ul>
    {/if}
    {#if error}<div class="cnote" role="status">{error}</div>{/if}
  {/if}
  <TerminalPanel bind:this={panel} {visible} ns="chat" autoSpawn={false} label="Chat" {newIn} onchange={soon} />
</div>

<style>
  .cpanel { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; }
  .chead { display: flex; align-items: center; padding: 4px 6px 2px 8px; }
  button { border: none; background: transparent; color: #c5c8c6; cursor: pointer; }
  .cfold { flex: 1; text-align: left; font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #949494; }
  .clist { flex: 0 1 auto; max-height: 35%; margin: 0; padding: 0 0 4px; list-style: none; overflow-y: auto; border-bottom: 1px solid #404040; }
  li { display: flex; align-items: center; padding-right: 6px; border-left: 2px solid transparent; }
  li.here { border-left-color: #e58520; }
  li:hover { background: #272727; }
  .crow { flex: 1; min-width: 0; display: flex; flex-direction: column; padding: 3px 10px; text-align: left; }
  .cname, .cwhen { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cname { font-size: 12px; }
  .cname b { margin-left: 8px; font-size: 10px; font-weight: 400; color: #3fb950; }
  .cwhen { font-size: 10px; color: #949494; }
  .cact { flex: 0 0 auto; padding: 3px 5px; color: #949494; }
  .cact:hover { color: #c5c8c6; }
  .cnote { padding: 4px 10px; font-size: 11px; color: #949494; }
</style>
