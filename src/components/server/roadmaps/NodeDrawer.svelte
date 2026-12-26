<script lang="ts">
  // One topic, as a right panel beside the map (wide panes) or a bottom sheet
  // (narrow panes; the parent places it). Shows about, tags, the owner's note,
  // evidence, clickable "Builds on" and "Leads to" (each opens that topic), a
  // 12-week practice heatmap, the exercises (ExerciseRow, one row per
  // host~exercise, each opens it), the agent prompt buttons and status buttons.
  // Props: node, learner (its LearnerNode), look, nodeTitle (id -> title),
  // onClose; onOpenExercise is kept for callers but ExerciseRow opens rows itself.
  import { home, ago, type HomeExercise } from '../../../lib/exercises-home.svelte';
  import { rm, openNode, openRoadmap, setProgress, sha1Hex, lookOf, LOOKS, pct } from '../../../lib/roadmaps.svelte';
  import type { RoadmapNode } from '../../../lib/roadmap';
  import { aliasIndex, nodesOfLesson, type LearnerNode } from '../../../lib/roadmap-fill';
  import { activity, type ActivityDay } from '../../../lib/activity.svelte';
  import type { PromptNode } from '../../../../server/exercise-prompt.mjs';
  import ExerciseRow from '../learn/ExerciseRow.svelte';
  import ActivityHeatmap from '../learn/ActivityHeatmap.svelte';
  import InfoTip from '../learn/InfoTip.svelte';
  import Lineage from '../learn/Lineage.svelte';
  import PromptButtons from './PromptButtons.svelte';
  import { openProject } from '../../../lib/lsp-control.svelte';

  let { node, learner, look, nodeTitle, onOpenExercise = undefined, onClose }: {
    node: RoadmapNode; learner: LearnerNode | undefined; look: ReturnType<typeof lookOf>;
    nodeTitle: (id: string) => string; onOpenExercise?: (i: HomeExercise) => void; onClose: () => void;
  } = $props();

  const roadmap = $derived(rm.open.data?.roadmap ?? null);
  const viewNodes = $derived(new Map((rm.open.data?.view.nodes ?? []).map((n) => [n.id, n])));
  const leadsTo = $derived((roadmap?.nodes ?? []).filter((n) => n.prereqs?.includes(node.id)).map((n) => n.id));
  const neighbour = (id: string) => ({ id, title: nodeTitle(id), state: viewNodes.get(id)?.state, passes: viewNodes.get(id)?.evidence?.passes });

  // Practice per day on this topic, from the shared activity store.
  $effect(() => { if (!activity.data && !activity.loading && !activity.error) void activity.load(84); });
  const heatDays = $derived.by((): ActivityDay[] => {
    const a = activity.data;
    if (!a || !roadmap) return [];
    const aliases = aliasIndex(roadmap);
    const by = new Map<string, ActivityDay>();
    for (const e of a.exercises) {
      if (!nodesOfLesson({ nodes: e.nodes, skills: e.skills }, roadmap, aliases).includes(node.id)) continue;
      for (const [d, [tries, passes]] of Object.entries(e.byDay)) {
        const day = by.get(d) ?? { d, tries: 0, passes: 0, minutes: 0 };
        day.tries += tries;
        day.passes += passes;
        by.set(d, day);
      }
    }
    return [...by.values()];
  });

  // The prompt input: the brief route's `.node` when the server has it, else
  // built here from the roadmap and learner view (same fields).
  let served = $state<{ id: string; node: PromptNode } | null>(null);
  // Why the server refused the open folder; the prompt then lacks its place.
  let refused = $state('');
  $effect(() => {
    const id = node.id;
    let gone = false;
    refused = '';
    fetch(`/api/learner/brief?node=${encodeURIComponent(id)}&format=json&workspace=${encodeURIComponent(openProject())}${rm.openId ? `&roadmap=${encodeURIComponent(rm.openId)}` : ''}`)
      .then(async (r) => {
        if (r.ok) return r.json();
        const why = r.status === 400 ? (await r.json().catch(() => null))?.error : '';
        if (!gone && why) refused = why;
        return null;
      })
      .then((b) => { if (!gone && b?.node) served = { id, node: b.node as PromptNode }; })
      .catch(() => {});
    return () => { gone = true; };
  });
  const promptNode = $derived.by((): PromptNode => served?.id === node.id ? served.node : ({
    id: node.id, title: node.title, about: node.about ?? node.blurb, tags: node.tags,
    state: learner?.state, passes: learner?.evidence?.passes,
    roadmap: roadmap ? { id: roadmap.id, title: roadmap.title } : undefined,
    prereqs: (node.prereqs ?? []).map(neighbour), leadsTo: leadsTo.map(neighbour),
    exercises: shown.map((r) => ({ ref: r.key, host: r.link?.host, path: r.item?.path ?? null, state: r.item?.state ?? r.link?.result })),
  }));

  let closeBtn = $state<HTMLButtonElement>();
  let busy = $state(false);
  let actError = $state<string | null>(null);
  $effect(() => { void node.id; closeBtn?.focus(); });

  const ev = $derived(learner?.evidence);
  // Home rows keyed the way the server keys exercises, to open a linked one here.
  const byExId = $derived(new Map(home.items.map((i) => [sha1Hex(i.path), i])));
  // Exercises whose lesson card names this node count without a link.
  const viaLesson = $derived(home.items.filter((i) => (i.lesson as { nodes?: string[] } | null)?.nodes?.includes(node.id)));
  // One row per host~exercise: a node can hold several links to one exercise.
  type Shown = { key: string; link: (typeof rm.links.data & {})[number] | null; item: HomeExercise | undefined };
  const shown = $derived.by(() => {
    const out = new Map<string, Shown>();
    for (const l of rm.links.data ?? []) {
      const key = `${l.host}~${l.exId}`;
      if (!out.has(key)) out.set(key, { key, link: l, item: byExId.get(l.exId) });
    }
    for (const i of viaLesson) {
      if ([...out.values()].some((r) => r.item === i)) continue;
      out.set(`~${i.path}`, { key: `~${i.path}`, link: null, item: i });
    }
    return [...out.values()].sort((a, b) => Number(!a.item) - Number(!b.item));
  });
  const firstOpen = $derived(shown.find((r) => r.item && r.item.state !== 'done') ?? null);
  const nextReview = $derived.by(() => {
    if (!ev?.lastPass || ev.box == null) return null;
    const days = [1, 3, 7, 14, 30, 60][Math.min(ev.box, 5)] ?? 60;
    return new Date(Date.parse(ev.lastPass) + days * 86400000).toLocaleDateString();
  });

  async function mark(state: 'done' | 'learning' | 'skip') {
    if (!rm.openId) return;
    busy = true;
    actError = null;
    try {
      await setProgress(rm.openId, node.id, state);
      const keep = node.id;
      await openRoadmap(rm.openId);
      void openNode(keep);
    } catch (e) {
      actError = String((e as Error)?.message ?? e);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); onClose(); } }} />

