<script lang="ts">
  // One exercise as one action. Pass exactly one of:
  //   item    HomeExercise from this server. Same workspace: a click opens it
  //           here with openFromHome, so Back returns to the page it was on;
  //           another workspace: opens exerciseUrl(item) in a new tab.
  //   remote  FleetRow from another host. Says "on host X", offers "Open on X"
  //           (remoteUrl) when that host's address is known, plus "Copy path".
  //           Archived rows (localDeleted) say what archived means and stay
  //           openable through ArchivedExercises (Read, Restore).
  // Optional: menu (snippet, e.g. ExerciseRowMenu), where (snippet replacing the
  // default "where" line), here (accent edge for the open exercise),
  // oncontextmenu (right-click menu of the caller), children (body under the
// title, e.g. the lesson card), local (a FleetRow from this host: opens here
// through its clientPath; defaults to remote.host === fleet.host).
  // primary fills the button: at most one row per screen, the suggested one.
  // State shows as icon plus word; the verb is Start, Continue or Review.
  import { STATE_WORDS, doneKind } from '../../../lib/learn-words';
  import { tip } from '../../../lib/tip';
  import { getContext, type Snippet } from 'svelte';
  import { ROW_MENU, type RowMenu } from '../../../lib/row-menu';
  import { STATE_LOOK as ST, home, exerciseUrl, openFromHome, fleet, groupOf, remoteUrl, titleOf, ago, type FleetRow, type HomeExercise } from '../../../lib/exercises-home.svelte';
  import type { Difficulty } from '../../../lib/lesson';
  import { DIFFICULTY } from '../../../lib/lesson';
  import ArchivedExercises from '../ArchivedExercises.svelte';
  import InfoTip from './InfoTip.svelte';
  import Lineage from './Lineage.svelte';
  import { exerciseItem, topicIdOf } from '../../../lib/leads-to.svelte';
  import { isRevealed } from '../../../lib/reveal-item.svelte';
  import { toClipboard } from '../../../lib/clipboard';
  import { logged, loggedText, loggedTip } from '../../../lib/logged-time.svelte';
  import FocusFlag from './FocusFlag.svelte';
  import { pickId, picks } from '../../../lib/pick.svelte';
  import PickBox from './PickBox.svelte';
  import StandInActs from './StandInActs.svelte';
  import LeftOut from './LeftOut.svelte';
  import { elsewhereLine, isBusy, leftOutOf, offerFor, startHere } from '../../../lib/stand-in.svelte';
  import TwoVersions from './TwoVersions.svelte';

  let { item = undefined, remote = undefined, menu = undefined, where = undefined, children = undefined, here = false, local = undefined, oncontextmenu = undefined, primary = false, pickable = false }: {
    item?: HomeExercise; remote?: FleetRow; menu?: Snippet; where?: Snippet; children?: Snippet; here?: boolean;
    primary?: boolean; local?: boolean; pickable?: boolean; oncontextmenu?: (e: MouseEvent) => void;
  } = $props();

  const rowMenu = getContext<RowMenu | undefined>(ROW_MENU);   // the page's right-click menu, when the caller has none
  type St = keyof typeof ST;
  const st = $derived<St>(item ? groupOf(item) : remote?.state === 'done' ? 'done' : remote?.state === 'attempted' ? 'progress' : 'new');
  const path = $derived(item?.path ?? remote?.path ?? '');
  const name = $derived(item?.name ?? remote?.name ?? '');
  const topic = $derived(item?.topic ?? remote?.topic ?? '');
  const lesson = $derived(item?.lesson ?? remote?.lesson ?? null);
  const diff = $derived<Difficulty | undefined>(lesson?.difficulty);
  // With a body (the lesson card shows the pattern itself) only the summary shows here.
  const summary = $derived(item?.summary || remote?.summary || (children ? '' : lesson?.pattern ?? ''));
  const archived = $derived(!!remote?.localDeleted);
  const words = $derived(STATE_WORDS[archived ? 'archived' : st === 'done' ? doneKind(item ? item.byHand : remote?.byHand) : st]);
  const isLocal = $derived(local ?? (!!remote && (!remote.host || remote.host === fleet.host)));
  const otherHost = $derived(!!remote && !archived && !isLocal);
  const doing = $derived(item?.origin ?? (remote?.standIn?.here && remote.host ? { host: remote.host, id: remote.id, sid: remote.standIn.sid } : null));
  const offer = $derived(offerFor(remote));
  const elsewhere = $derived(doing ? null : otherHost ? elsewhereLine(remote!.host, remote!.id)
    : elsewhereLine(fleet.host, remote?.id ?? fleet.local.find((e) => e.path === path || e.clientPath === path)?.id));
  const hostUrl = $derived(remote ? remoteUrl(remote) : null);
  const me = $derived(exerciseItem(item, remote));
  // A topic on another host has no box of its own: its rows stand for it.
  const awayTopic = $derived(otherHost ? topicIdOf(remote!) : undefined);
  const revealed = $derived(isRevealed('exercise', me.id) || (!!awayTopic && isRevealed('topic', awayTopic)));
  // Only in a list that has pickGestures.
  const pick = $derived(pickable && !archived && !item?.missing ? pickId({ topic, name }) : undefined);
  const time = $derived(logged.ofExercise(topic, name));
  $effect(() => logged.follow());
  let copied = $state(false);
  let showArchived = $state(false);

  function open() {
    if (item) {
      if (item.missing) return;
      if (item.inWorkspace) openFromHome(item.path);
      else window.open(exerciseUrl(item), '_blank', 'noopener');
    } else if (remote?.standIn?.here && remote.standIn.clientPath) openFromHome(remote.standIn.clientPath);
    else if (archived) showArchived = !showArchived;
    else if (offer?.main) void startHere(remote!);
    else if (isLocal && remote?.clientPath) openFromHome(remote.clientPath);
    else if (hostUrl && !offer?.down) window.open(hostUrl, '_blank', 'noopener');
    else void copyPath();
  }
  async function copyPath() {
    if (!(await toClipboard(remote?.clientPath ?? path))) return;
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }
  // A click anywhere on the row opens it, except on its own controls.
  // Only controls inside this row count: the page around a row can itself sit in a `.body`.
  function rowClick(e: MouseEvent) {
    const control = (e.target as HTMLElement).closest('button, a, input, select, summary, [role=menu], .archived-box, .body');
    if (control && (e.currentTarget as HTMLElement).contains(control)) return;
    open();
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="row xrow {st}" class:here class:revealed class:archived data-path={path} data-pick={pick} data-id={me.id} data-topic={awayTopic} aria-current={revealed ? 'location' : undefined} onclick={rowClick} oncontextmenu={oncontextmenu ?? ((e) => rowMenu?.(e, { item, remote }))}>
  <span class="st">{#if pick && picks.showing}<PickBox id={pick} name={titleOf(name)} />{/if}<span class="look" use:tip={words.means}><span class="codicon codicon-{archived ? 'archive' : ST[st].icon}"></span><span class="word">{words.word}</span></span></span>
  <div class="name">
    <button type="button" class="title" onclick={open} disabled={item?.missing}
      title={item && !item.inWorkspace ? 'Opens in its own workspace, in a new tab' : undefined}><b>{titleOf(name)}</b></button>{#if pickable}<FocusFlag ids={[pickId({ topic, name })]} />{/if}
    {#if summary}<small class="concept">{summary}</small>{/if}
    <small class="meta">
      {#if where}{@render where()}{:else}
        {(item && home.topicMeta[item.topicPath]?.title) ?? titleOf(topic)}{#if item?.lastActivity}{' · '}{ago(item.lastActivity)}{/if}
        {#if item && !item.inWorkspace} · <span class="codicon codicon-link-external"></span> other workspace{/if}
      {/if}
      {#if time}<span title={loggedTip(time)}>· {loggedText(time.ms)}</span>{/if}
      {#if otherHost}· <span class="hbadge"><span class="codicon codicon-remote"></span> on host {remote?.host}</span>{/if}
      {#if archived}· <span class="hbadge archived">archived</span>
        <InfoTip label="Archived" text="Deleted on its host; the sync service keeps a copy you can read or restore." />{/if}
    </small>
    {#if children}<div class="body">{@render children()}</div>{/if}
    {#if !item?.missing}<Lineage item={me} />{/if}
  </div>
  {#if diff}<span class="diff" title={DIFFICULTY[diff]}>Level: {diff}</span>{/if}
  <span class="acts">
    {#if doing}<!-- its own line below has the buttons -->
    {:else if otherHost}
      {#if offer}<button type="button" class="act" class:go={offer.main} disabled={isBusy({ host: remote!.host!, id: remote!.id })} onclick={() => void startHere(remote!)}><span class="codicon codicon-desktop-download"></span> Do it here</button>{/if}
      {#if hostUrl && !offer?.down}<a class="btn act" href={hostUrl} target="_blank" rel="noopener">Open on {remote?.host}</a>{/if}
      <button type="button" class="act" onclick={copyPath}><span class="codicon codicon-copy"></span> {copied ? 'Copied' : 'Copy path'}</button>
    {:else if archived}
      <button type="button" class="act" aria-expanded={showArchived} onclick={() => (showArchived = !showArchived)}>{showArchived ? 'Hide' : 'Open its saved copy'}</button>
    {:else if remote && !remote.clientPath && !hostUrl}
      <button type="button" class="act" onclick={copyPath}><span class="codicon codicon-copy"></span> {copied ? 'Copied' : 'Copy path'}</button>
    {:else if !item?.missing}
      <button type="button" class="act" class:go={primary} onclick={open}>{ST[st].verb}</button>
    {/if}
    {#if menu}{@render menu()}{/if}
  </span>
  {#if doing}<StandInActs {...doing} onopen={open} />{:else if offer?.line}<p class="down"><span class="codicon codicon-debug-disconnect"></span> {offer.line}</p>{/if}
  {#if elsewhere}<p class="down elsewhere"><span class="codicon codicon-{elsewhere.icon}"></span> {elsewhere.text}</p>{/if}
  {#if !doing && otherHost}{#each leftOutOf(remote!.host, remote!.id) as left (left.folder)}<LeftOut {left} />{/each}{/if}
  {#if !archived && !otherHost}<TwoVersions id={remote?.id} {path} title={titleOf(name)} />{/if}
  {#if archived && showArchived && remote}
    <div class="archived-box"><p>Deleted on its host; the sync service keeps a copy you can read or restore.</p><ArchivedExercises row={remote} /></div>
  {/if}
</div>

<style>
  .xrow { display: grid; grid-template-columns: 96px minmax(0, 1fr) auto auto; gap: 4px 10px; align-items: center; padding: 7px 6px 7px 9px;
    border-top: 1px solid var(--line, #383838); border-left: 3px solid transparent; cursor: pointer; }
  .xrow:hover { background: var(--hover, #272a2c); } .xrow.here { border-left-color: var(--accent, #58a6ff); }
  .xrow.revealed { outline: 2px solid var(--accent, #58a6ff); outline-offset: -2px; background: var(--hover, #272a2c); }
  .st, .look { display: inline-flex; gap: 5px; align-items: center; font-size: 12px; color: var(--dim, #a0a0a0); }
  .progress .st { color: var(--warm, #e58520); } .done .st { color: #3fb950; } .archived .st, .missing .st { color: var(--dim, #a0a0a0); }
  .name { min-width: 0; overflow-wrap: anywhere; }
  .title { all: unset; cursor: pointer; } .title:hover b { text-decoration: underline; } .title:focus-visible { outline: 2px solid var(--accent, #58a6ff); }
  .archived .title b, .missing .title b { color: var(--dim, #a0a0a0); }
  small { display: block; color: var(--dim, #a0a0a0); font-size: 12px; }
  .concept { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
  .diff { font-size: 11px; padding: 0 6px; border: 1px solid var(--edge, #757a80); border-radius: 8px; color: var(--dim, #a0a0a0); }
  .acts { display: flex; gap: 6px; justify-content: flex-end; align-items: center; }
  .act { font: inherit; background: var(--ctl, #2a2c2e); color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; text-decoration: none; white-space: nowrap; }
  .act:hover { border-color: var(--accent, #58a6ff); } .act:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .go { background: #a85500; border-color: #a85500; color: #fff; }
  .hbadge { display: inline-block; padding: 0 6px; border: 1px solid var(--edge, #757a80); border-radius: 8px; font-size: 11px; } .hbadge.archived { border-style: dashed; }
  .archived-box { grid-column: 1 / -1; cursor: auto; } .archived-box p { margin: 4px 0; font-size: 12px; color: var(--dim, #a0a0a0); }
  .down { grid-column: 1 / -1; margin: 0; font-size: 12px; color: var(--warm, #e58520); }
  .elsewhere { color: var(--dim, #a0a0a0); }
  .body { cursor: auto; }
  .codicon { font-size: 14px; } small .codicon { font-size: 11px; vertical-align: -1px; }
  @container (max-width: 640px) {
    .xrow { grid-template-columns: minmax(0, 1fr) auto; }
    .st { grid-column: 1 / -1; } .name { grid-column: 1; } .acts { grid-column: 2; grid-row: 2 / span 2; } .diff { grid-column: 1; justify-self: start; }
  }
  /* A side panel: the name has the full width; status, level and button share the line under it. */
  @container (max-width: 420px) {
    .xrow { grid-template-columns: auto auto minmax(0, 1fr); }
    .name { grid-column: 1 / -1; grid-row: 1; } .st { grid-column: 1; grid-row: 2; } .diff { grid-column: 2; grid-row: 2; } .acts { grid-column: 3; grid-row: 2; }
  }
</style>
