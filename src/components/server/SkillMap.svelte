<script lang="ts">
  // The Skill map view of the exercises home: the learner's skill tree filled from
  // the exercises that name its ids. Cards mode is one column per domain, a box
  // per area with an about line, a chip per skill; Graph mode draws the same tree
  // through RoadmapGraph. Search and state filters dim what does not match. A
  // picked skill opens SkillPanel (about, prerequisites, exercises you can open,
  // the build-an-exercise prompt) and is kept in the URL hash `#skill=<id>`.
  // Keys: "/" search, arrows move between skills, Enter opens, Esc closes.
  import { onMount, tick } from 'svelte';
  import { home, fleet } from '../../lib/exercises-home.svelte';
  import { mapExercises, fillSkillMap, skillNode, skillsInOrder, nextSkillStep, skillMap, loadSkillMap, saveSkillMark, type FilledSkill, type MapExercise, type SkillState, type SkillMark, type SkillMarks } from '../../lib/skill-map.svelte';
  import { SKILLS_ROADMAP_ID } from '../../lib/roadmap';
  import { newExerciseFolder } from '../../lib/teach.svelte';
  import { currentWorkspace } from '../../lib/lsp-control.svelte';
  import type { Look } from '../../lib/roadmaps.svelte';
  import { emptyFilter, matches, tagCounts, isFiltering, type LearnFilter } from '../../lib/learn-filter';
  import FilterBar from './learn/FilterBar.svelte';
  import InfoTip from './learn/InfoTip.svelte';
  import ExerciseRow from './learn/ExerciseRow.svelte';
  import RoadmapGraph from './roadmaps/RoadmapGraph.svelte';
  import SkillPanel from './skill-map/SkillPanel.svelte';
  import BuildPrompt from './skill-map/BuildPrompt.svelte';

  const exercises = $derived(mapExercises(home.items, fleet.enabled ? fleet.exercises : [], fleet.enabled ? fleet.local : []));
  let marks = $state<SkillMarks>({});
  let newFolder = $state('teaching-exercises/');
  void newExerciseFolder(currentWorkspace()).then((to) => { newFolder = to; });
  const fill = $derived(fillSkillMap(exercises, marks));
  const ordered = $derived(skillsInOrder(fill));

  // State of any id: a skill's own, an area's roll-up, a domain's best area.
  const stateById = $derived.by(() => {
    const m = new Map<string, SkillState>();
    const rank: SkillState[] = ['empty', 'planned', 'started', 'done'];
    for (const d of fill.domains) {
      let best = 0;
      for (const a of d.areas) {
        m.set(a.node.id, a.state);
        best = Math.max(best, rank.indexOf(a.state));
        for (const s of a.skills) m.set(s.node.id, s.state);
      }
      m.set(d.node.id, rank[best]);
    }
    return m;
  });
  // Marks set by hand outrank the fill: done shows done, learning at least started.
  // The panel of a skill named in the address can only show once the map is here.
  const load = () => loadSkillMap().then((m) => { marks = m; if (picked) showPanel(); }, () => {});
  // Embedded in the Map: cards only, and the Map owns the address and the keys.
  let { embedded = false, onpick }: { embedded?: boolean; onpick?: (id: string | null) => void } = $props();
  onMount(() => { void load(); });
  async function mark(id: string, to: SkillMark | null) {
    await saveSkillMark(id, to);
    const next = { ...marks };
    if (to) next[id] = to; else delete next[id];
    marks = next;
  }
  const stateOf = (id: string): SkillState => {
    const s = stateById.get(id) ?? 'empty';
    if (marks[id] === 'done') return 'done';
    if (marks[id] === 'learning' && s !== 'done') return 'started';
    return s;
  };

  // Filter: words match title, about and blurb; the area is the tag; states map to the shared words.
  const LEARN: Record<SkillState, string> = { empty: 'new', planned: 'new', started: 'learning', done: 'done' };
  let filter = $state<LearnFilter>(emptyFilter());
  const itemOf = (s: FilledSkill, area: string) => ({
    text: `${s.node.title} ${s.node.about ?? ''} ${s.node.blurb ?? ''} ${s.exercises.map((e) => e.name).join(' ')}`,
    tags: [area], state: LEARN[stateOf(s.node.id)],
  });
  const items = $derived(fill.domains.flatMap((d) => d.areas.flatMap((a) => a.skills.map((s) => ({ id: s.node.id, ...itemOf(s, a.node.title) })))));
  const hits = $derived(new Set(items.filter((i) => matches(filter, i)).map((i) => i.id)));
  const filtering = $derived(isFiltering(filter));
  const shown = (id: string) => !filtering || hits.has(id);

  // Graph or cards; phones start in cards.
  let mode = $state<'cards' | 'graph'>('cards');
  const MODE_KEY = 'gmd-skill-map-mode';
  onMount(() => {
    const kept = localStorage.getItem(MODE_KEY);
    mode = kept === 'cards' || kept === 'graph' ? kept : window.innerWidth >= 700 ? 'graph' : 'cards';
  });
  const setMode = (to: 'cards' | 'graph') => { mode = to; localStorage.setItem(MODE_KEY, to); };
  const roadmap = $derived(skillMap.roadmap);
  const gid = (id: string) => `${SKILLS_ROADMAP_ID}.${id}`;
  const LOOK: Record<SkillState, Look> = { empty: 'todo', planned: 'todo', started: 'learning', done: 'done' };
  // Same rule as a roadmap: an untouched skill is locked until what it builds on is done.
  const lookOfSkill = (id: string): Look => {
    const look = LOOK[stateOf(id)];
    return look === 'todo' && (skillNode(id)?.prereqs ?? []).some((p) => stateOf(p) !== 'done') ? 'locked' : look;
  };
  const looks = $derived(new Map((roadmap?.nodes ?? []).map((n) => [n.id, lookOfSkill(n.id.slice(SKILLS_ROADMAP_ID.length + 1))])));
  const dimmed = $derived(filtering ? new Set(items.filter((i) => !hits.has(i.id)).map((i) => gid(i.id))) : null);
  const firstHit = $derived(filtering ? items.find((i) => hits.has(i.id)) : undefined);
  const next = $derived(nextSkillStep(fill));
  const frontier = $derived(new Set(next ? [gid(next.skill.node.id)] : []));
  const cardOf = (graphId: string) => {
    const id = graphId.slice(SKILLS_ROADMAP_ID.length + 1);
    const n = skillNode(id);
    return { about: n?.about ?? n?.blurb, exercises: exercisesOf(id).length, last: null };
  };

  // The picked node, kept in the URL hash so it can be shared or reopened.
  let picked = $state<string | null>(null);
  const exercisesOf = (id: string): MapExercise[] => {
    for (const d of fill.domains) for (const a of d.areas) {
      if (a.node.id === id) return a.direct;
      const s = a.skills.find((o) => o.node.id === id);
      if (s) return s.exercises;
    }
    return fill.unmapped.find((u) => u.node.id === id)?.exercises ?? [];
  };
  const pickedNode = $derived(picked ? skillNode(picked) ?? fill.unmapped.find((u) => u.node.id === picked)?.node ?? null : null);
  function pick(id: string | null) {
    picked = id;
    if (embedded) { onpick?.(id); if (id) showPanel(); return; }
    // Each pick is a history entry; closing goes back to the bare map.
    const hash = id ? `#skill=${encodeURIComponent(id)}` : '#view=skills';
    if (hash !== location.hash) history.pushState(null, '', `${location.pathname}${location.search}${hash}`);
    if (id) showPanel();
  }
  // Beside the map on wide panes; under it on narrow ones, where the page scrolls to it.
  const showPanel = () => tick().then(() => document.getElementById('sm-panel')?.scrollIntoView({ block: window.innerWidth < 1000 ? 'start' : 'nearest', behavior: 'smooth' }));
  const fromHash = () => {
    const m = /^#skill=([^&]+)/.exec(location.hash);
    if (m) { picked = decodeURIComponent(m[1]); showPanel(); } else picked = null;
  };
  onMount(() => {
    if (embedded) return;
    fromHash();
    window.addEventListener('hashchange', fromHash);
    return () => window.removeEventListener('hashchange', fromHash);
  });

  // Keyboard: "/" focuses search, arrows walk the visible skills in cards mode, Esc closes.
  // Beside the Map, arrows only move the focus (Enter picks), and Esc and the arrows outside this list belong to the Map.
  let root: HTMLDivElement | undefined = $state();
  function onKey(e: KeyboardEvent) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
    if (e.key === '/' && !typing) { e.preventDefault(); root?.querySelector<HTMLInputElement>('input[type=search], input')?.focus(); return; }
    if (embedded && (e.key === 'Escape' || !(e.target instanceof HTMLElement && e.target.closest('[data-skill]') && root?.contains(e.target)))) return;
    if (e.key === 'Escape' && picked) { pick(null); return; }
    if (typing || (mode !== 'cards' && !embedded) || !/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return;
    const visible = ordered.filter((s) => shown(s.node.id));
    if (!visible.length) return;
    const from = embedded ? (e.target as HTMLElement).closest<HTMLElement>('[data-skill]')?.dataset.skill : picked;
    const at = visible.findIndex((s) => s.node.id === from);
    const step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
    const to = visible[(at + step + visible.length) % visible.length];
    e.preventDefault();
    if (!embedded) pick(to.node.id);
    root?.querySelector<HTMLButtonElement>(`[data-skill="${to.node.id}"]`)?.focus();
  }

  const WORD: Record<SkillState, string> = { empty: 'No exercise yet', planned: 'Not started', started: 'In progress', done: 'Done' };
  const many = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const hint = (s: FilledSkill) => `${s.node.about ?? s.node.blurb ?? ''}\n${WORD[stateOf(s.node.id)]}, ${many(s.exercises.length, 'exercise')}`;
