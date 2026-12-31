<script module lang="ts">
  export type CardNote = { text: string; bad?: boolean; undo?: () => void; back?: { label: string; run: () => void } };
  export const GUESS_TIP = 'Guess: an agent proposed this link and you have not confirmed it. Click the item to see why.';
</script>

<script lang="ts">
  import { offerForNode } from '../../../lib/stand-in.svelte';
  // The Map's preview card: read an item without leaving the Map. It floats
  // beside its node inside the nearest positioned parent, which should be the
  // canvas box. Clicking any item in it only selects that item. The bar at
  // the bottom acts on the item and never scrolls away. Esc closes it and gives focus back.
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import type { GraphEdge, GraphKind, GraphNode, LearningGraph } from '../../../lib/learning-graph';
  import { practiceLine, type Practice } from '../../../lib/map-practice';
  import { deleteBlocked, doneWord, markTarget, marksFor, passed, promptsFor, type Mark, type MarkEntry } from '../../../lib/map-actions';
  import { logged, loggedText, loggedTip } from '../../../lib/logged-time.svelte';
  import PromptButtons from '../roadmaps/PromptButtons.svelte';
  import ActionIcon from './ActionIcon.svelte';
  import InlineCode from './InlineCode.svelte';
  import { availableIn, restText } from '../../../lib/hide-done';

  type Anchor = { x: number; y: number; r: number };  // the node on screen, in px from the parent's top left

  let { graph, id, anchor, left = null, practised = null, own = null, said = null, onmark, ondelete, onkeep, onmove, onunguess, onmore, main, onselect, onopen, onclose, returnTo, keepOff = null }: {
    keepOff?: { w: number; h: number } | null;   // a panel in the bottom right corner of the stage
    graph: LearningGraph; id: string; anchor: Anchor | null;
    left?: string | null;                      // with `Hide done`: what the Map writes beside this item
    practised?: Map<string, Practice> | null;  // set while the Map shows practice colours
    own?: MarkEntry | null;                    // the mark stored on this item itself
    said?: CardNote | null;                    // what the last action did, or why it failed
    onmark: (id: string, mark: Mark | null) => void;  // null clears it
    ondelete?: (id: string) => void;            // asks before anything goes; left out where nothing can ask
    onkeep: (id: string, parent: string) => void;       // the guessed place is right
    onmove: (id: string, from: HTMLElement) => void;    // opens the list of places beside `from`
    onunguess: (edge: GraphEdge) => void;
    onmore: (id: string, from: HTMLElement) => void;    // opens the item's menu beside `from`
    main?: Snippet<[GraphNode]>;               // more main actions, for any kind, after Open exercise
    onselect: (id: string) => void; onopen: (id: string) => void; onclose: () => void;
    returnTo?: () => HTMLElement | SVGElement | null;  // who gets focus on close; default: whoever had it before
  } = $props();

  const KIND: Record<GraphKind, string> = { domain: 'Domain', area: 'Area', skill: 'Skill', topic: 'Topic', exercise: 'Exercise', unplaced: 'Not placed yet', roadmap: 'Roadmap', milestone: 'Milestone', principle: 'Principle' };
  const STATE = {
    new: { icon: 'circle-large-outline', label: 'Not started' },
    attempted: { icon: 'circle-large-outline mark-doing', label: 'In progress' },
    done: { icon: 'pass-filled', label: 'Done' },
  };
  const MARK_ICON: Record<Mark, string> = { learning: 'circle-large-outline mark-doing', done: 'pass', skip: 'circle-slash' };
  const FIRST = 6;  // rows of "Inside" shown before "Show all"
  const WIDTH = 360, GAP = 14, MARGIN = 8, CORNER = 12;

  type Item = { node: GraphNode; guess: boolean };
  const node = $derived(graph.node(id));
  const links = $derived(graph.links(id));
  const place = $derived(graph.pathUp(id));
  const above = $derived(place.steps.slice(1).reverse());
  const toItems = (edges: readonly GraphEdge[], end: 'from' | 'to'): Item[] => {
    const items = new Map<string, Item>();
    for (const e of edges) {
      const other = graph.node(e[end]);
      if (other && !items.has(other.id)) items.set(other.id, { node: other, guess: e.by === 'suggested' });
    }
    return [...items.values()];
  };
  const out = $derived(links.filter((e) => e.from === id));
  const into = $derived(links.filter((e) => e.to === id));
  const isSkill = (e: GraphEdge) => ['domain', 'area', 'skill'].includes(graph.node(e.to)?.kind ?? '');
  const time = $derived(node?.kind === 'exercise' ? logged.of(node.id) : null);
  $effect(() => logged.follow());
  const isLeaf = $derived(node?.kind === 'exercise' || node?.kind === 'topic');
  const skills = $derived(isLeaf ? toItems(out.filter((e) => e.kind === 'trains' || (e.kind === 'in' && isSkill(e))), 'to') : []);
  const alsoIn = $derived(toItems(out.filter((e) => e.kind === 'in' && !e.main && !isSkill(e) && !['roadmap', 'milestone'].includes(graph.node(e.to)?.kind ?? '')), 'to'));
  const needs = $derived(toItems(out.filter((e) => e.kind === 'needs'), 'to'));
  const principles = $derived(toItems(out.filter((e) => e.kind === 'shows'), 'to'));
  const routes = $derived(node?.kind === 'roadmap' ? [] : graph.routesOf(id));
  const inside = $derived.by((): Item[] => {
    const steps = graph.route(id)?.steps;
    if (steps) return steps.flatMap((s) => { const n = graph.node(s.id); return n ? [{ node: n, guess: false }] : []; });
    if (node?.kind === 'principle') return toItems(into, 'from');
    return graph.children(id).flatMap((kid) => {
      const n = graph.node(kid);
      return n ? [{ node: n, guess: graph.links(kid).some((e) => e.from === kid && e.main && e.by === 'suggested') }] : [];
    });
  });
  // With `Hide done` the list counts what is left, as the card's `n left` does. The rest waits behind one line.
  const listed = $derived(left ? inside.filter((i) => availableIn(graph, i.node.id)) : inside);
  const rest = $derived(left ? inside.filter((i) => !availableIn(graph, i.node.id)) : []);
  const insideName = $derived(node?.kind === 'principle' ? 'Shown by' : node?.kind === 'roadmap' || node?.kind === 'milestone' ? 'Steps' : 'Inside');
  const guesses = $derived(out.filter((e) => e.by === 'suggested').sort((a, b) => Number(!!b.main) - Number(!!a.main)));
  const practice = $derived.by(() => {
    if (!node || node.kind === 'exercise') return null;
    const route = graph.route(id);
    const seen = new Set<string>(route?.exercises ?? []);
    const walk = (at: string) => { for (const kid of graph.children(at)) { if (seen.has(kid)) continue; seen.add(kid); walk(kid); } };
    if (node.kind === 'principle') for (const i of inside) seen.add(i.node.id);
    else if (!route) walk(id);
    const all = [...seen].map((x) => graph.node(x)).filter((n) => n?.kind === 'exercise');
    return { all: all.length, done: all.filter((n) => n?.state === 'done').length };
  });
  const tried = $derived.by(() => {
    if (!practised || !node) return '';
    const p = practised.get(id);
    if (p) return `Practice in the last 12 weeks: ${practiceLine(p)}.`;
    return ['domain', 'area', 'skill', 'topic', 'roadmap'].includes(node.kind) ? 'No practice in the last 12 weeks.' : '';
  });
  const summary = $derived(node?.text?.trim() || node?.principleText?.trim() || '');

  const prompts = $derived(node ? promptsFor(graph, node) : null);
  const blocked = $derived(node?.kind === 'exercise' ? deleteBlocked(node) : null);
  const marks = $derived(node && !passed(node) ? marksFor(markTarget(graph, node)) : []);
  const markTip = (mark: Mark, label: string) => (own?.state === mark ? `Press again to clear "${label}"`
    : `Mark this ${KIND[node!.kind].toLowerCase()}: ${label}.${isLeaf ? '' : ' What is inside it is not marked.'}`);

  let card: HTMLElement | undefined = $state();
  let height = $state(0);
  let room = $state({ w: 0, h: 0 });
  let pos = $state<{ left: number; top: number } | null>(null);
  let expanded = $state(false), restOpen = $state(false);

  const clamp = (v: number, max: number) => Math.max(MARGIN, Math.min(v, max));
  const inRoom = (p: { left: number; top: number }) => ({ left: clamp(p.left, room.w - WIDTH - MARGIN), top: clamp(p.top, room.h - height - MARGIN) });
  const covers = (p: { left: number; top: number }, a: Anchor) =>
    a.x + a.r > p.left && a.x - a.r < p.left + WIDTH && a.y + a.r > p.top && a.y - a.r < p.top + height;
  function beside(a: Anchor) {
    const right = a.x + a.r + GAP, left = a.x - a.r - GAP - WIDTH, top = a.y - 48;
    const spots = [{ left: right, top }, { left, top }, { left: a.x - WIDTH / 2, top: a.y + a.r + GAP }, { left: a.x - WIDTH / 2, top: a.y - a.r - GAP - height }].map(inRoom);
    return spots.find((p) => !covers(p, a)) ?? spots[0];
  }

  /** Left of the corner panel, above it, or left of the item. With room for neither the card stays, on top of it. */
  function offPanel(p: { left: number; top: number }, a: Anchor | null) {
    if (!keepOff) return p;
    const left = room.w - CORNER - keepOff.w - WIDTH, top = room.h - CORNER - keepOff.h - height;
    if (p.left <= left || p.top <= top) return p;
    return [{ ...p, left: left - 8 }, { ...p, top: top - 8 }, ...(a ? [{ ...p, left: Math.min(left - 8, a.x - a.r - GAP - WIDTH) }] : [])].find((q) => q.left >= MARGIN && q.top >= MARGIN && !(a && covers(q, a))) ?? p;
  }
  // Another item keeps the card where it is, unless that would hide the item.
  // The same item moving (pan, zoom) takes the card along.
  let last: { id: string; anchor: Anchor | null } | null = null;
  $effect(() => {
    if (!room.w || !height) return;
    void keepOff;
    const now = { id, anchor: anchor && { x: anchor.x, y: anchor.y, r: anchor.r } };
    untrack(() => {
      const a = now.anchor;
      let next = pos;
      if (!a) next ??= { left: room.w, top: MARGIN };
      else if (!next || !last?.anchor) next = beside(a);
      else if (last.id === now.id) next = { left: next.left + a.x - last.anchor.x, top: next.top + a.y - last.anchor.y };
      next = inRoom(next);
      if (a && covers(next, a)) next = beside(a);
      pos = offPanel(next, a);
      last = now;
    });
  });

  let shownId: string | null = null;
  $effect(() => {
    const now = id;
    if (shownId && shownId !== now) {
      expanded = restOpen = false;
      card?.querySelector('.body')?.scrollTo(0, 0);
      // The step that was clicked is gone from the new path; keep the keyboard in the card.
      if (!document.activeElement || document.activeElement === document.body) card?.focus({ preventScroll: true });
    }
    shownId = now;
  });

  // Answering one guess moves the next one up under the pointer, so the second press of a double click must do nothing.
  let answeredAt = -Infinity;
  function answer(run: () => void) {
    const now = performance.now();
    if (now - answeredAt < 400) return;
    answeredAt = now;
    run();
  }

  // A pressed button can go away with the guess or the note it belonged to; keep the keyboard in the card.
  let settled = false;
  $effect(() => {
    void guesses.length; void said;
    if (settled && (!document.activeElement || document.activeElement === document.body)) card?.focus({ preventScroll: true });
    settled = true;
  });

  let opener: Element | null = null;
  onMount(() => {
    opener = document.activeElement;
    card?.focus({ preventScroll: true });
    const parent = card?.offsetParent ?? document.documentElement;
    const measure = () => { room = { w: parent.clientWidth, h: parent.clientHeight }; };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(parent);
    return () => watch.disconnect();
  });

  async function close() {
    const back = returnTo?.() ?? opener;
    onclose();
    await tick();
    if (back?.isConnected) (back as HTMLElement).focus?.({ preventScroll: true });
  }
  function onkeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    // One Esc closes one thing: nothing behind the card may react to it too.
    e.preventDefault();
    e.stopPropagation();
    if (card?.querySelector('.infotip[aria-expanded="true"]')) return card.focus({ preventScroll: true });  // losing the focus closes the tip
    close();
  }
