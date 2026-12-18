<script lang="ts">
  import { toClipboard } from '../../lib/clipboard';

  // The text on a chat's screen as plain, selectable text: the way out when a
  // full-screen program has taken the mouse and nothing can be highlighted.
  let { read, onclose }: { read: () => string; onclose: () => void } = $props();

  let dialog = $state<HTMLDialogElement | null>(null);
  let area = $state<HTMLTextAreaElement | null>(null);
  let text = $state('');
  let said = $state('');

  function refresh() {
    text = read();
    said = '';
    // The newest lines are at the bottom.
    requestAnimationFrame(() => { if (area) area.scrollTop = area.scrollHeight; });
  }
  $effect(() => { dialog?.showModal(); refresh(); });

  async function copy() {
    const picked = area ? text.slice(area.selectionStart, area.selectionEnd) : '';
    const ok = await toClipboard(picked || text, dialog ?? undefined);
    said = !ok ? 'The browser refused the copy. Select the text and press Cmd/Ctrl+C.' : picked ? 'Copied the selection.' : 'Copied everything.';
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<dialog bind:this={dialog} aria-label="Screen text" {onclose} onclick={(e) => { if (e.target === dialog) dialog?.close(); }}>
  <div class="box">
    <header>
      <strong>Screen text</strong>
      <span role="status">{said}</span>
      <button type="button" onclick={refresh}>Refresh</button>
      <button type="button" class="main" onmousedown={(e) => e.preventDefault()} onclick={copy}>Copy</button>
      <button type="button" onclick={() => dialog?.close()}>Close</button>
    </header>
    <textarea bind:this={area} readonly spellcheck="false" wrap="off" value={text} aria-label="Screen text"></textarea>
  </div>
</dialog>

<style>
  dialog { width: min(1000px, 92vw); height: 82vh; padding: 0; border: 1px solid #404040; border-radius: 8px; background: #1e1e1e; color: #c5c8c6; }
  dialog::backdrop { background: rgba(0, 0, 0, 0.55); }
  .box { height: 100%; display: flex; flex-direction: column; }
  header { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid #404040; font-size: 13px; }
  header span { flex: 1; font-size: 12px; color: #949494; }
  button { min-height: 24px; padding: 3px 12px; border: 1px solid #7a7a7a; border-radius: 5px; background: #353535; color: #c5c8c6; font-size: 12px; cursor: pointer; }
  button:hover, button.main { border-color: #e58520; }
  textarea:focus-visible { box-shadow: inset 0 0 0 2px #e58520; }
  textarea { flex: 1; min-height: 0; padding: 10px 12px; border: none; outline: none; resize: none; background: transparent; color: inherit; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style>
