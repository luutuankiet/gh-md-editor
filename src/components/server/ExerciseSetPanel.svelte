<script module lang="ts">
  export type PanelExercise = {
    name: string; path: string; exFile: string | null;
    state: 'new' | 'attempted' | 'done'; opened: boolean;
    lastVerdict: string | null; lastMessage: string | null; lastSessionId: string | null;
  };
  export type PanelSet = { name: string; path: string; root: string; done: number; total: number; exercises: PanelExercise[] };
</script>

<script lang="ts">
  // The left panel without a focus session: the exercise set of the open
  // exercise, with a filter and a list that reach every other set.
  import { tick } from 'svelte';
  import { countOf, focus, rowsOf, saveForLater, sessionFor, unfinished, whyNotMade } from '../../lib/focus.svelte';
  import { info } from '../../lib/toasts.svelte';
  import { tip } from '../../lib/tip';
  import { SET_MEANS, STATE_WORDS, doneKind } from '../../lib/learn-words';
  import { home, titleOf } from '../../lib/exercises-home.svelte';

  let { sets, current, visible, offline, onOpen, onCheck, onMenu, onStart, onResume, onSwitch }: {
    sets: PanelSet[];
    current: string | null;
    visible: boolean;
    offline: boolean;
    onOpen: (ex: PanelExercise) => void;
    onCheck: (ex: PanelExercise) => void;
    onMenu: (e: MouseEvent, ex: PanelExercise) => void;
    /** `ids` in the order to work on them. */
    onStart: (set: PanelSet, title: string, ids: string[]) => void;
    onResume: (id: string) => void;
    onSwitch: () => void;
  } = $props();

  // More left than this asks how much to queue.
  const LARGE = 30;
  const FIRST = 20;
  const ALL_KEY = 'ghmd.exercise.allSets';
  const readAll = () => { try { return sessionStorage.getItem(ALL_KEY) === '1'; } catch { return false; } };

  let query = $state('');
  let all = $state(readAll());
  let toggled = $state<Record<string, boolean>>({});
  let asking = $state<string | null>(null);
  let title = $state('');
  let root: HTMLElement;

  const titleOfSet = (s: PanelSet) => home.topicMeta[s.path]?.title ?? titleOf(s.name);
  const openSet = $derived(sets.find((s) => s.exercises.some((e) => e.path === current)) ?? null);
  const lastUsed = $derived.by(() => {
    const at = (s: PanelSet) => home.items.reduce((m, i) => (i.topicPath === s.path && (i.lastActivity ?? '') > m ? i.lastActivity! : m), '');
    return [...sets].sort((a, b) => at(b).localeCompare(at(a)))[0] ?? null;
  });
  const main = $derived(openSet ?? lastUsed);
  const words = $derived(query.trim().toLowerCase());
  const matches = $derived(!words ? [] : sets.map((s) => ({
    set: s, rows: s.exercises.filter((e) => `${titleOf(e.name)} ${e.name} ${titleOfSet(s)} ${s.name}`.toLowerCase().includes(words)),
  })).filter((m) => m.rows.length));
  const others = $derived(sets.filter((s) => s !== main));
  const resume = $derived(unfinished());
  const resumeCount = $derived(resume[0] ? countOf(rowsOf(resume[0])) : null);
  const shown = $derived(!!openSet);

  $effect(() => { try { sessionStorage.setItem(ALL_KEY, all ? '1' : '0'); } catch { /* private mode */ } });
  $effect(() => {
    if (!visible || !current || !shown) return;
    void tick().then(() => root?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' }));
  });

  const byName = (a: PanelExercise, b: PanelExercise) => a.name.localeCompare(b.name, undefined, { numeric: true });
  const pickAll = (el: HTMLInputElement) => { el.focus(); el.select(); };
  function start(s: PanelSet, how: 'ask' | 'first' | 'all' | 'later') {
    const rows = [...s.exercises].sort(byName);
    const left = rows.filter((e) => e.state !== 'done');
    if (how === 'ask') { asking = s.path; title = titleOfSet(s); return; }
    asking = null;
    const name = title.trim() || titleOfSet(s);
    const ids = (how === 'first' ? left.slice(0, FIRST) : left).map((e) => `ex:${s.name}/${e.name}`);
    if (how !== 'later') { onStart(s, name, ids); return; }
    void whyNotMade(saveForLater(name, ids)).then((why) =>
      info(why ? `Not saved yet: ${name}. ${why}. The change is kept in this window.` : `Saved for later: ${name}. It is on the Focus sessions page.`));
  }
  const stateOf = (e: PanelExercise) => STATE_WORDS[e.state === 'attempted' || (e.state === 'new' && e.opened) ? 'progress' : e.state === 'new' ? 'new'
    : doneKind(home.items.find((i) => i.path === e.path)?.byHand)];
  const about = (e: PanelExercise) => `${stateOf(e).means}\nFolder: ${e.name}${e.lastMessage ? `\n\nLast answer of the grader: ${e.lastMessage}` : ''}`;
</script>

{#snippet list(rows: PanelExercise[])}
  {#each rows as ex (ex.path)}
    <li class="fr" class:cur={ex.path === current}>
      <button type="button" class="fr-open" aria-current={ex.path === current ? 'true' : undefined} title={about(ex)}
        onclick={() => onOpen(ex)} oncontextmenu={(e) => { e.preventDefault(); onMenu(e, ex); }}>
        <span>{titleOf(ex.name)}</span><small>{stateOf(ex).word}</small>
      </button>
      {#if ex.path === current}<button type="button" class="fb" disabled={offline} aria-label="Check solution" use:tip={'The grader agent reads your saved work in this exercise and answers with a pass or a hint.'} onclick={() => onCheck(ex)}>Check</button>{/if}
    </li>
  {/each}
{/snippet}

{#snippet head(s: PanelSet, label: string)}
  {@const left = s.total - s.done}
  {@const going = sessionFor({ kind: 'set', id: s.name })}
  <div class="fsec">
    <h3 title={s.path}>{label}{titleOfSet(s)}</h3>
    <small>{s.done} of {s.total} done</small>
    {#if focus.loaded && focus.available}
      {#if asking === s.path}
        <div>{left} left in {titleOfSet(s)}</div>
        <label>Session name <input class="ftext" maxlength="300" bind:value={title} use:pickAll onkeydown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); asking = null; } }} /></label>
        <div class="fline">{#if left > LARGE}<button type="button" class="fb go" disabled={offline} onclick={() => start(s, 'first')}>Start with the next {FIRST}</button><button type="button" class="fb" disabled={offline} onclick={() => start(s, 'all')}>Start with all {left}</button>{:else}<button type="button" class="fb go" disabled={offline} onclick={() => start(s, 'all')}>Start</button>{/if}<button type="button" class="fb" disabled={offline} use:tip={'Makes the session without starting it. You find it on the Focus sessions page.'} onclick={() => start(s, 'later')}>Save for later</button><button type="button" class="fb" onclick={() => (asking = null)}>Cancel</button></div>
      {:else if going}
        <div><button type="button" class="fb go" disabled={offline} onclick={() => onResume(going.id)}>Resume focus session ({countOf(rowsOf(going)).left} left)</button></div>
      {:else if left}
        <div><button type="button" class="fb go" disabled={offline} use:tip={`Work through the ${left === 1 ? 'exercise' : `${left} exercises`} left in this set, one by one. You can leave and come back.`} onclick={() => start(s, 'ask')}>Start focus session ({left})</button></div>
      {:else if s.total}
        <div>Every exercise in this set is done.</div>
      {/if}
    {/if}
  </div>
{/snippet}

<section class="fview" aria-label="Exercise set" bind:this={root}>
  {#if resume[0] && resumeCount}
    <div class="fsec fline">
      <button type="button" class="ftitle plain" use:tip={'Goes back to this focus session, with its list and notes.'} onclick={() => onResume(resume[0].id)}>Resume: {resume[0].title}, {resumeCount.passed} of {resumeCount.total} passed</button>
      {#if resume.length > 1}<button type="button" class="fb" use:tip={'Shows your other unfinished sessions on the Focus sessions page.'} onclick={onSwitch}>{resume.length - 1} more</button>{/if}
    </div>
  {/if}
  <div class="fsec"><input class="ftext" type="search" placeholder="Find an exercise" aria-label="Find an exercise" bind:value={query} /></div>
  <div class="flist">
    {#if words}
      {#each matches as m (m.set.path)}<h4 title={m.set.path}>{titleOfSet(m.set)}</h4><ul>{@render list(m.rows)}</ul>
      {:else}<p class="fempty">No exercise matches "{query.trim()}".</p>{/each}
    {:else if main}
      {@render head(main, openSet ? '' : 'Last used: ')}
      <ul>{@render list(main.exercises)}</ul>
      {#if others.length}
        <button type="button" class="ffold" aria-expanded={all} use:tip={`Shows or hides your other sets. ${SET_MEANS}`} onclick={() => (all = !all)}>{all ? '▾' : '▸'} All sets ({sets.length})</button>
        {#if all}
          {#each others as s (s.path)}
            <button type="button" class="ffold in" title={`${s.done} of ${s.total} done\nFolder: ${s.path}`} aria-expanded={!!toggled[s.path]} onclick={() => (toggled[s.path] = !toggled[s.path])}>{toggled[s.path] ? '▾' : '▸'} {titleOfSet(s)} <small>{s.done}/{s.total}</small></button>
            {#if toggled[s.path]}{@render head(s, '')}<ul>{@render list(s.exercises)}</ul>{/if}
          {/each}
        {/if}
      {/if}
    {/if}
  </div>
</section>