</script>

{#snippet item(i: Item)}
  <button type="button" class="item" class:guess={i.guess} title="{KIND[i.node.kind]}: {i.node.title}{i.guess ? `\n${GUESS_TIP}` : ''}" onclick={() => onselect(i.node.id)}>
    {#if i.node.state}<i class="codicon codicon-{STATE[i.node.state].icon} s-{i.node.state}" role="img" aria-label={STATE[i.node.state].label}></i>{/if}
    <span class="txt">{i.node.title}</span>{#if i.guess}<em title={GUESS_TIP}>guess</em>{/if}
  </button>
{/snippet}
{#snippet group(name: string, items: Item[])}
  {#if items.length}
    <section aria-label={name}><h4>{name}</h4><div class="items">{#each items as i (i.node.id)}{@render item(i)}{/each}</div></section>
  {/if}
{/snippet}

{#if node}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div bind:this={card} bind:offsetHeight={height} class="map-card" role="dialog" aria-label="{KIND[node.kind]}: {node.title}" tabindex="-1" {onkeydown}
    style="width:{WIDTH}px;max-height:{Math.min(480, room.h - 2 * MARGIN)}px;left:{pos?.left ?? 0}px;top:{pos?.top ?? 0}px" style:opacity={pos ? 1 : 0}>
    <header>
      <div class="line">
        <span class="kind">{KIND[node.kind]}</span>
        {#if node.state}
          <span class="state s-{node.state}"><i class="codicon codicon-{STATE[node.state].icon}" aria-hidden="true"></i>{node.state === 'done' ? doneWord(node) : STATE[node.state].label}</span>
        {:else if left}<!-- said below -->
        {:else if practice?.all}
          <span class="state">{practice.done} of {practice.all} {practice.all === 1 ? 'exercise' : 'exercises'} done</span>
        {:else if practice}
          <span class="state">No exercises yet</span>
        {/if}
        {#if left}<span class="state">{left}</span>{/if}
        {#if node.archived}<span class="state">Archived</span>{/if}
        {#if time}<span class="state" title={loggedTip(time)}>{loggedText(time.ms)}</span>{/if}
        <button type="button" class="more all" aria-haspopup="menu" title="Everything you can do with this item, the same list as a right-click on the Map" onclick={(e) => onmore(id, e.currentTarget)}>More actions</button>
        <button type="button" class="x" aria-label="Close" title="Close (Esc)" onclick={close}><i class="codicon codicon-close" aria-hidden="true"></i></button>
      </div>
      <h3>{node.title}</h3>
      {#if above.length}
        <nav aria-label="Where it sits on the map">
          <ol>
            {#each above as s (s.id)}
              <li><button type="button" class="step" class:guess={s.by === 'suggested'} title="{KIND[s.kind]}: {s.title}{s.by === 'suggested' ? `\n${GUESS_TIP}` : ''}" onclick={() => onselect(s.id)}>{s.title}</button></li>
            {/each}
          </ol>
        </nav>
      {/if}
      {#if place.stop && node.kind !== 'roadmap' && node.kind !== 'principle' && node.kind !== 'milestone' && node.kind !== 'unplaced'}<p class="dim">{place.stop}</p>{/if}
    </header>

    <div class="body">
      {#each guesses as g, n (g.id)}
        {@const parent = graph.node(g.to)?.title ?? g.to}
        <section class="why" aria-label={g.main ? 'Why is it here?' : 'Guessed link'}>
          <h4>{g.main ? 'Why is it here?' : 'Guessed link'} <span class="tag" title={GUESS_TIP}>Guess</span></h4>
          <p>An agent {g.main ? 'put this under' : 'also linked this to'} <b>{parent}</b>{#if g.reason}{' because: '}<InlineCode text={g.reason} />{:else}. It gave no reason.{/if}</p>
          {#if n === 0}<p class="dim">This is only about its place on the Map, not about your progress.</p>{/if}
          <div class="acts">
            {#if g.main}
              <button type="button" class="small" title="Keep it under {parent}. The link becomes your own and is no longer dashed." onclick={() => answer(() => onkeep(id, g.to))}>Right place</button>
              <button type="button" class="small" aria-haspopup="dialog" title="Choose another place for it on the Map" onclick={(e) => { const from = e.currentTarget; answer(() => onmove(id, from)); }}>Move it</button>
            {/if}
            <button type="button" class="small" title={g.main ? 'Drop this guess. The item goes to its next known place, or to "Not placed yet".' : 'Drop this link. The item stays where it is.'} onclick={() => answer(() => onunguess(g))}>Remove guess</button>
          </div>
        </section>
      {/each}
      {#if tried}<p class="dim">{tried}</p>{/if}
      {#if summary}<p class="summary"><InlineCode text={summary} /></p>{:else}<p class="dim">No summary yet.</p>{/if}
      {#if node.suggested}<p class="why">An agent proposed this {KIND[node.kind].toLowerCase()}. You have not added it yourself.</p>{/if}
      {@render group('Skills', skills)}
      {@render group('Also under', alsoIn)}
      {@render group('Learn first', needs)}
      {@render group('Principles', principles)}
      {#if routes.length}
        <section aria-label="Roadmaps">
          <h4>Roadmaps</h4>
          <div class="items">
            {#each routes as r (r.roadmap + r.topic)}
              {@const title = graph.node(r.roadmap)?.title ?? r.roadmap}
              <button type="button" class="item" title="Roadmap: {title}" onclick={() => onselect(graph.resolve(r.roadmap) ?? r.roadmap)}>
                <span class="txt">{title}</span><em>step {r.step} of {r.of}</em>
              </button>
            {/each}
          </div>
        </section>
      {/if}
      {#if inside.length}
        <section aria-label={insideName}>
          <h4>{insideName} <span class="n">{listed.length}</span></h4>
          <div class="items rows">{#each expanded ? listed : listed.slice(0, FIRST) as i (i.node.id)}{@render item(i)}{/each}</div>
          {#if listed.length > FIRST}
            <button type="button" class="more" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>{expanded ? 'Show fewer' : `Show all ${listed.length}`}</button>
          {/if}
          {#if rest.length}
            {@const words = restText(graph, rest.map((i) => i.node))}
            <p class="dim rest">{words}. <button type="button" class="more" aria-expanded={restOpen} aria-label="{restOpen ? 'Hide' : 'Show'} {words}" onclick={() => (restOpen = !restOpen)}>{restOpen ? 'Hide' : 'Show'}</button></p>
            {#if restOpen}<div class="items rows">{#each rest as i (i.node.id)}{@render item(i)}{/each}</div>{/if}
          {/if}
        </section>
      {/if}
    </div>

    <footer>
      <!-- Main actions have their own row, so more of them never push the state buttons off the card. -->
      {#if node.kind === 'exercise' || main}
        {@const standing = node.kind === 'exercise' ? offerForNode(node) : null}
        <div class="acts">
          {#if standing}<button type="button" class="open" title={standing.line || undefined} onclick={standing.run}><i class="codicon codicon-desktop-download" aria-hidden="true"></i>Do it here</button>{/if}
          {#if node.kind === 'exercise' && !standing?.main}<button type="button" class="open" onclick={() => onopen(id)}><i class="codicon codicon-go-to-file" aria-hidden="true"></i>Open exercise</button>{/if}
          {@render main?.(node)}
        </div>
      {/if}
      {#if marks.length || node.kind === 'exercise' || passed(node)}
        <div class="acts">
          {#if marks.length}
            <div class="marks" role="group" aria-label="Mark it by hand">
              {#each marks as m (m.mark)}
                <button type="button" aria-pressed={own?.state === m.mark} title={markTip(m.mark, m.label)} onclick={() => onmark(id, own?.state === m.mark ? null : m.mark)}>
                  <i class="codicon codicon-{MARK_ICON[m.mark]}" aria-hidden="true"></i>{m.label}</button>
              {/each}
            </div>
          {:else if passed(node)}
            <span class="state s-done"><i class="codicon codicon-pass-filled" aria-hidden="true"></i>{doneWord(node)}</span>
          {/if}
          {#if node.kind === 'exercise' && ondelete}
            {#if blocked}<span class="dim" id="map-card-blocked">{blocked}</span>{/if}
            <button type="button" class="del" disabled={!!blocked} title={blocked ?? 'Shows what goes before anything is deleted'} aria-describedby={blocked ? 'map-card-blocked' : undefined} onclick={() => ondelete?.(id)}><ActionIcon name="trash" />Delete from disk</button>
          {/if}
        </div>
      {/if}
      {#if prompts?.plan}<PromptButtons compact texts={prompts} emphasis={prompts.empty} />{/if}
      <div class="said" class:bad={said?.bad} role="status">{#if said}{said.text}{#if said.undo}<button type="button" class="more" onclick={said.undo}>Undo</button>{/if}{#if said.back}<button type="button" class="more back" title={said.back.label} onclick={said.back.run}>{said.back.label}</button>{/if}{/if}</div>
    </footer>
  </div>
{/if}

<style>
  .map-card { position: absolute; z-index: 20; display: flex; flex-direction: column; box-sizing: border-box; font-size: 13px; line-height: 1.45; color: var(--fg, #d0d0d0); background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 8px; box-shadow: 0 8px 28px rgb(0 0 0 / 0.45); }
  .map-card:focus { outline: none; }
  .map-card:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  header { padding: 10px 12px; border-bottom: 1px solid var(--line, #383838); }
  .line { display: flex; align-items: center; gap: 10px; font-size: 12px; }
  .kind { color: var(--dim, #a0a0a0); }
  .state { display: inline-flex; align-items: center; gap: 4px; color: var(--dim, #a0a0a0); }
  .codicon { font-size: 13px; }
  .s-done { color: var(--accent, #58a6ff); }
  .s-attempted { color: var(--warm, #e58520); }
  .line .all { margin: 0 0 0 auto; white-space: nowrap; }
  .x { display: inline-flex; padding: 3px; color: var(--dim, #a0a0a0); background: none; border: 0; border-radius: 4px; cursor: pointer; }
  .x:hover { color: var(--fg, #d0d0d0); background: var(--hover, #272a2c); }
  h3 { margin: 4px 0 0; font-size: 15px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; overflow: hidden; }
  ol { display: flex; flex-wrap: wrap; margin: 6px 0 0; padding: 0; list-style: none; font-size: 12px; }
  li { margin: 0; min-width: 0; }
  ol li { display: flex; max-width: 100%; }
  ol li:not(:last-child)::after { content: '›'; margin: 0 5px; color: var(--dim, #a0a0a0); }
  .step { min-width: 0; padding: 0; font: inherit; text-align: left; color: var(--accent, #58a6ff); background: none; border: 0; cursor: pointer; overflow-wrap: anywhere; }
  .step.guess { text-decoration: underline dashed; text-underline-offset: 3px; }
  .step:hover, .more:hover { text-decoration: underline; }
  .body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px 12px; }
  p { margin: 0; overflow-wrap: anywhere; }
  header p { margin-top: 6px; font-size: 12px; }
  .dim, .n, em { color: var(--dim, #a0a0a0); }
  section, .body p + p { margin-top: 12px; }
  h4 { margin: 0 0 4px; font-size: 12px; font-weight: 600; color: var(--dim, #a0a0a0); }
  .n { font-weight: 400; }
  .why { padding: 6px 8px; font-size: 12px; border: 1px dashed var(--edge, #757a80); border-radius: 6px; overflow-wrap: anywhere; }
  .body > .why:first-child { margin-top: 0; }
  .why h4 { color: inherit; }
  .body .why p + p { margin-top: 4px; }
  .body > .why + :not(section) { margin-top: 12px; }
  .why .acts { margin-top: 6px; gap: 6px; }
  .tag { margin-left: 4px; padding: 0 5px; font-size: 11px; font-weight: 400; color: var(--dim, #a0a0a0); border: 1px dashed var(--edge, #757a80); border-radius: 4px; }
  .small { padding: 2px 8px; font: inherit; font-size: 12px; color: inherit; background: none; border: 1px solid var(--edge, #757a80); border-radius: 4px; cursor: pointer; }
  .small:hover { border-color: var(--accent, #58a6ff); }
  .why b { font-weight: 600; }
  .items { display: flex; flex-wrap: wrap; gap: 4px; }
  .items.rows { flex-direction: column; gap: 0; margin: 0 -6px; }
  .item { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; padding: 2px 7px; font: inherit; font-size: 12px; text-align: left; color: var(--fg, #d0d0d0); background: none; border: 1px solid var(--line, #383838); border-color: color-mix(in srgb, var(--edge, #757a80) 55%, transparent); border-radius: 4px; cursor: pointer; }
  .item:hover { border-color: var(--accent, #58a6ff); }
  .item.guess { border-style: dashed; }
  .item .codicon { flex: none; }
  .rows .item { padding: 3px 6px; border-color: transparent; }
  .rows .item:hover { background: var(--hover, #272a2c); }
  .txt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  em { flex: none; font-size: 11px; }
  .rest { margin: 4px 0 0; font-size: 12px; }
  .more { margin-top: 4px; padding: 0; font: inherit; font-size: 12px; color: var(--accent, #58a6ff); background: none; border: 0; cursor: pointer; }
  footer { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; font-size: 12px; border-top: 1px solid var(--line, #383838); }
  footer:not(:has(.acts > *, .prompts, .said:not(:empty))) { display: none; }
  .acts:not(:has(> *)) { display: none; }
  .acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .marks { display: inline-flex; }
  .marks button { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; font: inherit; font-size: 12px; color: inherit; background: none; border: 1px solid var(--edge, #757a80); cursor: pointer; }
  .marks button + button { margin-left: -1px; }
  .marks button:first-child { border-radius: 4px 0 0 4px; }
  .marks button:last-child { border-radius: 0 4px 4px 0; }
  .marks button:only-child { border-radius: 4px; }
  .marks button:hover { background: var(--hover, #272a2c); }
  .marks button[aria-pressed='true'] { position: relative; border-color: var(--accent, #58a6ff); background: color-mix(in srgb, var(--accent, #58a6ff) 28%, transparent); font-weight: 600; }
  .said:empty { display: none; }
  .said { overflow-wrap: anywhere; }
  .said .more { margin: 0 0 0 8px; }
  .said .back { display: inline-block; max-width: calc(100% - 8px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
  .said.bad { color: var(--warm, #e58520); }
  .open { display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px; font: inherit; font-size: 13px; font-weight: 600; color: var(--bg, #1e1e1e); background: var(--accent, #58a6ff); border: 1px solid transparent; border-radius: 4px; cursor: pointer; }
  .del { display: inline-flex; align-items: center; gap: 5px; margin-left: auto; padding: 4px 6px; font: inherit; color: var(--dim, #a0a0a0); background: none; border: 1px solid transparent; border-radius: 4px; cursor: pointer; }
  .del:hover:enabled { color: var(--fg, #d0d0d0); border-color: var(--edge, #757a80); }
  .del:disabled { opacity: 0.6; cursor: default; }
  .open:hover { filter: brightness(1.1); }
  button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
</style>
