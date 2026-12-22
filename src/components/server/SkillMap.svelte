<script lang="ts">
  // The Skill map view of the exercises home: one column per domain, a box per
  // area with a meter, a chip per skill coloured by how far its exercises got.
  // Clicking a chip lists the exercises behind it under the map. It reads the
  // home list and the fleet itself and works with sync off.
  import { home, fleet, titleOf, exerciseUrl, remoteUrl, type HomeExercise } from '../../lib/exercises-home.svelte';
  import { mapExercises, fillSkillMap, type FilledSkill, type MapExercise, type SkillState } from '../../lib/skill-map';

  const exercises = $derived(mapExercises(home.items, fleet.enabled ? fleet.exercises : [], fleet.enabled ? fleet.local : []));
  const fill = $derived(fillSkillMap(exercises));

  // The picked node: a skill id, an area id (its direct exercises) or an unmapped id.
  let picked = $state<string | null>(null);
  const pickedNode = $derived.by((): FilledSkill | null => {
    if (!picked) return null;
    for (const d of fill.domains) for (const a of d.areas) {
      if (a.node.id === picked) return { node: a.node, state: a.state, exercises: a.direct };
      const s = a.skills.find((o) => o.node.id === picked);
      if (s) return s;
    }
    return fill.unmapped.find((u) => u.node.id === picked) ?? null;
  });
  const pick = (id: string) => { picked = picked === id ? null : id; };

  const WORD: Record<SkillState, string> = { empty: 'no exercise yet', planned: 'planned', started: 'started', done: 'done' };
  const STATE_WORD = { new: 'not started', attempted: 'in progress', done: 'done' } as const;
  const openHere = (i: HomeExercise) => window.dispatchEvent(new CustomEvent('gmd:open-exercise', { detail: { path: i.path } }));
  const many = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
</script>

