<script lang="ts">
  // The strip on top of the exercises home tab: streak, totals, a day grid
  // and badges. It only draws what exercise-progress.ts worked out.
  import type { Badge, Progress } from '../../lib/exercise-progress';

  let { p, done, total }: { p: Progress; done: number; total: number } = $props();

  const pct = $derived(total ? Math.round((done / total) * 100) : 0);
  const nudge = $derived(
    p.keptToday && !p.today ? `Kept today by your study plan. Best so far: ${p.best}.`
      : p.keptToday ? (p.streak > 1 ? `Streak kept today. Best so far: ${p.best}.` : 'One down today. Come back tomorrow to start a streak.')
      : p.streak ? `Finish one today to keep it. Best so far: ${p.best}.`
        : p.best > 1 ? `Finish one today to start again. Best so far: ${p.best}.` : 'Finish one today to light it.');
  // Only the highest badge of each kind; the tooltip names the rest.
  const shelf = $derived.by(() => {
    const kinds = new Map<string, Badge[]>();
    for (const b of p.earned) kinds.set(b.icon, [...(kinds.get(b.icon) ?? []), b]);
    return [...kinds.values()];
  });
  const level = (n: number) => Math.min(n, 4);
</script>

<section class="strip" aria-label="Your progress">
  <div class="tile streak" class:lit={p.streak > 0} class:risk={p.streak > 0 && !p.keptToday}>
    <div class="num"><span class="flame" aria-hidden="true">🔥</span>{p.streak}</div>
    <div><b>day{p.streak === 1 ? '' : 's'} in a row</b><small>{nudge}</small><small>A day counts when you pass an exercise or save a study plan.</small></div>
  </div>
  <div class="tile">
    <div class="num">{p.total}</div>
    <div class="grow"><b>finished</b>
      <div class="track" role="progressbar" aria-label="Exercises finished on this host" aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct}><i style="width:{pct}%"></i></div>
      <small>{done} of the {total} here now</small>
      <small>{p.today} today, {p.week} this week{p.firstTry ? `, ${p.firstTry} on the first check` : ''}</small></div>
  </div>
  <div class="tile days">
    <small>Last {p.weeks.length} weeks, one square a day</small>
    <div class="grid" role="img" aria-label="Last {p.weeks.length} weeks: finished on {p.weeks.flat().filter((d) => d.count).length} days, {p.week} exercises this week">
      {#each p.weeks as week (week[0].key)}
        <div>{#each week as d (d.key)}<i class="l{level(d.count)}" class:future={d.future} title={d.future ? undefined : d.label}></i>{/each}</div>
      {/each}
    </div>
  </div>
</section>
{#if shelf.length || p.next}
  <div class="badges">
    {#if shelf.length}<small>Badges earned:</small>{/if}
    {#each shelf as kind (kind[0].icon)}
      <span class="badge" title={kind.map((b) => b.label).join('\n')}>{kind[0].icon} {kind[kind.length - 1].label}</span>
    {/each}
    {#if p.next}
      <span class="badge next">Next: {p.next.icon} {p.next.label} <span class="track mini"><i style="width:{(p.next.have / p.next.need) * 100}%"></i></span> {p.next.have}/{p.next.need}</span>
    {/if}
  </div>
{/if}

<style>
  .strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 10px; margin-top: 16px; }
  .tile { display: flex; gap: 12px; align-items: center; min-width: 0; padding: 10px 14px; border: 1px solid var(--line); border-radius: 8px; background: #232526; }
  .tile b, .tile small { display: block; } small { font-size: 12px; color: var(--dim); } .grow { flex: 1; min-width: 0; }
  .num { font-size: 28px; font-weight: 700; line-height: 1; font-variant-numeric: tabular-nums; white-space: nowrap; } 
  .flame { margin-right: 4px; filter: grayscale(1); opacity: 0.5; } .lit .flame { filter: none; opacity: 1; }
  .streak.lit { border-color: #e58520; } .streak.risk { border-style: dashed; }
  .track { height: 6px; margin: 5px 0; border-radius: 3px; background: #3a3d40; overflow: hidden; } .track i { display: block; height: 100%; border-radius: 3px; background: #3fb950; transition: width 0.5s; }
  .mini { display: inline-block; width: 48px; margin: 0 2px; vertical-align: middle; }
  .days { flex-direction: column; gap: 6px; justify-content: center; } .grid { display: flex; gap: 3px; } .grid i { display: block; width: 9px; height: 9px; margin-bottom: 2px; border-radius: 2px; box-shadow: inset 0 0 0 1px #6e757c; }
  .grid :is(.l1, .l2, .l3, .l4) { box-shadow: none; } .grid .l1 { background: #238a43; } .grid .l2 { background: #2fae55; } .grid .l3 { background: #56d364; } .grid .l4 { background: #a5f0b0; } .grid .future { visibility: hidden; }
  .badges { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; } .badge { padding: 2px 10px; border: 1px solid var(--edge); border-radius: 12px; font-size: 12px; } .next { border-style: dashed; color: var(--dim); }
  /* Narrow: the list matters more than the decoration. */
  @container (max-width: 640px) { .strip { grid-template-columns: 1fr 1fr; } .days, .badge:not(.next), .streak small { display: none; } .tile { padding: 8px 10px; gap: 8px; } .num { font-size: 22px; } }
  @media (prefers-reduced-motion: reduce) { .track i { transition: none; } }
</style>
