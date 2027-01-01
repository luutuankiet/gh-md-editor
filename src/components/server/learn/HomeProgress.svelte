<script lang="ts">
  // The progress strip on Home: this week in one line, and the full history folded under it.
  import type { Snippet } from 'svelte';
  import type { ActivityDay } from '../../../lib/activity.svelte';
  import type { Progress } from '../../../lib/exercise-progress';
  import { streakWords } from '../../../lib/learn-words';

  let { p, days, working, open = $bindable(false), history }: { p: Progress; days: ActivityDay[]; working: number; open?: boolean; history: Snippet } = $props();

  const week = $derived(p.weeks[p.weeks.length - 1] ?? []);
  const practised = $derived(new Set(days.filter((d) => d.tries || d.passes).map((d) => d.d)));
  const dayOn = (key: string, count: number) => count > 0 || practised.has(key);
  const daysOn = $derived(week.filter((d) => dayOn(d.key, d.count)).length);
</script>

<section class="strip" id="home-progress" aria-label="Your progress">
  <h2>Progress</h2>
  <div class="line">
    <span>This week: {daysOn ? `practised on ${daysOn} ${daysOn === 1 ? 'day' : 'days'}, ${p.week} passed` : 'no practice yet'}</span>
    <span>In progress: {working}</span>
    {#if streakWords(p.streak)}<span>{streakWords(p.streak)}</span>{/if}
    <span class="week" aria-hidden="true">{#each week as d, n (d.key)}<i class:on={dayOn(d.key, d.count)} class:future={d.future} title={d.label}>{'MTWTFSS'[n]}</i>{/each}</span>
  </div>
  <button type="button" aria-expanded={open} onclick={() => (open = !open)}><i class="codicon codicon-chevron-{open ? 'down' : 'right'}" aria-hidden="true"></i> {open ? 'Hide full history' : 'Show full history'}</button>
  {#if open}{@render history()}{/if}
</section>

<style>
  .strip { margin: 16px 0; padding-top: 12px; border-top: 1px solid var(--line); }
  h2 { margin: 0 0 4px; font-size: 13px; }
  .line { display: flex; flex-wrap: wrap; gap: 4px 20px; align-items: center; margin-bottom: 8px; }
  .week { display: inline-flex; gap: 3px; }
  .week i { width: 18px; height: 18px; border-radius: 3px; font-style: normal; font-size: 11px; line-height: 18px; text-align: center; color: var(--dim); box-shadow: inset 0 0 0 1px var(--edge); }
  .week .on { background: #238a43; color: #fff; box-shadow: none; } .week .future { opacity: 0.5; }
  button { font: inherit; padding: 3px 10px; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
</style>
