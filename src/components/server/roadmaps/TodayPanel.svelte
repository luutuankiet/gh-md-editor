<script lang="ts">
  // Today: the daily check-in (energy, minutes) and up to three next steps
  // from /api/today, with due reviews listed apart from new steps.
  import { rm, loadToday, saveCheckin, today, nodeName, roadmapName, type TodaySuggestion } from '../../../lib/roadmaps.svelte';

  let { onPick }: { onPick: (s: TodaySuggestion) => void } = $props();

  let editing = $state(false);
  let energy = $state(3);
  let minutes = $state(30);
  let saving = $state(false);
  let saveError = $state<string | null>(null);

  const t = $derived(rm.today.data);
  const reviews = $derived((t?.suggested ?? []).filter((s) => s.why.startsWith('review')));
  const steps = $derived((t?.suggested ?? []).filter((s) => !s.why.startsWith('review')));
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
    <button type="button" class="step" onclick={() => onPick(s)} aria-label="Open {nodeName(s.roadmap, s.id)}, {s.difficulty}, {s.why}">
      <span class="title">{nodeName(s.roadmap, s.id)}</span>
      <span class="muted">{roadmapName(s.roadmap)} · {s.why}</span>
      <span class="pill">{s.difficulty}</span>
      {#if s.open.length}<span class="pill open" title="A linked exercise is open">exercise open</span>{/if}
    </button>
  </li>
{/snippet}

<section class="card today" aria-label="Today">
  <div class="head">
    <strong><i class="codicon codicon-calendar" aria-hidden="true"></i> Today</strong>
    {#if t}<span class="muted">{t.date}</span>{/if}
    {#if t && t.streak > 0}<span class="muted" title="Days in a row with a check-in or a pass"><i class="codicon codicon-flame" aria-hidden="true"></i> {t.streak} day{t.streak === 1 ? '' : 's'}</span>{/if}
    <button type="button" class="icon-btn" title="Refresh today" aria-label="Refresh today" disabled={rm.today.loading} onclick={() => void loadToday()}>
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
          <legend>Energy</legend>
          <span class="seg" role="group" aria-label="Energy, 1 low to 5 high">
            {#each [1, 2, 3, 4, 5] as n (n)}
              <button type="button" aria-pressed={energy === n} onclick={() => (energy = n)}>{n}</button>
            {/each}
          </span>
        </fieldset>
        <label>Minutes
          <select bind:value={minutes}>{#each [15, 30, 60, 90] as m (m)}<option value={m}>{m}</option>{/each}</select>
        </label>
        <button type="submit" class="go" disabled={saving}>{saving ? 'Saving…' : t.checkin ? 'Save' : 'Check in'}</button>
        {#if editing}<button type="button" onclick={() => (editing = false)}>Cancel</button>{/if}
        {#if saveError}<span class="bad" role="alert">{saveError}</span>{/if}
      </form>
    {:else if t.checkin}
      <p class="muted">Energy {t.checkin.energy}/5, {t.checkin.minutesPlanned} min planned{t.checkin.minutesDone ? `, ${t.checkin.minutesDone} done` : ''}. <button type="button" class="link" onclick={edit}>Change</button></p>
    {/if}

    {#if !t.suggested.length}
      <p class="empty">Nothing suggested yet. Open a roadmap below, or ask your agent to write one.</p>
    {/if}
    {#if steps.length}
      <div class="muted sub">Next steps</div>
      <ul class="steps">{#each steps as s (s.roadmap + s.id)}{@render step(s)}{/each}</ul>
    {/if}
    {#if reviews.length}
      <div class="muted sub"><i class="codicon codicon-history" aria-hidden="true"></i> Due for review</div>
      <ul class="steps">{#each reviews as s (s.roadmap + s.id)}{@render step(s)}{/each}</ul>
    {/if}
  {/if}
</section>

<style>
  .today { display: flex; flex-direction: column; gap: 6px; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .head .icon-btn { margin-left: auto; }
  .checkin { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  fieldset { border: 0; padding: 0; margin: 0; display: flex; align-items: center; gap: 6px; }
  legend { float: left; margin-right: 6px; padding: 0; }
  .steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .step { width: 100%; display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; text-align: left; }
  .step .title { font-weight: 600; overflow-wrap: anywhere; }
  .sub { margin-top: 4px; }
  .pill { font-size: 11px; padding: 0 6px; border-radius: 8px; border: 1px solid var(--border, #8884); }
  .pill.open { border-color: var(--accent, #3794ff); }
  .link { background: none; border: 0; padding: 0; color: var(--accent, #3794ff); text-decoration: underline; cursor: pointer; }
  .bad { color: var(--danger, #f14c4c); }
</style>
