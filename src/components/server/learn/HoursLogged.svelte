<!-- The time logged on an exercise, at the right end of its main file's breadcrumbs.
     Nothing on its other files, and nothing before any time is logged. -->
<script lang="ts" module>
  import { fetchExercise, fetchLogged, type LoggedTime } from '../../../lib/exercises-home.svelte';

  // Kept between tab switches: the main file of a folder, and the last answer for an exercise.
  const mainFiles = new Map<string, Promise<string | null>>();
  const answers = new Map<string, { asOf: number; item: LoggedTime | null }>();

  function mainFileOf(dir: string, folder: string): Promise<string | null> {
    let file = mainFiles.get(dir);
    if (!file) {
      file = fetchExercise(dir, folder).then((e) => e.exFile ?? null);
      file.catch(() => mainFiles.delete(dir));
      mainFiles.set(dir, file);
    }
    return file;
  }
</script>

<script lang="ts">
  import { exerciseNodeId } from '../../../lib/learning-graph';
  import { hours, hoursExact } from '../../../lib/hours';
  import { pomodoro as p } from '../../../lib/pomodoro.svelte';

  let { path, exerciseDir, folder }: { path: string; exerciseDir: string; folder: string } = $props();

  let shown = $state<{ path: string; item: LoggedTime | null } | null>(null);
  let scan = $state(0);                        // goes up when an exercise's main file may have changed
  const item = $derived(shown?.path === path ? shown.item : null);
  const text = $derived(item ? hours(item.ms) : '');

  $effect(() => {
    const asOf = p.hoursChanged, file = path, dir = exerciseDir;
    void scan;
    let stale = false;
    void (async () => {
      const [topic, name] = dir.split('/').slice(-2);
      const id = exerciseNodeId(topic, name);
      if (await mainFileOf(dir, folder) !== file) { if (!stale) shown = null; return; }
      if (stale) return;
      let answer = answers.get(id);
      if (answer?.asOf !== asOf) {
        answer = { asOf, item: await fetchLogged(id) };
        if (!stale) answers.set(id, answer);
      }
      if (!stale) shown = { path: file, item: answer.item };
    })().catch(() => { /* what was shown stays until the next change */ });
    return () => { stale = true; };
  });

  $effect(() => {
    const on = () => { mainFiles.clear(); scan++; };
    window.addEventListener('gmd:exercises', on);
    return () => window.removeEventListener('gmd:exercises', on);
  });

  function day(ms: number): string {
    const at = new Date(ms), now = new Date();
    if (at.toDateString() === now.toDateString()) return 'today';
    return at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(at.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
  }
  const tooltip = $derived(item ? `${hoursExact(item.ms)} on this exercise. First logged ${day(item.first)}, last logged ${day(item.last)}` : '');
</script>

{#if text}
  <button type="button" class="hours" title={tooltip} onclick={() => window.dispatchEvent(new CustomEvent('gmd:timer-open'))}>{text} logged</button>
{/if}

<style>
  .hours {
    flex: none; padding: 0 10px; border: 0; background: none; color: var(--dim, #a0a0a0);
    font: inherit; font-size: 12px; line-height: 20px; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer;
  }
  .hours:hover { color: var(--fg, #d0d0d0); }
  .hours:focus-visible { outline: 1px solid var(--focus, #007fd4); outline-offset: -1px; }
</style>
