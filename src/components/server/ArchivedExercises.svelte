<script lang="ts">
  // The Archived section of the exercises home: exercises deleted on their host
  // whose copy the sync service still keeps. Each can be read, restored into
  // today's tmp/ folder of the served project, or removed from the cloud.
  // Given `row`, it renders only the Read and Restore buttons for that one
  // archived row, for the host view. Restore first reads the copy, because the
  // list does not say whether it holds starting files, then offers the choices:
  //   {#if e.localDeleted}<ArchivedExercises row={e} />{/if}
  import { fleet, loadFleet, openFromHome, titleOf, ago, type FleetRow } from '../../lib/exercises-home.svelte';
  import { readBlueprint, restoreBlueprint, forgetBlueprint, blueprintSize, type RestoreMode } from '../../lib/blueprints';
  import BlueprintDialog from './BlueprintDialog.svelte';

  let { row = undefined }: { row?: FleetRow } = $props();

  const hostOf = (e: FleetRow) => e.host ?? fleet.host;
  const keyOf = (e: FleetRow) => `${hostOf(e)}~${e.id}`;

  // Archived rows no live exercise was restored from, newest first.
  const archived = $derived.by(() => {
    if (!fleet.enabled) return [];
    const restored = new Set<string>();
    for (const r of [...fleet.local, ...fleet.exercises]) {
      const from = r.restoredFrom;
      if (from) restored.add(from);
    }
    return fleet.exercises.filter((e) => e.localDeleted && !restored.has(keyOf(e)))
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  });

  let reading = $state<FleetRow | null>(null);
  let busy = $state<string | null>(null);
  let confirming = $state<string | null>(null);
  let choosing = $state<{ key: string; fresh: boolean } | null>(null);
  let said = $state('');
  let failed = $state<Record<string, string>>({});

  const finished = (e: FleetRow) => {
    const last = e.finishedDates.at(-1);
    return e.state === 'done' || last ? `finished${last ? ` ${last}` : ''}` : 'not finished';
  };

  async function choose(e: FleetRow) {
    const k = keyOf(e);
    busy = k; said = ''; choosing = null; failed = { ...failed, [k]: '' };
    try {
      const { canStartFresh } = await readBlueprint(hostOf(e), e.id);
      choosing = { key: k, fresh: canStartFresh };
      said = canStartFresh ? 'Choose Start fresh or As I left it' : 'Your old answer is still in it';
    } catch (err) {
      failed = { ...failed, [k]: String((err as Error)?.message ?? err) };
      said = `Could not read the copy: ${failed[k]}`;
    } finally { busy = null; }
  }

  async function restore(e: FleetRow, mode: RestoreMode) {
    const k = keyOf(e);
    busy = k; choosing = null; said = ''; failed = { ...failed, [k]: '' };
    try {
      const { path } = await restoreBlueprint(hostOf(e), e.id, mode);
      openFromHome(path);
      said = `Restored to ${path}`;
      await loadFleet();
    } catch (err) {
      failed = { ...failed, [k]: String((err as Error)?.message ?? err) };
      said = `Restore failed: ${failed[k]}`;
    } finally { busy = null; }
  }

  async function forget(e: FleetRow) {
    const k = keyOf(e);
    busy = k; confirming = null; said = ''; failed = { ...failed, [k]: '' };
    try {
      await forgetBlueprint(hostOf(e), e.id);
      said = `${e.name} removed from the cloud`;
      await loadFleet();
    } catch (err) {
      failed = { ...failed, [k]: String((err as Error)?.message ?? err) };
      said = `Remove failed: ${failed[k]}`;
    } finally { busy = null; }
  }
</script>

