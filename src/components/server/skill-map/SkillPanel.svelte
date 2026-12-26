<script lang="ts">
  // The open skill: what it is, where it sits (part of, prerequisites, leads to,
  // all clickable), its exercises as rows you can open, and the button that
  // copies a prompt for an agent to build one more.
  import ExerciseRow from '../learn/ExerciseRow.svelte';
  import BuildPrompt from './BuildPrompt.svelte';
  import Lineage from '../learn/Lineage.svelte';
  import { skillNode, skillParent, skillLeadsTo, type MapExercise, type SkillNode, type SkillState, type SkillMark } from '../../../lib/skill-map.svelte';
  import { SKILLS_ROADMAP_ID } from '../../../lib/roadmap';
  import type { PromptNode } from '../../../../server/exercise-prompt.mjs';
  import { newExerciseFolder } from '../../../lib/teach.svelte';
  import { currentWorkspace } from '../../../lib/lsp-control.svelte';

  let { node, state: shownState, exercises, stateOf, onPick, onClose, mark = null, onMark }: {
    mark?: SkillMark | null; onMark?: (to: SkillMark | null) => Promise<void>;
    node: SkillNode; state: SkillState; exercises: MapExercise[];
    stateOf: (id: string) => SkillState; onPick: (id: string) => void; onClose: () => void;
  } = $props();

  const WORD: Record<SkillState, string> = { empty: 'No exercise yet', planned: 'Not started', started: 'In progress', done: 'Done' };

  // Learning / done / skip by hand; pressing the active one again clears it.
  const MARKS: { to: SkillMark; label: string }[] = [{ to: 'learning', label: 'In progress' }, { to: 'done', label: 'Done' }, { to: 'skip', label: 'Skip' }];
  let newFolder = $state('teaching-exercises/');
  void newExerciseFolder(currentWorkspace()).then((to) => { newFolder = to; });
  let busy = $state(false);
  let markError = $state('');
  async function setMark(to: SkillMark | null) {
    busy = true; markError = '';
    try { await onMark?.(to); } catch (e) { markError = `Could not save: ${(e as Error).message}`; } finally { busy = false; }
  }
  const parent = $derived(skillParent(node.id));
  const top = $derived(parent ? skillParent(parent.id) : null);
  const prereqs = $derived((node.prereqs ?? []).map((id) => skillNode(id)).filter((n): n is SkillNode => !!n));
  const leadsTo = $derived(skillLeadsTo(node.id));
  const neighbour = (n: SkillNode) => ({ id: n.id, title: n.title, state: WORD[stateOf(n.id)] });

  // What the prompt needs; the brief route may add the learner's own history on top.
  const promptNode = $derived<PromptNode>({
    id: `${SKILLS_ROADMAP_ID}.${node.id}`, title: node.title, about: node.about ?? node.blurb, state: WORD[shownState],
    roadmap: { id: SKILLS_ROADMAP_ID, title: 'Skill map' },
    prereqs: prereqs.map(neighbour), leadsTo: leadsTo.map(neighbour),
    exercises: exercises.map((e) => ({
      ref: e.name, host: e.host ?? undefined, path: e.local?.path ?? e.remote?.path ?? null,
      archived: e.archived, state: e.state,
    })),
    folder: newFolder,
  });
</script>

