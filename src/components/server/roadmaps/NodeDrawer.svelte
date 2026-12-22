<script lang="ts">
  // One node: its state, evidence (grader passes, days, exercises), readiness,
  // next review, prereqs, and the exercises behind it, which open in the IDE.
  import { home, ago, type HomeExercise } from '../../../lib/exercises-home.svelte';
  import { rm, openNode, openRoadmap, setProgress, sha1Hex, lookOf, LOOKS, pct } from '../../../lib/roadmaps.svelte';
  import type { RoadmapNode } from '../../../lib/roadmap';
  import type { LearnerNode } from '../../../lib/roadmap-fill';

  let { node, learner, look, nodeTitle, onOpenExercise, onClose }: {
    node: RoadmapNode; learner: LearnerNode | undefined; look: ReturnType<typeof lookOf>;
    nodeTitle: (id: string) => string; onOpenExercise: (i: HomeExercise) => void; onClose: () => void;
  } = $props();

  let closeBtn = $state<HTMLButtonElement>();
  let busy = $state(false);
  let actError = $state<string | null>(null);
  $effect(() => { void node.id; closeBtn?.focus(); });

  const ev = $derived(learner?.evidence);
  // Home rows keyed the way the server keys exercises, to open a linked one here.
  const byExId = $derived(new Map(home.items.map((i) => [sha1Hex(i.path), i])));
  // Exercises whose lesson card names this node count without a link.
  const viaLesson = $derived(home.items.filter((i) => (i.lesson as { nodes?: string[] } | null)?.nodes?.includes(node.id)));
  const linked = $derived((rm.links.data ?? []).map((l) => ({ link: l, item: byExId.get(l.exId) })));
  const shown = $derived([
    ...linked,
    ...viaLesson.filter((i) => !linked.some((l) => l.item === i)).map((i) => ({ link: null, item: i })),
  ]);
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
  <div class="muted">{LOOKS[look].label} · {node.kind}{node.tailoring?.priority === 'optional' ? ' · optional' : ''}</div>
  {#if node.blurb}<p>{node.blurb}</p>{/if}
  {#if look === 'claimed'}<p class="notice">You said you know this. It counts as mastered after two grader passes on two different days.</p>{/if}

  {#if ev}
    <dl class="facts">
      <dt>Passes</dt><dd>{ev.passes}/2</dd>
      <dt>Days</dt><dd>{ev.days}/2</dd>
      <dt>Above intro</dt><dd>{ev.nonIntro}/1</dd>
      <dt>Unassisted</dt><dd>{ev.unassisted}/1</dd>
      <dt>Exercises</dt><dd>{ev.done} passed, {ev.attempted} tried, {ev.tries} grader runs</dd>
      <dt>Readiness</dt><dd>{pct(learner?.readiness ?? 0)}</dd>
      {#if ev.lastPass}<dt>Last pass</dt><dd>{ago(ev.lastPass)}</dd>{/if}
      {#if nextReview}<dt>Next review</dt><dd>{ev.due ? 'due now' : nextReview}{ev.rusty ? ', rusty' : ''}</dd>{/if}
    </dl>
  {/if}

  {#if node.prereqs?.length}
    <div class="muted sub">Builds on</div>
    <ul class="plain">{#each node.prereqs as p (p)}<li>{nodeTitle(p)}</li>{/each}</ul>
  {/if}

  <div class="muted sub">Exercises</div>
  {#if rm.links.loading && !rm.links.data}
    <p class="muted"><i class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></i> Loading exercises…</p>
  {:else if rm.links.error}
    <p class="notice bad" role="alert">Could not load exercises: {rm.links.error} <button type="button" onclick={() => void openNode(node.id)}>Try again</button></p>
  {:else if !shown.length}
    <p class="empty">No exercise counts toward this node yet. Ask your agent for one.</p>
  {:else}
    <ul class="plain ex">
      {#each shown as row, k (k)}
        <li>
          <span class="name">{row.item?.name ?? row.link?.blueprint}</span>
          <span class="muted">{row.link ? `${row.link.result}${row.link.tries ? `, ${row.link.tries} tries` : ''}` : row.item?.state ?? ''}{row.link ? ` · ${ago(row.link.at)}` : ''}</span>
          {#if row.item}
            <button type="button" onclick={() => onOpenExercise(row.item!)} aria-label="Open exercise {row.item.name}"><i class="codicon codicon-go-to-file" aria-hidden="true"></i> Open</button>
          {:else}
            <span class="muted" title="Not in this server's workspaces">on {row.link?.host}</span>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  <div class="actions">
    {#if look === 'claimed'}
      <button type="button" disabled={busy} onclick={() => void mark('learning')}>Undo claim</button>
    {:else if look !== 'done' && look !== 'due' && look !== 'rusty'}
      <button type="button" disabled={busy} onclick={() => void mark('done')} title="Marks it claimed; proof still comes from grader passes">I already know this</button>
    {/if}
    {#if look === 'skip'}<button type="button" disabled={busy} onclick={() => void mark('learning')}>Undo skip</button>{:else}<button type="button" disabled={busy} onclick={() => void mark('skip')}>Skip</button>{/if}
    {#if actError}<span class="bad" role="alert">{actError}</span>{/if}
  </div>
</aside>

<style>
  .drawer { display: flex; flex-direction: column; gap: 6px; padding: 10px; border: 1px solid var(--border, #8884); border-radius: 6px; background: var(--panel-bg, transparent); }
  .head { display: flex; align-items: center; gap: 8px; }
  .head h2 { font-size: 14px; margin: 0; flex: 1; overflow-wrap: anywhere; }
  .facts { display: grid; grid-template-columns: minmax(0, max-content) minmax(0, 1fr); gap: 2px 10px; margin: 0; }
  .facts dt { opacity: 0.75; }
  .facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
  .plain { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; }
  .ex li { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; }
  .ex .name { font-weight: 600; overflow-wrap: anywhere; }
  .sub { margin-top: 4px; }
  .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .bad { color: var(--danger, #f14c4c); }
  .look-claimed { color: var(--accent, #3794ff); }
  .look-done, .look-due { color: var(--ok, #89d185); }
  .look-rusty { color: var(--warn, #cca700); }
</style>
