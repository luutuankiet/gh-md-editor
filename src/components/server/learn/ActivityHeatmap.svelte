<script lang="ts">
  // Calendar heatmap, one square per day: 7 rows (Monday on top) by `weeks`
  // columns ending today. Props: days (ActivityDay[], sparse: only active days
  // need to be present), weeks (default 12), today (optional YYYY-MM-DD, default
  // the local date). Five accent steps by focus (tries + 2 x passes, minutes
  // count as one step); empty days use the border color.
  import { loggedText } from '../../../lib/logged-time.svelte';
  import { focusOf, type ActivityDay } from '../../../lib/activity.svelte';

  // With `onPick` each past day is a button that reports its date; `selected` marks the picked one.
  let { days, weeks = 12, today = undefined, onPick = undefined, selected = null, logged = {} }: {
    days: ActivityDay[]; weeks?: number; today?: string; onPick?: (d: string) => void; selected?: string | null;
    logged?: Record<string, number>;           // the timer's ms per day: such a day is never empty
  } = $props();

  const iso = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  const localToday = () => { const n = new Date(); return iso(new Date(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()))); };

  const byDay = $derived(new Map(days.map((d) => [d.d, d])));
  const score = (d: ActivityDay | undefined) => (d ? focusOf(d.tries, d.passes) + (d.minutes > 0 ? 1 : 0) : 0);
  const max = $derived(Math.max(1, ...days.map(score)));
  const level = (s: number) => (s <= 0 ? 0 : Math.min(5, Math.ceil((s / max) * 5)));

  type Cell = { d: string; day: ActivityDay | undefined; lvl: number; future: boolean };
  const grid = $derived.by(() => {
    const end = new Date(`${today ?? localToday()}T00:00:00Z`);
    const dow = (end.getUTCDay() + 6) % 7; // Monday 0
    const start = new Date(end); start.setUTCDate(end.getUTCDate() - dow - (weeks - 1) * 7);
    const cols: Cell[][] = [];
    for (let w = 0; w < weeks; w++) {
      const col: Cell[] = [];
      for (let r = 0; r < 7; r++) {
        const t = new Date(start); t.setUTCDate(start.getUTCDate() + w * 7 + r);
        const d = iso(t); const day = byDay.get(d);
        col.push({ d, day, lvl: Math.max(level(score(day)), logged[d] ? 1 : 0), future: t > end });
      }
      cols.push(col);
    }
    return cols;
  });
  const any = $derived(grid.some((col) => col.some((c) => c.lvl > 0)));
  const label = (c: Cell) => `${c.d}: ${c.day?.tries ?? 0} tries, ${c.day?.passes ?? 0} passes${c.day?.minutes ? `, ${c.day.minutes} minutes` : ''}${logged[c.d] ? `, ${loggedText(logged[c.d])}` : ''}`;
</script>

<div class="heat">
  <div class="grid" role={onPick ? 'group' : 'img'} aria-label="Practice per day over the last {weeks} weeks" style="--weeks:{weeks}">
    {#each grid as col, w (w)}
      <div class="col">
        {#each col as c (c.d)}
          {#if c.future}<span class="cell future"></span>
          {:else if onPick}<button type="button" class="cell l{c.lvl}" class:sel={selected === c.d} title={label(c)} aria-label={label(c)} aria-pressed={selected === c.d} onclick={() => onPick(c.d)}></button>
          {:else}<span class="cell l{c.lvl}" title={label(c)} aria-label={label(c)}></span>{/if}
        {/each}
      </div>
    {/each}
  </div>
  {#if !any}<p class="none">No practice in these weeks: each square is a day and fills in when you try an exercise. Start one from the Exercises page.</p>{/if}
</div>

<style>
  .heat { container-type: inline-size; min-width: 0; }
  .grid { display: flex; gap: 3px; }
  .col { display: grid; grid-template-rows: repeat(7, 11px); gap: 3px; }
  .cell { width: 11px; height: 11px; border-radius: 2px; background: var(--line, #383838); }
  .cell.future { background: none; }
  button.cell { display: block; padding: 0; border: 0; cursor: pointer; font: inherit; }
  button.cell:focus-visible, button.cell.sel { outline: 2px solid var(--fg, #d0d0d0); outline-offset: 1px; }
  .l1 { background: color-mix(in srgb, var(--accent, #58a6ff) 25%, var(--bg, #1e1e1e)); }
  .l2 { background: color-mix(in srgb, var(--accent, #58a6ff) 45%, var(--bg, #1e1e1e)); }
  .l3 { background: color-mix(in srgb, var(--accent, #58a6ff) 65%, var(--bg, #1e1e1e)); }
  .l4 { background: color-mix(in srgb, var(--accent, #58a6ff) 82%, var(--bg, #1e1e1e)); }
  .l5 { background: var(--accent, #58a6ff); }
  .none { margin: 6px 0 0; color: var(--dim, #a0a0a0); font-size: 12px; }
</style>
