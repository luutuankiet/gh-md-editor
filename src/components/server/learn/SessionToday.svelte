<script lang="ts">
  // The main card on Home while a focus session is active: its name and count, the
  // exercise the side panel's Next opens, one reason, and Continue.
  import { countOf, openNext, todayNext, type FocusRow, type FocusSession } from '../../../lib/focus.svelte';
  import { ago, goPage, home } from '../../../lib/exercises-home.svelte';
  import { tip } from '../../../lib/tip';
  import ActionIcon from './ActionIcon.svelte';
  import SessionLine from './SessionLine.svelte';

  let { session, rows, next }: { session: FocusSession; rows: FocusRow[]; next: FocusRow | null } = $props();
  const left = $derived(countOf(rows).left);
  const last = $derived(next?.worked.length ? [...next.worked].sort((a, b) => Date.parse(b) - Date.parse(a))[0] : '');
  const reason = $derived(!next ? '' : next.state !== 'progress' ? 'The next one you have not started in this session.' : last ? `You last worked on it ${ago(last)}.` : 'You started it and have not passed it yet.');
  let busy = $state(false);
  let blocked = $state<{ id: string; url: string; title: string } | null>(null);
  async function go() {
    const id = session.id;
    busy = true;
    blocked = null;
    try {
      const refused = await openNext(id, () => home.page === 'home', todayNext);
      blocked = refused && { id, ...refused };
    } finally { busy = false; }
  }
</script>

<section class="session nextup" aria-label="Continue your focus">
  <div class="tag"><ActionIcon name="focus" />{left ? 'Continue your focus' : 'Your focus'}</div>
  <SessionLine {session} {rows} />
  {#if next}
    <div><strong class="big">{next.title}</strong><small>{next.setTitle}. {reason}</small></div>
    <div class="acts"><button type="button" class="go" disabled={busy} aria-label="Continue: {next.title}" use:tip={'Opens the same exercise as Next in the side panel. It marks nothing.'} onclick={() => void go()}>Continue</button>
      <button type="button" onclick={() => goPage('sessions')}>Change focus</button></div>
  {:else if home.loaded}
    <p>{left ? 'Nothing left in this session can be opened from here.' : 'You finished everything in this session.'}</p>
    <button type="button" class="go" onclick={() => goPage('sessions')}>Choose a new focus</button>
  {/if}
  {#if blocked?.id === session.id}<p role="alert">The browser blocked the new tab. <a href={blocked.url} target="_blank" rel="noopener">Open {blocked.title}</a></p>{/if}
</section>

<style>
  .session { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; border: 1px solid var(--accent); border-radius: 6px; padding: 14px; margin: 12px 0; overflow-wrap: anywhere; }
  .tag { display: inline-flex; align-items: center; gap: 4px; color: var(--dim); }
  .big { display: block; font-size: 16px; } small { color: var(--dim); font-size: 12px; }
  .acts { display: flex; flex-wrap: wrap; gap: 8px; }
  p { margin: 0; color: var(--dim); } a { color: var(--accent); }
  button { font: inherit; padding: 4px 12px; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; }
  .go { background: #a85500; border-color: #a85500; color: #fff; }
</style>