</script>

<svelte:window onkeydown={onKey} />

<div class="skillmap" bind:this={root}>
  <div class="top">
    <p class="intro muted">Every skill a data engineer builds, grouped by area. A skill fills in as you finish exercises that name it. Click a skill to see what it is, open its exercises, or get an agent to build one.</p>
    {#if !embedded}<div class="modes" role="group" aria-label="View">
      <button type="button" aria-pressed={mode === 'graph'} onclick={() => setMode('graph')}>Graph</button>
      <button type="button" aria-pressed={mode === 'cards'} onclick={() => setMode('cards')}>Cards</button>
    </div>{/if}
  </div>

  {#if skillMap.error}<p class="muted" role="alert">Could not read the skill map: {skillMap.error} <button type="button" class="link" onclick={load}>Try again</button></p>{/if}
  {#if roadmap}
  {#if next}
    {@const nextEx = next.exercise}
    <section class="next" aria-labelledby="sm-next">
      <h3 id="sm-next">Next on this map: <button type="button" class="link" onclick={() => pick(next.skill.node.id)}>{next.skill.node.title}</button></h3>
      <p class="muted">{next.why}</p>
      {#if nextEx?.local}<ExerciseRow item={nextEx.local} primary={!picked} />
      {:else if nextEx?.remote}<ExerciseRow remote={nextEx.remote} />
      {:else}
        <BuildPrompt emphasis={!picked} node={{ id: gid(next.skill.node.id), title: next.skill.node.title, about: next.skill.node.about, roadmap: { id: SKILLS_ROADMAP_ID, title: 'Skill map' }, folder: newFolder, exercises: [] }} />
      {/if}
    </section>
  {/if}

  <FilterBar bind:filter tags={tagCounts(items)} matchCount={filtering ? hits.size : items.length} states={['all', 'new', 'learning', 'done']} searchLabel="Filter skills" placeholder="Filter this map" />

  {#if filtering && !hits.size}<p class="muted">No skill matches these filters. <button type="button" class="link" onclick={() => (filter = emptyFilter())}>Clear filters</button></p>{/if}
  {#if !fill.linked}
    <p class="muted">No exercise names a skill yet. Pick a skill and use "Copy practice prompt" to get an agent to build your first one.</p>
  {/if}
  <div class="legend muted">
    {#each ['empty', 'planned', 'started', 'done'] as const as s (s)}<span class="chip {s}">{WORD[s]}</span>{/each}
    <InfoTip label="the colours" text="Grey: no exercise names this skill yet. Not started (dashed blue): an exercise exists but you have not tried it. In progress (orange): you began it. Done (green): an exercise for it passed the grader, or you marked the skill done yourself." />
  </div>

  <div class="split" class:open={!!pickedNode}>
  {#if mode === 'graph' && !embedded}
    <div class="graph">
      <RoadmapGraph {roadmap} {looks} {dimmed} {frontier} {cardOf} selected={picked ? gid(picked) : null} match={firstHit ? gid(firstHit.id) : null}
        onSelect={(id) => pick(id.slice(SKILLS_ROADMAP_ID.length + 1))} />
    </div>
  {:else}
    <div class="domains">
      {#each fill.domains as d (d.node.id)}
        <section class="domain" aria-labelledby="sm-{d.node.id}">
          <h3 id="sm-{d.node.id}">
            <button type="button" class="link" onclick={() => pick(d.node.id)}>{d.node.title}</button>
            <span class="muted">{d.done}/{d.total}</span>
            {#if d.node.about}<InfoTip label={d.node.title} text={d.node.about} />{/if}
          </h3>
          {#each d.areas as a (a.node.id)}
            {@const visible = a.skills.filter((s) => shown(s.node.id))}
            {#if !filtering || visible.length}
              <div class="area" class:won={a.total > 0 && a.done === a.total}>
                <div class="ahead">
                  <button type="button" class="link" onclick={() => pick(a.node.id)}><b>{a.node.title}</b></button>
                  <span class="count">{a.done}/{a.total}</span>
                </div>
                {#if a.node.about}<p class="about muted">{a.node.about}</p>{/if}
                <span class="bar" role="progressbar" aria-label="{a.node.title} skills done" aria-valuemin="0" aria-valuemax={a.total} aria-valuenow={a.done}>
                  <i style="width: {a.total ? (100 * a.done) / a.total : 0}%"></i>
                </span>
                <div class="chips">
                  {#each a.skills as s (s.node.id)}
                    <button type="button" class="chip {stateOf(s.node.id)}" class:dim={!shown(s.node.id)} data-skill={s.node.id}
                      aria-pressed={picked === s.node.id} title={hint(s)}
                      aria-label="{s.node.title}, {WORD[stateOf(s.node.id)]}, {many(s.exercises.length, 'exercise')}"
                      onclick={() => pick(picked === s.node.id ? null : s.node.id)}>{s.node.title}{s.exercises.length ? ` (${s.exercises.length})` : ''}</button>
                  {/each}
                  {#if a.direct.length}
                    <button type="button" class="chip area-chip {a.state}" aria-pressed={picked === a.node.id}
                      title="Exercises that name the whole area" onclick={() => pick(a.node.id)}>+ {many(a.direct.length, 'area exercise')}</button>
                  {/if}
                </div>
              </div>
            {/if}
          {/each}
        </section>
      {/each}
    </div>
  {/if}

  {#if pickedNode}
    <div id="sm-panel" class="picked" aria-live="polite">
      <SkillPanel node={pickedNode} state={stateOf(pickedNode.id)} exercises={exercisesOf(pickedNode.id)} {stateOf}
        mark={marks[pickedNode.id] ?? null} onMark={(to) => mark(pickedNode.id, to)}
        onPick={(id) => pick(id)} onClose={() => pick(null)} />
    </div>
  {/if}
  </div>

  {#if fill.unmapped.length}
    <section class="unmapped" aria-labelledby="sm-unmapped">
      <h3 id="sm-unmapped">Unknown skill <InfoTip label="Unknown skill" text="Exercises that name a skill id this map does not have, often a typo or a skill added on another machine. Fix the id in the exercise's .grade/lesson.json to place it on the map." /></h3>
      <div class="chips">
        {#each fill.unmapped as u (u.node.id)}
          <button type="button" class="chip {u.state}" aria-pressed={picked === u.node.id} onclick={() => pick(u.node.id)}><code>{u.node.id}</code> ({u.exercises.length})</button>
        {/each}
      </div>
    </section>
  {/if}
  {:else if !skillMap.error}<p class="muted">Loading the skill map…</p>{/if}
</div>


<style>
  .skillmap { margin-top: 16px; --empty: #7d848b; --planned: var(--accent, #58a6ff); --started: var(--warm, #e58520); --done: #3fb950; }
  .muted { color: var(--dim, #a0a0a0); }
  h3 { font-size: 14px; margin: 0 0 8px; font-weight: 600; } h3 .muted { font-weight: 400; font-size: 12px; }
  .legend { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0 10px; font-size: 11px; } .legend .chip { cursor: default; }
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
  button:not(.chip), .btn { font: inherit; background: var(--ctl, #2a2c2e); color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; text-decoration: none; white-space: nowrap; }
  .top { display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; }
  .intro { margin: 0; max-width: 70ch; font-size: 13px; }
  .modes { display: flex; gap: 4px; } .modes button[aria-pressed=true] { border-color: var(--accent, #58a6ff); }
  .next { margin: 12px 0; border: 1px solid var(--accent, #58a6ff); border-radius: 8px; padding: 10px 12px; } .next h3 { margin: 0 0 4px; } .next p { margin: 0 0 6px; font-size: 12px; }
  .link { background: none !important; border: 0 !important; padding: 0 !important; color: inherit; cursor: pointer; font: inherit; text-align: left; } .link:hover { color: var(--accent, #58a6ff); text-decoration: underline; }
  .about { margin: 2px 0 4px; font-size: 12px; line-height: 1.4; }
  .chip.dim { opacity: 0.25; }
  .graph { margin-top: 8px; min-width: 0; }
  .picked { margin-top: 16px; min-width: 0; container-type: inline-size; }
  .picked :global(.marks button:not(.link)) { font: inherit; color: var(--fg, #d0d0d0); background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
  .picked :global(.marks button:not(.link):hover:not(:disabled)) { border-color: var(--accent, #3794ff); } .picked :global(.marks button:not(.link):disabled) { opacity: 0.6; cursor: default; }
  .picked :global(.marks button:not(.link):focus-visible) { outline: 2px solid var(--accent, #3794ff); outline-offset: 1px; }
  .split > :global(*) { min-width: 0; }
  @container (min-width: 720px) {
    .split.open { display: grid; grid-template-columns: minmax(0, 1fr) minmax(280px, 380px); gap: 12px; align-items: start; }
    .split.open .picked { position: sticky; top: calc(var(--menu-h, 0px) + 8px); margin-top: 8px; max-height: calc(100vh - var(--menu-h, 0px) - 100px); overflow-y: auto; }
  }
</style>
