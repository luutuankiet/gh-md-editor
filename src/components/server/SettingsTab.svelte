<script lang="ts">
  // VS Code-style Settings editor, scoped to the few settings.json keys this
  // editor actually reads. Two tabs write two files: User is this editor's own
  // ~/.config/gh-md-editor/settings.json, Workspace is the open workspace's
  // .vscode/settings.json. VS Code's own user files are read for their values
  // and shown as inherited, never written. Every write goes through
  // PUT /api/settings, which edits one key and keeps the file's comments.
  import { onMount } from 'svelte';
  import { currentWorkspace } from '../../lib/lsp-control.svelte';
  import { loadLangAssociations } from '../../lib/lang-assoc.svelte';
  import { LANGS, describeLang } from '../../lib/lang-detect';

  type Scope = 'user' | 'workspace';
  type Layer = { file: string; scope: Scope | 'vscode'; values: Record<string, unknown>; error?: string };
  type SettingsErr = { file: string; key?: string; error: string };
  type View = {
    keys: string[];
    scrollbar: { min: number; max: number; default: number };
    effective: { associations: Record<string, string>; scrollbarSize: number | null };
    errors: SettingsErr[];
    layers: Layer[];
    files: { user: string; workspace: string };
  };

  let {
    onOpenJson,
  }: {
    onOpenJson: (scope: Scope) => void;
  } = $props();

  const ASSOC = 'gh-md-editor.files.associations';
  const SB = 'editor.scrollbar.verticalScrollbarSize';
  const SB_OWN = 'gh-md-editor.editor.scrollbar.verticalScrollbarSize';

  type Def = { key: string; cat: string; title: string; desc: string; kind: 'number' | 'map' };
  const DEFS: Def[] = [
    {
      key: ASSOC,
      cat: 'Files: ',
      title: 'Associations',
      kind: 'map',
      desc: 'Pick the language of files by glob pattern, e.g. "**/macros/**/*.sql" → Jinja. A pattern without a slash matches the file name only. The language is a name from Change Language Mode, a VS Code language id, or an extension. Only this editor reads this key, so VS Code ignores it.',
    },
    {
      key: SB,
      cat: 'Editor › Scrollbar: ',
      title: 'Vertical Scrollbar Size',
      kind: 'number',
      desc: "Width in pixels of the overview ruler beside the editor's scrollbar. This is VS Code's own key, so in a shared settings.json it changes VS Code too.",
    },
    {
      key: SB_OWN,
      cat: 'Gh-md-editor › Editor › Scrollbar: ',
      title: 'Vertical Scrollbar Size',
      kind: 'number',
      desc: 'The same width for this editor only. Wins over Editor › Scrollbar: Vertical Scrollbar Size in the same file, and leaves VS Code alone.',
    },
  ];

  let scope = $state<Scope>('user');
  let query = $state('');
  let data = $state<View | null>(null);
  let loadError = $state<string | null>(null);
  // Per key: the last write's failure, or a value the input refused.
  let fieldError = $state<Record<string, string>>({});
  let busy = $state(false);

  const langNames = [...LANGS].map((l) => l.name).sort((a, b) => a.localeCompare(b));

  async function refresh() {
    try {
      const r = await fetch(`/api/settings?workspace=${encodeURIComponent(currentWorkspace())}`, { cache: 'no-store' });
      const body = await r.json();
      if (!r.ok) { loadError = body.error ?? `HTTP ${r.status}`; return; }
      data = body as View;
      loadError = null;
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e);
    }
  }

  onMount(() => {
    void refresh();
    const again = () => void refresh();
    window.addEventListener('focus', again);
    window.addEventListener('gmd:settings-changed', again);
    return () => {
      window.removeEventListener('focus', again);
      window.removeEventListener('gmd:settings-changed', again);
    };
  });

  const layerOf = (s: Scope | 'vscode') => data?.layers.filter((l) => l.scope === s) ?? [];
  const has = (s: Scope | 'vscode', key: string) => layerOf(s).some((l) => key in l.values);
  const valueIn = (s: Scope, key: string): unknown => layerOf(s)[0]?.values[key];
  // VS Code's user files that set this key, later file winning, for the hint.
  function inheritedFromVsCode(key: string): unknown {
    let v: unknown = undefined;
    for (const l of layerOf('vscode')) if (key in l.values) v = l.values[key];
    return v;
  }
  const scopeFile = (s: Scope) => (s === 'user' ? data?.files.user : data?.files.workspace) ?? '';
  // Server-side problems for this key in this tab's file, or in VS Code's
  // (which affect every tab, since they are inherited).
  function problems(key: string): string[] {
    if (!data) return [];
    const mine = layerOf(scope)[0]?.file;
    const vsc = new Set(layerOf('vscode').map((l) => l.file));
    return data.errors.filter((e) => e.key === key && (e.file === mine || vsc.has(e.file))).map((e) => (vsc.has(e.file) ? `${e.error} (in ${e.file})` : e.error));
  }

  let shown = $derived(
    DEFS.filter((d) => {
      const q = query.trim().toLowerCase();
      if (!q) return true;
      return `${d.cat}${d.title} ${d.key} ${d.desc}`.toLowerCase().includes(q);
    })
  );

  async function write(key: string, value: unknown) {
    busy = true;
    try {
      const r = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: currentWorkspace(), scope, key, value }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) { fieldError = { ...fieldError, [key]: body.error ?? `HTTP ${r.status}` }; return; }
      const { [key]: _gone, ...rest } = fieldError;
      fieldError = rest;
      await refresh();
      void loadLangAssociations(true);
      // An open tab of the JSON file reloads if clean, or shows the
      // changed-on-disk banner if it has edits; no focus event follows a write
      // this window made itself.
      window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
    } finally {
      busy = false;
    }
  }

  function commitNumber(key: string, raw: string) {
    const t = raw.trim();
    if (!t) return void write(key, null);
    const n = Number(t);
    const { min, max } = data?.scrollbar ?? { min: 4, max: 100 };
    if (!Number.isInteger(n) || n < min || n > max) {
      fieldError = { ...fieldError, [key]: `Value must be a whole number from ${min} to ${max}.` };
      return;
    }
    if (valueIn(scope, key) === n) return;
    void write(key, n);
  }

  const asMap = (v: unknown): Record<string, string> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};

  // The associations list editor: one row being added or edited at a time.
  let editing = $state<{ key: string; orig: string | null; pattern: string; lang: string } | null>(null);

  function startAdd(key: string) { editing = { key, orig: null, pattern: '', lang: '' }; }
  function startEdit(key: string, pattern: string, lang: string) { editing = { key, orig: pattern, pattern, lang }; }

  function commitEdit() {
    if (!editing) return;
    const { key, orig, pattern, lang } = editing;
    const p = pattern.trim();
    const l = lang.trim();
    if (!p || !l) { fieldError = { ...fieldError, [key]: 'Both a pattern and a language are needed.' }; return; }
    const cur = { ...asMap(valueIn(scope, key)) };
    const next: Record<string, string> = {};
    // Keep the row's place when it is edited, append when it is new.
    let placed = false;
    for (const [k, v] of Object.entries(cur)) {
      if (k === orig) { next[p] = l; placed = true; } else if (k !== p) next[k] = v;
    }
    if (!placed) next[p] = l;
    editing = null;
    void write(key, next);
  }

  function removeRow(key: string, pattern: string) {
    const { [pattern]: _gone, ...rest } = asMap(valueIn(scope, key));
    void write(key, rest);
  }

  const unknownLang = (l: string) => !!l && !describeLang(l);
