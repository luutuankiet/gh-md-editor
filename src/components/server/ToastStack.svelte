<script lang="ts">
  import { dismiss, toastState, type Toast } from '../../lib/toasts.svelte';

  const secs = (t: Toast) => Math.max(0, Math.floor((toastState.now - t.started) / 1000));
  // An action closes its toast after it runs; for a choice the label is the answer.
  function act(t: Toast, run?: () => void) {
    run?.();
    if (t.kind === 'choice') t.close = undefined;
    dismiss(t.id);
  }
  function key(e: KeyboardEvent, t: Toast) {
    if (e.key === 'Escape') { e.stopPropagation(); dismiss(t.id); }
  }
</script>

<div class="toasts" role="region" aria-label="Notifications" aria-live="polite">
  {#each toastState.list as t (t.id)}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="toast {t.kind}" role={t.kind === 'error' ? 'alert' : 'status'} tabindex="0" onkeydown={(e) => key(e, t)}>
      <div class="row">
        {#if t.kind === 'progress'}<span class="spin" aria-hidden="true"></span>{:else if t.kind === 'error'}<span class="ico" aria-hidden="true">!</span>{/if}
        <span class="title">{t.title}</span>
        {#if t.kind === 'progress'}<span class="secs">{secs(t)}s</span>{/if}
        <button type="button" class="x" title={t.kind === 'progress' ? 'Cancel' : 'Dismiss (Escape)'} aria-label="Dismiss" onclick={() => dismiss(t.id)}><i class="codicon codicon-close" aria-hidden="true"></i></button>
      </div>
      {#if t.kind === 'progress' || t.actions.length}
        <div class="acts">
          {#each t.actions as a (a.label)}<button type="button" onclick={() => act(t, a.run)}>{a.label}</button>{/each}
          {#if t.kind === 'progress'}<button type="button" onclick={() => dismiss(t.id)}>Cancel</button>{/if}
        </div>
      {/if}
    </div>
  {/each}
</div>

<style>
  .toasts {
    position: fixed;
    right: 12px;
    bottom: calc(34px + var(--guide-height, 0px));
    z-index: 300;
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: min(420px, calc(100vw - 24px));
    pointer-events: none;
  }
  .toast {
    pointer-events: auto;
    background: #252526;
    border: 1px solid #454545;
    border-left: 3px solid #3794ff;
    border-radius: 4px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.55);
    color: #cccccc;
    font-size: 12px;
    padding: 8px 10px;
  }
  .toast.error { border-left-color: #f14c4c; }
  .toast.choice { border-left-color: #cca700; }
  .toast:focus-visible { outline: 1px solid #007fd4; }
  .row { display: flex; align-items: center; gap: 8px; }
  .title { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .secs { color: #8b8b8b; font-variant-numeric: tabular-nums; }
  .ico { color: #f14c4c; font-weight: 700; width: 14px; text-align: center; }
  .spin {
    width: 12px;
    height: 12px;
    flex: none;
    border: 2px solid #3794ff;
    border-right-color: transparent;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .x { background: none; border: 0; color: #8b8b8b; cursor: pointer; padding: 0 2px; }
  .x:hover { color: #fff; }
  .acts { display: flex; justify-content: flex-end; gap: 6px; margin-top: 8px; }
  .acts button {
    background: #0e639c;
    border: 0;
    border-radius: 2px;
    color: #fff;
    cursor: pointer;
    font-size: 12px;
    padding: 3px 10px;
  }
  .acts button:hover { background: #1177bb; }
</style>
