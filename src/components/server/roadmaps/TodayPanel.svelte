<script lang="ts">
  // The daily check-in on Home: one line that folds open to energy and minutes.
  // The Map passes `onPick` and gets the suggested topics too; Home shows its own exercises instead.
  // It says only what they change: energy 1 or 2 keeps suggestions at core level or easier; minutes are only kept.
  import { rm, loadToday, saveCheckin, today, nodeName, roadmapName, whyWords, type TodaySuggestion } from '../../../lib/roadmaps.svelte';

  const ENERGY_WORDS = ['', 'very low', 'low', 'okay', 'good', 'high'];

  let { onPick }: { onPick?: (s: TodaySuggestion) => void } = $props();

  let editing = $state(false);
  let energy = $state(3);
  let minutes = $state(30);
  let saving = $state(false);
  let saveError = $state<string | null>(null);

  const t = $derived(rm.today.data);
  const isReview = (s: TodaySuggestion) => s.why.startsWith('review');
  const topics = $derived(onPick ? (t?.suggested ?? []) : []);
  const lists = $derived([['Suggested topics', topics.filter((s) => !isReview(s))], ['Due for review', topics.filter(isReview)]] as const);

  function edit() {
    if (t?.checkin) { energy = t.checkin.energy; minutes = t.checkin.minutesPlanned || 30; }
    editing = true;
  }

  async function submit() {
    saving = true;
    saveError = null;
    try {
      const c = t?.checkin;
      await saveCheckin(t?.date ?? today(), { energy, minutesPlanned: minutes, minutesDone: c?.minutesDone ?? 0, note: c?.note ?? '', plan: c?.plan ?? [], ...(c?.summary ? { summary: c.summary } : {}) });
      editing = false;
      await loadToday();
    } catch (e) {
      saveError = String((e as Error)?.message ?? e);
    } finally {
      saving = false;
    }
  }
</script>

<section class="today" aria-label="Today's check-in">
  {#if rm.today.error}
    <p class="bad" role="alert">Could not load today: {rm.today.error} <button type="button" onclick={() => void loadToday()}>Try again</button></p>
  {:else if !t}
    <p class="muted">Loading today…</p>
  {:else}
    {#if editing}
      <form class="checkin" onsubmit={(e) => { e.preventDefault(); void submit(); }}>
        <fieldset>
          <legend>How much energy do you have? (1 low, 5 high)</legend>
          <span class="seg" role="group" aria-label="Energy, 1 low to 5 high">
            {#each [1, 2, 3, 4, 5] as n (n)}
              <button type="button" class="en" class:on={energy === n} aria-pressed={energy === n} aria-label="Energy {n}, {ENERGY_WORDS[n]}" title="{n}: {ENERGY_WORDS[n]}" onclick={() => (energy = n)}>{n}</button>
            {/each}
          </span>
          <span class="muted">{energy}: {ENERGY_WORDS[energy]}</span>
        </fieldset>
        <label>Minutes to study today
          <select bind:value={minutes}>{#each [15, 30, 60, 90] as m (m)}<option value={m}>{m}</option>{/each}</select>
        </label>
        <button type="submit" disabled={saving}>{saving ? 'Saving…' : "Save today's plan"}</button>
        <button type="button" onclick={() => (editing = false)}>Cancel</button>
        {#if saveError}<span class="bad" role="alert">{saveError}</span>{/if}
        <small class="muted">Energy 1 or 2 keeps suggested topics at core level or easier. Higher energy changes nothing. Minutes are only saved, to compare with what you studied. A saved plan counts as a day in your streak.</small>
      </form>
    {:else if t.checkin}
      <p class="muted">Today: energy {t.checkin.energy} of 5, {t.checkin.minutesPlanned} minutes planned{t.checkin.minutesDone ? `, ${t.checkin.minutesDone} done` : ''}.{t.checkin.energy <= 2 ? ' Suggested topics stay at core level or easier.' : ''} <button type="button" class="link" onclick={edit}>Edit</button></p>
    {:else}
      <p class="muted">No plan for today. <button type="button" class="link" onclick={edit}>Set your energy and minutes</button></p>
    {/if}
    {#if onPick && !topics.length}<p class="muted">No topic to suggest now.</p>{/if}
    {#each lists as [head, list] (head)}
      {#if list.length}
        <div class="muted sub">{head}</div>
        <ul class="steps">
          {#each list as s (s.roadmap + s.id)}
            <li>
              <button type="button" class="step" onclick={() => onPick?.(s)} aria-label="Open {nodeName(s.roadmap, s.id)}, {whyWords(s.why).join(', ')}, level {s.difficulty}">
                <span class="title">{nodeName(s.roadmap, s.id)}</span>
                <span class="muted">{roadmapName(s.roadmap)}</span>
                {#each whyWords(s.why) as w (w)}<span class="pill soft">{w}</span>{/each}
                <span class="pill">Level: {s.difficulty}</span>
                {#if s.open.length}<span class="pill open" title="A linked exercise is open">exercise open</span>{/if}
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    {/each}
  {/if}
</section>

<style>
  .today { margin: 12px 0; padding-top: 8px; border-top: 1px solid var(--line, #383838); }
  .muted { color: var(--dim, #a0a0a0); } p { margin: 4px 0; }
  button, select { font: inherit; color: var(--fg, #d0d0d0); background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--accent, #3794ff); } button:disabled { opacity: 0.6; cursor: default; }
  button:focus-visible { outline: 2px solid var(--accent, #3794ff); outline-offset: 1px; }
  .checkin { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  fieldset { border: 0; padding: 0; margin: 0; display: flex; align-items: center; gap: 6px; }
  legend { float: left; margin-right: 6px; padding: 0; }
  .en.on { background: var(--accent, #3794ff); color: var(--accent-fg, #fff); font-weight: 700; outline: 2px solid var(--accent, #3794ff); }
  .steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .step { width: 100%; padding: 6px 10px; display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; text-align: left; }
  .step .title { font-weight: 600; overflow-wrap: anywhere; }
  .sub { margin: 8px 0 4px; }
  .pill { font-size: 11px; padding: 0 6px; border-radius: 8px; border: 1px solid var(--border, #8884); }
  .pill.open { border-color: var(--accent, #3794ff); }
  .pill.soft { border-style: dashed; }
  .link { background: none; border: 0; padding: 0; color: var(--accent, #3794ff); text-decoration: underline; cursor: pointer; }
  .bad { color: var(--danger, #f14c4c); }
</style>
