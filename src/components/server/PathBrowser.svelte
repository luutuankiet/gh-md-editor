<script lang="ts">
  import { fileIconUrl, folderIconUrl } from '../../lib/file-icons';

  // A path box over a listing of the folder it points into, for pickers that
  // choose a file or folder anywhere on the host (an interpreter, a go
  // binary). The box takes an absolute path, `~` / `~/x`, or a path relative
  // to `base`; the server resolves it and the resolved folder is shown under
  // the box. Whatever follows the last `/` filters the listing as you type,
  // prefix matches first.
  //
  // Keys: Up/Down move between the box and the rows; Tab completes the box
  // to the selected (or only) match; Enter on a folder row descends, Enter on
  // a file row picks it; Enter in the box hands its text to onPick as typed
  // (the caller's server route resolves it the same way).
  let { start = './', base = '', exec = false, placeholder = '', onPick, onCancel }: {
    start?: string;
    base?: string;
    exec?: boolean;
    placeholder?: string;
    onPick: (path: string) => void;
    onCancel: () => void;
  } = $props();

  type Entry = { name: string; type: string; exec?: boolean };

  // svelte-ignore state_referenced_locally
  let value = $state(start);
  let input = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let entries = $state<Entry[]>([]);
  let resolved = $state('');
  let parent = $state<string | null>(null);
  let listError = $state('');
  // -1 = the box owns Enter; 0 = the `..` row; 1.. = filtered entries.
  let sel = $state(-1);
  let seq = 0;
  let lastDir: string | null = null;

  // `~/dev/fo` → dir `~/dev`, filter `fo`. No slash at all is a filter over
  // the base folder, except a bare `~`, which is home.
  function parts(v: string): { dir: string; filter: string } {
    if (v === '~') return { dir: '~', filter: '' };
    const i = v.lastIndexOf('/');
    if (i < 0) return { dir: '', filter: v };
    return { dir: v.slice(0, i) || '/', filter: v.slice(i + 1) };
  }

  $effect(() => {
    const { dir } = parts(value);
    if (dir === lastDir) return; // typing the filter must not refetch
    lastDir = dir;
    const n = ++seq;
    const q = new URLSearchParams({ path: dir });
    if (base) q.set('base', base);
    if (exec) q.set('exec', '1');
    fetch(`/api/browse?${q}`)
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (n !== seq) return;
        resolved = d.path ?? '';
        if (!ok) { entries = []; parent = null; listError = d.error ? `cannot list ${d.path ?? dir}` : 'cannot list folder'; return; }
        listError = '';
        parent = d.parent ?? null;
        entries = d.entries ?? [];
      })
      .catch(() => { if (n === seq) { entries = []; listError = 'cannot list folder'; } });
  });

  let filtered = $derived.by(() => {
    const q = parts(value).filter.toLowerCase();
    if (!q) return entries.slice(0, 400);
    const pre = entries.filter((e) => e.name.toLowerCase().startsWith(q));
    const mid = entries.filter((e) => !e.name.toLowerCase().startsWith(q) && e.name.toLowerCase().includes(q));
    return [...pre, ...mid].slice(0, 400);
  });

  function dirPrefix(): string {
    const { dir } = parts(value);
    if (!dir) return '';
    return dir.endsWith('/') ? dir : dir + '/';
  }

  function focusEnd() {
    sel = -1;
    queueMicrotask(() => {
      input?.focus();
      input?.setSelectionRange(value.length, value.length);
    });
  }

  function goUp() {
    if (!parent) return;
    value = parent.endsWith('/') ? parent : parent + '/';
    focusEnd();
  }

  function pickRow(e: Entry) {
    if (e.type === 'dir') { value = dirPrefix() + e.name + '/'; focusEnd(); }
    else onPick(resolved ? `${resolved.replace(/\/$/, '')}/${e.name}` : dirPrefix() + e.name);
  }

  // Tab: the selected row, else the only match, else the longest common prefix.
  function complete() {
    const row = sel > 0 ? filtered[sel - 1] : filtered.length === 1 ? filtered[0] : null;
    if (row) {
      value = dirPrefix() + row.name + (row.type === 'dir' ? '/' : '');
      focusEnd();
      return;
    }
    const q = parts(value).filter.toLowerCase();
    const pre = filtered.filter((e) => e.name.toLowerCase().startsWith(q)).map((e) => e.name);
    if (!pre.length) return;
    let common = pre[0];
    for (const n of pre) while (!n.toLowerCase().startsWith(common.toLowerCase())) common = common.slice(0, -1);
    if (common.length > q.length) { value = dirPrefix() + common; focusEnd(); }
  }

  function commit() {
    const p = value.trim();
    if (p) onPick(p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') { e.preventDefault(); onCancel(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, filtered.length); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, -1); return; }
    if (e.key === 'Tab') { e.preventDefault(); complete(); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (sel === -1) commit();
    else if (sel === 0) goUp();
    else { const row = filtered[sel - 1]; if (row) pickRow(row); }
  }

  $effect(() => {
    if (sel < 0 || !listEl) return;
    listEl.querySelector('.prow.selected')?.scrollIntoView({ block: 'nearest' });
  });

  $effect(() => {
    if (input) focusEnd();
  });
</script>

<div class="pbrowser">
  <input
    bind:this={input}
    class="pinput"
    bind:value
    onkeydown={onKeydown}
    oninput={() => { sel = -1; }}
    {placeholder}
    spellcheck="false"
    autocomplete="off"
  />
  <div class="presolved" title={resolved}>{resolved || ' '}</div>
  {#if listError}<div class="perror">{listError}</div>{/if}
  <div class="plist" bind:this={listEl} role="listbox">
    <button type="button" role="option" aria-selected={sel === 0} class="prow" class:selected={sel === 0} onclick={goUp} disabled={!parent}>
      <span class="pup"><i class="codicon codicon-arrow-up" aria-hidden="true"></i></span>
      <span class="pname">..</span>
    </button>
    {#each filtered as e, i (e.name)}
      <button
        type="button"
        role="option"
        aria-selected={sel === i + 1}
        class="prow"
        class:selected={sel === i + 1}
        class:dim={exec && e.type === 'file' && !e.exec}
        onmousemove={() => (sel = i + 1)}
        onclick={() => pickRow(e)}
      >
        <img class="picon" alt="" aria-hidden="true" src={e.type === 'dir' ? folderIconUrl(e.name, false) : fileIconUrl(e.name)} />
        <span class="pname" class:dir={e.type === 'dir'}>{e.name}{e.type === 'dir' ? '/' : ''}</span>
        {#if exec && e.exec}<span class="ptag">executable</span>{/if}
      </button>
    {/each}
  </div>
  <div class="phint">Tab completes · Enter on a folder opens it, on a file picks it · Enter in the box uses the typed path</div>
</div>

<style>
  .pbrowser { display: flex; flex-direction: column; gap: 3px; }
  .pinput {
    width: 100%;
    box-sizing: border-box;
    padding: 5px 8px;
    border: 1px solid #0e639c;
    background: #3c3c3c;
    color: #e0e0e0;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 12px;
    outline: none;
  }
  .presolved {
    padding: 0 8px;
    color: #8a8a8a;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .perror { padding: 0 8px; color: #ff7b72; font-size: 12px; }
  .plist { max-height: min(46vh, 420px); overflow-y: auto; display: flex; flex-direction: column; }
  .prow {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    border: none;
    background: transparent;
    color: #c5c8c6;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 12px;
    text-align: left;
    padding: 3px 8px;
    cursor: pointer;
  }
  .prow.selected { background: #04395e; color: #fff; }
  .prow:disabled { opacity: 0.4; cursor: default; }
  .prow.dim { opacity: 0.55; }
  .picon { width: 16px; height: 16px; flex: 0 0 16px; }
  .pup { width: 16px; flex: 0 0 16px; text-align: center; color: #949494; }
  .pname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pname.dir { font-weight: 600; }
  .ptag { margin-left: auto; color: #4ec27a; font-size: 11px; }
  .phint { padding: 2px 8px; color: #8a8a8a; font-size: 11px; }
</style>
