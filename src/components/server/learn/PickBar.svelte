<script lang="ts">
  // The bar under the list while exercises are picked: makes a focus session
  // from them, or adds them to the active one. The reader stays on the list.
  import { onMount } from 'svelte';
  import { focus, loadFocus, saveForLater, setFocusItems, startFocus, undoStart } from '../../../lib/focus.svelte';
  import { backTo, count, type FocusDone } from '../../../lib/map-focus';
  import { clearPicks, includeLeft, picks, restore, snapshot } from '../../../lib/pick.svelte';
  import { map } from '../../../lib/map-store.svelte';
  import { titleOf } from '../../../lib/exercises-home.svelte';
  import { UNPLACED_ID } from '../../../lib/learning-graph';
  import ActionIcon from './ActionIcon.svelte';

  let { order }: { order: () => string[] } = $props();  // the ids of the list as it is grouped now

  onMount(() => { if (!focus.loaded) void loadFocus(); });
  const active = $derived(focus.active ? focus.sessions[focus.active] ?? null : null);
  const n = $derived(picks.ids.size);
  let typed = $state<string | null>(null);
  let busy = $state(false);
  type Said = { text: string; undo: () => void; back?: FocusDone['back'] };
  let said = $state<Said | null>(null);
  $effect(() => { if (picks.showing) said = null; });
  $effect(() => { if (!n) typed = null; });

  // The closest parent all picks share, else their set, else a plain name.
  const suggested = $derived.by(() => {
    const ids = [...picks.ids];
    if (!ids.length) return '';
    const graph = map.graph;
    if (graph && ids.every((id) => graph.node(id))) {
      let shared = graph.upward(ids[0]).slice(1);
      for (const id of ids) { const up = new Set(graph.upward(id)); shared = shared.filter((x) => up.has(x)); }
      const at = shared.find((x) => x !== UNPLACED_ID);
      if (at) return graph.node(at)!.title;
    }
    const sets = new Set(ids.map((id) => id.slice(3).split('/')[0]));
    return sets.size === 1 ? titleOf([...sets][0]) : 'Focus session';
  });
  const title = $derived(typed ?? suggested);
  const inOrder = () => {
    const listed = order().filter((id) => picks.ids.has(id));
    return [...new Set([...listed, ...picks.ids])];
  };

  // Undo of a session also brings the picks back.
  function finish(text: string, undo: () => void, back?: Said['back']) {
    const [kept, name] = [snapshot(), typed];
    clearPicks();
    said = { text: focus.saveError ? `${text} Not saved yet: ${focus.saveError}` : text, undo: () => { undo(); restore(kept); typed = name; said = null; }, back };
  }
  async function start() {
    const before = active;
    busy = true;
    const { session } = await startFocus({ kind: 'custom', id: null }, title.trim(), inOrder());
    busy = false;
    finish(`Focus started with ${count(session.items.length)}.${before ? ` "${before.title}" is kept.` : ''}`,
      () => void undoStart(session.id, before?.id ?? null, true),
      before ? backTo(before, session) : undefined);
  }
  async function goBack(back: NonNullable<Said['back']>) {
    const done = await back.run();
    said = { text: done.text, undo: () => { void done.undo(); said = null; } };
  }
  function addTo() {
    const to = active!;
    const fresh = inOrder().filter((id) => !to.items.includes(id));
    const already = n - fresh.length;
    if (fresh.length) void setFocusItems(to.id, [...to.items, ...fresh]);
    finish(`${fresh.length} added to "${to.title}".${already ? ` ${already} already in it.` : ''}`, () => {
      const items = focus.sessions[to.id]?.items;
      if (items && fresh.length) void setFocusItems(to.id, items.filter((id) => !fresh.includes(id)));
    });
  }
  function save() {
    const [name, items] = [title.trim() || 'Focus session', inOrder()];
    const id = saveForLater(name, items);
    finish(`Saved "${name}" for later with ${count(items.length)}. It is in Focus sessions.`, () => void undoStart(id, null, true));
  }
  const clear = () => (n || picks.left.length ? finish('Picks cleared.', () => {}) : clearPicks());

  // An open menu or dialog, or a field with text, takes Esc first.
  function escape(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented || !picks.showing) return;
    if ((e.target as HTMLElement).closest?.('input, textarea, select') || document.querySelector('dialog[open], [aria-modal="true"], [role=menu]')) return;
    clear();
  }
