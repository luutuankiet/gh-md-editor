<script lang="ts" module>
  import type { SyncedCopy } from '../../lib/map-actions';
  import type { DeleteTarget, HomeExercise } from '../../lib/exercises-home.svelte';
  // `onlyDone` makes the server check again that each one is still finished.
  // `synced`: whether a synced copy stays, when the opener asks for that; the words then follow it.
  export type DeleteRequest = { target: DeleteTarget; rows: HomeExercise[]; onlyDone: boolean; synced?: Promise<SyncedCopy> };
</script>

<script lang="ts">
  // Confirm for deleting exercises. It always shows the server's preview
  // first: what goes, what stays and why. Focus starts on Keep.
  import { onMount } from 'svelte';
  import { home, titleOf, previewDelete, deleteExercises, size, type PreviewItem } from '../../lib/exercises-home.svelte';

  let { request, dirtyPaths, onclose }: {
    request: DeleteRequest;
    dirtyPaths: string[];
    // The deleted folders; empty when nothing was deleted.
    onclose: (deleted: string[]) => void;
  } = $props();

  let dialog: HTMLDialogElement;
  let items = $state<PreviewItem[] | null>(null);
  let error = $state<string | null>(null);
  let busy = $state(false);
  let failed = $state<{ path: string; reason: string | null }[]>([]);
  let deleted: string[] = [];

  const going = $derived(items?.filter((i) => i.ok) ?? []);
  const refused = $derived(items?.filter((i) => !i.ok) ?? []);
  const bytes = $derived(going.reduce((n, i) => n + i.bytes + i.chatBytes, 0));
  const running = $derived(going.flatMap((i) => i.running ?? []));
  const kept = $derived(going.reduce((n, i) => n + i.chatsKept, 0));
  const unfinished = $derived(going.filter((i) => i.state !== 'done').length);
  const unsaved = $derived(dirtyPaths.filter((p) => going.some((i) => p.startsWith(`${i.path}/`))).length);
  const many = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const label = (path: string) => {
    const row = request.rows.find((r) => r.path === path);
    const [topic, name] = row ? [row.topic, row.name] : path.split('/').slice(-2);
    return `${(row && home.topicMeta[row.topicPath]?.title) ?? titleOf(topic)} / ${titleOf(name)}${row ? ` (${row.projectName})` : ''}`;
  };

  const FATE: Record<SyncedCopy, string> = {
    stays: 'It is removed from this host, with its attempts and chats. A synced copy of its text files stays, so you can restore those from the Exercises page.',
    none: 'The folder is removed from this host for good, with its attempts and chats. There is no synced copy to restore.',
    off: 'The folder is removed from this host, with its attempts and chats. Copies on other hosts are not touched.',
    unknown: 'The files, attempts and chats are removed from this host. Could not check for a synced copy, so it may be impossible to restore.',
  };
  let fate = $state('The files, attempts and chats are removed for good.');

  onMount(() => {
    dialog.showModal();
    // The preview waits for the synced copy, so its words never change under the reader.
    Promise.all([previewDelete(request.target), request.synced]).then(([r, synced]) => { if (synced) fate = FATE[synced]; items = r; }, (e) => { error = String(e?.message ?? e); });
  });

  async function confirm() {
    busy = true;
    error = null;
    try {
      const results = await deleteExercises(going, request.onlyDone);
      deleted = results.filter((r) => r.ok).map((r) => r.path);
      failed = results.filter((r) => !r.ok);
      if (!failed.length) return dialog.close();
    } catch (e) {
      error = String((e as Error)?.message ?? e);
    }
    busy = false;
  }
</script>

<!-- A delete on its way cannot be called back, so Escape waits for its answer. -->
<dialog bind:this={dialog} aria-labelledby="del-title" oncancel={(e) => { if (busy) e.preventDefault(); }} onclose={() => onclose(deleted)}>
  {#if failed.length}
    <h2 id="del-title">{many(failed.length, 'exercise')} could not be deleted</h2>
    <ul>{#each failed as f (f.path)}<li><b>{label(f.path)}</b><small>{f.reason}</small></li>{/each}</ul>
  {:else}
    <h2 id="del-title">
      {#if !items}{error ? 'Could not check what would be deleted' : 'Checking what would be deleted…'}
      {:else if going.length}Delete {many(going.length, 'exercise')} and free {size(bytes)}?
      {:else}Nothing here can be deleted{/if}
    </h2>
    {#if going.length}
      <ul>
        {#each going.slice(0, 10) as i (i.path)}
          <li><b>{label(i.path)}</b><small>{many(i.files, 'file')}, {many(i.chats, 'chat')}, {size(i.bytes + i.chatBytes)}</small></li>
        {/each}
        {#if going.length > 10}<li>and {going.length - 10} more</li>{/if}
      </ul>
      <p>{fate}</p>
      {#if unfinished}<p class="warn">{going.length === 1 ? 'It is not finished.' : `${unfinished} of them ${unfinished === 1 ? 'is' : 'are'} not finished.`}</p>{/if}
      {#if unsaved}<p class="warn">Unsaved changes in {many(unsaved, 'open file')} will be lost.</p>{/if}
      {#if running.length}<p class="warn">Still running: {running.map((c) => c.name).join(', ')}.</p>{/if}
      {#if kept}<p class="dim">{many(kept, 'chat')} will be kept: the chat file is missing, or it cannot be proven to belong to the exercise.</p>{/if}
    {/if}
    {#if refused.length}
      <p>{going.length ? 'These stay:' : 'The reason:'}</p>
      <ul class="stay">{#each refused as i (i.path)}<li><b>{label(i.path)}</b><small>{i.reason}</small></li>{/each}</ul>
    {/if}
  {/if}
  {#if error}<p class="warn" role="alert">{error}</p>{/if}
  <div class="btns">
    <!-- svelte-ignore a11y_autofocus -->
    <button type="button" autofocus disabled={busy} onclick={() => dialog.close()}>{going.length && !failed.length ? 'Keep' : 'Close'}</button>
    {#if going.length && !failed.length}
      <button type="button" class="del" disabled={busy} onclick={() => void confirm()}>{busy ? 'Deleting…' : `Delete ${many(going.length, 'exercise')}`}</button>
    {/if}
  </div>
</dialog>

<style>
  dialog { width: min(480px, calc(100vw - 32px)); box-sizing: border-box; max-height: 80vh; overflow: auto; background: #252526; color: #d0d0d0; border: 1px solid #555; border-radius: 6px; padding: 16px 18px; font-size: 13px; line-height: 1.5; color-scheme: dark; }
  dialog::backdrop { background: rgb(0 0 0 / 0.5); }
  h2 { font-size: 15px; margin: 0 0 10px; } p { margin: 8px 0; }
  ul { list-style: none; margin: 0; padding: 0; max-height: 240px; overflow: auto; border: 1px solid #383838; border-radius: 4px; }
  li { padding: 5px 10px; overflow-wrap: anywhere; } li + li { border-top: 1px solid #383838; }
  small { display: block; font-size: 12px; color: #a0a0a0; } .dim { color: #a0a0a0; } .warn { color: #f0b070; }
  .btns { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
  button { font: inherit; background: #2a2c2e; color: inherit; border: 1px solid #555; border-radius: 4px; padding: 4px 12px; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; } .del { background: #b3261e; border-color: #b3261e; color: #fff; }
  button:focus-visible { outline: 2px solid #58a6ff; outline-offset: 1px; }
</style>