{#snippet readRestore(e: FleetRow)}
  <button type="button" aria-label="Read the saved copy of {titleOf(e.name)}" onclick={() => (reading = e)}>Read</button>
  {#if choosing?.key === keyOf(e)}
    {#if choosing.fresh}
      <button type="button" title="Restore it with the starting files, without your old answer" onclick={() => void restore(e, 'fresh')}>Start fresh</button>
    {:else}
      <span class="left">Your old answer is still in it</span>
    {/if}
    <button type="button" title="Restore it with your last answer in it" onclick={() => void restore(e, 'last')}>As I left it</button>
    <button type="button" onclick={() => (choosing = null)}>Cancel</button>
  {:else}
    <button type="button" aria-label="Restore {titleOf(e.name)} into this workspace" disabled={busy === keyOf(e)} onclick={() => void choose(e)}>{busy === keyOf(e) ? 'Working…' : 'Restore…'}</button>
  {/if}
{/snippet}

{#if row}
  <span class="inline">{@render readRestore(row)}</span>
  {#if failed[keyOf(row)]}<small class="bad" role="alert">{failed[keyOf(row)]}</small>{/if}
  <span class="sr" aria-live="polite">{said}</span>
{:else if archived.length}
  <details class="archived">
    <summary><h2>Archived ({archived.length})</h2></summary>
    <p class="muted">Deleted on their host. Restore puts a copy in the folder open here.</p>
    <ul>
      {#each archived as e (keyOf(e))}
        {@const k = keyOf(e)}
        {@const sz = blueprintSize(e.blueprintFiles, e.blueprintBytes)}
        <li class="arow">
          <span class="name" title={e.path}><b>{titleOf(e.name)}</b>
            <small>{titleOf(e.topic)} · <span class="hbadge">{hostOf(e)}</span> · {finished(e)}{sz ? ` · ${sz}` : ''}{e.updatedAt ? ` · ${ago(e.updatedAt)}` : ''}</small>
            {#if failed[k]}<small class="bad" role="alert">{failed[k]}</small>{/if}
          </span>
          <span class="acts">
            {#if confirming === k}
              <span class="ask">Remove for good?</span>
              <button type="button" class="del" disabled={busy === k} onclick={() => void forget(e)}>Remove</button>
              <button type="button" onclick={() => (confirming = null)}>Keep</button>
            {:else}
              {@render readRestore(e)}
              {#if choosing?.key !== k}<button type="button" aria-label="Remove the saved copy of {titleOf(e.name)}" disabled={busy === k} onclick={() => (confirming = k)}>Remove from cloud…</button>{/if}
            {/if}
          </span>
        </li>
      {/each}
    </ul>
  </details>
  <div class="sr" aria-live="polite">{said}</div>
{:else if said}
  <div class="sr" aria-live="polite">{said}</div>
{/if}

{#if reading}
  <BlueprintDialog host={hostOf(reading)} id={reading.id} title={titleOf(reading.name)} onclose={() => (reading = null)} />
{/if}

<style>
  .archived { margin-top: 22px; border-top: 1px solid var(--line, #383838); padding-top: 4px; }
  summary { cursor: pointer; color: var(--dim, #a0a0a0); } summary h2 { display: inline; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; margin: 0; }
  .muted { color: var(--dim, #a0a0a0); } p { margin: 8px 0; } .bad { color: var(--bad, #f48771); }
  ul { list-style: none; margin: 0; padding: 0; }
  .arow { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px; align-items: center; padding: 7px 6px 7px 9px; border-top: 1px solid var(--line, #383838); }
  .arow:hover { background: var(--hover, #272a2c); }
  .name { min-width: 0; overflow-wrap: anywhere; color: var(--dim, #a0a0a0); } .name b { color: var(--fg, #d0d0d0); font-weight: 500; }
  .name small { display: block; font-size: 12px; }
  .hbadge { display: inline-block; padding: 0 6px; border: 1px dashed var(--edge, #757a80); border-radius: 8px; font-size: 11px; }
  .acts, .inline { display: inline-flex; gap: 6px; justify-content: flex-end; align-items: center; flex-wrap: wrap; }
  .ask { font-size: 12px; color: var(--warm, #e58520); }
  .left { font-size: 12px; color: var(--dim, #a0a0a0); }
  button { font: inherit; background: var(--ctl, #2a2c2e); color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; white-space: nowrap; }
  button:hover:not(:disabled) { border-color: var(--accent, #58a6ff); } button:disabled { opacity: 0.6; cursor: default; }
  button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .del { background: #b3261e; border-color: #b3261e; color: #fff; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
