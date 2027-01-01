<script lang="ts" module>
  export type PickItem = { id: string; name: string; note?: string; ticked?: boolean };
  export type PickGroup = { label: string; items: PickItem[] };
</script>

<script lang="ts">
  import { tick, type Snippet } from 'svelte';

  // A searchable list with ticks, in groups. It knows nothing about branches:
  // the owner passes the rows and decides what a pick does. Focus stays in the
  // text box; the arrows move a highlight, as in the editor's quick open.
  let {
    groups,
    label,
    placeholder = '',
    onpick,
    onclose,
    opener = null,
    top,
    bottom,
  }: {
    groups: PickGroup[];
    label: string;
    placeholder?: string;
    onpick: (id: string) => void;
    // Escape asks for the focus to go back to where the list was opened from.
    onclose: (refocus: boolean) => void;
    // The button that opens the list. Its own click closes it.
    opener?: HTMLElement | null;
    top?: Snippet;
    bottom?: Snippet;
  } = $props();

  const uid = $props.id();
  let text = $state('');
  let active = $state(-1);
  let boxEl = $state<HTMLElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);

  const shown = $derived.by(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    return groups
      .map((g) => ({ label: g.label, items: g.items.filter((i) => words.every((w) => i.name.toLowerCase().includes(w))) }))
      .filter((g) => g.items.length);
  });
  const flat = $derived(shown.flatMap((g) => g.items));
  const activeId = $derived(flat[active]?.id);

  $effect(() => inputEl?.focus());
  let openerPressed = false;
  $effect(() => {
    const away = (e: PointerEvent) => {
      const path = e.composedPath();
      openerPressed = !!opener && path.includes(opener);
      if (boxEl && !path.includes(boxEl) && !openerPressed) onclose(false);
    };
    // Not in the click that opened the list.
    const timer = setTimeout(() => window.addEventListener('pointerdown', away, true));
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', away, true);
    };
  });

  function move(to: number) {
    if (!flat.length) return;
    active = (to + flat.length) % flat.length;
    void tick().then(() => boxEl?.querySelector('.item.active')?.scrollIntoView({ block: 'nearest' }));
  }

  // Tab out of the list closes it. No `relatedTarget`: the window lost focus,
  // or the focused element was removed.
  function onFocusOut(e: FocusEvent) {
    const to = e.relatedTarget as Node | null;
    if (to && !boxEl?.contains(to) && !openerPressed) onclose(false);
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') onclose(true);
    else if (e.target !== inputEl) return;
    else if (e.key === 'ArrowDown') move(active + 1);
    else if (e.key === 'ArrowUp') move(active < 0 ? -1 : active - 1);
    // No branch name holds a space, so Space is free to tick.
    else if (e.key === 'Enter' || e.key === ' ') {
      if (activeId !== undefined) onpick(activeId);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="pick" bind:this={boxEl} onkeydown={onKey} onfocusout={onFocusOut}>
  {@render top?.()}
  <input
    bind:this={inputEl}
    bind:value={text}
    type="text"
    spellcheck="false"
    autocomplete="off"
    {placeholder}
    role="combobox"
    aria-label={label}
    aria-expanded="true"
    aria-controls="{uid}-list"
    aria-activedescendant={active >= 0 && active < flat.length ? `${uid}-${active}` : undefined}
    oninput={() => { active = text.trim() ? 0 : -1; }}
  />
  <div class="items" id="{uid}-list" role="listbox" aria-multiselectable="true" aria-label={label}>
    {#each shown as g (g.label)}
      {#if g.label}<div class="group" role="presentation">{g.label}</div>{/if}
      {#each g.items as i (i.id)}
        <button
          type="button"
          class="item"
          class:active={i.id === activeId}
          id="{uid}-{flat.indexOf(i)}"
          role="option"
          aria-selected={!!i.ticked}
          tabindex="-1"
          title={i.name}
          onclick={() => { onpick(i.id); inputEl?.focus(); }}
        >
          <i class="codicon codicon-check" class:off={!i.ticked} aria-hidden="true"></i>
          <span class="name">{i.name}</span>
          {#if i.note}<small>{i.note}</small>{/if}
        </button>
      {/each}
    {/each}
    {#if !flat.length}<div class="group">No match</div>{/if}
  </div>
  {@render bottom?.()}
</div>

<style>
  .pick {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: min(340px, 90vw);
    padding: 6px;
    background: #252525;
    border: 1px solid #505050;
    border-radius: 4px;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
    color: #c5c8c6;
  }
  input {
    background: #1e1e1e;
    border: 1px solid #505050;
    border-radius: 3px;
    outline: none;
    color: inherit;
    font: inherit;
    padding: 3px 6px;
  }
  input:focus { border-color: #0e639c; }
  .items { max-height: min(320px, 45vh); overflow-y: auto; }
  .group { padding: 4px 6px 2px; color: #9d9d9d; font-size: 11px; }
  .item {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 2px 6px;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .item:hover { background: #2d2d2d; }
  .item.active { background: #04395e; color: #fff; }
  .item .codicon { font-size: 12px; }
  .item .off { visibility: hidden; }
  .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  small { margin-left: auto; flex: none; color: #9d9d9d; }
  .active small { color: inherit; }
</style>
