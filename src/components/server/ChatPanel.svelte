<script lang="ts">
  import TerminalPanel from './TerminalPanel.svelte';
  import { savedChats, type SavedChat } from '../../lib/teach.svelte';

  // Chat tab: live chat sessions (terminals in the 'chat' namespace) on the
  // right, and on the left every grader session this browser has seen, so a
  // closed conversation can be resumed later.
  let { visible = true, folder = '' }: { visible?: boolean; folder?: string } = $props();

  let saved = $state<SavedChat[]>(savedChats());
  $effect(() => {
    const on = () => { saved = savedChats(); };
    window.addEventListener('gmd:chats-changed', on);
    return () => window.removeEventListener('gmd:chats-changed', on);
  });

  const when = (ts: number) => new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  function reopen(c: SavedChat) {
    window.dispatchEvent(new CustomEvent('gmd:new-chat', { detail: { resume: c.sessionId, label: `chat: ${c.exercise}` } }));
  }
</script>

<div class="cpanel">
  <ul class="clist">
    <li class="chead">Saved sessions</li>
    {#each saved as c (c.sessionId)}
      <li>
        <button type="button" class="crow" title={`Resume ${c.sessionId}`} onclick={() => reopen(c)}>
          <span class="cname">{c.exercise}</span>
          <span class="cwhen">{when(c.ts)}</span>
        </button>
      </li>
    {/each}
    {#if saved.length === 0}<li class="cempty">Grade an exercise to start one.</li>{/if}
  </ul>
  <div class="cterm">
    <TerminalPanel {visible} ns="chat" autoSpawn={false} label="Chat" />
  </div>
</div>

<style>
  .cpanel { flex: 1 1 0; min-height: 0; display: flex; height: 100%; }
  .clist {
    flex: 0 0 190px; margin: 0; padding: 4px 0; list-style: none; overflow-y: auto;
    border-right: 1px solid #404040;
  }
  .chead { padding: 2px 10px 4px; font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #949494; }
  .crow {
    display: flex; flex-direction: column; width: 100%; padding: 3px 10px; border: none;
    background: transparent; color: #c5c8c6; text-align: left; cursor: pointer;
  }
  .crow:hover { background: #272727; }
  .cname { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cwhen { font-size: 10px; color: #8a8a8a; }
  .cempty { padding: 4px 10px; font-size: 11px; color: #8a8a8a; }
  .cterm { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
</style>