<section class="panel" aria-labelledby="sm-panel-title">
  <div class="phead">
    {#if parent}
      <nav class="crumbs muted" aria-label="Where this skill sits">
        {#if top}<button type="button" class="link" onclick={() => onPick(top.id)}>{top.title}</button> ›{/if}
        <button type="button" class="link" onclick={() => onPick(parent.id)}>{parent.title}</button>
      </nav>
    {/if}
    <button type="button" class="close" aria-label="Close panel (Esc)" onclick={onClose}>✕</button>
  </div>
  <h3 id="sm-panel-title">{node.title} <span class="state {shownState}">{mark === 'skip' ? 'Skipped' : WORD[shownState]}</span></h3>
  <Lineage item={{ kind: 'skill', id: node.id }} />
  {#if onMark}
    <div class="marks" role="group" aria-label="Mark this skill">
      {#each MARKS as m (m.to)}
        <button type="button" aria-pressed={mark === m.to} disabled={busy} onclick={() => setMark(mark === m.to ? null : m.to)}>{m.label}</button>
      {/each}
      {#if mark}<button type="button" class="link" disabled={busy} onclick={() => setMark(null)}>Clear</button>{/if}
      {#if markError}<span class="err" role="alert">{markError}</span>{/if}
    </div>
  {/if}
  {#if node.about}<p>{node.about}</p>{:else if node.blurb}<p>{node.blurb}</p>{/if}

  {#if prereqs.length || leadsTo.length || node.children?.length}
    <dl class="links">
      {#if prereqs.length}
        <dt>Learn first</dt>
        <dd>{#each prereqs as p (p.id)}<button type="button" class="chip {stateOf(p.id)}" onclick={() => onPick(p.id)}>{p.title}</button>{/each}</dd>
      {/if}
      {#if leadsTo.length}
        <dt>Leads to</dt>
        <dd>{#each leadsTo as p (p.id)}<button type="button" class="chip {stateOf(p.id)}" onclick={() => onPick(p.id)}>{p.title}</button>{/each}</dd>
      {/if}
      {#if node.children?.length}
        <dt>Contains</dt>
        <dd>{#each node.children as p (p.id)}<button type="button" class="chip {stateOf(p.id)}" onclick={() => onPick(p.id)}>{p.title}</button>{/each}</dd>
      {/if}
    </dl>
  {/if}

  <h4>Exercises</h4>
  {#if exercises.length}
    <ul class="rows">
      {#each exercises as e (e.key)}
        <li>{#if e.local}<ExerciseRow item={e.local} />{:else if e.remote}<ExerciseRow remote={e.remote} />{/if}</li>
      {/each}
    </ul>
  {:else}
    <p class="muted">No exercise for this topic yet. An agent can build one for you:</p>
  {/if}
  <BuildPrompt node={promptNode} emphasis={!exercises.length} />
</section>

<style>
  .panel { border: 1px solid var(--border, #30363d); border-radius: 8px; padding: 12px 14px; background: var(--bg-2, rgba(127, 127, 127, 0.06)); }
  .phead { display: flex; align-items: center; gap: 8px; }
  .marks { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin: 0 0 8px; } .marks [aria-pressed="true"] { outline: 2px solid var(--accent, #58a6ff); } .err { color: var(--error, #f85149); font-size: 12px; }
  .crumbs { flex: 1; font-size: 12px; }
  .close { margin-left: auto; background: none; border: 0; color: inherit; cursor: pointer; font-size: 14px; }
  h3 { margin: 4px 0 6px; font-size: 16px; }
  h4 { margin: 12px 0 4px; font-size: 13px; }
  p { margin: 0 0 6px; line-height: 1.45; }
  .link { background: none; border: 0; padding: 0; color: var(--accent, #58a6ff); cursor: pointer; font: inherit; }
  .link:hover { text-decoration: underline; }
  .state { font-size: 12px; font-weight: 400; padding: 1px 6px; border-radius: 10px; border: 1px solid currentColor; opacity: 0.85; }
  .links { display: grid; grid-template-columns: max-content 1fr; gap: 4px 10px; margin: 8px 0; font-size: 13px; }
  .links dt { opacity: 0.75; }
  .links dd { margin: 0; display: flex; flex-wrap: wrap; gap: 4px; }
  .rows { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; }
  .chip { font-size: 12px; padding: 2px 8px; border-radius: 10px; border: 1px solid var(--c, #7d848b); background: none; color: inherit; cursor: pointer; }
  .chip.empty { --c: var(--empty, #7d848b); } .chip.planned { --c: var(--planned, #58a6ff); }
  .chip.started { --c: var(--started, #e58520); } .chip.done { --c: var(--done, #3fb950); }
  .state.started { color: var(--started, #e58520); } .state.done { color: var(--done, #3fb950); } .state.planned { color: var(--planned, #58a6ff); }
</style>
