<script lang="ts">
  // An (i) button that explains one control or section. Click (not hover, so
  // touch works) opens a small popover; Escape or a click outside closes it.
  // Props: label (names the control: aria-label is "About <label>"), text (the
  // explanation, plain text). The popover is position: fixed and clamped to the
  // viewport, so it fits a 420 px pane.
  let { label, text }: { label: string; text: string } = $props();

  let open = $state(false);
  let btn: HTMLButtonElement | undefined = $state();
  let pop: HTMLDivElement | undefined = $state();
  let pos = $state({ left: 0, top: 0 });
  const id = `infotip-${Math.random().toString(36).slice(2, 9)}`;

  function place() {
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const w = Math.min(260, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 8));
    const h = pop?.offsetHeight ?? 80;
    const below = r.bottom + 6;
    pos = { left, top: below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 6) : below };
  }
  function toggle(e: MouseEvent) {
    e.stopPropagation();
    open = !open;
    if (open) requestAnimationFrame(place);
  }
  // Keyboard focus opens the tip too; a pointer press focuses first, so it is
  // skipped there and the click toggles instead. Blur closes it.
  let pressing = false;
  function onFocus() {
    if (pressing) return;
    open = true;
    requestAnimationFrame(place);
  }
  function onBlur() { open = false; }
  function onDoc(e: MouseEvent) {
    if (open && !pop?.contains(e.target as Node) && !btn?.contains(e.target as Node)) open = false;
  }
  function onKey(e: KeyboardEvent) {
    if (open && e.key === 'Escape') { open = false; btn?.focus(); }
  }
</script>

<svelte:window onclick={onDoc} onkeydown={onKey} onresize={() => open && place()} />

<button bind:this={btn} type="button" class="infotip" aria-label="About {label}" aria-expanded={open}
  aria-controls={open ? id : undefined} aria-describedby={open ? id : undefined}
  onpointerdown={() => { pressing = true; setTimeout(() => (pressing = false), 0); }}
  onfocus={onFocus} onblur={onBlur} onclick={toggle}><span class="codicon codicon-info"></span></button>
{#if open}
  <div bind:this={pop} {id} class="infotip-pop" role="note" style="left:{pos.left}px;top:{pos.top}px">{text}</div>
{/if}

<style>
  .infotip {
    display: inline-flex; align-items: center; justify-content: center; padding: 1px; margin: 0 2px;
    border: none; background: none; color: var(--dim, inherit); cursor: pointer; border-radius: 3px;
    vertical-align: middle; opacity: 0.8;
  }
  .infotip:hover, .infotip:focus-visible, .infotip[aria-expanded='true'] { opacity: 1; color: var(--accent, inherit); }
  .infotip .codicon { font-size: 14px; }
  .infotip-pop {
    position: fixed; z-index: 1000; max-width: min(260px, calc(100vw - 16px)); width: max-content;
    padding: 8px 10px; font-size: 12px; line-height: 1.45; font-weight: normal; white-space: normal; text-align: left;
    background: var(--ctl, #2a2c2e); color: var(--fg, #d0d0d0);
    border: 1px solid var(--edge, #555); border-radius: 6px; box-shadow: 0 4px 16px rgb(0 0 0 / 0.3);
  }
</style>
