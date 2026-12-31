<script module lang="ts">
  import type { MapLight } from '../../../lib/map-types';
  import type { Mark } from '../../../lib/map-actions';
  import type { FocusAct } from '../../../lib/map-focus';
  import type { PickEntry } from '../../../lib/pick.svelte';

  // What the canvas knows about the item and the graph does not.
  export type MapMenuView = {
    pinned: boolean; pins: number;           // this item; all items on the map
    canOpen: boolean; canFold: boolean;      // something below it is folded away; is drawn
    only: string | null; light: MapLight;
    pick: PickEntry | null;                  // null: picking is not offered
  };
  export type MenuExtra = { label: string; icon: string; hint?: string; loose?: boolean; danger?: boolean; run: () => void };   // loose: only for an item the Map does not have; danger: it deletes, so it goes last
  export type MapMenuActions = {
    details: (id: string) => void;
    openExercise: (id: string) => void;
    mark: (id: string, mark: Mark | null) => void;   // null clears it
    focus: (id: string, act: FocusAct) => void;
    pick: (id: string) => void;
    copy: (id: string, text: string, what: string) => void;
    link: (id: string) => void;
    deleteExercise: (id: string) => void;
    light: (light: MapLight) => void;
    only: (id: string | null) => void;
    hide: (id: string) => void;
    openAll: (id: string) => void;
    foldAll: (id: string) => void;
    unpin: (id: string) => void;
    unpinAll: () => void;
    moveTo: (id: string, parent: string) => void;
    removeGuess: (link: { from: string; to: string; kind: string }) => void;
  };
</script>

