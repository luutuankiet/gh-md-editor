<script lang="ts">
  // A file past the large file limit, in three phases: the VS Code style
  // prompt (Open Anyway / Configure Limit), the progress bar while it streams,
  // and a lightweight read-only viewer once it is in. The viewer is plain
  // CodeMirror with line numbers, a find box and nothing else: no grammar,
  // folding, overview ruler, git gutter, language server or edit history,
  // each of which walks the whole document and is what stalls a tab on a
  // file this size. CodeMirror only renders the lines in view, so scrolling
  // stays smooth however long the file is.
  import { onDestroy } from 'svelte';
  import { EditorState } from '@codemirror/state';
  import { EditorView, lineNumbers, highlightActiveLine, highlightActiveLineGutter, keymap, drawSelection } from '@codemirror/view';
  import { search, searchKeymap } from '@codemirror/search';
  import { defaultKeymap } from '@codemirror/commands';
  import { monokaiCodeBundle } from '../../lib/monokai-dimmed';
  import { formatBytes, largeDocs } from '../../lib/large-file';

  let { path, name, size, phase, loaded = 0, error = '', onOpen, onCancel, onConfigure }: {
    path: string;
    name: string;
    size: number;
    phase: 'prompt' | 'loading' | 'open' | 'failed';
    loaded?: number;
    error?: string;
    onOpen: () => void;
    onCancel: () => void;
    onConfigure: () => void;
  } = $props();

  let host = $state<HTMLDivElement | null>(null);
  let view: EditorView | null = null;
  let pct = $derived(size > 0 ? Math.min(100, Math.floor((loaded / size) * 100)) : 0);

  $effect(() => {
    if (phase !== 'open' || !host || view) return;
    const doc = largeDocs.get(path);
    if (!doc) return;
    view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc,
        extensions: [
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          lineNumbers(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          drawSelection(),
          search({ top: true }),
          keymap.of([...searchKeymap, ...defaultKeymap]),
          monokaiCodeBundle,
          EditorView.theme({ '&': { height: '100%' }, '.cm-scroller': { overflow: 'auto' } }),
        ],
      }),
    });
  });

  onDestroy(() => {
    view?.destroy();
    view = null;
  });
</script>

{#if phase === 'open'}
  <div class="lf-open">
    <div class="lf-banner" data-testid="large-file-banner">
      {name} ({formatBytes(size)}, {(largeDocs.get(path)?.lines ?? 0).toLocaleString()} lines) is open read-only, without syntax highlighting, folding or language features, because it is very large.
    </div>
    <div class="lf-editor" bind:this={host}></div>
  </div>
{:else}
  <div class="lf-center">
    {#if phase === 'prompt'}
      <p>The file is not displayed in the text editor because it is very large ({formatBytes(size)}).</p>
      <div class="lf-actions">
        <button type="button" class="link" onclick={onOpen}>Open Anyway</button>
        <button type="button" class="link" onclick={onConfigure}>Configure Limit</button>
      </div>
    {:else if phase === 'loading'}
      <p>Opening {name}...</p>
      <div class="lf-bar" role="progressbar" aria-valuemin="0" aria-valuemax={size} aria-valuenow={loaded}>
        <div class="lf-fill" style:width="{pct}%"></div>
      </div>
      <p class="lf-count">{formatBytes(loaded)} of {formatBytes(size)} ({pct}%)</p>
      <div class="lf-actions"><button type="button" class="link" onclick={onCancel}>Cancel</button></div>
    {:else}
      <p>{name} could not be opened: {error}</p>
      <div class="lf-actions">
        <button type="button" class="link" onclick={onOpen}>Try Again</button>
        <button type="button" class="link" onclick={onConfigure}>Configure Limit</button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .lf-center {
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    color: var(--fg-muted, #9da5b4);
    font-size: 13px;
    padding: 0 24px;
    text-align: center;
  }
  .lf-center p {
    margin: 0;
  }
  .lf-actions {
    display: flex;
    gap: 16px;
    margin-top: 4px;
  }
  .link {
    background: none;
    border: 0;
    padding: 0;
    color: var(--link, #3794ff);
    cursor: pointer;
    font: inherit;
  }
  .link:hover {
    text-decoration: underline;
  }
  .lf-bar {
    width: min(420px, 80%);
    height: 6px;
    border-radius: 3px;
    background: rgba(255, 255, 255, 0.1);
    overflow: hidden;
    margin-top: 6px;
  }
  .lf-fill {
    height: 100%;
    background: var(--link, #3794ff);
    transition: width 0.1s linear;
  }
  .lf-count {
    font-variant-numeric: tabular-nums;
  }
  .lf-open {
    height: 100%;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .lf-banner {
    flex: none;
    padding: 4px 10px;
    font-size: 12px;
    color: var(--fg-muted, #9da5b4);
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }
  .lf-editor {
    flex: 1;
    min-height: 0;
  }
  .lf-editor :global(.cm-editor) {
    height: 100%;
  }
</style>
