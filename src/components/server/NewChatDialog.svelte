<script lang="ts">
  import { untrack } from 'svelte';
  import WorkspaceBrowser from './WorkspaceBrowser.svelte';

  // Names a chat and picks its folder, then starts it. `onopen` gets the id of
  // the chat that already has the typed name.
  type Started = { id: string; title: string; pid: number };
  let { startDir, onclose, onstarted, onopen }: {
    startDir: string; onclose: () => void; onstarted: (chat: Started) => void; onopen: (id: string) => void;
  } = $props();

  let dlg = $state<HTMLDialogElement | null>(null);
  let startBtn = $state<HTMLButtonElement | null>(null);
  let name = $state('');
  // The explorer lists what is inside a path only when it ends in a separator.
  const inside = untrack(() => (/[\\/]$/.test(startDir) ? startDir : startDir + (startDir.includes('/') ? '/' : '\\')));
  let dir = $state(inside);
  let busy = $state(false);
  let nameError = $state('');
  let dirError = $state('');
  let otherError = $state('');
  let taken = $state<string | null>(null);

  const leaf = $derived(dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'the folder name');
  const cleaned = $derived(name.trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40));
  $effect(() => { dlg?.showModal(); });
  // An error is about what was typed, so it goes when that changes.
  $effect(() => { void name; nameError = ''; taken = null; });
  $effect(() => { void dir; dirError = ''; });

  const close = () => { if (!busy) dlg?.close(); };

  async function start(e: SubmitEvent) {
    e.preventDefault();
    if (busy) return;
    busy = true;
    nameError = dirError = otherError = '';
    taken = null;
    try {
      const q = new URLSearchParams({ ns: 'chat', origin: 'panel', cwd: dir });
      if (cleaned) q.set('name', cleaned);
      const res = await fetch(`/api/terminals?${q}`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        onstarted(body);
        dlg?.close();
        return;
      }
      const text = body.error ?? `HTTP ${res.status}`;
      if (body.code === 'name_taken') { nameError = text; taken = body.id ?? null; }
      else if (body.field === 'name') nameError = text;
      else if (body.field === 'folder') dirError = text;
      else otherError = text;
    } catch (err) {
      otherError = `The chat could not be started: ${(err as Error)?.message ?? err}`;
    } finally {
      busy = false;
    }
  }
</script>

<dialog bind:this={dlg} aria-label="New chat" {onclose} oncancel={(e) => { if (busy) e.preventDefault(); }}>
  <form onsubmit={start}>
    <h2>New chat</h2>
    <label for="nc-name">Name</label>
    <input id="nc-name" class="name" bind:value={name} placeholder={`Optional. Blank uses ${leaf}`} maxlength="40" autocomplete="off" spellcheck="false" />
    {#if name.trim() && cleaned !== name.trim()}<p class="hint">Will be named {cleaned}</p>{/if}
    {#if nameError}<p class="err" role="alert">{nameError}{#if taken}<button type="button" class="link" onclick={() => { const id = taken; dlg?.close(); if (id) onopen(id); }}>Open it</button>{/if}</p>{/if}
    <span class="lab">Folder</span>
    <WorkspaceBrowser embedded mode="workspace" title="Folder" start={inside} bind:value={dir} onPick={() => startBtn?.focus()} onCancel={close} />
    {#if dirError}<p class="err" role="alert">{dirError}</p>{/if}
    {#if otherError}<p class="err" role="alert">{otherError}</p>{/if}
    <footer>
      <button type="button" disabled={busy} onclick={close}>Cancel</button>
      <button type="submit" bind:this={startBtn} class="main" disabled={busy}>{busy ? 'Starting…' : 'Start chat'}</button>
    </footer>
  </form>
</dialog>

<style>
  dialog { width: min(520px, 92vw); padding: 16px; background: #1e1e1e; color: #c5c8c6; border: 1px solid #404040; border-radius: 8px; }
  dialog::backdrop { background: rgb(0 0 0 / 0.5); }
  form { display: flex; flex-direction: column; gap: 6px; }
  h2 { margin: 0 0 4px; font-size: 14px; font-weight: 600; }
  label, .lab { font-size: 12px; color: #949494; }
  .lab { margin-top: 8px; }
  .name { padding: 6px 8px; background: #272727; color: #c5c8c6; border: 1px solid #404040; border-radius: 4px; font: inherit; font-size: 13px; }
  .name:focus { outline: 1px solid #e58520; }
  p { margin: 0; font-size: 12px; }
  .hint { color: #949494; }
  .err { color: #f48771; }
  footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
  footer button { padding: 5px 12px; background: #272727; color: #c5c8c6; border: 1px solid #404040; border-radius: 4px; cursor: pointer; }
  footer .main { background: #e58520; border-color: #e58520; color: #1e1e1e; }
  footer button:disabled { opacity: 0.6; cursor: default; }
  .link { margin-left: 6px; padding: 0; background: none; border: none; color: #e58520; text-decoration: underline; cursor: pointer; font: inherit; }
</style>