<script lang="ts">
  import { focus } from '../../../lib/focus.svelte';
  import { offerForNode } from '../../../lib/stand-in.svelte';
  // The Map's menu for one item, at a point of the window. It lists only what
  // applies to that item. Roadmaps and "wrong place" open as pages inside it:
  // Esc or the left arrow goes back one page, and Esc on the first page closes.
  // Mount it to open it; it asks to be unmounted through `onclose`.
  import { onMount, tick, untrack } from 'svelte';
  import type { LearningGraph } from '../../../lib/learning-graph';
  import { deleteBlocked, markTarget, marksFor, passed, promptsFor, type MarkEntry } from '../../../lib/map-actions';
  import { focusEntries, focusScope } from '../../../lib/map-focus';
  import { waysOf, type Loose } from '../../../lib/item-acts.svelte';
  import ActionIcon, { type ActionIconName } from './ActionIcon.svelte';
  import { mainEdge, parentChoices, roadmapsThrough, sharedBy } from '../../../lib/map-menu';

  let { graph, id, x, y, view, actions, onclose, own = null, opener = null, start = 'main', offMap, extra = [], loose = null, early = false, noDelete = false }: {
    graph: LearningGraph; id: string; x: number; y: number;
    view: MapMenuView; actions: MapMenuActions; onclose: () => void;
    own?: MarkEntry | null;                  // the mark stored on this item itself
    start?: 'main' | 'parent';               // the page it opens on; going back from there closes it
    opener?: HTMLElement | null;             // gets the focus back; else whatever had it
    offMap?: (id: string) => void;           // set outside the Map: shows the item there, and what only the Map can do is left out
    extra?: MenuExtra[];                     // what only the place it was opened from can do
    noDelete?: boolean;                      // the place it was opened from cannot ask before a delete
    loose?: (Loose & { why: string }) | null;   // set for an item the Map does not have; `id` names nothing then
    early?: boolean;                         // opened before the Map was there: the rows are fixed, and wake up once `id` names an item
  } = $props();

  // `off` is why it cannot run now: it stays in the list, says so, and does nothing.
  type Entry = { key?: string; label: string; hint?: string; icon?: string; svg?: ActionIconName; more?: boolean; off?: string | null; run: () => void };
  type Page = 'main' | 'roadmaps' | 'place' | 'parent';
  const SHOWN = 40;

  let page = $state<Page>(untrack(() => start));
  let query = $state('');
  let menu: HTMLElement;
  let back: HTMLElement | null = null;

  const node = $derived(graph.node(id));
  const title = $derived(loose?.title ?? node?.title);
  const kind = $derived(node?.kind);
  const guess = $derived.by(() => { const e = mainEdge(graph, id); return e?.by === 'suggested' ? e : null; });
  const placeable = $derived(kind === 'area' || kind === 'skill' || kind === 'topic' || kind === 'exercise');
  const unplaced = $derived(mainEdge(graph, id)?.to === 'unplaced');
  const parentTitle = $derived(graph.node(mainEdge(graph, id)?.to ?? '')?.title ?? '');
  const roadmaps = $derived(roadmapsThrough(graph, id));

  const lit = (l: MapLight) => l.kind === view.light.kind
    && (l.kind === 'lineage' ? l.id === (view.light as typeof l).id : l.kind === 'route' ? l.roadmap === (view.light as typeof l).roadmap
      : l.kind === 'matches' && l.ids.join('\n') === (view.light as typeof l).ids.join('\n'));
  const lightEntry = (label: string, light: MapLight, icon = 'lightbulb', hint?: string): Entry => (lit(light)
    ? { label: 'Turn off the highlight', icon: 'circle-slash', run: () => actions.light({ kind: 'none' }) }
    : { label, hint, icon, run: () => actions.light(light) });

  // The rows of a menu that opened before the Map was there, in the order of the full menu. They
  // never change place or number; `key` says which entry of the full menu a row turns into.
  const FOCUS_ON = untrack(() => focus.available), IN_SESSION = untrack(() => !!focus.active);
  function earlyRows(item: Loose, full: Entry[]): Entry[][] {
    const kind = item.kind ?? 'exercise', work = kind === 'exercise' || kind === 'away';
    const has = (label: RegExp) => extra.some((x) => label.test(x.label));   // the page has its own, which needs no Map
    const wakes = (key: string, label: string, look: Pick<Entry, 'icon' | 'svg' | 'more'>, none = 'Not for this item'): Entry =>
      full.find((e) => e.key === key) ?? { key, label, ...look, off: loose!.why || none, run: () => {} };
    const first = [wakes('details', 'Show details', { icon: 'info' })];
    if (item.open) first.push({ ...item.open, icon: 'go-to-file' });
    if (kind === 'away') first.push(wakes('here', 'Do it here', { icon: 'desktop-download' }));
    first.push(wakes('map', 'Show on Map', { icon: 'map' }));
    if (item.newTab) first.push({ label: 'Open in new tab', icon: 'link-external', run: () => void window.open(item.newTab!, '_blank', 'noopener') });
    const does: Entry[] = [];
    if (FOCUS_ON) {
      if (IN_SESSION) does.push(wakes('queue', 'Add to focus', { svg: 'add' }, 'Nothing left to add'));
      does.push(wakes('start', 'Start focus', { svg: 'focus' }, 'Nothing left to start'), wakes('pick', 'Pick', { icon: 'check' }));
    }
    if (kind === 'other') does.push(wakes('mark:learning', 'Mark: In progress', { svg: 'learning' }), wakes('mark:skip', 'Mark: Skip', { svg: 'skip' }));
    if (kind !== 'roadmap' && !has(/^(Mark done|Undo marked done)/)) does.push(wakes('mark:done', 'Mark: Done', { svg: 'done' }));
    does.push(wakes('practice', 'Copy practice prompt', { svg: 'beaker' }), wakes('plan', 'Copy planning prompt', { svg: 'plan' }));
    if (!has(/^Copy link$/)) does.push(wakes('link', 'Copy link', { icon: 'link' }));
    if (item.path) does.push({ label: 'Copy path', icon: 'copy', run: () => actions.copy(id, item.path!, 'Path') });
    const place = kind === 'roadmap' ? [] : [wakes('place', 'This is in the wrong place', { icon: 'type-hierarchy', more: true })];
    const remove = work && !noDelete && !has(/^Delete…$/) ? [wakes('delete', 'Delete from disk', { svg: 'trash' })] : [];
    return [first, extra.filter((x) => !x.danger), does, place, [...remove, ...extra.filter((x) => x.danger)]].filter((g) => g.length);
  }

  // Groups are parted by a line.
  const fullRows = $derived.by((): Entry[][] => {
    if (loose && !early) {
      const own: Entry[] = loose.open ? [{ ...loose.open, icon: 'go-to-file' }] : [];
      own.push({ label: 'Show on Map', icon: 'map', off: loose.why, run: () => {} });
      if (loose.newTab) own.push({ label: 'Open in new tab', icon: 'link-external', run: () => void window.open(loose.newTab!, '_blank', 'noopener') });
      const copy: Entry[] = loose.path ? [{ label: 'Copy path', icon: 'copy', run: () => actions.copy(id, loose.path!, 'Path') }] : [];
      return [own, [...copy, ...extra]].filter((g) => g.length);
    }
    if (!node) return [];
    const tree = placeable || kind === 'domain';
    const shared = sharedBy(graph, id);
    const first: Entry[] = [{ key: 'details', label: 'Show details', icon: 'info', run: () => actions.details(id) }];
    const standing = kind === 'exercise' ? offerForNode(graph.node(id)) : null;
    const ways = offMap ? waysOf(node) : null;
    if (kind === 'exercise' && !standing?.main && (!ways || ways.open)) first.push({ label: ways?.open ?? 'Open exercise', hint: offMap ? undefined : 'Leaves the map', icon: 'go-to-file', run: () => actions.openExercise(id) });
    if (standing) first.push({ key: 'here', label: 'Do it here', hint: standing.line || undefined, icon: 'desktop-download', run: standing.run });

    if (offMap) first.push({ key: 'map', label: 'Show on Map', icon: 'map', run: () => offMap(id) });
    if (ways?.newTab) first.push({ label: 'Open in new tab', icon: 'link-external', run: () => void window.open(ways.newTab!, '_blank', 'noopener') });

    // The card's buttons, from the same shared list.
    const does: Entry[] = focusEntries(focusScope(graph, node), node).map((f) => ({
      key: f.act === 'start' ? 'start' : 'queue', label: f.label, svg: f.act === 'start' ? 'focus' : f.act, run: () => actions.focus(id, f.act) }));
    if (view.pick) does.push({ key: 'pick', label: view.pick.label, icon: view.pick.out ? 'close' : 'check', off: view.pick.off, run: () => actions.pick(id) });
    if (!passed(node)) for (const m of marksFor(markTarget(graph, node))) {
      const on = own?.state === m.mark;
      does.push({ key: `mark:${m.mark}`, label: on ? `Clear "${m.label}"` : `Mark: ${m.label}`, svg: on ? 'clear' : m.mark, run: () => actions.mark(id, on ? null : m.mark) });
    }
    const { practice, plan } = promptsFor(graph, node);
    if (practice) does.push({ key: 'practice', label: 'Copy practice prompt', svg: 'beaker', run: () => actions.copy(id, practice, 'Practice prompt') });
    if (plan) does.push({ key: 'plan', label: 'Copy planning prompt', svg: 'plan', run: () => actions.copy(id, plan, 'Planning prompt') });
    does.push({ key: 'link', label: 'Copy link', icon: 'link', run: () => actions.link(id) });
    if (ways?.path) does.push({ label: 'Copy path', icon: 'copy', run: () => actions.copy(id, ways.path!, 'Path') });
    const remove: Entry[] = kind === 'exercise' && !noDelete ? [{ key: 'delete', label: 'Delete from disk', svg: 'trash', off: deleteBlocked(node), run: () => actions.deleteExercise(id) }] : [];

    const light: Entry[] = [];
    if (kind === 'roadmap') light.push(lightEntry('Light up its route', { kind: 'route', roadmap: id }));
    else if (placeable && !unplaced) light.push(lightEntry('Light up what it belongs to', { kind: 'lineage', id }));
    if (shared) {
      const itself = kind === 'principle' || kind === 'skill';
      light.push(lightEntry(itself ? `Light up what uses this ${kind}` : 'Light up what shares its skill',
        { kind: 'matches', ids: shared.ids, current: null }, 'references', itself ? undefined : shared.title));
    }
    if (roadmaps.length) light.push({ label: 'Show its roadmaps', hint: String(roadmaps.length), icon: 'milestone', more: true, run: () => void go('roadmaps') });

    const branch: Entry[] = [];
    const holds = graph.children(id).length > 0;
    if (tree || kind === 'unplaced') {
      const what = holds ? 'branch' : 'item';
      branch.push(view.only === id
        ? { label: 'Show the whole map again', icon: 'list-tree', run: () => actions.only(null) }
        : { label: `Show only this ${what}`, icon: 'filter', run: () => actions.only(id) });
      branch.push({ label: `Hide this ${what}`, icon: 'eye-closed', run: () => actions.hide(id) });
      if (holds && view.canOpen) branch.push({ label: 'Open everything below', icon: 'expand-all', run: () => actions.openAll(id) });
      if (holds && view.canFold) branch.push({ label: 'Fold everything below', icon: 'collapse-all', run: () => actions.foldAll(id) });
    }

    const place: Entry[] = [];
    if (view.pinned) place.push({ label: 'Unpin', hint: 'Goes back to its own spot', icon: 'pinned', run: () => actions.unpin(id) });
    if (view.pinned && view.pins > 1) place.push({ label: `Unpin all ${view.pins} items`, icon: 'clear-all', run: actions.unpinAll });
    if (placeable) place.push(unplaced
      ? { key: 'place', label: 'Choose where it belongs', icon: 'type-hierarchy', more: true, run: () => void go('parent') }
      : { key: 'place', label: 'This is in the wrong place', hint: guess ? 'Guess' : undefined, icon: 'type-hierarchy', more: true, run: () => void go(guess ? 'place' : 'parent') });
    const more = extra.filter((x) => !x.loose);
    return (offMap ? [first, more.filter((x) => !x.danger), does, place, [...remove, ...more.filter((x) => x.danger)]]
      : [first, [...does, ...remove], light, branch, place]).filter((g) => g.length);
  });

  const groups = $derived(early && loose ? earlyRows(loose, fullRows.flat()) : fullRows);

  const choices = $derived(page === 'parent' ? parentChoices(graph, id) : []);
  const found = $derived.by(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return choices.filter((c) => { const text = `${c.title} ${c.where}`.toLowerCase(); return words.every((w) => text.includes(w)); });
  });

  const heading = $derived(page === 'roadmaps' ? 'Roadmaps with this item' : page === 'parent' ? 'Where does it belong?' : 'Wrong place');
  const stops = () => [...menu.querySelectorAll<HTMLElement>('[data-stop]')];

  // Kept inside the window: beside the pointer, on the side that has room.
  function put() {
    const { offsetWidth: w, offsetHeight: h } = menu;
    const fit = (at: number, size: number, room: number) => Math.max(8, Math.min(at + size > room - 8 && at - size >= 8 ? at - size : at, room - size - 8));
    menu.style.left = `${fit(x, w, innerWidth)}px`;
    menu.style.top = `${fit(y, h, innerHeight)}px`;
  }
  async function go(to: Page) {
    const from = page;
    page = to; query = '';
    await tick();
    put();
    const all = stops();
    // Coming back lands on the entry that led there.
    (to === 'main' ? all.find((el) => el.dataset.page === (from === 'roadmaps' ? 'roadmaps' : 'place')) : all.find((el) => !el.dataset.back))?.focus();
  }
  const up = () => (page === start ? close(true) : go(page === 'parent' && guess ? 'place' : 'main'));

  function close(refocus: boolean) {
    if (refocus) back?.focus({ preventScroll: true });
    onclose();
  }
  // Focus goes back first, so a card opened by the action can return it there too.
  // Closing comes last: after it, `id` may already be gone.
  function act(run: () => void) { back?.focus(); run(); onclose(); }
  const choose = (e: Entry) => (e.off ? undefined : e.more ? e.run() : act(e.run));

  function onkeydown(e: KeyboardEvent) {
    const all = stops();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const typing = document.activeElement instanceof HTMLInputElement;
    let next = -1;
    if (e.key === 'ArrowDown') next = (at + 1) % all.length;
    else if (e.key === 'ArrowUp') next = (at - 1 + all.length) % all.length;
    else if (e.key === 'Home' && !typing) next = 0;
    else if (e.key === 'End' && !typing) next = all.length - 1;
    else if (e.key === 'ArrowRight' && !typing) { if (all[at]?.dataset.page) all[at].click(); }
    else if (e.key === 'ArrowLeft' && !typing) { if (page !== 'main') void up(); }
    else if (e.key === 'Escape') { if (page === 'main') close(true); else void up(); }
    else if (e.key === 'Tab') close(true);
    else if (e.key === 'Enter' && typing) { if (query.trim() && found.length) act(() => actions.moveTo(id, found[0].id)); }
    else { if (e.key !== 'F5') e.stopPropagation(); return; }   // the Map's own keys stay out of it
    e.preventDefault();
    e.stopPropagation();
    if (next >= 0) all[next]?.focus();
  }

  const outside = (e: Event) => { if (!menu.contains(e.target as Node)) close(false); };
  onMount(() => {
    back = opener ?? (document.activeElement as HTMLElement | null);
    menu.showPopover();   // the top layer: no panel clips it or covers it
    put();
    const all = stops().filter((el) => !el.dataset.back);
    ((early && all.find((el) => !el.ariaDisabled)) || all[0])?.focus();
  });
