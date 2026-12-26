<script lang="ts">
  // VS Code-style Settings editor over the keys in src/lib/settings-schema.
  // Two tabs write two files: User is this editor's own
  // ~/.config/gh-md-editor/settings.json, Workspace is the open workspace's
  // .vscode/settings.json. VS Code's own user files are read for their values
  // and shown as inherited, never written. Every write goes through
  // PUT /api/settings, which edits one key and keeps the file's comments.
  import { onMount } from 'svelte';
  import { currentWorkspace } from '../../lib/lsp-control.svelte';
  import { loadLangAssociations } from '../../lib/lang-assoc.svelte';
  import { LANGS, describeLang } from '../../lib/lang-detect';
  import { SETTINGS, settingError, type SettingDef } from '../../lib/settings-schema.svelte';
  import DbtSettings from './dbt/DbtSettings.svelte';
  import SearchSettings from './SearchSettings.svelte';
  import HostDataSettings from './HostDataSettings.svelte';

  type Scope = 'user' | 'workspace';
  type Layer = { file: string; scope: Scope | 'vscode'; values: Record<string, unknown>; error?: string };
  type SettingsErr = { file: string; key?: string; error: string };
  type View = {
    effective: { associations: Record<string, string>; scrollbarSize: number | null };
    errors: SettingsErr[];
    // Values that work but deserve a word; they never block a save. Absent from an older server.
    warnings?: { file: string; key?: string; warning: string }[];
    layers: Layer[];
    files: { user: string; workspace: string };
  };

  let {
    onOpenJson,
    onOpenKeybindings,
    query: preset = '',
  }: {
    onOpenJson: (scope: Scope) => void;
    onOpenKeybindings?: () => void;
    // A search to open on, e.g. the one key a "Configure Limit" link is about.
    query?: string;
  } = $props();

  let scope = $state<Scope>('user');
  let query = $state('');
  let searchShown = $state(true);
  let dbtShown = $state(true);
  let hostDataShown = $state(true);
  $effect(() => { if (preset) query = preset; });
  let data = $state<View | null>(null);
  let loadError = $state<string | null>(null);
  // Per key: the last write's failure, or a value the input refused.
  let fieldError = $state<Record<string, string>>({});
  let busy = $state(false);
  let body = $state<HTMLDivElement | null>(null);

  const langNames = [...LANGS].map((l) => l.name).sort((a, b) => a.localeCompare(b));
  // Top-level category, the part before the first ›, for the contents list.
  const top = (d: SettingDef) => d.cat.split(' › ')[0];
  const CATS = [...new Set(SETTINGS.map(top))];

  async function refresh() {
    try {
      const r = await fetch(`/api/settings?workspace=${encodeURIComponent(currentWorkspace())}`, { cache: 'no-store' });
      const b = await r.json();
      if (!r.ok) { loadError = b.error ?? `HTTP ${r.status}`; return; }
      data = b as View;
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

  // Exercise and chat keys live only in the User file, whichever tab is open.
  const scopeFor = (key: string): Scope => (SETTINGS.find((d) => d.key === key)?.userOnly ? 'user' : scope);
  const layerOf = (s: Scope | 'vscode') => data?.layers.filter((l) => l.scope === s) ?? [];
  const has = (s: Scope | 'vscode', key: string) => layerOf(s).some((l) => key in l.values);
  const valueIn = (s: Scope, key: string): unknown => layerOf(s)[0]?.values[key];
  // VS Code's user files that set this key, later file winning, for the hint.
  function inheritedFromVsCode(key: string): unknown {
    let v: unknown = undefined;
    for (const l of layerOf('vscode')) if (key in l.values) v = l.values[key];
    return v;
  }
  // What the other layers below this tab add up to, for the placeholder: the
  // User tab sees VS Code's value, the Workspace tab sees User's too.
  function below(key: string, d: SettingDef): unknown {
    let v = inheritedFromVsCode(key);
    if (scopeFor(key) === 'workspace' && has('user', key)) v = valueIn('user', key);
    return v === undefined ? d.default : v;
  }
  const scopeFile = (s: Scope) => (s === 'user' ? data?.files.user : data?.files.workspace) ?? '';
  // Server-side problems for this key in this tab's file, or in VS Code's
  // (which affect every tab, since they are inherited), plus a value of the
  // wrong type in this tab's file.
  function warningsOf(d: SettingDef): string[] {
    const mine = layerOf(scopeFor(d.key))[0]?.file;
    return (data?.warnings ?? []).filter((w) => w.key === d.key && w.file === mine).map((w) => w.warning);
  }
  function problems(d: SettingDef): string[] {
    if (!data) return [];
    const mine = layerOf(scopeFor(d.key))[0]?.file;
    const vsc = new Set(layerOf('vscode').map((l) => l.file));
    const out = data.errors.filter((e) => e.key === d.key && (e.file === mine || vsc.has(e.file))).map((e) => (vsc.has(e.file) ? `${e.error} (in ${e.file})` : e.error));
    const v = valueIn(scopeFor(d.key), d.key);
    const bad = d.type !== 'number' || !out.length ? settingError(d, v) : null;
    if (bad) out.push(`This file holds ${JSON.stringify(v)}, which ${bad}; it is ignored.`);
    return out;
  }

  // `@modified` lists only keys this tab's file sets, as in VS Code.
  let shown = $derived.by(() => {
    let q = query.trim().toLowerCase();
    const modOnly = q.includes('@modified');
    q = q.replace('@modified', '').trim();
    return SETTINGS.filter((d) => {
      if (modOnly && !has(scopeFor(d.key), d.key)) return false;
      if (!q) return true;
      return `${d.cat}: ${d.title} ${d.key} ${d.desc} ${(d.options ?? []).join(' ')}`.toLowerCase().includes(q);
    });
  });
  let modifiedCount = $derived(SETTINGS.filter((d) => has(scopeFor(d.key), d.key)).length);

  function jump(cat: string) {
    body?.querySelector(`[data-cat="${CSS.escape(cat)}"]`)?.scrollIntoView({ block: 'start' });
  }

  async function write(key: string, value: unknown) {
    busy = true;
    try {
      const r = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: currentWorkspace(), scope: scopeFor(key), key, value }),
      });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) { fieldError = { ...fieldError, [key]: b.error ?? `HTTP ${r.status}` }; return; }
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

  // Writing the default removes the key, so the file holds only real changes,
  // except where a lower layer set something else and this tab must override it.
  function commit(d: SettingDef, v: unknown) {
    const bad = settingError(d, v);
    if (bad) { fieldError = { ...fieldError, [d.key]: `Value ${bad}.` }; return; }
    if (JSON.stringify(valueIn(scopeFor(d.key), d.key)) === JSON.stringify(v)) return;
    const inherited = scopeFor(d.key) === 'workspace' && has('user', d.key) ? valueIn('user', d.key) : inheritedFromVsCode(d.key);
    if (inherited === undefined && JSON.stringify(v) === JSON.stringify(d.default)) return void write(d.key, null);
    void write(d.key, v);
  }

  function commitNumber(d: SettingDef, raw: string) {
    const t = raw.trim();
    if (!t) return void write(d.key, null);
    commit(d, Number(t));
  }

  function commitString(d: SettingDef, raw: string) {
    if (raw === '' ) return void write(d.key, null);
    commit(d, raw);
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
    const cur = { ...asMap(valueIn(scopeFor(key), key)) };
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
    const { [pattern]: _gone, ...rest } = asMap(valueIn(scopeFor(key), key));
    void write(key, rest);
  }

  const unknownLang = (l: string) => !!l && !describeLang(l);
  const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
