<script lang="ts">
  // "Working on": the active focus session, its current exercise and one click back
  // to it. The same line in every view but Today, where the session card says it. Looking around never changes it.
  import { countOf, focus, loadFocus, rowsOf, urlOfRow, wayBack } from '../../../lib/focus.svelte';
  import { openFromHome } from '../../../lib/exercises-home.svelte';
  import { place, sameFolder } from '../../../lib/learn-place.svelte';
  import { toClipboard } from '../../../lib/clipboard';
  import { tip } from '../../../lib/tip';
  import ActionIcon from './ActionIcon.svelte';

  let { on = true, inExercise = false, narrow = false }: { on?: boolean; inExercise?: boolean; narrow?: boolean } = $props();
  $effect(() => { if (on && !focus.loaded) void loadFocus(); });

  const session = $derived(focus.active ? focus.sessions[focus.active] ?? null : null);
  const rows = $derived(session ? rowsOf(session) : []);
  const left = $derived(countOf(rows).left);
  const lastOpen = $derived(place.last ? rows.find((r) => r.here && (sameFolder(r.here.path, place.last!) || r.here.dir === place.last)) : undefined);
  // When nothing left can be opened from here, an exercise on a host without an address is shown with its path.
  const current = $derived(session ? rows.find((r) => r.id === wayBack(session.id, rows))
    ?? rows.find((r) => !r.here && r.away.length && (r.state === 'progress' || r.state === 'new')) : undefined);
  const isOpen = $derived(inExercise && !!current && lastOpen?.id === current.id);
  // A session made from one exercise has its name: it is said once.
  const sameName = $derived(!!current && !!session && current.title.trim() === session.title.trim());
  const amount = $derived(!rows.length ? 'empty' : left ? `${left} left` : 'nothing left');
  const away = $derived(current && !current.here ? current.away.find((a) => a.url) ?? current.away[0] ?? null : null);
  let blocked = $state<{ id: string; url: string } | null>(null);
  let copied = $state<string | null>(null);
  async function copyPath() {
    const id = current!.id;
    if (await toClipboard(away!.path)) copied = id;
  }
  function back() {
    if (current?.here?.inWorkspace) return openFromHome(current.here.path);
    if (current?.start?.main) return current.start.run();
    const url = current && urlOfRow(current);
    if (!url) return;
    // With 'noopener' the call always returns null, which would hide a blocked tab.
    const tab = window.open(url, '_blank');
    if (tab) tab.opener = null;
    blocked = tab ? null : { id: current!.id, url };
  }
</script>

{#if session}
  <div class="work" class:narrow role="group" aria-label="Working on">
    <span class="tag" title="The focus session you are in now."><ActionIcon name="focus" />Working on</span>
    <span class="name" title={session.title}>{session.title}</span>
    <span class="dim" title="Exercises in this session that are not done yet.">· {amount}</span>
    {#if isOpen}{#if !sameName && !narrow}<span class="now" title={current!.title}>{current!.title}</span>{/if}{#if !narrow}<span class="dim">(open now)</span>{/if}
    {:else if current && blocked?.id === current.id}<span class="said" role="alert">The browser blocked the new tab. <a href={blocked.url} target="_blank" rel="noopener" onclick={() => (blocked = null)}>Open {current.title}</a></span>
    {:else if current && away && !away.url && !current.start?.main}<span class="now" title={current.title}>{current.title}</span><span class="dim">on {away.host}</span>
      <button type="button" class="path" use:tip={`This exercise is on ${away.host}, which has no address to open. Copies its folder path.`} onclick={() => void copyPath()}>{copied === current.id ? 'Copied' : 'Copy path'}</button>
    {:else if current}<button type="button" title={current.start?.main ? `${current.title}: ${current.start.line}` : `Back to ${current.title}${away ? ` on ${away.host}` : ''}`} onclick={back}><ActionIcon name="back" /><span class="txt">{current.start?.main ? (narrow ? 'Do it here' : `Do it here: ${current.title}`) : narrow ? 'Back' : sameName ? 'Back to exercise' : `Back to ${current.title}`}</span>{#if away && !current.start?.main}{' '}<span class="host">on {away.host}</span>{/if}</button>{/if}
  </div>
{/if}

<style>
  .work { display: flex; align-items: center; gap: 6px; min-width: 0; height: 24px; font-size: 12px; line-height: 18px; white-space: nowrap; }
  .narrow .tag :global(svg), .narrow button :global(svg) { display: none; }
  .narrow .tag, .narrow button { flex: none; gap: 0; }
  .tag { display: inline-flex; flex: none; align-items: center; gap: 4px; color: var(--warm, #e58520); font-weight: 600; }
  .name, .now, .txt { min-width: 0; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .host, .path { flex: none; }
  .said a { color: var(--accent, #58a6ff); }
  /* The left panel is narrow: the message takes its own lines. */
  .narrow:has(.said, .path) { flex-wrap: wrap; height: auto; }
  .narrow .said { white-space: normal; }
  .dim { flex: none; color: var(--dim, #a0a0a0); }
  button { display: inline-flex; align-items: center; gap: 5px; min-width: 0; max-width: 100%; padding: 1px 8px; font: inherit; color: var(--fg, #d0d0d0); background: none; border: 1px solid var(--line, #383838); border-radius: 4px; cursor: pointer; }
  button:hover { border-color: var(--accent, #58a6ff); }
  button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
</style>