</script>

<svelte:window onkeydown={escape} />

{#if picks.showing || said}
  <div class="pickbar" role="region" aria-label="Picked exercises">
    <span class="n" class:said role="status" title={!said && picks.left.length ? 'Done, skipped or archived exercises are left out' : undefined}>{#if said}{said.text}{:else if !n && !picks.left.length}Click exercises to pick them.{:else}{n} picked{#if picks.left.length}<span class="dim">, {picks.left.length} left out<span class="vh"> because they are done, skipped or archived</span></span>{/if}{/if}</span>
    {#if said}
      {#if said.back}<button type="button" title="Make it the active session again" onclick={() => void goBack(said!.back!)}><ActionIcon name="back" /><span class="cut">{said.back.label}</span></button>{/if}
      <button type="button" title="Undo" onclick={said.undo}><ActionIcon name="clear" />Undo</button>
      <button type="button" class="x" aria-label="Close" title="Close this message" onclick={() => (said = null)}><span class="codicon codicon-close" aria-hidden="true"></span></button>
    {:else}
      {#if picks.left.length}<button type="button" title="Pick the done, skipped or archived ones too" onclick={includeLeft}><ActionIcon name="add" />Include</button>{/if}
      {#if n}
        {#if active}<button type="button" disabled={busy} title="Add these to the end of {active.title}" onclick={addTo}><ActionIcon name="add" />Add to focus</button>{/if}
        <input type="text" aria-label="Title of the new session" title="Name it so you recognise it in Focus sessions." maxlength="300" value={title} disabled={busy}
          oninput={(e) => (typed = e.currentTarget.value)} onkeydown={(e) => { if (e.key === 'Escape') { typed = null; e.currentTarget.blur(); e.preventDefault(); e.stopPropagation(); } else if (e.key === 'Enter' && !e.isComposing) void start(); }} />
        <button type="button" class:go={!active} disabled={busy} title="Make a session of these and start it" onclick={() => void start()}><ActionIcon name="focus" />Start focus</button>
        <button type="button" disabled={busy} title="Make a session of these without starting it" onclick={save}><span class="codicon codicon-bookmark" aria-hidden="true"></span>Save for later</button>
      {/if}
      <button type="button" title={n || picks.left.length ? 'Clear the picks (Esc)' : 'Stop picking (Esc)'} onclick={clear}><span class="codicon codicon-close" aria-hidden="true"></span>{n || picks.left.length ? 'Clear' : 'Stop'}</button>
    {/if}
  </div>
{/if}

<style>
  .pickbar { position: sticky; bottom: 12px; z-index: 5; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 16px; padding: 9px 12px; font-size: 13px;
    background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 6px; box-shadow: 0 4px 16px rgb(0 0 0 / 45%); }
  .n { flex: 0 1 auto; min-width: 0; margin-right: auto; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
  .said { flex: 1 1 240px; }
  .vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .dim { color: var(--dim, #a0a0a0); }
  input { flex: 1 1 90px; min-width: 0; max-width: 260px; padding: 3px 8px; font: inherit; color: inherit; background: var(--bg, #1e1e1e); border: 1px solid var(--edge, #757a80); border-radius: 4px; }
  input:focus-visible, button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  button { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; font: inherit; color: inherit; background: none; border: 1px solid var(--edge, #757a80); border-radius: 4px; cursor: pointer; white-space: nowrap; }
  button:hover:not(:disabled) { border-color: var(--accent, #58a6ff); }
  button:disabled { opacity: 0.6; cursor: default; }
  .go { color: #fff; background: #a85500; border-color: #a85500; }
  .cut { max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
  .codicon { font-size: 14px; }
</style>