</script>

<div class="st">
  <div class="st-head">
    <div class="row">
      <input class="search" type="search" placeholder="Search settings" bind:value={query} aria-label="Search settings" />
    </div>
    <div class="row tabs">
      <button type="button" class="tab" class:on={scope === 'user'} onclick={() => { scope = 'user'; editing = null; }} title={data?.files.user}>User</button>
      <button type="button" class="tab" class:on={scope === 'workspace'} onclick={() => { scope = 'workspace'; editing = null; }} title={data?.files.workspace}>Workspace</button>
      <span class="file" title={scopeFile(scope)}>{scopeFile(scope)}</span>
      <button type="button" class="json" title="Open Settings (JSON)" aria-label="Open Settings (JSON)" onclick={() => onOpenJson(scope)}>
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M4 2h5.5L13 5.5V14H4V2Zm1 1v10h7V6H9V3H5Zm5 .4V5h1.6L10 3.4ZM6.2 8.6l-.9.9.9.9-.5.5L4.3 9.5l1.4-1.4.5.5Zm4.6 0 .5-.5 1.4 1.4-1.4 1.4-.5-.5.9-.9-.9-.9ZM8.6 7.7h.8l-1 4h-.8l1-4Z"/></svg>
      </button>
    </div>
  </div>

  <div class="st-body">
    {#if loadError}
      <div class="err">Cannot read settings: {loadError}</div>
    {:else if !data}
      <div class="note">Loading…</div>
    {:else}
      {#if layerOf(scope)[0]?.error}
        <div class="err">{scopeFile(scope)}: {layerOf(scope)[0]?.error}. Fix it in the JSON file; edits here are refused until it parses.</div>
      {/if}
      {#each shown as d (d.key)}
        {@const set = has(scope, d.key)}
        {@const other = scope === 'user' ? 'workspace' : 'user'}
        {@const inh = inheritedFromVsCode(d.key)}
        {@const probs = [...problems(d.key), ...(fieldError[d.key] ? [fieldError[d.key]] : [])]}
        <section class="item" class:modified={set}>
          <div class="title">
            <span class="cat">{d.cat}</span><b>{d.title}</b>
            {#if has(other, d.key)}
              <span class="hint">{scope === 'user' ? '(Modified in Workspace)' : '(Also modified in User)'}</span>
            {/if}
            {#if inh !== undefined}
              <span class="hint" title="VS Code's user settings, read only">(Inherited from VS Code: {JSON.stringify(inh)})</span>
            {/if}
            {#if set}
              <button type="button" class="link" disabled={busy} onclick={() => void write(d.key, null)} title="Remove this key from the file">Reset</button>
            {/if}
          </div>
          <div class="key">{d.key}</div>
          <div class="desc">{d.desc}</div>

          {#if d.kind === 'number'}
            {@const v = valueIn(scope, d.key)}
            <div class="ctl">
              <input
                class="num"
                class:bad={probs.length > 0}
                type="number"
                min={data.scrollbar.min}
                max={data.scrollbar.max}
                step="1"
                placeholder={d.key === SB ? String(data.scrollbar.default) : 'not set'}
                value={typeof v === 'number' ? String(v) : v === undefined ? '' : JSON.stringify(v)}
                disabled={busy}
                onchange={(e) => commitNumber(d.key, (e.currentTarget as HTMLInputElement).value)}
                onkeydown={(e) => { if (e.key === 'Enter') commitNumber(d.key, (e.currentTarget as HTMLInputElement).value); }}
              />
              <span class="meta">
                {data.scrollbar.min}–{data.scrollbar.max}
                {#if d.key === SB} · default {data.scrollbar.default}{/if}
                · in effect: {data.effective.scrollbarSize ?? data.scrollbar.default}px
              </span>
            </div>
          {:else}
            {@const v = valueIn(scope, d.key)}
            {@const rows = Object.entries(asMap(v))}
            <div class="map">
              {#if v !== undefined && rows.length === 0 && (typeof v !== 'object' || Array.isArray(v))}
                <div class="err">This file holds {JSON.stringify(v)}, which is not an object; it is ignored.</div>
              {/if}
              {#if rows.length}
                <div class="map-head"><span>Item</span><span>Value</span></div>
              {/if}
              {#each rows as [pattern, lang] (pattern)}
                {#if editing?.key === d.key && editing.orig === pattern}
                  {@render editRow()}
                {:else}
                  <div class="map-row">
                    <span class="mono">{pattern}</span>
                    <span class="mono" class:warn={unknownLang(lang)} title={unknownLang(lang) ? 'No language by this name; the file opens as if no rule matched' : undefined}>{lang}</span>
                    <span class="acts">
                      <button type="button" title="Edit item" aria-label="Edit item" disabled={busy} onclick={() => startEdit(d.key, pattern, lang)}>✎</button>
                      <button type="button" title="Remove item" aria-label="Remove item" disabled={busy} onclick={() => removeRow(d.key, pattern)}>×</button>
                    </span>
                  </div>
                {/if}
              {/each}
              {#if editing?.key === d.key && editing.orig === null}
                {@render editRow()}
              {:else}
                <button type="button" class="add" disabled={busy} onclick={() => startAdd(d.key)}>Add Item</button>
              {/if}
              {#if Object.keys(data.effective.associations).length}
                <div class="meta">In effect across all files: {Object.keys(data.effective.associations).length} rule{Object.keys(data.effective.associations).length === 1 ? '' : 's'}</div>
              {/if}
            </div>
          {/if}

          {#each probs as p}
            <div class="err">{p}</div>
          {/each}
        </section>
      {:else}
        <div class="note">No settings match "{query}".</div>
      {/each}
    {/if}
  </div>
</div>

{#snippet editRow()}
  {#if editing}
    <div class="map-row edit">
      <!-- svelte-ignore a11y_autofocus -->
      <input class="mono" placeholder="glob, e.g. **/*.sql" bind:value={editing.pattern} autofocus onkeydown={(e) => { if (e.key === 'Enter') commitEdit(); if (e.key === 'Escape') editing = null; }} />
      <input class="mono" placeholder="language" list="gmd-settings-langs" bind:value={editing.lang} onkeydown={(e) => { if (e.key === 'Enter') commitEdit(); if (e.key === 'Escape') editing = null; }} />
      <span class="acts">
        <button type="button" class="ok" onclick={commitEdit}>OK</button>
        <button type="button" onclick={() => { editing = null; }}>Cancel</button>
      </span>
    </div>
  {/if}
{/snippet}

<datalist id="gmd-settings-langs">
  {#each langNames as n}<option value={n}></option>{/each}
</datalist>

<style>
  .st { display: flex; flex-direction: column; height: 100%; min-height: 0; background: #1e1e1e; color: #ccc; font-size: 13px; }
  .st-head { padding: 10px 16px 0; border-bottom: 1px solid #333; display: flex; flex-direction: column; gap: 8px; flex: none; }
  .row { display: flex; gap: 4px; align-items: center; }
  input { background: #2a2a2a; color: #ddd; border: 1px solid #3c3c3c; border-radius: 3px; padding: 3px 6px; font: inherit; font-size: 13px; }
  input:focus { outline: 1px solid #007fd4; border-color: #007fd4; }
  input.bad { border-color: #be1100; }
  input.search { flex: 1; min-width: 0; padding: 5px 8px; }
  .tabs { gap: 0; }
  .tab { background: none; border: 0; border-bottom: 1px solid transparent; color: #999; padding: 6px 12px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; cursor: pointer; }
  .tab:hover { color: #ddd; }
  .tab.on { color: #fff; border-bottom-color: #e7e7e7; }
  .file { margin-left: 12px; color: #777; font-size: 12px; font-family: var(--mono, monospace); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
  .json { background: none; border: 1px solid transparent; border-radius: 3px; color: #bbb; cursor: pointer; padding: 3px 5px; margin-bottom: 3px; display: flex; }
  .json:hover { background: #333; color: #fff; }
  .st-body { flex: 1; min-height: 0; overflow: auto; padding: 8px 16px 24px; }
  .item { position: relative; padding: 10px 14px 12px; border-left: 2px solid transparent; max-width: 900px; }
  .item:hover { background: rgba(255, 255, 255, 0.03); }
  .item.modified { border-left-color: #0c7d9d; }
  .title { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; color: #e7e7e7; }
  .title .cat { color: #bbb; margin-right: -6px; }
  .hint { color: #999; font-style: italic; font-size: 12px; }
  .key { color: #777; font-family: var(--mono, monospace); font-size: 11px; margin-top: 2px; }
  .desc { color: #9d9d9d; margin: 4px 0 8px; line-height: 1.4; }
  .ctl { display: flex; gap: 10px; align-items: center; }
  .num { width: 90px; }
  .meta { color: #888; font-size: 12px; }
  .map { display: flex; flex-direction: column; gap: 2px; max-width: 700px; }
  .map-head, .map-row { display: grid; grid-template-columns: 1fr 1fr 110px; gap: 8px; align-items: center; padding: 2px 6px; }
  .map-head { color: #888; font-size: 12px; border-bottom: 1px solid #333; }
  .map-row:hover { background: #2a2d2e; }
  .map-row .acts { display: flex; gap: 2px; justify-content: flex-end; visibility: hidden; }
  .map-row:hover .acts, .map-row.edit .acts { visibility: visible; }
  .map-row.edit input { min-width: 0; }
  .mono { font-family: var(--mono, monospace); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .warn { color: #cca700; }
  button { background: transparent; color: #bbb; border: 1px solid transparent; border-radius: 3px; padding: 2px 6px; font-size: 12px; cursor: pointer; }
  button:hover:not(:disabled) { background: #333; color: #fff; }
  button:disabled { opacity: 0.5; cursor: default; }
  .add { align-self: flex-start; background: #0e639c; color: #fff; margin-top: 4px; padding: 3px 10px; }
  .add:hover:not(:disabled) { background: #1177bb; }
  .ok { background: #0e639c; color: #fff; }
  .link { color: #4daafc; padding: 0 4px; font-size: 12px; }
  .err { color: #f48771; font-size: 12px; margin-top: 6px; white-space: pre-wrap; }
  .note { color: #888; padding: 12px 0; }
</style>