</script>

<div class="st">
  <div class="st-head">
    <div class="row">
      <input class="search" type="search" placeholder="Search settings (@modified for changed ones)" bind:value={query} aria-label="Search settings" />
      <span class="count">{shown.length} setting{shown.length === 1 ? '' : 's'}</span>
      {#if onOpenKeybindings}<button type="button" class="link" onclick={onOpenKeybindings}>Keyboard Shortcuts</button>{/if}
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

  <div class="st-main">
    <nav class="toc" aria-label="Setting categories">
      {#each CATS as c}
        {@const n = shown.filter((d) => top(d) === c).length}
        <button type="button" class="toc-item" disabled={!n} onclick={() => jump(c)}>{c}<span class="toc-n">{n || ''}</span></button>
      {/each}
      <button type="button" class="toc-item" onclick={() => jump('learner-search')}>Search by meaning</button>
      <button type="button" class="toc-item" onclick={() => jump('dbt')}>dbt</button>
      <button type="button" class="toc-item" onclick={() => jump('host-data')}>Exercise folders</button>
      <button type="button" class="toc-item mod" onclick={() => { query = query.includes('@modified') ? query.replace('@modified', '').trim() : `@modified ${query}`.trim(); }}>
        Modified<span class="toc-n">{modifiedCount || ''}</span>
      </button>
    </nav>
  <div class="st-body" bind:this={body}>
    {#if loadError}
      <div class="err">Cannot read settings: {loadError}</div>
    {:else if !data}
      <div class="note">Loading…</div>
    {:else}
      {#if layerOf(scope)[0]?.error}
        <div class="err">{scopeFile(scope)}: {layerOf(scope)[0]?.error}. Fix it in the JSON file; edits here are refused until it parses.</div>
      {/if}
      {#each shown as d, i (d.key)}
        {@const set = has(scopeFor(d.key), d.key)}
        {@const other = scope === 'user' ? 'workspace' : 'user'}
        {@const inh = inheritedFromVsCode(d.key)}
        {@const probs = [...problems(d), ...(fieldError[d.key] ? [fieldError[d.key]] : [])]}
        {@const v = valueIn(scopeFor(d.key), d.key)}
        {@const eff = v !== undefined && !settingError(d, v) ? v : below(d.key, d)}
        {#if i === 0 || top(shown[i - 1]) !== top(d)}
          <h2 class="cat-h" data-cat={top(d)}>{top(d)}</h2>
        {/if}
        <section class="item" class:modified={set}>
          <div class="title">
            <span class="cat">{d.cat}: </span><b>{d.title}</b>
            {#if !d.userOnly && has(other, d.key)}
              <span class="hint">{scope === 'user' ? '(Modified in Workspace)' : '(Also modified in User)'}</span>
            {/if}
            {#if inh !== undefined}
              <span class="hint" title="VS Code's user settings, read only">(Inherited from VS Code: {JSON.stringify(inh)})</span>
            {/if}
            {#if set}
              <button type="button" class="link" disabled={busy} onclick={() => void write(d.key, null)} title="Remove this key from the file">Reset</button>
            {/if}
          </div>
          <div class="key">{d.key}{#if d.perLanguage}<span class="tag" title={'Can also be set inside a language block such as "[python]": { ... } in settings.json'}>per language</span>{/if}{#if d.userOnly}<span class="tag" title="Always saved to your User settings file, whichever tab is open; a workspace .vscode/settings.json never sets it">user setting</span>{/if}{#if d.reopen}<span class="tag" title="Views already open keep the old value">applies to new views</span>{/if}</div>

          {#if d.type === 'boolean'}
            <label class="check">
              <input type="checkbox" checked={eff === true} disabled={busy} onchange={(e) => commit(d, (e.currentTarget as HTMLInputElement).checked)} />
              <span class="desc">{d.desc}</span>
            </label>
          {:else}
            <div class="desc">{d.desc}</div>
          {/if}

          {#if d.type === 'number'}
            <div class="ctl">
              <input
                class="num"
                class:bad={probs.length > 0}
                type="number"
                min={d.min}
                max={d.max}
                step={d.int ? 1 : 'any'}
                placeholder={below(d.key, d) == null ? 'not set' : String(below(d.key, d))}
                value={typeof v === 'number' ? String(v) : v === undefined ? '' : JSON.stringify(v)}
                disabled={busy}
                onchange={(e) => commitNumber(d, (e.currentTarget as HTMLInputElement).value)}
                onkeydown={(e) => { if (e.key === 'Enter') commitNumber(d, (e.currentTarget as HTMLInputElement).value); }}
              />
              <span class="meta">
                {#if d.min !== undefined && d.max !== undefined}{d.min}–{d.max} · {/if}default {d.default ?? 'none'}
                {#if d.key === 'editor.scrollbar.verticalScrollbarSize'} · in effect: {data.effective.scrollbarSize ?? d.default}px{/if}
              </span>
            </div>
          {:else if d.type === 'enum'}
            <div class="ctl">
              <select disabled={busy} value={eff} onchange={(e) => commit(d, (e.currentTarget as HTMLSelectElement).value)}>
                {#each d.options ?? [] as o, oi}
                  <option value={o}>{o}{d.optionDesc?.[oi] ? ` · ${d.optionDesc[oi]}` : ''}</option>
                {/each}
              </select>
              <span class="meta">default {d.default}</span>
            </div>
          {:else if d.type === 'string'}
            <div class="ctl">
              <input
                class="str"
                type="text"
                placeholder={show(below(d.key, d)) || 'not set'}
                value={typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v)}
                disabled={busy}
                onchange={(e) => commitString(d, (e.currentTarget as HTMLInputElement).value)}
                onkeydown={(e) => { if (e.key === 'Enter') commitString(d, (e.currentTarget as HTMLInputElement).value); }}
              />
            </div>
          {:else if d.type === 'json'}
            <div class="ctl">
              <code class="mono val">{v === undefined ? `${show(eff)} (not set here)` : show(v)}</code>
              <button type="button" class="link" onclick={() => onOpenJson(scopeFor(d.key))}>Edit in settings.json</button>
            </div>
          {:else if d.type === 'map'}
            {@const rows = Object.entries(asMap(v))}
            <div class="map">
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
                      <button type="button" title="Edit item" aria-label="Edit item" disabled={busy} onclick={() => startEdit(d.key, pattern, lang)}><i class="codicon codicon-edit" aria-hidden="true"></i></button>
                      <button type="button" title="Remove item" aria-label="Remove item" disabled={busy} onclick={() => removeRow(d.key, pattern)}><i class="codicon codicon-close" aria-hidden="true"></i></button>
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
          {#each warningsOf(d) as w}
            <div class="fieldwarn">{w}</div>
          {/each}
        </section>
      {:else}
        {#if !searchShown && !dbtShown && !hostDataShown}<div class="note">No settings match "{query}".</div>{/if}
      {/each}
    {/if}
    <!-- dbt launch settings: their own per-workspace store, not the User/Workspace files above. -->
    <SearchSettings {query} bind:shown={searchShown} />
    <DbtSettings {query} bind:visible={dbtShown} />
    <HostDataSettings {query} bind:visible={hostDataShown} />
  </div>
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
  .st-main { flex: 1; min-height: 0; display: flex; }
  .toc { flex: none; width: 170px; overflow: auto; padding: 8px 0; border-right: 1px solid #2b2b2b; display: flex; flex-direction: column; }
  .toc-item { display: flex; justify-content: space-between; text-align: left; border-radius: 0; padding: 4px 14px; color: #bbb; font-size: 13px; }
  .toc-item:disabled { opacity: 0.4; }
  .toc-item.mod { margin-top: 8px; border-top: 1px solid #2b2b2b; padding-top: 8px; }
  .toc-n { color: #777; font-size: 11px; }
  .st-body { flex: 1; min-height: 0; overflow: auto; padding: 8px 16px 24px; }
  .cat-h { font-size: 18px; font-weight: 600; color: #e7e7e7; margin: 18px 0 4px 14px; }
  .cat-h:first-child { margin-top: 6px; }
  .count { color: #888; font-size: 12px; margin-left: 8px; white-space: nowrap; }
  .tag { margin-left: 8px; padding: 0 5px; border: 1px solid #3c3c3c; border-radius: 3px; color: #999; font-family: inherit; font-size: 10px; }
  .check { display: flex; gap: 8px; align-items: flex-start; cursor: pointer; }
  .check input { margin-top: 5px; }
  .check .desc { margin: 4px 0 2px; }
  select { background: #3c3c3c; color: #ddd; border: 1px solid #3c3c3c; border-radius: 3px; padding: 3px 6px; font: inherit; font-size: 13px; max-width: 420px; }
  .str { width: 360px; max-width: 100%; }
  .val { color: #ce9178; max-width: 600px; }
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
  .fieldwarn { color: #cca700; font-size: 12px; margin-top: 6px; white-space: pre-wrap; }
  .err { color: #f48771; font-size: 12px; margin-top: 6px; white-space: pre-wrap; }
  .note { color: #888; padding: 12px 0; }
</style>