</script>

<svelte:window onpointerdowncapture={outside} onwheelcapture={outside} onresize={() => close(false)} />

{#snippet row(e: Entry)}
  <button type="button" role="menuitem" tabindex="-1" title={e.off ?? (e.label.length > 30 ? e.label : undefined)} aria-disabled={e.off ? 'true' : undefined} data-stop data-page={e.more ? (e.icon === 'milestone' ? 'roadmaps' : 'place') : undefined}
    aria-haspopup={e.more ? 'menu' : undefined} onclick={() => choose(e)} onpointermove={(ev) => ev.currentTarget.focus()}>
    {#if e.svg}<ActionIcon name={e.svg} />{:else}<i class="codicon codicon-{e.icon}" aria-hidden="true"></i>{/if}<span class="label">{e.label}</span>
    {#if e.off ?? e.hint}<span class="hint">{e.off ?? e.hint}</span>{/if}
    {#if e.more}<i class="codicon codicon-chevron-right" aria-hidden="true"></i>{/if}
  </button>
{/snippet}

<!-- svelte-ignore a11y_interactive_supports_focus -->
<div class="menu" popover="manual" role={page === 'parent' ? 'dialog' : 'menu'} aria-label="{page === 'main' ? 'Actions' : heading}: {title}" bind:this={menu} {onkeydown} oncontextmenu={(e) => e.preventDefault()}>
  <div class="title" {title}>{title}</div>
  {#if page === 'main'}
    {#each groups as group, i (i)}
      {#if i}<hr />{/if}
      {#each group as e (e.key ?? e.label)}{@render row(e)}{/each}
    {/each}
  {:else}
    <button type="button" class="back" role={page === 'parent' ? undefined : 'menuitem'} tabindex="-1" data-stop data-back="1" onclick={() => void up()}>
      <i class="codicon codicon-arrow-left" aria-hidden="true"></i><span class="label">{heading}</span>
    </button>
    <hr />
    {#if page === 'roadmaps'}
      <div class="list" role="group">
        {#each roadmaps as r (r.id)}
          {@render row({ ...lightEntry(r.title, { kind: 'route', roadmap: r.id }), icon: 'milestone', hint: lit({ kind: 'route', roadmap: r.id }) ? r.title : r.step ? `Step ${r.step} of ${r.of}` : undefined })}
        {/each}
      </div>
      <p class="dim">Pick one to light up its route.</p>
    {:else if page === 'place' && guess}
      <p>It is under <b>{parentTitle}</b> by a guess{guess.reason ? ':' : '.'}</p>
      {#if guess.reason}<p class="why">{guess.reason}</p>{/if}
      {@render row({ label: 'Choose another place', icon: 'search', more: true, run: () => void go('parent') })}
      {@render row({ label: 'Remove this guess', icon: 'trash', run: () => actions.removeGuess({ from: guess.from, to: guess.to, kind: guess.kind }) })}
      <p class="dim">Without the guess it moves to its next known place, or to "Not placed yet".</p>
    {:else}
      <input type="text" data-stop bind:value={query} placeholder="Type a name" aria-label="Find a place for {node?.title}" autocomplete="off" spellcheck="false" />
      <div class="list" role="group" aria-label="Places">
        {#each found.slice(0, SHOWN) as c (c.id)}
          <button type="button" class="place" tabindex="-1" data-stop title="{c.where ? `${c.where} › ` : ''}{c.title}" onclick={() => act(() => actions.moveTo(id, c.id))}>
            <span class="label">{c.title}</span><span class="hint">{c.linked ? 'already linked' : c.kind}</span>
            {#if c.where}<span class="where"><bdi>{c.where}</bdi></span>{/if}
          </button>
        {/each}
      </div>
      <p class="dim" role="status">{!found.length ? 'No place with these words.' : found.length > SHOWN ? `${SHOWN} of ${found.length} places. Type to narrow it down.` : 'It moves there with everything below it.'}</p>
    {/if}
  {/if}
</div>

<style>
  .menu { position: fixed; inset: auto; box-sizing: border-box; width: 300px; max-height: calc(100vh - 16px); margin: 0; padding: 4px; overflow: auto; background: var(--ctl, #2a2c2e); color: var(--fg, #d0d0d0); border: 1px solid var(--edge, #757a80); border-radius: 6px; box-shadow: 0 6px 20px rgb(0 0 0 / 0.5); font-size: 13px; line-height: 18px; }
  .title { padding: 4px 8px 6px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  hr { margin: 4px 0; border: 0; border-top: 1px solid var(--line, #383838); }
  button { display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: 100%; padding: 4px 8px; font: inherit; text-align: left; color: inherit; background: none; border: 0; border-radius: 4px; cursor: pointer; }
  button:focus { outline: 2px solid var(--accent, #58a6ff); outline-offset: -2px; background: color-mix(in srgb, var(--accent, #58a6ff) 18%, transparent); }
  button[aria-disabled='true'] { color: var(--dim, #a0a0a0); cursor: default; }
  .place:hover { background: color-mix(in srgb, var(--fg, #d0d0d0) 10%, transparent); }
  .codicon { flex: none; font-size: 14px; color: var(--dim, #a0a0a0); }
  .label { flex: 1 0 auto; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .list .label { flex: 1 1 0; min-width: 0; }
  .hint { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--dim, #a0a0a0); }
  .list { max-height: 260px; overflow: auto; }
  .list .hint { flex: none; max-width: 45%; }
  .place { flex-wrap: wrap; gap: 0 8px; }
  /* rtl: a long path is cut at its start, so the nearest step stays readable */
  .where { direction: rtl; text-align: left; flex: 1 0 100%; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 16px; color: var(--dim, #a0a0a0); }
  p { margin: 4px 8px; font-size: 12px; overflow-wrap: anywhere; }
  .why { max-height: 90px; overflow: auto; padding-left: 8px; border-left: 2px solid var(--edge, #757a80); }
  .dim { color: var(--dim, #a0a0a0); }
  input { display: block; box-sizing: border-box; width: calc(100% - 8px); margin: 4px; padding: 4px 8px; font: inherit; color: inherit; background: var(--bg, #1e1e1e); border: 1px solid var(--edge, #757a80); border-radius: 4px; }
  input:focus { outline: 2px solid var(--accent, #58a6ff); outline-offset: -1px; }
</style>
