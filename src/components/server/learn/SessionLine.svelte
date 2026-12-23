<script lang="ts">
  // One focus session as its name, `5 of 12 done` and a bar, as on the Focus sessions page.
  // The name opens the session page.
  import type { Snippet } from 'svelte';
  import { countOf, doneSince, type FocusRow, type FocusSession } from '../../../lib/focus.svelte';
  import { goFocus, home } from '../../../lib/exercises-home.svelte';
  import { focusHash } from '../../../lib/learn-link';

  let { session, rows, since = false, children = undefined }: { session: FocusSession; rows: FocusRow[]; since?: boolean; children?: Snippet } = $props();
  const n = $derived(countOf(rows));
  const later = $derived(since ? doneSince(session, rows) : null);
  function show(e: MouseEvent) {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    goFocus(session.id);
  }
</script>

<div class="what" data-session-line={session.id}>
  <a class="open" href={focusHash(session.id)} onclick={show}>{session.title}</a>
  <small>{#if !home.loaded}Loading...{:else}{n.total - n.left} of {n.total} done{#if later}{' · '}{later} since you made it{/if}{/if}{@render children?.()}</small>
  <span class="bar" aria-hidden="true"><i style:width="{home.loaded && n.total ? ((n.total - n.left) / n.total) * 100 : 0}%"></i></span>
</div>

<style>
  .what { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
  small { color: var(--dim); }
  .open { color: var(--accent); text-decoration: none; } .open:hover { text-decoration: underline; }
  .bar { width: 160px; height: 4px; background: var(--ctl); border-radius: 2px; overflow: hidden; }
  .bar i { display: block; height: 100%; background: var(--accent); }
</style>
