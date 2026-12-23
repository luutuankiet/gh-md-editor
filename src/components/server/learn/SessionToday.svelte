<script lang="ts">
  // The session card on Today: the active one with its next exercise, else the one
  // paused last with Resume.
  import { countOf, openNext, todayNext, type FocusRow, type FocusSession } from '../../../lib/focus.svelte';
  import { home } from '../../../lib/exercises-home.svelte';
  import { tip } from '../../../lib/tip';
  import ActionIcon from './ActionIcon.svelte';
  import SessionLine from './SessionLine.svelte';

  let { session, rows, active, next, topic = '' }: { session: FocusSession; rows: FocusRow[]; active: boolean; next: FocusRow | null; /** The suggested topic, when its exercise is the next one here. */ topic?: string } = $props();
  const left = $derived(countOf(rows).left);
  let busy = $state(false);
  let blocked = $state<{ id: string; url: string; title: string } | null>(null);
  async function go() {
    const id = session.id;
    busy = true;
    blocked = null;
    try {
      const refused = await openNext(id, () => home.page === 'today', active ? todayNext : undefined);
      blocked = refused && { id, ...refused };
    } finally { busy = false; }
  }
</script>

<section class="session" aria-label={active ? 'Active focus session' : 'Paused focus session'}>
  <div class="tag"><ActionIcon name="focus" />{active ? 'Active focus session' : 'Paused focus session'}</div>
  <SessionLine {session} {rows}>{#if topic}{' · '}next topic: {topic}{/if}</SessionLine>
  {#if !active}<button type="button" disabled={busy} use:tip={'Goes back to this focus session, with its list and notes.'} onclick={() => void go()}>Resume</button>
  {:else if next}<button type="button" class="go" disabled={busy} use:tip={'Opens the next exercise that is not done. It does not mark this one.'} onclick={() => void go()}>Next: {next.title}</button>
  {:else if home.loaded}<p>{left ? 'Nothing left in this session can be opened from here.' : 'Nothing left in this session.'}</p>{/if}
  {#if blocked?.id === session.id}<p role="alert">The browser blocked the new tab. <a href={blocked.url} target="_blank" rel="noopener">Open {blocked.title}</a></p>{/if}
</section>

<style>
  .session { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; border: 1px solid var(--line); border-radius: 6px; padding: 14px; margin: 16px 0; overflow-wrap: anywhere; }
  .tag { display: inline-flex; align-items: center; gap: 4px; color: var(--dim); }
  p { margin: 0; color: var(--dim); } a { color: var(--accent); }
  button { font: inherit; padding: 4px 12px; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; cursor: pointer; text-align: left; }
  button:disabled { opacity: 0.6; cursor: default; }
  .go { background: #a85500; border-color: #a85500; color: #fff; }
</style>
