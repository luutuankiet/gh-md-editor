<script lang="ts">
  // Files of work done here that were never sent: the only copy is in a folder on this computer.
  import { leftOutLine, type LeftOut } from '../../../lib/stand-in.svelte';
  import { toClipboard } from '../../../lib/clipboard';

  let { left }: { left: LeftOut } = $props();
  let copied = $state(false);

  async function copy() {
    if (!(await toClipboard(left.folder))) return;
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }
</script>

<p class="left"><span class="codicon codicon-files" aria-hidden="true"></span> <span class="words" title={left.files.join('\n')}>{leftOutLine(left)}</span>
  <button type="button" title="Copy the path of their folder: {left.folder}" onclick={() => void copy()}><span class="codicon codicon-copy" aria-hidden="true"></span> {copied ? 'Copied' : 'Copy folder path'}</button></p>

<style>
  .left { grid-column: 1 / -1; flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; margin: 0; font-size: 12px; color: var(--dim, #a0a0a0); }
  .words { min-width: 0; flex: 0 1 auto; max-width: calc(100% - 22px); overflow-wrap: anywhere; } .codicon { font-size: 14px; }
  button { display: inline-flex; align-items: center; gap: 4px; font: inherit; color: inherit; background: none; border: 0; padding: 1px 2px; cursor: pointer; text-decoration: underline; white-space: nowrap; }
  button:hover { color: var(--fg, #ddd); } button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
</style>