<div class="skillmap">
  {#if !fill.linked}
    <p class="muted">No exercise names a skill yet. New exercises fill this map as you finish them.</p>
  {/if}
  <div class="legend muted" aria-hidden="true">
    {#each ['empty', 'planned', 'started', 'done'] as const as s (s)}<span class="chip {s}">{WORD[s]}</span>{/each}
  </div>

  <div class="domains">
    {#each fill.domains as d (d.node.id)}
      <section class="domain" aria-labelledby="sm-{d.node.id}">
        <h3 id="sm-{d.node.id}">{d.node.title} <span class="muted">{d.done}/{d.total}</span></h3>
        {#each d.areas as a (a.node.id)}
          <div class="area" class:won={a.total > 0 && a.done === a.total}>
            <div class="ahead">
              <b>{a.node.title}</b>
              <span class="count">{a.done}/{a.total}</span>
            </div>
            <span class="bar" role="progressbar" aria-label="{a.node.title} skills done" aria-valuemin="0" aria-valuemax={a.total} aria-valuenow={a.done}>
              <i style="width: {a.total ? (100 * a.done) / a.total : 0}%"></i>
            </span>
            <div class="chips">
              {#each a.skills as s (s.node.id)}
                <button type="button" class="chip {s.state}" aria-pressed={picked === s.node.id}
                  title="{s.node.blurb ? `${s.node.blurb}\n` : ''}{WORD[s.state]}{s.exercises.length ? `, ${many(s.exercises.length, 'exercise')}` : ''}"
                  aria-label="{s.node.title}, {WORD[s.state]}, {many(s.exercises.length, 'exercise')}"
                  onclick={() => pick(s.node.id)}>{s.node.title}</button>
              {/each}
              {#if a.direct.length}
                <button type="button" class="chip area-chip {a.state}" aria-pressed={picked === a.node.id}
                  title="Exercises that name the whole area" onclick={() => pick(a.node.id)}>+ {many(a.direct.length, 'area exercise')}</button>
              {/if}
            </div>
          </div>
        {/each}
      </section>
    {/each}
  </div>

  {#if fill.unmapped.length}
    <section class="unmapped" aria-labelledby="sm-unmapped">
      <h3 id="sm-unmapped">Unmapped <span class="muted">ids the map does not know</span></h3>
      <div class="chips">
        {#each fill.unmapped as u (u.node.id)}
          <button type="button" class="chip {u.state}" aria-pressed={picked === u.node.id} onclick={() => pick(u.node.id)}><code>{u.node.id}</code> ({u.exercises.length})</button>
        {/each}
      </div>
    </section>
  {/if}

  {#if pickedNode}
    <section class="picked" aria-live="polite" aria-labelledby="sm-picked">
      <div class="phead">
        <h3 id="sm-picked">{pickedNode.node.title} <span class="muted">{WORD[pickedNode.state]}</span></h3>
        <button type="button" class="small" onclick={() => (picked = null)}>Close</button>
      </div>
      {#if pickedNode.node.blurb}<p class="muted">{pickedNode.node.blurb}</p>{/if}
      {#if !pickedNode.exercises.length}
        <p class="muted">No exercise names this skill yet.</p>
      {:else}
        <ul>
          {#each pickedNode.exercises as e (e.key)}
            {@render exRow(e)}
          {/each}
        </ul>
      {/if}
    </section>
  {/if}
</div>

{#snippet exRow(e: MapExercise)}
  {@const url = e.remote ? remoteUrl(e.remote) : null}
  <li class="ex {e.state}">
    <span class="state">{e.state === 'done' ? '✓' : e.state === 'attempted' ? '•' : '○'}</span>
    <span class="exname"><b>{titleOf(e.name)}</b> <span class="muted">{e.topic} · {STATE_WORD[e.state]}{e.host ? ` · ${e.host}` : ''}{e.archived ? ' · archived' : ''}</span></span>
    <span class="acts">
      {#if e.local}
        {#if e.local.inWorkspace}<button type="button" aria-label="Open {e.name}" onclick={() => openHere(e.local!)}>Open</button>
        {:else}<a class="btn" href={exerciseUrl(e.local)} target="_blank" aria-label="Open {e.name} in {e.local.projectName}, new tab">Open ↗</a>{/if}
      {:else if url}
        <a class="btn" href={url} target="_blank" rel="noopener noreferrer" aria-label="Open {e.name} on {e.host}, new tab">Open ↗</a>
      {/if}
    </span>
  </li>
{/snippet}

<style>
  .skillmap { margin-top: 16px; --empty: #7d848b; --planned: var(--accent, #58a6ff); --started: var(--warm, #e58520); --done: #3fb950; }
  .muted { color: var(--dim, #a0a0a0); }
  h3 { font-size: 14px; margin: 0 0 8px; font-weight: 600; } h3 .muted { font-weight: 400; font-size: 12px; }
  .legend { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; font-size: 11px; } .legend .chip { cursor: default; }
  .domains { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; align-items: start; }
  .area { border: 1px solid var(--line, #383838); border-left: 3px solid var(--line, #383838); border-radius: 6px; padding: 8px 10px; margin-bottom: 10px; }
  .area.won { border-left-color: var(--done); }
  .ahead { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .count { font-variant-numeric: tabular-nums; color: var(--dim, #a0a0a0); font-size: 12px; }
  .bar { display: block; height: 4px; border-radius: 2px; background: #3a3f44; margin: 5px 0 8px; overflow: hidden; } .bar i { display: block; height: 100%; background: var(--done); }
  .chips { display: flex; flex-wrap: wrap; gap: 5px; }
  .chip { font: inherit; font-size: 12px; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--empty); background: transparent; color: var(--dim, #a0a0a0); cursor: pointer; white-space: nowrap; }
  .chip.planned { border-color: var(--planned); color: var(--fg, #d0d0d0); border-style: dashed; }
  .chip.started { border-color: var(--started); background: rgb(229 133 32 / 0.18); color: var(--fg, #d0d0d0); }
  .chip.done { border-color: var(--done); background: #238636; color: #fff; }
  .chip[aria-pressed=true] { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .chip:focus-visible, button:focus-visible, .btn:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .area-chip { font-style: italic; }
  .unmapped { margin-top: 10px; border: 1px dashed var(--edge, #757a80); border-radius: 6px; padding: 8px 10px; } .unmapped code { font-size: 11px; }
  .picked { margin-top: 16px; border: 1px solid var(--line, #383838); border-radius: 6px; padding: 10px 12px; }
  .phead { display: flex; justify-content: space-between; align-items: center; gap: 8px; } .phead h3 { margin: 0; }
  ul { list-style: none; margin: 6px 0 0; padding: 0; }
  .ex { display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; gap: 10px; align-items: center; padding: 5px 0; border-top: 1px solid var(--line, #383838); }
  .ex .state { text-align: center; color: var(--dim, #a0a0a0); } .ex.done .state { color: var(--done); } .ex.attempted .state { color: var(--started); }
  .exname { min-width: 0; overflow-wrap: anywhere; } .exname .muted { font-size: 12px; }
  .acts { display: flex; gap: 6px; }
  button:not(.chip), .btn { font: inherit; background: var(--ctl, #2a2c2e); color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; text-decoration: none; white-space: nowrap; }
  .small { font-size: 12px; padding: 1px 8px; }
</style>
