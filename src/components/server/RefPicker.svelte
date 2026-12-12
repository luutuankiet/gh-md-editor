<script lang="ts" module>
  export interface RefInfo { name: string; kind: string }
</script>

<script lang="ts">
  // A filterable ref picker for the compare panel. A native <select> cannot be
  // typed into, and a repo with a few hundred remote branches and tags makes
  // scrolling one useless. Typed text that matches nothing exactly is offered
  // as-is, which is how a commit hash gets in: the server's resolveRef is the
  // only thing that can say whether it names a commit.
  let { value = '', refs = [], recent = [], workingTree = false, label = '', title = '', onPick }: {
    value?: string;
    refs?: RefInfo[];
    // Shown first, in order: the current branch and the last few picks.
    recent?: string[];
    // The incoming side may be the working tree, encoded as ''.
    workingTree?: boolean;
    label?: string;
    title?: string;
    onPick: (v: string) => void;
  } = $props();

  interface Opt { id: string; value: string; text: string; group: string }

  let open = $state(false);
  let query = $state('');
  let active = $state(0);
  let root = $state<HTMLDivElement>();
  let input = $state<HTMLInputElement>();
  const uid = `rp${Math.random().toString(36).slice(2, 8)}`;

  const GROUPS: [string, string][] = [['local', 'Local branches'], ['remote', 'Remote branches'], ['tag', 'Tags']];

  const options = $derived.by(() => {
    const q = query.trim().toLowerCase();
    const hit = (s: string) => !q || s.toLowerCase().includes(q);
    const out: Opt[] = [];
    const push = (v: string, text: string, group: string) => out.push({ id: `${uid}-${out.length}`, value: v, text, group });
    if (workingTree && hit('working tree')) push('', 'working tree', '');
    const known = new Set(refs.map((r) => r.name));
    for (const r of recent) if (hit(r)) push(r, r, 'Recent');
    for (const [kind, name] of GROUPS) {
      for (const r of refs) if (r.kind === kind && hit(r.name)) push(r.name, r.name, name);
    }
    const typed = query.trim();
    if (typed && !known.has(typed) && !recent.includes(typed)) push(typed, `Use '${typed}'`, 'Ref or commit');
    return out;
  });

  function show() {
    open = true;
    query = '';
    active = Math.max(0, options.findIndex((o) => o.value === value));
    queueMicrotask(() => input?.focus());
  }

  function choose(o: Opt | undefined) {
    if (!o) return;
    open = false;
    onPick(o.value);
  }

  function key(e: KeyboardEvent) {
    const n = options.length;
    if (e.key === 'ArrowDown') active = n ? (active + 1) % n : 0;
    else if (e.key === 'ArrowUp') active = n ? (active - 1 + n) % n : 0;
    else if (e.key === 'Home') active = 0;
    else if (e.key === 'End') active = Math.max(0, n - 1);
    else if (e.key === 'Enter') choose(options[active]);
    else if (e.key === 'Escape') open = false;
    else return;
    e.preventDefault();
    document.getElementById(options[active]?.id ?? '')?.scrollIntoView({ block: 'nearest' });
  }

  $effect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (root && !root.contains(e.target as Node)) open = false; };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  });
</script>

<div class="rp" bind:this={root}>
  {#if open}
    <input
      bind:this={input}
      class="rp-input"
      role="combobox"
      aria-expanded="true"
      aria-controls="{uid}-list"
      aria-activedescendant={options[active]?.id}
      aria-label={label}
      placeholder="Filter refs, or type a sha"
      bind:value={query}
      oninput={() => (active = 0)}
      onkeydown={key}
      onblur={() => setTimeout(() => { if (root && !root.contains(document.activeElement)) open = false; }, 0)}
    />
    <div class="rp-list" id="{uid}-list" role="listbox" aria-label={label}>
      {#each options as o, i (o.id)}
        {#if o.group && o.group !== options[i - 1]?.group}
          <div class="rp-group" role="presentation">{o.group}</div>
        {/if}
        <div
          id={o.id}
          class="rp-opt"
          class:active={i === active}
          class:current={o.value === value}
          role="option"
          aria-selected={o.value === value}
          tabindex="-1"
          onpointerdown={(e) => e.preventDefault()}
          onclick={() => choose(o)}
          onkeydown={() => {}}
          onpointermove={() => (active = i)}
        >{o.text}</div>
      {:else}
        <div class="rp-group">No matching refs</div>
      {/each}
    </div>
  {:else}
    <button type="button" class="rp-btn" {title} aria-haspopup="listbox" aria-label="{label}: {value || 'working tree'}" onclick={show}>
      <span class="rp-val">{value || (workingTree ? 'working tree' : 'pick a ref')}</span>
      <i class="codicon codicon-chevron-down" aria-hidden="true"></i>
    </button>
  {/if}
</div>

<style>
  .rp { position: relative; flex: 1 1 0; min-width: 0; }
  .rp-btn, .rp-input {
    width: 100%;
    box-sizing: border-box;
    background: #1e1e1e;
    color: #c5c8c6;
    border: 1px solid #404040;
    border-radius: 4px;
    font-size: 12px;
    padding: 2px 4px;
  }
  .rp-btn { display: flex; align-items: center; gap: 4px; cursor: pointer; text-align: left; }
  .rp-btn:hover { border-color: #5a5a5a; }
  .rp-input { outline: none; border-color: #0e639c; }
  .rp-val { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rp-list {
    position: absolute;
    z-index: 20;
    left: 0;
    right: 0;
    top: calc(100% + 2px);
    max-height: 280px;
    overflow: auto;
    background: #252526;
    border: 1px solid #454545;
    border-radius: 4px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
  }
  .rp-group { padding: 4px 8px 2px; color: #6e7681; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.04em; }
  .rp-opt {
    padding: 2px 8px 2px 14px;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 11.5px;
  }
  .rp-opt.current { color: #79c0ff; }
  .rp-opt.active { background: #04395e; }
</style>
