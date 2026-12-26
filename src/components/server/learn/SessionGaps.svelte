<script lang="ts">
  // What a planned session teaches: each concept, why it matters, its exercises, and the
  // concepts that have none yet. A session without concepts never draws this.
  import { onMount } from 'svelte';
  import { canBeNext, isCleared, type FocusConcept, type FocusRow, type FocusSession } from '../../../lib/focus.svelte';
  import { toClipboard } from '../../../lib/clipboard';
  import { map } from '../../../lib/map-store.svelte';
  import { goMap } from '../../../lib/reveal-item.svelte';
  import StateIcon from './StateIcon.svelte';

  let { session, rows, folder }: { session: FocusSession; rows: FocusRow[]; folder: string } = $props();

  // The map is only read to tell whether a topic is still on it.
  onMount(() => (session.concepts?.some((c) => c.node) ? map.open(folder) : undefined));

  const parts = $derived((session.concepts ?? []).map((concept) => {
    const queued = rows.filter((r) => concept.items.includes(r.id));
    const counted = queued.filter((r) => r.state !== 'archived' && r.state !== 'missing');
    const done = counted.filter(isCleared).length;
    const state: FocusRow['state'] = !counted.length ? 'missing'
      : done === counted.length ? 'passed'
      : done || counted.some((r) => r.state === 'progress') ? 'progress'
      : counted.some(canBeNext) ? 'new' : 'unknown';
    return { concept, queued, total: counted.length, done, state };
  }));
  const gaps = $derived(parts.filter((p) => !p.queued.length).length);
  const goneFromMap = (node: string) => map.loaded && !map.loading && !!map.graph && !map.missing.length && !map.graph.resolve(node);

  let told = $state<{ at: number; text: string } | null>(null);
  const promptFor = (c: FocusConcept) => [
    `Build one small exercise that teaches "${c.title}".`,
    ...(c.why ? [`Why it matters: ${c.why}`] : []),
    ...(session.purpose ? [`The task it prepares me for: ${session.purpose}`] : []),
    ...(c.node ? [`Its topic on my learning map: ${c.node}`] : []),
    `Then add the exercise to the focus session "${session.title}" (id ${session.id}), under that concept. See: gh-md-editor focus change --help`,
  ].join('\n');
  async function copy(c: FocusConcept, at: number) {
    told = { at, text: (await toClipboard(promptFor(c))) === false ? 'Could not copy.' : 'Copied. Paste it to your agent.' };
  }
</script>

<h2>What it teaches</h2>
<p class="dim">{parts.length} concept{parts.length === 1 ? '' : 's'}{gaps ? `. ${gaps} ${gaps === 1 ? 'has' : 'have'} no exercise yet` : ''}</p>
<ul aria-label="What it teaches">
  {#each parts as { concept, queued, total, done, state }, at (at)}
    <li class:gap={!queued.length}>
      {#if queued.length}<StateIcon {state} />{:else}<i class="codicon codicon-circle-slash" aria-hidden="true"></i>{/if}
      <div class="what">
        {#if concept.node && !goneFromMap(concept.node)}<button type="button" class="open" title="Show this topic on the Map" onclick={() => goMap({ at: concept.node! })}>{concept.title}</button>
        {:else}<span>{concept.title}{#if concept.node}<small class="dim">{' '}no longer on your map</small>{/if}</span>{/if}
        {#if concept.why}<span class="why">{concept.why}</span>{/if}
        {#if queued.length}<small class="dim">{total ? `${done} of ${total} done` : 'None of its exercises can be found'}: {queued.map((r) => r.title).join(', ')}</small>
        {:else}<small class="none">No exercise yet</small>{/if}
        {#if told?.at === at}<small role="status">{told.text}</small>{/if}
      </div>
      {#if !queued.length && !session.endedAt}<button type="button" class="ask" aria-label="Copy prompt: {concept.title}" title="A prompt that asks your agent to build an exercise for this and add it to the session" onclick={() => void copy(concept, at)}><i class="codicon codicon-copy" aria-hidden="true"></i> Copy prompt</button>{/if}
    </li>
  {/each}
</ul>

<style>
  .dim { color: var(--dim); }
  h2 { font-size: 15px; margin: 24px 0 8px; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: flex-start; gap: 8px; padding: 8px 0; border-top: 1px solid var(--line); }
  li > .codicon { flex: none; font-size: 16px; color: #8b9198; }
  .what { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; overflow-wrap: anywhere; }
  .none { color: var(--warm, #e58520); }
  .open { padding: 0; border: 0; background: none; font: inherit; text-align: left; color: var(--accent); cursor: pointer; }
  .open:hover { text-decoration: underline; }
  .ask { flex: none; font: inherit; padding: 4px 12px; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; cursor: pointer; }
  .ask .codicon { font-size: 14px; vertical-align: -2px; }
</style>
