<script lang="ts">
  import { DBT_API } from '../../../lib/dbt/api';
  // Macro chain for the focused model or macro file: the macros it calls (recursive), each dispatch shown with the
  // implementation dbt picks for this adapter and the other candidates, and for a macro the places that call it.
  // Every row opens its file at the macro's line.
  import { dbt, dbtWaitText } from '../../../lib/dbt/state.svelte';
  import { openDbtPath } from '../../../lib/dbt/errlinks';
  let { visible = false }: { visible?: boolean } = $props();

  type Row = { kind?: string; id: string; name: string; pkg: string; path: string | null; line: number; callers?: number; seen?: boolean;
    dispatch?: { name: string; ns: string | null; impl: string | null; cands: Row[] }; children?: Row[]; calledBy?: Row[] };
  let roots = $state<Row[]>([]);
  let err = $state('');
  let ms = $state<number | null>(null);
  let shut = $state<Record<string, boolean>>({});
  let loadedFor = '';
  let loaded = $state(false);

  async function load(path: string) {
    loadedFor = path;
    try {
      const r = await fetch(DBT_API + 'macro-chain?path=' + encodeURIComponent(path), { cache: 'no-store' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      if (loadedFor !== path) return;
      roots = j.roots; ms = j.ms; err = ''; loaded = true;
    } catch (e) { err = (e as Error).message; }
  }
  // Fusion's language server exposes no macro call graph, so the chain is a dbt-core feature: say so, ask nothing.
  const fusion = $derived(dbt.engine === 'fusion');
  $effect(() => { const f = dbt.focus; if (visible && dbt.state === 'ready' && !fusion && f && f !== loadedFor) void load(f); });

  const open = (r: Row) => { if (r.path) openDbtPath(r.path, r.line); };
  const label = (r: Row) => (r.pkg && r.pkg !== 'dbt' ? r.pkg + '.' : '') + r.name;
</script>

{#snippet item(r: Row, key: string)}
  {@const kids = r.children ?? []}
  <li>
    <div class="row">
      {#if kids.length}<button type="button" class="tw" onclick={() => (shut[key] = !shut[key])}>{shut[key] ? '▸' : '▾'}</button>{:else}<span class="tw"></span>{/if}
      <button type="button" class="nm" title={r.path ? r.path + ':' + r.line : 'no file in this workspace'} disabled={!r.path} onclick={() => open(r)}>{label(r)}</button>
      {#if r.dispatch}<span class="tag">dispatch</span>{/if}
      {#if r.seen}<span class="k">(shown above)</span>{/if}
      <span class="k">{r.callers != null ? 'called by ' + r.callers : ''}</span>
    </div>
    {#if r.dispatch && r.dispatch.cands.length > 1}
      <div class="cands k">candidates for this adapter, in search order:
        {#each r.dispatch.cands as c, i (c.id)}<button type="button" class="cand" class:on={c.id === r.dispatch.impl} onclick={() => open(c)}>{label(c)}{i === 0 ? ' (used)' : ''}</button>{/each}
      </div>
    {/if}
    {#if kids.length && !shut[key]}<ul>{#each kids as k, i (k.id + i)}{@render item(k, key + '/' + i)}{/each}</ul>{/if}
  </li>
{/snippet}

<div class="chain">
  <div class="bar"><b>Macro chain</b> <span class="k">{dbt.focus || 'focus a model or macro file'}{ms != null ? ' · ' + ms + ' ms' : ''}</span></div>
  {#if fusion}<p class="k">The macro chain needs the dbt-core engine. This project runs on dbt Fusion, which does not expose which macros call which. To use it, point "dbt executable" in the dbt launch settings at a dbt-core install (for example .venv/bin/dbt) and restart dbt.</p>
  {:else if dbt.state !== 'ready'}<p class="k">{dbtWaitText('macro calls')}</p>
  {:else if err}<p class="err">{err}</p>
  {:else if !dbt.focus}<p class="k">Open a model or macro file to see its macro calls.</p>
  {:else if !loaded}<p class="k">Loading macro calls...</p>
  {:else if !roots.length}<p class="k">No model or macro is defined in this file.</p>
  {:else}
    {#each roots as r, i (r.id)}
      <section>
        <div class="row head"><button type="button" class="nm" onclick={() => open(r)}>{label(r)}</button> <span class="k">{r.kind}{r.dispatch?.impl ? ' · dispatches to ' + r.dispatch.impl.replace(/^macro\./, '') : ''}</span></div>
        {#if r.children?.length}<div class="k sub">calls</div><ul>{#each r.children as k, j (k.id + j)}{@render item(k, i + '/' + j)}{/each}</ul>{:else}<div class="k sub">calls no macros</div>{/if}
        {#if r.calledBy}
          <div class="k sub">called by {r.calledBy.length}</div>
          <ul>{#each r.calledBy as c, j (c.id + j)}<li><div class="row"><span class="tw"></span><button type="button" class="nm" disabled={!c.path} onclick={() => open(c)}>{label(c)}</button> <span class="k">{c.kind}</span></div></li>{/each}</ul>
        {/if}
      </section>
    {/each}
  {/if}
</div>

<style>
  .chain { height: 100%; overflow: auto; padding: 6px 10px; font-size: 12px; }
  .bar { margin-bottom: 6px; }
  .k { opacity: 0.7; }
  .err { color: var(--error, #f14c4c); }
  ul { list-style: none; margin: 0; padding-left: 16px; }
  section > ul { padding-left: 0; }
  section { margin-bottom: 10px; }
  .row { display: flex; align-items: center; gap: 6px; line-height: 20px; }
  .head { font-weight: 600; }
  .sub { margin: 4px 0 2px; }
  .tw { width: 14px; border: 0; background: none; color: inherit; padding: 0; cursor: pointer; }
  .nm, .cand { border: 0; background: none; color: var(--link, #4daafc); padding: 0; cursor: pointer; font: inherit; }
  .nm:disabled { color: inherit; cursor: default; }
  .tag { font-size: 10px; padding: 0 4px; border: 1px solid currentColor; border-radius: 3px; opacity: 0.8; }
  .cands { padding-left: 34px; display: flex; flex-wrap: wrap; gap: 8px; }
  .cand.on { font-weight: 600; }
</style>
