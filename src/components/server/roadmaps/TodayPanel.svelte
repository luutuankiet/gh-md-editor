<script lang="ts">
  // Today: the daily check-in (energy, minutes) and up to three next steps
  // from /api/today, with due reviews listed apart from new steps.
  import { rm, loadToday, saveCheckin, today, nodeName, roadmapName, whyWords, type TodaySuggestion } from '../../../lib/roadmaps.svelte';
  import InfoTip from '../learn/InfoTip.svelte';

  const ENERGY_WORDS = ['', 'very low', 'low', 'okay', 'good', 'high'];

  let { onPick }: { onPick: (s: TodaySuggestion) => void } = $props();

  let editing = $state(false);
  let energy = $state(3);
  let minutes = $state(30);
  let saving = $state(false);
  let saveError = $state<string | null>(null);

  const t = $derived(rm.today.data);
  // The first suggestion is the "Do this next" card above this panel.
  const others = $derived((t?.suggested ?? []).slice(1));
  const reviews = $derived(others.filter((s) => s.why.startsWith('review')));
  const steps = $derived(others.filter((s) => !s.why.startsWith('review')));
  const showForm = $derived(!!t && (!t.checkin || editing));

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

{#snippet step(s: TodaySuggestion)}
  <li>
    <button type="button" class="step" onclick={() => onPick(s)} aria-label="Open {nodeName(s.roadmap, s.id)}, {whyWords(s.why).join(', ')}, level {s.difficulty}">
      <span class="title">{nodeName(s.roadmap, s.id)}</span>
      <span class="muted">{roadmapName(s.roadmap)}</span>
      {#each whyWords(s.why) as w (w)}<span class="pill soft">{w}</span>{/each}
      <span class="pill">Level: {s.difficulty}</span>
      {#if s.open.length}<span class="pill open" title="A linked exercise is open">exercise open</span>{/if}
    </button>
  </li>
{/snippet}

<section class="card today" aria-label="Today">
  <div class="head">
    <strong><i class="codicon codicon-calendar" aria-hidden="true"></i> Today's study plan</strong>
    <InfoTip label="Today's study plan" text="Plan how much you will study today. Your plan decides which topics are suggested below." />
    {#if t}<span class="muted">{t.date}</span>{/if}
    <button type="button" class="icon-btn" title="Reads your plan and the suggestions again." aria-label="Reload today's plan" disabled={rm.today.loading} onclick={() => void loadToday()}>
      <i class="codicon codicon-refresh" class:codicon-modifier-spin={rm.today.loading} aria-hidden="true"></i>
    </button>
  </div>

  {#if rm.today.error}
    <p class="notice bad" role="alert"><i class="codicon codicon-error" aria-hidden="true"></i> Could not load today: {rm.today.error} <button type="button" onclick={() => void loadToday()}>Try again</button></p>
  {:else if !t}
    <p class="muted"><i class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></i> Loading today…</p>
  {:else}
    {#if showForm}
      <form class="checkin" onsubmit={(e) => { e.preventDefault(); void submit(); }}>
        <fieldset>
          <legend>How much energy do you have? (1 low, 5 high)
            <InfoTip label="energy" text="On a low-energy day (1 or 2) suggestions stay at core level and go no harder. On a high-energy day harder exercises can be suggested." /></legend>
          <span class="seg" role="group" aria-label="Energy, 1 low to 5 high">
            {#each [1, 2, 3, 4, 5] as n (n)}
              <button type="button" class="en" class:on={energy === n} aria-pressed={energy === n} aria-label="Energy {n}, {ENERGY_WORDS[n]}" title="{n}: {ENERGY_WORDS[n]}" onclick={() => (energy = n)}>{n}</button>
            {/each}
          </span>
          <span class="muted">{energy}: {ENERGY_WORDS[energy]}</span>
        </fieldset>
        <label>Minutes to study today
          <select bind:value={minutes}>{#each [15, 30, 60, 90] as m (m)}<option value={m}>{m}</option>{/each}</select>
          <InfoTip label="minutes" text="How long you plan to study today. It is saved with today's plan, so you can compare it later with the minutes you actually studied." />
        </label>
        <button type="submit" disabled={saving} title="Saves your energy and minutes for today. A low energy makes the suggestions easier.">{saving ? 'Saving…' : "Save today's plan"}</button>
        <InfoTip label="Save today's plan" text="Saves your energy and minutes for today. It also counts toward your streak. You can change it later the same day." />
        {#if editing}<button type="button" onclick={() => (editing = false)}>Cancel</button>{/if}
        {#if saveError}<span class="bad" role="alert">{saveError}</span>{/if}
      </form>
    {:else if t.checkin}
      <p class="muted">Today: energy {t.checkin.energy} of 5, {t.checkin.minutesPlanned} minutes planned{t.checkin.minutesDone ? `, ${t.checkin.minutesDone} done` : ''}. <button type="button" class="link" onclick={edit}>Edit</button></p>
    {/if}
    {#if !t.checkin && !editing}<p class="empty">You have not planned today yet. Pick your energy and minutes, then Save today's plan.</p>{/if}

    {#if !t.suggested.length}
      <p class="empty">{(rm.list.data?.length ?? 1) ? 'Every ready topic is done or skipped. Open a roadmap to pick the next one yourself.' : 'Nothing to suggest yet. Create a roadmap, or ask your agent for one, and suggestions appear here.'}</p>
    {/if}
    {#if steps.length}
      <div class="muted sub">Also ready <InfoTip label="Also ready" text="Other topics you could practise next. A topic shows up here when you have done the topics it depends on. Click one to open it on its roadmap." /></div>
      <ul class="steps">{#each steps as s (s.roadmap + s.id)}{@render step(s)}{/each}</ul>
    {/if}
    {#if reviews.length}
      <div class="muted sub"><i class="codicon codicon-history" aria-hidden="true"></i> Due for review</div>
      <ul class="steps">{#each reviews as s (s.roadmap + s.id)}{@render step(s)}{/each}</ul>
    {/if}
  {/if}
</section>

<style>
  .today { display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--line, #383838); border-radius: 6px; padding: 14px; margin: 16px 0; }
  .muted, .empty { color: var(--dim, #a0a0a0); } p { margin: 4px 0; }
  button, select { font: inherit; color: var(--fg, #d0d0d0); background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--accent, #3794ff); } button:disabled { opacity: 0.6; cursor: default; }
  button:focus-visible { outline: 2px solid var(--accent, #3794ff); outline-offset: 1px; }
  .icon-btn { padding: 3px 6px; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .head .icon-btn { margin-left: auto; }
  .checkin { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  fieldset { border: 0; padding: 0; margin: 0; display: flex; align-items: center; gap: 6px; }
  legend { float: left; margin-right: 6px; padding: 0; }
  .steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .step { width: 100%; padding: 6px 10px; display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; text-align: left; }
  .step .title { font-weight: 600; overflow-wrap: anywhere; }
  .sub { margin-top: 4px; }
  .pill { font-size: 11px; padding: 0 6px; border-radius: 8px; border: 1px solid var(--border, #8884); }
  .pill.open { border-color: var(--accent, #3794ff); }
  .pill.soft { border-style: dashed; }
  .en.on { background: var(--accent, #3794ff); color: var(--accent-fg, #fff); font-weight: 700; outline: 2px solid var(--accent, #3794ff); }
  .link { background: none; border: 0; padding: 0; color: var(--accent, #3794ff); text-decoration: underline; cursor: pointer; }
  .bad { color: var(--danger, #f14c4c); }
</style>