<aside class="drawer" aria-label="Node {node.title}">
  <div class="head">
    <i class="codicon codicon-{LOOKS[look].icon} look-{look}" aria-hidden="true"></i>
    <h2>{node.title}</h2>
    <button bind:this={closeBtn} type="button" class="icon-btn" aria-label="Close node details" title="Close (Esc)" onclick={onClose}><i class="codicon codicon-close" aria-hidden="true"></i></button>
  </div>
  <div class="muted">{LOOKS[look].label} · {node.kind}{node.tailoring?.priority === 'optional' ? ' · Optional' : ''}</div>
  <Lineage item={{ kind: 'node', id: node.id }} />
  {#if node.about || node.blurb}<p class="about">{node.about ?? node.blurb}</p>{/if}
  {#if node.tags?.length}<div class="tags">{#each node.tags as t (t)}<span class="tag">{t}</span>{/each}</div>{/if}
  {#if node.tailoring?.note}<p class="note"><i class="codicon codicon-note" aria-hidden="true"></i> {node.tailoring.note}</p>{/if}
  {#if look === 'claimed'}<p class="notice">You said you know this. It shows as Marked done until you pass two different exercises on two different days, one of them harder than intro; then it is Passed.</p>{/if}

  <div class="muted sub">Exercises</div>
  {#if rm.links.loading && !rm.links.data}
    <p class="muted"><i class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></i> Loading exercises…</p>
  {:else if rm.links.error}
    <p class="notice bad" role="alert">Could not load exercises: {rm.links.error} <button type="button" onclick={() => void openNode(node.id)}>Try again</button></p>
  {:else if !shown.length}
    <p class="empty">No exercise for this topic yet.</p>
  {:else}
    <ul class="plain ex">
      {#each shown as row (row.key)}
        <li>
          {#if row.item}
            <ExerciseRow item={row.item} primary={row === firstOpen} />
          {:else}
            <span class="name" title={row.link?.blueprint}>Exercise on host {row.link?.host}</span>
            <span class="muted" title="Not in this server's workspaces">{row.link?.result === 'pass' ? 'Done' : 'In progress'}, {row.link ? ago(row.link.at) : ''}. Open it on that host.</span>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  <PromptButtons node={promptNode} emphasis={!shown.length} />
  {#if refused}<p class="bad" role="alert">The prompt may name the wrong folder: {refused}</p>{/if}

  {#if ev}
    <dl class="facts">
      <dt>Exercises passed</dt><dd>{ev.passes} of 2 needed</dd>
      <dt>On different days</dt><dd>{ev.days} of 2 needed</dd>
      <dt>Harder than intro <InfoTip label="harder than intro" text="Passes on an exercise above the intro level. One is needed, so an easy exercise alone does not finish a topic." /></dt><dd>{ev.nonIntro} of 1 needed</dd>
      <dt>All attempts</dt><dd>{ev.attempted} tried, {ev.tries} checks run</dd>
      <dt>Readiness <InfoTip label="readiness" text="How ready you are to work on this topic, from 0 to 100%. Finishing the topics it builds on raises it." /></dt><dd>{pct(learner?.readiness ?? 0)}</dd>
      {#if ev.lastPass}<dt>Last pass</dt><dd>{ago(ev.lastPass)}</dd>{/if}
      {#if nextReview}<dt>Next review</dt><dd>{ev.due ? 'due now' : nextReview}{ev.rusty ? ', rusty' : ''}</dd>{/if}
    </dl>
  {/if}

  {#if node.prereqs?.length}
    <div class="muted sub">Builds on</div>
    <ul class="plain links">{#each node.prereqs as p (p)}<li><button type="button" class="link" onclick={() => void openNode(p)}>{nodeTitle(p)}</button></li>{/each}</ul>
  {/if}
  {#if leadsTo.length}
    <div class="muted sub">Leads to</div>
    <ul class="plain links">{#each leadsTo as p (p)}<li><button type="button" class="link" onclick={() => void openNode(p)}>{nodeTitle(p)}</button></li>{/each}</ul>
  {/if}

  {#if heatDays.length}
    <div class="muted sub">Practice, last 12 weeks</div>
    <ActivityHeatmap days={heatDays} weeks={12} />
  {/if}


  <div class="actions">
    {#if look === 'claimed'}
      <button type="button" disabled={busy} onclick={() => void mark('learning')}>Undo, I do not know this yet</button>
    {:else if look !== 'done' && look !== 'due' && look !== 'rusty'}
      <button type="button" disabled={busy} onclick={() => void mark('done')} title="Shows it as Marked done; passing two exercises on two days makes it Passed">I already know this</button>
    {/if}
    {#if look === 'skip'}<button type="button" disabled={busy} onclick={() => void mark('learning')}>Undo skip</button>{:else}<button type="button" disabled={busy} onclick={() => void mark('skip')}>Skip</button>{/if}
    {#if actError}<span class="bad" role="alert">{actError}</span>{/if}
  </div>
</aside>

<style>
  button { font: inherit; color: var(--fg, #d0d0d0); background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--accent, #3794ff); } button:disabled { opacity: 0.6; cursor: default; }
  button:focus-visible { outline: 2px solid var(--accent, #3794ff); outline-offset: 1px; }
  .icon-btn { padding: 3px 6px; }
  .drawer { display: flex; flex-direction: column; gap: 6px; padding: 10px; border: 1px solid var(--border, #8884); border-radius: 6px; background: var(--panel-bg, transparent); }
  .head { display: flex; align-items: center; gap: 8px; }
  .head h2 { font-size: 14px; margin: 0; flex: 1; overflow-wrap: anywhere; }
  .facts { display: grid; grid-template-columns: minmax(0, max-content) minmax(0, 1fr); gap: 2px 10px; margin: 0; }
  .facts dt { opacity: 0.75; }
  .facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
  .plain { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; }
  .ex li { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; min-width: 0; }
  .ex li > :global(*) { min-width: 0; }
  .about { margin: 2px 0; }
  .tags { display: flex; flex-wrap: wrap; gap: 4px; }
  .tag { font-size: 11px; padding: 0 6px; border-radius: 8px; border: 1px solid var(--border, #8884); }
  .note { margin: 0; font-style: italic; opacity: 0.85; }
  .links { flex-direction: row; flex-wrap: wrap; gap: 4px; }
  .link { font: inherit; font-size: 12px; background: transparent; color: var(--accent, #3794ff); border: 1px solid var(--border, #8884); border-radius: 10px; padding: 0 8px; cursor: pointer; }
  .link:hover { border-color: var(--accent, #3794ff); }
  .link:focus-visible { outline: 2px solid var(--accent, #3794ff); outline-offset: 1px; }
  .ex .name { font-weight: 600; overflow-wrap: anywhere; }
  .sub { margin-top: 4px; }
  .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .bad { color: var(--danger, #f14c4c); }
  .look-claimed { color: var(--accent, #3794ff); }
  .look-done, .look-due { color: var(--ok, #89d185); }
  .look-rusty { color: var(--warn, #cca700); }
  .ex { container-type: inline-size; }
</style>
