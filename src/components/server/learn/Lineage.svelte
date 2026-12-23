<script lang="ts">
  // Where an item sits, from low to high: exercise, exercise set, skill, roadmap. The
  // item itself is marked, and every other step goes to that item. A link that
  // was worked out instead of written is dashed and says "guess".
  import { countOf, holdersOf, lineageOf, needAllMaps, stepOf } from '../../../lib/leads-to.svelte';
  import { itemKey, type Item, type ItemKind, type Related } from '../../../lib/lineage';
  import { tellApart } from '../../../lib/lineage-rows';
  import { revealItem, type RevealKind } from '../../../lib/reveal-item.svelte';
  import { LOOKS } from '../../../lib/roadmaps.svelte';

  let { item, max = 2 }: { item: Item; max?: number } = $props();
  $effect(() => needAllMaps());

  const LEVELS: [ItemKind, string][] = [['exercise', 'Exercise'], ['topic', 'Exercise set'], ['skill', 'Skill'], ['node', 'Roadmap']];
  let unfolded = $state<Partial<Record<ItemKind, boolean>>>({});
  let guesses = $state(false);

  // One exercise naming a skill and roadmap items ties the skill to all of them: too many to show unasked.
  const onRequest = (r: Related) => r.how === 'guess' && ((item.kind === 'skill' && r.kind === 'node') || (item.kind === 'node' && r.kind === 'skill'));
  const related = $derived(lineageOf(item));
  const hidden = $derived(related.filter(onRequest).length);
  // Until the skill map is read, a skill has only its id, which says nothing to a reader.
  const nameless = (r: Related) => r.kind === 'skill' && stepOf(r).known === null;
  const shown = $derived(related.filter((r) => (guesses || !onRequest(r)) && !nameless(r)));
  // The exercises of a topic, skill or roadmap item are the rows under it, so only an exercise shows that level.
  const levels = $derived(LEVELS.map(([kind, label]) => ({ kind, label, rows: shown.filter((r) => r.kind === kind) }))
    .filter((l) => l.kind === item.kind || (l.kind !== 'exercise' && l.rows.length)));
  // Two rows of one level that read the same also name the nearest folder or parent that differs.
  const place = (r: Related) => (r.kind === 'topic' ? r.id.split('/') : stepOf(r).path ?? []).slice().reverse();
  const reads = (r: Related) => { const s = stepOf(r); return [s.map, s.title, s.host].join('|'); };
  const apart = $derived(new Map(levels.flatMap((l) => [...tellApart(l.rows, reads, place)])));
  // A roadmap item is in its roadmap already, so it is never without a place.
  const unlinked = $derived(item.kind !== 'node' && !related.some((r) => r.kind === 'skill' || r.kind === 'node'));
  const HERE: Record<ItemKind, string> = { exercise: 'This exercise', topic: 'This set', skill: 'This skill', node: 'This roadmap item' };
  const go = (kind: RevealKind, id: string) => void revealItem(kind, id);
  // What the step is and how far along it is, for the hover text.
  function hover(r: Related): string {
    const s = stepOf(r);
    if (s.known === false) return `${r.id} is not on the map`;
    const lines = [s.path && s.path.length > 1 ? s.path.join(' › ') : s.title, s.about ?? ''];
    if (r.kind === 'skill' || r.kind === 'node') {
      const n = countOf({ kind: r.kind, id: r.id });
      lines.push(`${s.look ? `${LOOKS[s.look].label}. ` : ''}${n.done} of ${n.total} ${n.total === 1 ? 'exercise' : 'exercises'} done`);
    }
    lines.push(r.how === 'guess' ? `Guess, through ${through(r)}` : 'Linked by name');
    return lines.filter(Boolean).join('\n');
  }
  const through = (r: Related) => (r.via ? stepOf(r.via).title : '');
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="lineage" data-lineage={itemKey(item)} onclick={(e) => e.stopPropagation()}>
  <ol aria-label="Where it sits">
    {#each levels as level (level.kind)}
      <li data-level={level.kind}>
        <span class="label">{level.label}</span>
        {#if level.kind === item.kind}
          <span class="cur" aria-current="location"><i class="codicon codicon-location" aria-hidden="true"></i> {HERE[item.kind]}</span>
          {#each holdersOf(item) as h (`${h.kind}:${h.id}`)}<span class="in" aria-hidden="true">in</span>
            <button type="button" class="to" data-to="{h.kind}:{h.id}" onclick={() => go(h.kind, h.id)}>{h.title}</button>{/each}
        {:else}
          {#each unfolded[level.kind] ? level.rows : level.rows.slice(0, max) as r (itemKey(r))}
            {@const s = stepOf(r)}
            {@const look = s.look ? LOOKS[s.look] : null}
            <button type="button" class="to {s.look ?? ''}" class:guess={r.how === 'guess'} data-to={itemKey(r)} data-how={r.how}
              disabled={s.known === false && r.kind === 'node'}
              title={hover(r)} onclick={() => go(r.kind, r.id)}>
              {#if look}<i class="codicon codicon-{look.icon}" aria-hidden="true"></i>{/if}
              <span class="txt">{#if s.map}<span class="dim">{`${s.map} › `}</span>{/if}{s.title}{#if s.host}<span class="dim">{` on ${s.host}`}</span>{/if}{#if apart.get(r)}<span class="dim">{` in ${apart.get(r)}`}</span>{/if}</span>
              {#if s.known === false}<span class="dim">not on the map</span>{/if}
              {#if r.how === 'guess'}<em>{onRequest(r) ? `guess, through ${through(r)}` : 'guess'}</em>{/if}
            </button>
          {/each}
          {#if level.rows.length > max}<button type="button" class="more" onclick={() => (unfolded[level.kind] = !unfolded[level.kind])}>{unfolded[level.kind] ? 'Show fewer' : `+${level.rows.length - max} more`}</button>{/if}
        {/if}
      </li>
    {/each}
  </ol>
  {#if hidden}<button type="button" class="more" data-guesses aria-expanded={guesses} onclick={() => (guesses = !guesses)}>{guesses ? 'Hide guessed links' : `Show ${hidden} guessed ${hidden === 1 ? 'link' : 'links'}`}</button>
  {:else if unlinked}<span class="label none">Not linked to a skill or roadmap yet</span>{/if}
</div>

<style>
  .lineage { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; margin-top: 4px; font-size: 12px; min-width: 0; cursor: default; }
  ol { display: flex; flex-wrap: wrap; gap: 4px 6px; margin: 0; padding: 0; list-style: none; min-width: 0; }
  li { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; min-width: 0; margin: 0; padding: 0; border: 0; }
  li + li::before { content: '›'; color: var(--dim, #a0a0a0); margin-right: 2px; }
  .label, .dim, .in { color: var(--dim, #a0a0a0); }
  .cur { color: var(--accent, #58a6ff); font-weight: 600; } .cur .codicon { font-size: 12px; vertical-align: -2px; }
  button { font: inherit; cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .to { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; min-width: 0; padding: 0 7px; line-height: 18px; border: 1px solid var(--line, #383838); border-radius: 4px; background: none; color: var(--fg, #d0d0d0); }
  .to:hover:not(:disabled) { border-color: var(--accent, #58a6ff); } .to:disabled { cursor: default; }
  .to.guess { border-style: dashed; } em { color: var(--dim, #a0a0a0); }
  .to .codicon { font-size: 12px; color: var(--dim, #a0a0a0); }
  .txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  :is(.done, .claimed) .codicon { color: #3fb950; } :is(.learning, .due, .rusty) .codicon { color: var(--warm, #e58520); }
  .more { border: 0; padding: 0 4px; background: none; color: var(--accent, #58a6ff); }
</style>
