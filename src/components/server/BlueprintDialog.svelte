<script lang="ts">
  // Reads the saved copy of an archived exercise: file list on the left (README
  // or entry file first, .grade/ files under their own heading), the picked file's text on the
  // right, and what the copy left out at the bottom. Read only.
  import { onMount } from 'svelte';
  import { readBlueprint, sortFiles, type Blueprint, type BlueprintFile } from '../../lib/blueprints';

  let { host, id, title, onclose }: { host: string; id: string; title: string; onclose: () => void } = $props();

  let dialog: HTMLDialogElement;
  let bp = $state<Blueprint | null>(null);
  let error = $state<string | null>(null);
  let current = $state<string | null>(null);

  const files = $derived(bp ? sortFiles(bp) : []);
  const mine = $derived(files.filter((f) => !f.path.startsWith('.grade/')));
  const grade = $derived(files.filter((f) => f.path.startsWith('.grade/')));
  const shown = $derived(files.find((f) => f.path === current) ?? null);
  const REASON: Record<string, string> = { 'too-large': 'over 64 KB', binary: 'binary', 'over-cap': 'past the size cap', excluded: 'left out by rule' };

  onMount(() => {
    dialog.showModal();
    readBlueprint(host, id).then((b) => { bp = b; current = sortFiles(b)[0]?.path ?? null; }, (e) => { error = String(e?.message ?? e); });
  });
</script>

{#snippet list(group: BlueprintFile[])}
  <ul>
    {#each group as f (f.path)}
      <li><button type="button" class:on={f.path === current} aria-current={f.path === current ? 'true' : undefined} onclick={() => (current = f.path)}>{f.path}</button></li>
    {/each}
  </ul>
{/snippet}

<dialog bind:this={dialog} aria-labelledby="bp-title" onclose={onclose}>
  <div class="top">
    <h2 id="bp-title">{title} <span class="dim">saved copy from {host}</span></h2>
    <button type="button" onclick={() => dialog.close()}>Close</button>
  </div>
  {#if error}
    <p class="bad" role="alert">Could not load the copy: {error}</p>
  {:else if !bp}
    <p class="dim" role="status">Loading…</p>
  {:else}
    {#if bp.legacy}<p class="note">Only the README and task were saved for this one.</p>{/if}
    {#if bp.partial}<p class="note">This copy is partial: some files were left out.</p>{/if}
    <div class="body">
      <nav aria-label="Files">
        {@render list(mine)}
        {#if grade.length}<h3>.grade/</h3>{@render list(grade)}{/if}
        {#if !files.length}<p class="dim">No files were saved.</p>{/if}
      </nav>
      <!-- Focusable so the keyboard can scroll a long file. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre tabindex="0" aria-label={shown ? `Contents of ${shown.path}` : 'No file picked'}>{shown?.text ?? ''}</pre>
    </div>
    {#if bp.skipped.length}
      <details class="skipped">
        <summary>Not saved ({bp.skipped.length})</summary>
        <ul>{#each bp.skipped as s (s.path)}<li><code>{s.path}</code> <span class="dim">{REASON[s.reason] ?? s.reason}</span></li>{/each}</ul>
      </details>
    {/if}
  {/if}
</dialog>

<style>
  dialog { width: min(1000px, calc(100vw - 32px)); height: min(720px, calc(100vh - 48px)); box-sizing: border-box; background: #252526; color: #d0d0d0; border: 1px solid #555; border-radius: 6px; padding: 14px 16px; font-size: 13px; line-height: 1.5; color-scheme: dark; }
  dialog[open] { display: flex; flex-direction: column; }
  dialog::backdrop { background: rgb(0 0 0 / 0.5); }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  h2 { font-size: 15px; margin: 0; overflow-wrap: anywhere; } h2 .dim { font-weight: 400; font-size: 12px; }
  h3 { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: #a0a0a0; margin: 10px 0 2px 6px; }
  p { margin: 8px 0; } .dim { color: #a0a0a0; } .bad { color: #f48771; }
  .note { border: 1px solid #383838; border-left: 3px solid #e58520; border-radius: 4px; padding: 6px 10px; }
  .body { display: grid; grid-template-columns: minmax(160px, 240px) minmax(0, 1fr); gap: 10px; flex: 1; min-height: 0; margin-top: 10px; }
  nav { overflow: auto; border: 1px solid #383838; border-radius: 4px; padding: 4px 0; }
  ul { list-style: none; margin: 0; padding: 0; }
  nav button { display: block; width: 100%; text-align: left; border: 0; border-radius: 0; background: none; padding: 2px 8px; overflow-wrap: anywhere; white-space: normal; }
  nav button:hover { background: #2a2d2e; } nav button.on { background: #37373d; color: #fff; }
  pre { margin: 0; overflow: auto; border: 1px solid #383838; border-radius: 4px; padding: 8px 10px; background: #1e1e1e; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre; tab-size: 4; }
  .skipped { margin-top: 8px; } .skipped summary { cursor: pointer; color: #a0a0a0; } .skipped ul { max-height: 120px; overflow: auto; } .skipped li { padding: 1px 0; } code { font-size: 12px; }
  button { font: inherit; background: #2a2c2e; color: inherit; border: 1px solid #555; border-radius: 4px; padding: 4px 12px; cursor: pointer; }
  button:focus-visible, pre:focus-visible { outline: 2px solid #58a6ff; outline-offset: 1px; }
</style>
