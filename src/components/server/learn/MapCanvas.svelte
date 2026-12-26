<!--
  The Map: the learning graph drawn as a tree you can hold on to.

  Nothing here stores or fetches. Rules the drawing keeps:
  - Only drawn items take room. Folding and filtering lay them out again, and the
    branch that was opened or closed keeps its place on the screen. Lighting and
    resizing move nothing.
  - What is lit is written last, level, on a plate, so it can always be read.
-->
<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import type { FoldedGraph, GraphNode, LearningGraph, VisibleEdge, VisibleNode } from '../../../lib/learning-graph';
  import type { MapFilter, MapLight, MapSettings, Pin } from '../../../lib/map-types';
  import { applyPins, buildMapTree, DEFAULT_SETTINGS, MapSimulation, moreId, moreOf, pinAt, type MapNode, type MapTree } from '../../../lib/map-layout';

  import type { Practice } from '../../../lib/map-practice';
  import MapLegend from './MapLegend.svelte';
  import { HUES, countOf, drawFlag, drawMark, FLAG, markOf, markReach, traceShape } from '../../../lib/map-marks';
  import { partText, type SessionMarks } from '../../../lib/map-session';
  import { drawnBetween, drawPickBox, PICK_BOX, pickMarks, ringMarks } from '../../../lib/map-picks';
  import { pickRule } from '../../../lib/pick-rule.svelte';
  import { boxReason, boxText, mapBox, rectOf, toMap, type BoxTake } from '../../../lib/map-box';
  import { addPicks, extendPick, finishedIds, isToggle, leavesUnder, MAC, pickedLine, pickEntry, PICK_KEY, picks, takeOutPicks, togglePick } from '../../../lib/pick.svelte';

  type Props = {
    graph: LearningGraph;
    opened?: Iterable<string>; closed?: Iterable<string>;
    pages?: Record<string, number>; revealed?: Iterable<string>;   // long branches: see `foldTo`
    light?: MapLight; filter?: MapFilter;
    hidden?: ReadonlySet<string> | null;    // `Hide done`: not drawn and out of reach, but they keep their room, so nothing moves
    left?: ReadonlyMap<string, string> | null;       // with `Hide done`: `5 left` for every parent, in place of its usual count
    held?: ReadonlyMap<string, number> | null;       // with `Hide done`: the picks inside a parent, told when it is pointed at
    settings?: Partial<MapSettings>; pins?: Record<string, Pin>;
    practice?: Map<string, Practice> | null;  // set: items with a step are filled by practice, the rest is neutral
    session?: SessionMarks | null;           // the active focus session: pennants, and a count on the branches above
    picking?: boolean;          // exercises can be picked for a focus session
    selected?: string | null; hovered?: string | null;
    onhere?: () => void;        // back to that place, from the pointer at the edge
    here?: string | null;       // the exercise the reader is on: stays marked whatever is selected
    onselect?: (id: string | null) => void;
    ondetails?: (id: string) => void;
    onmenu?: (id: string | null, x: number, y: number) => void;  // window coordinates
    onfold?: (id: string, open: boolean) => void;
    onmore?: (id: string) => void;   // draw more of that branch
    onframe?: () => void;            // a frame was drawn, so places on the screen may have changed
    onpins?: (pins: Record<string, Pin>) => void;
    onhover?: (id: string | null) => void;
  };
  let {
    graph, opened = [], closed = [], pages = {}, revealed = [], light = { kind: 'none' },
    filter = { only: null, hiddenKinds: [], hiddenIds: [], status: 'all' },
    hidden = null, left: leftIn = null, held: picksIn = null, settings = {}, pins = {}, practice = null, session = null, picking = false, selected = null, hovered = null, here = null,
    onselect, ondetails, onmenu, onfold, onmore, onframe, onpins, onhover, onhere,
  }: Props = $props();

  // What is on screen. `a` is how strongly a node is drawn; it fades, its place does not.
  type Drawn = { t: MapNode; g: GraphNode; x: number; y: number; a: number; to: number; from: number; label: string; lx: number; ly: number };
  type Box = { x: number; y: number; w: number; h: number };
  type Tag = { id: string; cx: number; cy: number; hw: number; hh: number; angle: number };
  type Plate = { d: Drawn; box: Box; text: string; font: string; pull: boolean; number: string; others?: Box[] };   // others: free places it may move to
  type Theme = Record<'bg' | 'fg' | 'dim' | 'line' | 'accent' | 'warm', string> & { dark: boolean; font: string };

  const FADED = 0.2;
  const SIZE: Record<string, number> = { root: 5, domain: 11, area: 9, unplaced: 10, skill: 7, topic: 5, exercise: 4.5, more: 4.5, principle: 7 };
  const FONT: Record<string, number> = { domain: 15, area: 13, unplaced: 13, skill: 12, topic: 11.5, exercise: 11.5, more: 11.5, principle: 12 };
  const NAMED_FROM: Record<string, number> = { domain: 0, area: 0, unplaced: 0, skill: 0.36, topic: 0.72, exercise: 0.72, more: 0.3, principle: 0.3 };

  const LIMIT = 40;   // most items drawn in one branch before "show more"

  let box: HTMLDivElement;
  let canvas: HTMLCanvasElement;
  let cursor = $state('grab');
  let dark = $state(true);
  export const isDark = () => dark;
  let cam = { x: 0, y: 0, k: 1 };       // screen = world * k + (x, y)
  let before: typeof cam | null = null; // the view to come back to
  let width = 0, height = 0, left = 0, top = 0;
  let framing: string[] | null = null; // the items last framed, until the reader moves the view another way
  let tree: MapTree | null = null;
  let laidOut = '';
  let drawn = new Map<string, Drawn>();
  let theme = $state.raw() as Theme;   // empty until readTheme has run
  let tags: Tag[] = [];
  // The name the pointer came in on, and where. While the pointer is on it, the name is
  // written there, not at the spot it would get otherwise: it must not dodge a click.
  let grip: { tag: Tag; px: number; py: number; k: number; x: number; y: number } | null = null;
  const gripped = () => (grip && grip.k === cam.k && grip.x === cam.x && grip.y === cam.y ? grip : null);
  let icons: (Box & { id: string })[] = [];
  type Badge = { id: string; open: boolean; box: Box; d: Drawn; text: string };
  let badges: Badge[] = [];
  let held: { id: string; x: number; y: number } | null = null;   // the fold mark under the pointer: it must not dodge
  let localHover: string | null = null;
  let frame = 0;
  let glide: { from: typeof cam; to: typeof cam; at: number } | null = null;
  let move: { at: number; hold: string | null } | null = null;   // nodes easing to their resting place; `hold` stays put on the screen
  let fadeAt = 0;
  let settling: MapSimulation | null = null;
  let press: { id: string | null; pointer: number; x: number; y: number; camX: number; camY: number; dx: number; dy: number; moved: boolean; pins: Record<string, Pin>; sim: MapSimulation | null } | null = null;
  const cameFrom = new Map<string, string>(); // parent: the child the reader last came up from
  let calm = false;

  const set = $derived({ ...DEFAULT_SETTINGS, ...settings });

  // ---------- what to draw

  // What the filters let through, open or closed. Reads no light, so the lit items can be chosen from it.
  const guessedMain = $derived(new Set(graph.edges.filter((e) => e.main && e.by === 'suggested').map((e) => e.from)));
  const passes = $derived.by(() => {
    const hidden = new Set(filter.hiddenIds), { status, only: asked, hiddenKinds } = filter;
    const only = asked ? graph.resolve(asked) : null, aboveOnly = new Set(only ? graph.upward(only) : []);
    return (id: string) => {
      const node = graph.node(id)!;
      if (hidden.has(id) || (!set.showGuesses && (node.suggested || guessedMain.has(id)))) return false;
      if (node.kind === 'exercise' && hiddenKinds.includes('exercise')) return false;
      if (only && !aboveOnly.has(id) && !graph.upward(id).includes(only)) return false;
      if (status === 'all') return true;
      return graph.holds(id, status === 'done' ? 'done' : 'left');
    };
  });
  export const canShow = (id: string, evenDone = false) => {
    const path = graph.upward(id), kind = graph.node(id)?.kind, top = graph.node(path[path.length - 1] ?? '')?.kind;
    const drawable = top === 'domain' || top === 'unplaced' || (top === 'principle' && set.showPrinciples);
    return drawable && !filter.hiddenKinds.includes(kind!) && path.every((up) => passes(up) && (evenDone || !hidden?.has(up)));
  };
  const near = $derived(set.onlyMatches && light.kind === 'matches' ? new Set([...light.ids, ...(here ? [here] : [])].flatMap(graph.upward)) : null);
  const accept = $derived(near ? (id: string) => near!.has(id) && passes(id) : passes);
  // The tree and the places come from this, so it must not read `hidden`: that is taken out in `shown`.
  const folded = $derived.by(() => {
    const matches = light.kind === 'matches' ? light.ids : [];
    return graph.foldTo('area', opened, {
      closedIds: closed, limit: LIMIT, pages, revealed, matches, principles: set.showPrinciples, accept,
    });
  });
  const standsFor = (id: string | null | undefined) => {
    const at = id ? folded.shownAs(id) : null;
    return at && hidden?.has(at) ? null : at;
  };
  // Its counts without what is hidden: `+3` and `3 more` promise only items the reader can get to see.
  function withoutHidden(v: VisibleNode, inTree: Set<string>): VisibleNode {
    if (!v.canOpen) return v;
    const kids = graph.children(v.node.id).filter((id) => accept(id) && !hidden!.has(id)), away = kids.filter((id) => !inTree.has(id)).length;
    const left = v.folded ? Math.min(v.left, away) : away;
    return { ...v, canOpen: kids.length > 0, open: kids.length > 0 && away === left, folded: away - left, left };
  }
  // Hidden items use up a branch's pages too: ask for as many as it takes to bring in one the reader can see.
  function showMore(branch: string) {
    const kids = graph.children(branch).filter(accept), inTree = new Set(folded.nodes.map((v) => v.node.id));
    const next = hidden ? kids.findIndex((id) => !hidden!.has(id) && !inTree.has(id)) : -1;
    const times = next < 0 ? 1 : Math.max(1, Math.floor(next / LIMIT) - (pages[branch] ?? 0));
    for (let n = 0; n < times; n++) onmore?.(branch);
  }
  const shown = $derived.by(() => {
    const inTree = new Set(hidden ? folded.nodes.map((v) => v.node.id) : []);
    const items = new Map(folded.nodes.filter((v) => !filter.hiddenKinds.includes(v.node.kind) && !hidden?.has(v.node.id)).map((v) => [v.node.id, hidden ? withoutHidden(v, inTree) : v]));
    for (const v of [...items.values()]) if (v.left) items.set(moreId(v.node.id), moreItem(v));
    return items;
  });
  // Drawn, hovered and clicked like an item, but never selected, dragged or pinned.
  const moreItem = (v: VisibleNode): VisibleNode => ({
    ...v, node: { ...v.node, id: moreId(v.node.id), kind: 'exercise', title: `${v.left} more`, suggested: false, state: undefined },
    under: v.node.id, open: false, canOpen: false, folded: 0, left: 0, match: false, matchesInside: 0,
  });

  // Which nodes and lines are lit, and the number a route puts on its steps.
  const lit = $derived.by(() => {
    const nodes = new Set<string>(), links = new Set<string>(), names = new Set<string>();
    const numbers = new Map<string, number[]>();
    let across: VisibleEdge[] = [];   // lit links beside the tree
    const add = (id: string) => { const at = standsFor(id); if (at) nodes.add(at); return at; };
    const addPath = (id: string | null) => {
      for (const s of id ? graph.pathUp(id).steps : []) { nodes.add(s.id); links.add(s.id); }
    };
    if (light.kind === 'lineage') {
      const line = graph.lineage(light.id);
      line.all.forEach(add);
      for (const id of line.edges) { const e = graph.edge(id); if (e?.main && standsFor(e.from) === e.from) links.add(e.from); }
      across = folded.linesOf(line.edges).filter((e) => shown.has(e.from) && shown.has(e.to));
      for (const e of across) links.add(e.id);
      for (const id of [light.id, ...line.above]) { const at = standsFor(id); if (at) names.add(at); }
    } else if (light.kind === 'route') {
      for (const step of graph.route(light.roadmap)?.steps ?? []) {
        const at = add(step.id);
        addPath(at);
        if (at) { names.add(at); numbers.set(at, [...(numbers.get(at) ?? []), step.number]); }
      }
    } else if (light.kind === 'matches') {
      light.ids.forEach(add);
      const at = standsFor(light.current);
      if (at) { names.add(at); addPath(at); }
    } else if (light.kind === 'focus') {
      light.ids.flatMap(graph.upward).forEach(add);   // no names or links: orange means a path
    }
    return { on: light.kind !== 'none', nodes, links, names, numbers, across };
  });
  // ---------- picks: the same ones as in the exercise list

  const pickState = $derived(picking ? pickMarks(graph, picks.ids, finishedIds(), (id) => leavesUnder(graph, id)) : null);
  const canTake = (id: string) => canShow(id) && (!near || near.has(id));
  // What the typed rule would add. A hidden one gets no ring anywhere: the rule line counts those.
  const rings = $derived(picking ? ringMarks(pickRule.wouldAdd, (id) => (canTake(id) && !hidden?.has(id) ? standsFor(id) : null)) : null);
  /** Not on the Map because of its filter, whatever `Hide done` does. */
  export const filterHides = (id: string) => !canShow(id, true) || (!!near && !near.has(id));
  function takes(id: string) {
    const all = graph.node(id)?.kind === 'exercise' ? null : leavesUnder(graph, id);
    // What `Hide done` hides stays in, so the picks can say how many finished ones they left out.
    const leaves = all && all.filter((one) => canShow(one, true) && (!near || near.has(one)));
    return { leaves, filtered: all && leaves ? all.length - leaves.length : 0 };
  }
  /** What picking this item would do now, for a button. */
  export function pickOffer(id: string) {
    if (hidden?.has(id)) return { label: 'Pick', title: '', out: false, off: 'Hidden by Hide done' };
    const { leaves, filtered } = takes(id);
    return pickEntry(graph.node(id)?.title ?? '', id, leaves, filtered);
  }
  /** One item, or everything the filter shows in a parent. `extend` is Shift: it only adds. */
  export function pickItem(id: string, extend: boolean) {
    if (hidden?.has(id)) return;   // its card can still be open
    const { leaves, filtered } = takes(id);
    if (extend) extendPick(id, leaves, (last) => drawnBetween(shown, last, id), filtered); else togglePick(id, leaves, filtered);
  }
  type Held = { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean };
  const isPick = (e: Held) => picking && !(MAC && e.ctrlKey) && (picks.on || e.shiftKey || isToggle(e));
  $effect(() => { void [pickState, rings]; redraw(); });
  // The box being drawn. It starts at a place on the Map, so it can grow past the screen.
  let boxing: { from: { x: number; y: number }; to: { x: number; y: number }; hit: BoxTake | null } | null = null;
  let chip = $state<{ text: string; x: number; y: number } | null>(null);
  let opening: string | null = null;   // just unfolded by the reader: its children come into view once placed
  let spaceHeld = false, spaceUsed = false, dropped = false;
  // Made again when the graph, the folding, the filter or the picks change under a box.
  const taker = $derived.by(() => {
    void [passes, near, filter, hidden];
    return mapBox({ graph, shown, shownAs: folded.shownAs, shows: canTake, finished: finishedIds(), picked: picks.ids });
  });
  const EDGE = 28;
  /** Once per frame. True while the view moves along at an edge. */
  function growBox(b: NonNullable<typeof boxing>) {
    const push = (at: number, size: number) => (at < EDGE ? Math.min(14, (EDGE - at) / 2) : at > size - EDGE ? -Math.min(14, (at - size + EDGE) / 2) : 0);
    const dx = push(b.to.x, width), dy = push(b.to.y, height);
    if (dx || dy) cam = { ...cam, x: cam.x + dx, y: cam.y + dy };
    b.hit = taker(rectOf(b.from, toMap(b.to, cam)), drawn.values());
    const text = boxText(b.hit) || boxReason(b.hit, PICK_KEY);
    chip = text ? { text, x: Math.max(4, Math.min(b.to.x + 14, width - 250)), y: Math.max(4, Math.min(b.to.y + 16, height - 50)) } : null;
    return !!(dx || dy);
  }
  function endBox(takeOut: boolean) {
    const b = boxing!;
    boxing = chip = null;
    const hit = taker(rectOf(b.from, toMap(b.to, cam)), drawn.values(), takeOut);
    if (takeOut) { if (hit.ids.length) takeOutPicks([...hit.ids]); } else if (hit.ids.length || hit.left.length) addPicks(hit.ids, hit.left);
    redraw();
  }
  function drawBox(c: CanvasRenderingContext2D, b: NonNullable<typeof boxing>) {
    const x = sx(b.from.x), y = sy(b.from.y);
    c.setLineDash([]);
    c.fillStyle = c.strokeStyle = theme.fg; c.lineWidth = 1;
    c.globalAlpha = 0.07; c.fillRect(x, y, b.to.x - x, b.to.y - y);
    c.globalAlpha = 0.7; c.strokeRect(x, y, b.to.x - x, b.to.y - y);
  }
  const resting = (id: string | null, e: Held) => (isPick(e) && !spaceHeld ? 'crosshair' : id ? 'pointer' : 'grab');
  // Where the pointer rests, null off the canvas: a key can change the cursor without a move.
  let over = $state.raw<{ id: string | null; x: number; y: number } | null>(null);
  function modifier(e: Held) { if (over && !press) cursor = resting(over.id, e); }
  const modifierKey = (e: KeyboardEvent) => { if (['Shift', 'Control', 'Meta'].includes(e.key)) modifier(e); };
  const noKeys = { shiftKey: false, ctrlKey: false, metaKey: false };
  $effect(() => { void picks.on; untrack(() => modifier(noKeys)); });
  // Only the focused canvas hears Space, which moves the Map while a plain drag draws a box.
  $effect(() => {
    if (!picks.on || !picking || document.querySelector('dialog[open], [aria-modal="true"]')) return;
    if (!document.activeElement?.closest('input, textarea, select, [contenteditable]:not([contenteditable=false])')) canvas.focus({ preventScroll: true });
  });
  const tally = $derived.by(() => {
    const node = !leftIn && over?.id && (pickState || (picking && picks.on)) ? graph.node(over.id) : null;
    return node && node.kind !== 'exercise' ? pickedLine(leavesUnder(graph, node.id)) : null;
  });
  /** Beside the icon, on the side of its parent: a name written outward and a fold count lie on the other side, a name below starts under it, a session mark ends above it. The side hangs on the branch alone, so zooming never moves it. A principle has its name on the left. Where two would touch, the one further down the tree gives way. */
  function pickBoxes(seen: Drawn[]) {
    const placed: (Box & { d: Drawn })[] = [];
    for (const d of seen.filter((s) => (pickState?.has(s.t.id) || rings?.has(s.t.id)) && shown.has(s.t.id)).sort((a, b) => a.t.level - b.t.level)) {
      const r = reachOf(d), left = Math.cos(d.t.angle) >= 0 && d.t.kind !== 'principle', b = { d, x: sx(d.x) + (left ? -r - 2 - PICK_BOX : r + 2), y: sy(d.y) + r + 3 - PICK_BOX, w: PICK_BOX, h: PICK_BOX };
      if (b.x > -20 && b.y > -20 && b.x < width && b.y < height && !placed.some((o) => hits(o, b))) placed.push(b);
    }
    return placed;
  }

  const marked = $derived({ selected: standsFor(selected), here: standsFor(here), hovered: standsFor(hovered) });
  const spoken = $derived.by(() => {
    const at = selected && graph.node(selected);
    if (!at) return '';
    const v = shown.get(at.id), inPicks = pickState?.get(at.id);
    return `${at.title}, ${at.kind}${v?.folded ? `, ${v.folded} folded inside` : ''}${inPicks ? `, ${inPicks === 'all' ? 'picked' : 'partly picked'}` : ''}`;
  });

  // ---------- where it sits

  $effect(() => {
    const key = JSON.stringify([pins, set.hold, set.center, set.repel, set.link, set.linkDistance]);
    const g = graph, nodes = folded.nodes;
    untrack(() => layOut(g, nodes, key));
  });
  $effect(() => {
    void [shown, lit];
    untrack(() => { aimFades(); redraw(); });
  });
  $effect(() => {
    const on = set.showPrinciples;
    untrack(() => { if (withPrinciples !== null && withPrinciples !== on && width) framePrinciples(on); withPrinciples = on; });
  });
  $effect(() => {
    void [marked, set];
    redraw();
  });

  let builtFor: LearningGraph | null = null, builtOf = '';
  function layOut(g: LearningGraph, nodes: FoldedGraph['nodes'], key: string) {
    const of = nodes.map((v) => (v.left ? `${v.node.id} +${v.left}` : v.node.id)).join('\n'), rebuild = builtFor !== g || builtOf !== of;
    if (!rebuild && key === laidOut) return;   // our own drop coming back
    const first = !tree;
    let hold: string | null = null;
    if (rebuild) {
      const was = tree, old = drawn;
      if (press?.id) { press = null; cursor = 'grab'; }   // the dragged item's tree is gone
      tree = buildMapTree(g, nodes, guessedMain);
      builtFor = g;
      builtOf = of;
      if (was) {
        const changed = new Set([...tree.nodes.filter((t) => !was.byId.has(t.id)), ...was.nodes.filter((t) => !tree!.byId.has(t.id))]
          .map((t) => t.parent!.id).filter((id) => was.byId.has(id) && tree!.byId.has(id)));
        if (changed.size === 1) [hold] = changed;
      }
      // A new item grows out of the nearest item that was there.
      const origin = (t: MapNode): Drawn | undefined => { for (let up = t.parent; up?.level; up = up.parent) { const d = old.get(up.id); if (d) return d; } };
      drawn = new Map(tree.nodes.map((t) => {
        const was = old.get(t.id), at = was ?? origin(t), node = g.node(t.id) ?? moreItem(nodes.find((v) => v.node.id === moreOf(t.id))!).node;
        return [t.id, { t, g: node, x: at?.x ?? NaN, y: at?.y ?? NaN, a: was?.a ?? 0, from: 0, to: 0, label: node.title, lx: 0, ly: 0 }];
      }));
      for (const [id, d] of old) if (!drawn.has(id) && d.a > 0.01) drawn.set(id, d);   // fades out, then goes
      goal.clear();
      aimFades();
    }
    laidOut = key;
    applyPins(tree!, $state.snapshot(pins) as Record<string, Pin>);
    settling = new MapSimulation(tree!, set);
    move = null;
    const started = settling;
    if (settling.settle(30)) rest(hold);
    // Not at rest yet: views framed meanwhile aim at where things are heading.
    else if (rebuild) for (const b of started.bodies) goal.set(b.node.id, { x: b.x, y: b.y });
    if (!first) for (const d of drawn.values()) if (Number.isNaN(d.x)) ({ x: d.x, y: d.y } = goal.get(d.t.id) ?? { x: d.t.hx, y: d.t.hy });
    redraw();
  }

  function rest(hold: string | null = null) {
    const places = new Map(settling!.bodies.map((b) => [b.node.id, b]));
    settling = null;
    let far = false;
    const blank = [...drawn.values()].every((d) => Number.isNaN(d.x));
    for (const d of drawn.values()) {
      let t: MapNode | null = d.t;
      while (t?.level && !tree!.byId.has(t.id)) t = t.parent;   // a leaving item folds into its branch
      const end = t?.level ? tree!.byId.get(t.id)! : null;
      const to = !end ? { x: d.x, y: d.y } : places.get(end.id) ?? { x: end.hx, y: end.hy };
      if (Number.isNaN(d.x)) { d.x = to.x; d.y = to.y; }
      d.lx = d.x; d.ly = d.y;
      if (Math.hypot(to.x - d.x, to.y - d.y) > 0.01) far = true;
      goal.set(d.t.id, to);
    }
    move = far ? { at: performance.now(), hold } : null;
    if (move && calm) { move.at = -Infinity; }
    if (blank && width) openView();
  }
  const goal = new Map<string, { x: number; y: number }>();

  function aimFades() {
    for (const [id, d] of drawn) {
      if (d.t.kind === 'more') d.g = shown.get(id)?.node ?? d.g;   // its number changes without a new tree
      d.from = d.a;
      d.to = !shown.has(id) ? 0 : !lit.on || lit.nodes.has(id) ? 1 : FADED;
    }
    fadeAt = calm ? -Infinity : performance.now();
  }

  // ---------- frames

  function redraw() { if (canvas && !frame) frame = requestAnimationFrame(step); }
  const ease = (t: number) => 1 - (1 - t) ** 3;

  function step(now: number) {
    frame = 0;
    if (!width) return;
    let again = false;
    if (opening && !settling && !press) { bringKids(opening); opening = null; }
    if (press?.sim) {
      press.sim.tickWarm();
      for (const b of press.sim.bodies) { const d = drawn.get(b.node.id)!; d.x = b.x; d.y = b.y; }
      again = true;
    } else if (settling) {
      if (settling.settle(8)) rest();
      again = true;
    } else if (move) {
      const t = Math.min(1, (now - move.at) / 260), e = ease(Math.max(0, t));
      const fixed = move.hold && !glide ? drawn.get(move.hold) : null, x = fixed?.x ?? 0, y = fixed?.y ?? 0;
      for (const [id, d] of drawn) {
        const to = goal.get(id) ?? d;
        d.x = t >= 1 ? to.x : d.lx + (to.x - d.lx) * e;
        d.y = t >= 1 ? to.y : d.ly + (to.y - d.ly) * e;
      }
      if (fixed) cam = { ...cam, x: cam.x + (x - fixed.x) * cam.k, y: cam.y + (y - fixed.y) * cam.k };
      if (t < 1) again = true; else move = null;
    }
    if (glide) {
      const t = Math.max(0, Math.min(1, (now - glide.at) / 380)), e = t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;
      const k = glide.from.k * (glide.to.k / glide.from.k) ** e;
      // Move the middle of the view in a straight line while the scale changes.
      const mid = (c: typeof cam) => [(width / 2 - c.x) / c.k, (height / 2 - c.y) / c.k];
      const [ax, ay] = mid(glide.from), [bx, by] = mid(glide.to);
      cam = { k, x: width / 2 - (ax + (bx - ax) * e) * k, y: height / 2 - (ay + (by - ay) * e) * k };
      if (t < 1) again = true; else { cam = glide.to; glide = null; }
    }
    if (boxing && growBox(boxing)) again = true;
    const f = Math.max(0, Math.min(1, (now - fadeAt) / 170));
    for (const d of drawn.values()) d.a = d.from + (d.to - d.from) * f;
    if (f < 1) again = true;
    else for (const id of drawn.keys()) if (!tree?.byId.has(id)) drawn.delete(id);
    draw();
    onframe?.();
    if (again) redraw();
  }

  $effect(() => { void practice; void session; redraw(); });

  // ---------- drawing

  const hueOf = (d: Drawn) => (d.t.hue < 0 ? theme.dim : HUES[theme.dark ? 'dark' : 'light'][d.t.hue % 6]);
  const sizeOf = (d: Drawn) => SIZE[d.t.kind] * set.nodeSize * Math.min(1.7, Math.max(0.62, cam.k ** 0.6));
  const sx = (x: number) => x * cam.k + cam.x;
  const sy = (y: number) => y * cam.k + cam.y;

  const shape = traceShape;
  const stepOf = (id: string) => practice?.get(id)?.step ?? 0;
  const reachOf = (d: Drawn) => markReach(sizeOf(d), stepOf(d.t.id));
  const countAt = (d: Drawn) => (leftIn ? leftIn.get(d.t.id) ?? '' : d.g.kind === 'domain' || d.g.kind === 'area' ? countOf(graph.rollUp(d.t.id)) : '');

  // Leaves along the parent's direction and arrives along the child's, so a branch fans out without crossing.
  // Adds the curve to the path. False when all of it is outside the view: a curve stays inside its four points.
  function line(c: CanvasRenderingContext2D, a: { x: number; y: number }, b: { x: number; y: number }) {
    const ra = Math.hypot(a.x, a.y), rb = Math.hypot(b.x, b.y), mid = (ra + rb) / 2;
    const bend = Math.min(1, set.hold / 0.6) * (ra > 1 && rb > ra ? Math.min(1, (rb - ra) / 60) : 0);
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const px = bend ? mx + ((a.x * mid) / ra - mx) * bend : mx, py = bend ? my + ((a.y * mid) / ra - my) * bend : my;
    const qx = bend ? mx + ((b.x * mid) / rb - mx) * bend : mx, qy = bend ? my + ((b.y * mid) / rb - my) * bend : my;
    const xs = [sx(a.x), sx(px), sx(qx), sx(b.x)], ys = [sy(a.y), sy(py), sy(qy), sy(b.y)];
    if (Math.max(...xs) < -8 || Math.min(...xs) > width + 8 || Math.max(...ys) < -8 || Math.min(...ys) > height + 8) return false;
    c.beginPath();
    c.moveTo(xs[0], ys[0]);
    c.bezierCurveTo(xs[1], ys[1], xs[2], ys[2], xs[3], ys[3]);
    return true;
  }

  const widths = new Map<string, number>();
  function textWidth(c: CanvasRenderingContext2D, text: string, font: string) {
    const key = font + text;
    let w = widths.get(key);
    if (w === undefined) { c.font = font; w = c.measureText(text).width; if (widths.size > 4000) widths.clear(); widths.set(key, w); }
    return w;
  }
  const short = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1).trimEnd()}…` : text);
  const hits = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

  // Two turned labels overlap unless some side of one of them separates them.
  function tagsHit(a: Tag, b: Tag) {
    const dx = b.cx - a.cx, dy = b.cy - a.cy;
    if (Math.hypot(dx, dy) > Math.hypot(a.hw, a.hh) + Math.hypot(b.hw, b.hh)) return false;
    for (const angle of [a.angle, a.angle + Math.PI / 2, b.angle, b.angle + Math.PI / 2]) {
      const ux = Math.cos(angle), uy = Math.sin(angle);
      const reach = (t: Tag) => t.hw * Math.abs(Math.cos(t.angle) * ux + Math.sin(t.angle) * uy) + t.hh * Math.abs(-Math.sin(t.angle) * ux + Math.cos(t.angle) * uy);
      if (Math.abs(dx * ux + dy * uy) >= reach(a) + reach(b)) return false;
    }
    return true;
  }

  const NAME_REACH = 400;

  function draw() {
    pointHome();
    const c = canvas.getContext('2d')!;
    const ratio = window.devicePixelRatio || 1;
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    c.globalAlpha = 1;
    c.fillStyle = theme.bg;
    c.fillRect(0, 0, width, height);
    if (!tree || settling && [...drawn.values()].some((d) => Number.isNaN(d.x))) return;
    const hot = light.kind === 'route' ? theme.accent : theme.warm;
    const seen = [...drawn.values()].filter((d) => d.a > 0.01);
    const thick = set.linkThickness * Math.min(1.5, Math.max(0.7, cam.k ** 0.5));
    const pointed = localHover ?? marked.hovered;

    // Lines of the tree; lit ones on top.
    const drawnAbove = (t: MapNode) => { let up = t.parent!; while (up.level && !shown.has(up.id) && (drawn.get(up.id)?.a ?? 0) < 0.01) up = up.parent!; return up; };
    for (const pass of [false, true]) {
      for (const d of seen) {
        if (d.t.kind === 'principle' || lit.links.has(d.t.id) !== pass) continue;
        const up = drawnAbove(d.t), from = up.level ? drawn.get(up.id)! : { x: 0, y: 0, a: 1 };
        c.globalAlpha = Math.min(d.a, from.a) * (pass ? 1 : 0.85);
        c.strokeStyle = pass ? hot : theme.line;
        c.lineWidth = (pass ? 2.6 : Math.max(1, 2.6 - d.t.level * 0.35)) * thick;
        c.setLineDash(d.t.guessed ? [5, 4] : []);
        if (line(c, from, d)) c.stroke();
      }
    }
    // Other links cross the whole picture, so they show only for what is lit or pointed at.
    const beside = pointed ? folded.linesAt(pointed).filter((e) => !lit.links.has(e.id) && shown.has(e.from) && shown.has(e.to)) : [];
    for (const e of [...beside, ...lit.across]) {
      const isLit = lit.links.has(e.id);
      const a = drawn.get(e.from)!, b = drawn.get(e.to)!;
      cross(c, e, a, b, isLit ? hot : theme.dim, isLit ? 0.8 : 0.55, thick);
    }
    c.setLineDash([]);

    // Icons.
    c.globalAlpha = 1;
    c.fillStyle = theme.dim;
    shape(c, 'root', sx(0), sy(0), SIZE.root);
    c.fill();
    badges = [];
    icons = [];
    const blocked: Box[] = held ? [{ x: held.x - 16, y: held.y - 8, w: 32, h: 16 }] : [];
    const current = light.kind === 'matches' ? standsFor(light.current) : null, next = light.kind === 'focus' ? standsFor(light.next) : null;   // once a frame: a lookup per icon shows in the frame time
    const boxed = boxing?.hit?.rings;
    for (const d of seen) {
      const id = d.t.id, r = sizeOf(d), x = sx(d.x), y = sy(d.y), v = shown.get(id);
      if (x < -40 || y < -40 || x > width + 40 || y > height + 40) continue;
      if (v) icons.push({ id, x: x - r, y: y - r, w: r * 2, h: r * 2 });
      const glow = lit.on && lit.nodes.has(id);
      const onPath = glow && (lit.names.has(id) || lit.links.has(id));
      const step = stepOf(id), out = markReach(r, step) - r;
      drawMark(c, {
        kind: d.t.kind, x, y, r, step, mark: markOf(d.g, graph.rollUp(id)), ink: onPath ? hot : hueOf(d), look: theme,
        guess: d.g.suggested || d.t.kind === 'unplaced', alpha: d.a,
        bandAlpha: v && light.kind !== 'matches' && light.kind !== 'focus' ? 1 : d.a,   // heat stays readable next to a lit path; a search dims it
      });
      const clear = (least: number) => (step ? Math.max(least, out + 2.5) : least);
      const ring = (grow: number, color: string, w: number) => { c.globalAlpha = Math.max(d.a, 0.9); c.strokeStyle = color; c.lineWidth = w; c.beginPath(); c.arc(x, y, r + grow, 0, 7); c.stroke(); };
      if (boxed?.has(id) && v) ring(clear(3), theme.fg, 1);
      if (id === pointed && v) ring(clear(4), theme.dim, 1.5);
      if (id === marked.selected && v) ring(clear(4.5), theme.fg, 2);
      if (id === marked.here && v) { ring(clear(4.5) + 4, theme.warm, 2); }
      if (id === current && v) ring(clear(4.5), theme.warm, 2.5);
      if (id === next && v) ring(clear(4.5) + (id !== marked.selected ? 0 : id === marked.here ? 8 : 4), theme.accent, 2.5);
      if (glow && v) blocked.push({ x: x - r - out - 1, y: y - r - out - 1, w: (r + out) * 2 + 2, h: (r + out) * 2 + 2 });
    }

    const boxes = (pickState || rings) && pickBoxes(seen);
    if (boxes) blocked.push(...boxes);
    tags = [];
    // A name can reach into the view from an icon just outside it.
    const near = seen.filter((d) => { const x = sx(d.x), y = sy(d.y); return x > -NAME_REACH && x < width + NAME_REACH && y > -NAME_REACH && y < height + NAME_REACH; });
    writeLabels(c, near, pointed, hot, blocked, boxes || []);
    for (const b of boxes ?? []) drawPickBox(c, b.x, b.y, pickState?.get(b.d.t.id), theme, Math.max(b.d.a, 0.9), rings?.has(b.d.t.id));
    if (boxing) drawBox(c, boxing);
    c.globalAlpha = 1;
  }

  function cross(c: CanvasRenderingContext2D, e: VisibleEdge, a: Drawn, b: Drawn, color: string, alpha: number, thick: number) {
    const ax = sx(a.x), ay = sy(a.y), bx = sx(b.x), by = sy(b.y);
    // Bowed towards the middle of the tree, away from the names on the rings.
    const qx = (ax + bx) / 2 * 0.7 + sx(0) * 0.3, qy = (ay + by) / 2 * 0.7 + sy(0) * 0.3;
    const length = Math.hypot(bx - qx, by - qy) || 1, ux = (bx - qx) / length, uy = (by - qy) / length, r = sizeOf(b) + 4;
    const tx = bx - ux * r, ty = by - uy * r;
    c.globalAlpha = alpha;
    c.strokeStyle = c.fillStyle = color;
    c.lineWidth = 1.3 * thick;
    c.setLineDash(e.by === 'suggested' ? [5, 4] : []);
    c.beginPath(); c.moveTo(ax, ay); c.quadraticCurveTo(qx, qy, tx, ty); c.stroke();
    c.beginPath(); c.moveTo(tx, ty); c.lineTo(tx - ux * 8 - uy * 3.5, ty - uy * 8 + ux * 3.5); c.lineTo(tx - ux * 8 + uy * 3.5, ty - uy * 8 - ux * 3.5); c.fill();
  }

  // A name written outward stops before the next ring's icons when its branch is open.
  function fitName(c: CanvasRenderingContext2D, d: Drawn, font: string, r: number) {
    const text = short(d.g.title, d.t.level > 3 ? 30 : 34);
    if (d.t.level <= 2 || set.hold < 0.6) return text;
    const kids = d.t.children.flatMap((k) => (shown.has(k.id) && drawn.get(k.id)) || []);
    if (!kids.length) return text;
    const own = Math.hypot(d.x, d.y), next = Math.min(...kids.map((k) => Math.hypot(k.x, k.y)));
    const room = (next - own) * cam.k - r - 20 - (badgeOf(c, d)?.w ?? 0);
    let most = text.length;
    while (most > 5 && textWidth(c, short(d.g.title, most), font) > room) most--;
    return short(d.g.title, most);
  }

  // Every step's number first, in columns along its branch where steps are dense; then the names that still have room.
  function writeSteps(c: CanvasRenderingContext2D, steps: Drawn[], pointed: string | null, plates: Plate[], taken: Box[], blocked: Box[]) {
    const inside = (b: Box) => b.x >= 2 && b.y >= 2 && b.x + b.w <= width - 2 && b.y + b.h <= height - 2;
    const clear = (b: Box) => inside(b) && !taken.some((t) => hits(t, b)) && !blocked.some((t) => hits(t, b));
    const first = (d: Drawn) => lit.numbers.get(d.t.id)![0];
    const badged: { d: Drawn; badge: Box }[] = [];
    for (const d of steps.sort((a, b) => first(a) - first(b))) {
      const all = lit.numbers.get(d.t.id)!, number = all.length > 3 ? `${all[0]}+` : all.join(', ');
      const w = textWidth(c, number, `700 11px ${theme.font}`) + 15, h = 18;
      const ux = Math.cos(d.t.angle), uy = Math.sin(d.t.angle), start = sizeOf(d) + 3 + (Math.abs(ux) * w + Math.abs(uy) * h) / 2;
      const spots = [1, -1].flatMap((way) => [0, 1, 2, 3, 4, 5].map((n) => {
        const far = way * (start + n * 24);
        return { x: sx(d.x) + ux * far - w / 2, y: sy(d.y) + uy * far - h / 2, w, h, pull: n > 0 };
      }));
      const { pull, ...badge } = spots.find(clear) ?? spots.find(inside) ?? spots[0];
      taken.push(badge);
      badged.push({ d, badge });
      plates.push({ d, box: badge, text: '', font: '', pull, number });
    }
    const nameOf = (d: Drawn, badge: Box, most: number, weight: number) => {
      const size = FONT[d.t.kind], font = `${weight} ${size}px ${theme.font}`, text = short(d.g.title, most);
      const w = textWidth(c, text, font) + 10, y = badge.y, h = badge.h;
      const right = { x: badge.x + badge.w, y, w, h }, leftward = { x: badge.x - w, y, w, h };
      return { text, font, boxes: Math.cos(d.t.angle) >= 0 ? [right, leftward] : [leftward, right] };
    };
    // The pointed and the selected step always have their full name, over whatever is there.
    const wanted = badged.filter(({ d }) => d.t.id === pointed || d.t.id === marked.selected);
    for (const { d, badge } of wanted) {
      const { text, font, boxes } = nameOf(d, badge, 90, 600);
      const box = boxes.find(clear) ?? boxes.find(inside) ?? { ...boxes[0], x: Math.max(2, Math.min(width - boxes[0].w - 2, boxes[0].x)) };
      taken.push(box);
      plates.unshift({ d, box, text, font, pull: false, number: '' });
    }
    for (const { d, badge } of badged) {
      if (wanted.some((w) => w.d === d)) continue;
      const { text, font, boxes } = nameOf(d, badge, 44, 400);
      if (!clear(boxes[0])) continue;
      taken.push(boxes[0]);
      plates.push({ d, box: boxes[0], text, font, pull: false, number: '' });
    }
  }

  // A level name in the place of the one the pointer is on, moved only as far as keeps it under the pointer.
  function underPointer({ tag, px, py }: NonNullable<typeof grip>, w: number, h: number): Box {
    const inset = tag.angle ? 5 : 0;
    const keep = (middle: number, pointer: number, size: number, most: number) =>
      Math.max(2, Math.min(most - size - 2, Math.max(pointer - size + inset, Math.min(pointer - inset, middle - size / 2))));
    return { x: keep(tag.cx, px, w, width), y: keep(tag.cy, py, h, height), w, h };
  }

  function writeLabels(c: CanvasRenderingContext2D, seen: Drawn[], pointed: string | null, hot: string, blocked: Box[], ticks: Box[]) {
    const family = theme.font;
    c.textBaseline = 'middle';
    const current = light.kind === 'matches' ? standsFor(light.current) : light.kind === 'focus' ? standsFor(light.next) : null;
    // A step of a lit route carries only its number, unless its name fits: the panel beside the Map lists the names.
    const onRoute = light.kind === 'route';
    const isStep = (id: string) => onRoute && lit.numbers.has(id) && id !== marked.here && drawn.get(id)!.t.level > 3;
    const above = onRoute ? [...lit.nodes].filter((id) => (drawn.get(id)?.t.level ?? 9) <= 3) : [];
    const must = new Set([marked.selected, current, pointed, marked.here, ...lit.names, ...above].filter((id): id is string => !!id && shown.has(id) && !isStep(id)));
    const grabbed = gripped();
    const rank = (d: Drawn) => (d.t.id === grabbed?.tag.id ? -1 : d.t.id === marked.selected ? 0 : d.t.id === current ? 1 : d.t.id === pointed ? 2 : d.t.id === marked.here ? 3 : must.has(d.t.id) ? 4 : 5) * 10 + d.t.level;
    const isLevel = (d: Drawn) => must.has(d.t.id) || (lit.on && lit.nodes.has(d.t.id) && !isStep(d.t.id));
    const onScreen = (d: Drawn) => { const x = sx(d.x), y = sy(d.y); return x > -20 && y > -20 && x < width + 20 && y < height + 20; };

    // Place the level labels first: they get the room, the rest give way.
    const plates: Plate[] = [];
    const taken: Box[] = [];
    for (const d of seen.filter((s) => shown.has(s.t.id) && isLevel(s) && onScreen(s)).sort((a, b) => rank(a) - rank(b))) {
      const id = d.t.id, need = must.has(id), size = FONT[d.t.kind];
      const font = `${need ? 600 : 400} ${size}px ${family}`;
      const v = shown.get(id)!;
      const steps = lit.numbers.get(id) ?? [];
      const number = steps.length > 3 ? `${steps[0]}+` : steps.join(', ');
      const inside = v.matchesInside ? ` (${v.matchesInside} inside)` : '';
      const text = short(d.g.title, id === pointed || id === marked.selected || id === marked.here ? 90 : 44) + (countAt(d) && ` ${countAt(d)}`) + (id === pointed && picksIn?.get(id) ? `, ${picksIn.get(id)} picked` : '') + inside;
      const w = textWidth(c, text, font) + 10 + (number ? textWidth(c, number, `700 11px ${family}`) + 14 : 0), h = size + 8;
      const x = sx(d.x), y = sy(d.y), gap = reachOf(d) + (id === marked.here ? 13 : 8);
      const right = { x: x + gap, y: y - h / 2, w, h }, leftward = { x: x - gap - w, y: y - h / 2, w, h };
      const under = { x: x - w / 2, y: y + gap, w, h }, over = { x: x - w / 2, y: y - gap - h, w, h };
      const outward = x >= sx(0) ? [right, leftward] : [leftward, right];
      const options = d.t.level <= 2 ? [under, over, ...outward] : Math.abs(Math.cos(d.t.angle)) < 0.25 ? [Math.sin(d.t.angle) > 0 ? under : over, ...outward] : [...outward, under, over];
      const fits = (b: Box, edge: boolean) => (!edge || (b.x >= 2 && b.y >= 2 && b.x + b.w <= width - 2 && b.y + b.h <= height - 2)) && !taken.some((t) => hits(t, b));
      const free = (b: Box) => !blocked.some((t) => hits(t, b));
      let spot = grabbed?.tag.id === id ? underPointer(grabbed, w, h) : options.find((b) => fits(b, true) && free(b));
      let pull = false;
      if (!spot && need) {
        for (let n = 1; n <= 9 && !spot; n++) {
          for (const b of outward) for (const way of [1, -1]) {
            const moved = { ...b, x: b.x + Math.sign(b.x - x) * 12, y: b.y + way * n * (h + 1) };
            if (!spot && fits(moved, true) && (n > 5 || free(moved))) { spot = moved; pull = true; }
          }
        }
        spot ??= options.find((b) => fits(b, false)) ?? (rank(d) < 40 ? options[0] : undefined);
      }
      if (!spot) continue;
      taken.push(spot);
      const others = grabbed?.tag.id === id ? [] : options.filter((b) => fits(b, true) && free(b));
      plates.push({ d, box: spot, text, font, pull, number, others });
    }
    if (onRoute) writeSteps(c, seen.filter((d) => shown.has(d.t.id) && isStep(d.t.id) && onScreen(d)), pointed, plates, taken, blocked);

    // Everything else: along its branch, or below when it is a big or a loose one.
    const moving = !!(press?.moved || settling || move || glide);   // outlining 200 names is most of a frame's cost
    const placed: Tag[] = taken.map((b) => ({ id: '', cx: b.x + b.w / 2, cy: b.y + b.h / 2, hw: b.w / 2, hh: b.h / 2, angle: 0 }));
    type Name = { d: Drawn; tag: Tag; name: string; count: string; font: string; strong: string; nameW: number; along: ((out: number) => Tag) | null };
    const names: Name[] = [];
    const plated = new Set(plates.map((p) => p.d.t.id));
    for (const d of seen.slice().sort((a, b) => a.t.level - b.t.level)) {
      const id = d.t.id;
      if (plated.has(id) || !onScreen(d) || cam.k < NAMED_FROM[d.t.kind] * set.labelZoom || (d.t.level <= 2 && cam.k < 0.2)) continue;
      const size = FONT[d.t.kind], font = `${d.t.level === 1 ? 600 : 400} ${size}px ${family}`;
      const r = reachOf(d), name = fitName(c, d, font, r), strong = `600 ${size}px ${family}`;
      let count = countAt(d) && ` ${countAt(d)}`;
      const nameW = textWidth(c, name, font);
      let w = nameW + (count ? textWidth(c, count, strong) : 0);
      const x = sx(d.x), y = sy(d.y);
      const below = d.t.level <= 2 || set.hold < 0.6;
      const badge = badgeOf(c, d);
      let tag: Tag, flip = false, along: Name['along'] = null;
      if (d.t.kind === 'principle') tag = { id, cx: x - r - 6 - w / 2, cy: y, hw: w / 2, hh: size / 2 + 1, angle: 0 };
      else if (below) tag = { id, cx: x, cy: y + r + 5 + size / 2, hw: w / 2, hh: size / 2 + 1, angle: 0 };
      else {
        flip = Math.cos(d.t.angle) < 0;
        const far = r + 6 + (badge ? badge.w + 3 : 0) + w / 2;
        along = (more) => ({ id, cx: x + Math.cos(d.t.angle) * (far + more), cy: y + Math.sin(d.t.angle) * (far + more), hw: w / 2, hh: size / 2 + 1, angle: d.t.angle + (flip ? Math.PI : 0) });
        tag = along(0);
      }
      const crowded = () => placed.some((p) => tagsHit(p, tag));
      if (d.t.level === 2 && below && crowded()) {   // an area keeps its name: above or beside the icon when below is taken
        const { cx, cy } = tag, side = r + 6 + w / 2;
        const others = [[x, y - r - 5 - size / 2], [x + side, y], [x - side, y]];
        const free = others.find(([ox, oy]) => { tag.cx = ox; tag.cy = oy; return !crowded() && !ticks.some((t) => tagsHit(asTag(t), tag)); });
        if (!free) { tag.cx = cx; tag.cy = cy; }
      }
      if (crowded()) {   // the name alone may still fit
        if (!count) continue;
        count = ''; w = nameW; tag.hw = w / 2;
        if (crowded()) continue;
      }
      placed.push(tag);
      names.push({ d, tag, name, count, font, strong, nameW, along });
    }

    // Controls win over information: fold marks take the places they have without a session, session marks
    // keep clear of them, and names that touch a session mark move out, lose their count or go.
    const named = [...taken, ...placed.filter((p) => p.id && !p.angle).map((p) => ({ x: p.cx - p.hw, y: p.cy - p.hh, w: p.hw * 2, h: p.hh * 2 }))];
    for (const d of seen) if (shown.has(d.t.id) && onScreen(d)) placeBadge(c, d, pointed, named, ticks);
    let flagged = session ? sessionMarksOf(c, session, seen).filter((m) => onScreen(m.d)).sort((a, b) => a.d.a - b.d.a) : [];   // lit ones on top
    const moveOut = () => { const solid = flagged.filter((m) => m.d.a > 0.9); for (const p of plates) {
      if (!p.others || !solid.some((m) => hits(m.box, p.box))) continue;
      const free = p.others.find((b) => ![...solid, ...badges].some((m) => hits(m.box, b)) && !plates.some((o) => o !== p && hits(o.box, b)) && !names.some((n) => tagsHit(n.tag, asTag(b))));
      if (free) { p.box = free; p.pull = false; }
    } };
    if (session && flagged.length) {
      moveOut();
      // A count a name still covers shrinks to its pennant, which is drawn over the name. Fold marks and route numbers win over both.
      const marks = session, covers = (b: Box, numbered = false) => plates.some((p) => (!numbered || p.number) && hits(p.box, b));
      flagged = flagged.flatMap((m) => {
        const kept = m.text && covers(m.box) ? sessionMark(c, marks, m.d, true) : m;
        return kept && (kept === m || !badges.some((b) => hits(b.box, kept.box))) && !covers(kept.box, true) ? kept : [];
      });
      moveOut();
    }
    const flags = flagged.map((m) => asTag(m.box)), folds = flagged.length ? badges.map((b) => asTag(b.box)) : [];
    for (const n of names) {
      const { d, name, font, strong, nameW, along } = n;
      let { tag, count } = n;
      if (flags.some((f) => tagsHit(f, tag))) {
        const clear = (t: Tag) => ![...flags, ...folds].some((f) => tagsHit(f, t)) && !placed.some((p) => p !== n.tag && tagsHit(p, t));
        const outward = along ? Array.from({ length: 12 }, (_, i) => along((i + 1) * 4)) : [];
        const bare = { ...tag, hw: nameW / 2 };
        const free = outward.find(clear) ?? (count && clear(bare) ? bare : null);
        if (!free) continue;
        if (free === bare) count = '';
        placed[placed.indexOf(n.tag)] = tag = free;
      }
      const w = tag.hw * 2;
      if (shown.has(d.t.id)) tags.push(tag);
      c.save();
      c.translate(tag.cx, tag.cy);
      c.rotate(tag.angle);
      c.font = font;
      c.textAlign = 'center';
      c.lineJoin = 'round';
      c.lineWidth = 4;
      c.strokeStyle = theme.bg;
      c.globalAlpha = Math.min(1, d.a * 1.4);
      const write = (how: 'strokeText' | 'fillText') => {
        if (!count) { c[how](name, 0, 0); return; }
        c.textAlign = 'left';
        c[how](name, -w / 2, 0);   // setting a font is slow, so only the count changes it
        c.font = strong; c[how](count, nameW - w / 2, 0);
        if (how === 'strokeText') c.font = font;
      };
      if (!moving) write('strokeText');
      c.globalAlpha = d.a < 0.99 ? d.a * 1.7 > 1 ? 1 : d.a * 1.7 : 1;
      c.fillStyle = d.t.level > 3 ? theme.dim : theme.fg;
      write('fillText');
      c.restore();
    }

    for (const b of badges) drawBadge(c, b);
    for (const m of flagged) if (m.text) drawSession(c, m);

    for (const p of plates.reverse()) {
      const { box: b, d } = p, x = sx(d.x), y = sy(d.y);
      c.globalAlpha = 1;
      if (p.pull) {
        c.strokeStyle = theme.dim; c.lineWidth = 1;
        c.beginPath(); c.moveTo(x, y); c.lineTo(b.x > x ? b.x : b.x + b.w, b.y + b.h / 2); c.stroke();
        c.fillStyle = light.kind === 'focus' ? hueOf(d) : hot; shape(c, d.t.kind, x, y, sizeOf(d)); c.fill();
      }
      c.fillStyle = theme.bg;
      c.beginPath(); c.roundRect(b.x, b.y, b.w, b.h, 4); c.fill();
      if (d.t.id === marked.selected || d.t.id === pointed) { c.strokeStyle = theme.line; c.lineWidth = 1; c.stroke(); }
      c.textAlign = 'left';
      let at = b.x + 5;
      if (p.number) {
        c.font = `700 11px ${theme.font}`;
        const w = textWidth(c, p.number, c.font) + 9;
        c.fillStyle = hot;
        c.beginPath(); c.roundRect(at - 2, b.y + 2, w, b.h - 4, 7); c.fill();
        c.fillStyle = theme.bg;
        c.fillText(p.number, at + 2.5, b.y + b.h / 2 + 0.5);
        at += w + 3;
      }
      c.font = p.font;
      c.fillStyle = theme.fg;
      c.fillText(p.text, at, b.y + b.h / 2 + 0.5);
      tags.push({ id: d.t.id, cx: b.x + b.w / 2, cy: b.y + b.h / 2, hw: b.w / 2, hh: b.h / 2, angle: 0 });
    }
    for (const m of flagged) if (!m.text) drawSession(c, m);
  }

  // The reader's own place, when it is outside the view: where on the edge to point at it.
  let away = $state<{ x: number; y: number; angle: number } | null>(null);
  function pointHome() {
    const d = marked.here ? drawn.get(marked.here) : null;
    const x = d ? sx(d.x) : 0, y = d ? sy(d.y) : 0;
    if (!d || !width || (x >= 0 && y >= 0 && x <= width && y <= height)) { if (away) away = null; return; }
    const at = { x: Math.max(70, Math.min(width - 70, x)), y: Math.max(20, Math.min(height - 20, y)), angle: Math.atan2(y - height / 2, x - width / 2) };
    if (away?.x !== at.x || away.y !== at.y || away.angle !== at.angle) away = at;
  }

  // The fold mark: "+3" opens, "−" closes. Counts of topics wait for zoom, so the overview stays quiet.
  function badgeOf(c: CanvasRenderingContext2D, d: Drawn, pointed: string | null = null) {
    const v = shown.get(d.t.id);
    if (!v?.canOpen) return null;
    const active = d.t.id === pointed || d.t.id === marked.selected;
    const faded = lit.on && !lit.nodes.has(d.t.id);
    if (!active && (!v.folded || cam.k < 0.55 || faded)) return null;
    const text = v.folded ? `+${v.folded}` : '−';
    return { text, w: Math.max(15, textWidth(c, text, `600 10px ${theme.font}`) + 8), open: !v.folded };
  }
  function placeBadge(c: CanvasRenderingContext2D, d: Drawn, pointed: string | null, taken: Box[], ticks: Box[]) {
    const mark = badgeOf(c, d, pointed);
    if (!mark) return;
    const x = sx(d.x), y = sy(d.y), r = reachOf(d) + (d.t.id === marked.here ? 6 : 0), out = r + 5 + mark.w / 2;
    const spots = [[Math.cos(d.t.angle), Math.sin(d.t.angle)], [0.75, -0.75], [-0.75, -0.75], [-0.75, 0.75], [0.75, 0.75]];
    if (d.t.level <= 2 || set.hold < 0.6) spots.shift();
    const boxes = spots.map(([ux, uy]) => ({ x: x + ux * out - mark.w / 2, y: y + uy * out - 7, w: mark.w, h: 14 }));
    const onIcon = (s: Box) => icons.some((i) => i.id !== d.t.id && hits(i, s));
    const b = held?.id === d.t.id ? { x: held.x - mark.w / 2, y: held.y - 7, w: mark.w, h: 14 } : boxes.find((s) => !taken.some((t) => hits(t, s)) && !badges.some((o) => hits(o.box, s)) && !ticks.some((t) => hits(t, s)) && !onIcon(s)) ?? (d.t.id === pointed || d.t.id === marked.selected ? boxes[0] : null);
    if (b) badges.push({ id: d.t.id, open: mark.open, box: b, d, text: mark.text });
  }
  function drawBadge(c: CanvasRenderingContext2D, { d, box: b, text }: Badge) {
    c.globalAlpha = Math.max(d.a, 0.35);
    c.beginPath(); c.roundRect(b.x, b.y, b.w, b.h, 7);
    c.fillStyle = theme.bg; c.fill();
    c.strokeStyle = hueOf(d); c.lineWidth = 1; c.stroke();
    c.fillStyle = theme.fg; c.font = `600 10px ${theme.font}`; c.textAlign = 'center';
    c.fillText(text, b.x + b.w / 2, b.y + 7.5);
  }

  const asTag = (b: Box): Tag => ({ id: '', cx: b.x + b.w / 2, cy: b.y + b.h / 2, hw: b.w / 2, hh: b.h / 2, angle: 0 });
  type SessionMark = { d: Drawn; box: Box; text: string; cleared: boolean };
  const SESSION_FONT = () => `600 10px ${theme.font}`;
  // A count that would touch another icon, pennant or count shrinks to the bare pennant. Selected and lit
  // branches come first and give way only to each other: theirs is the count being looked at.
  // A fold mark is never covered: next to one the count shrinks too, and a pennant that still touches it is left out.
  // Items off the screen take part too, so panning never changes which counts show.
  function sessionMarksOf(c: CanvasRenderingContext2D, marks: SessionMarks, seen: Drawn[]): SessionMark[] {
    const rank = (d: Drawn) => (d.t.id === marked.selected ? 0 : lit.on && lit.nodes.has(d.t.id) ? 1 : 2);
    const order = seen.filter((d) => shown.has(d.t.id) && (marks.inside.has(d.t.id) || marks.flags.has(d.t.id)))
      .sort((a, b) => rank(a) - rank(b) || a.t.level - b.t.level || (a.t.id < b.t.id ? -1 : 1));
    const counts: Box[] = [];
    const around = seen.filter((d) => shown.has(d.t.id)).map((d) => { const r = reachOf(d); return { id: d.t.id, x: sx(d.x) - r, y: sy(d.y) - r, w: r * 2, h: r * 2 }; });   // `icons` stops at the screen edge
    const pennants = order.flatMap((d) => { const m = sessionMark(c, marks, d, true); return m ? [{ id: d.t.id, ...m.box }] : []; });
    const onFold = (m: SessionMark) => badges.some((b) => hits(b.box, m.box));
    const pennant = (d: Drawn) => { const m = sessionMark(c, marks, d, true); return m && !onFold(m) ? m : []; };
    return order.flatMap((d) => {
      const full = sessionMark(c, marks, d);
      if (!full?.text) return pennant(d);
      const tight = onFold(full) || counts.some((b) => hits(b, full.box)) || (rank(d) === 2 && [...around, ...pennants].some((i) => i.id !== d.t.id && hits(i, full.box)));
      if (tight) return pennant(d);
      counts.push(full.box);
      return full;
    });
  }
  // Always the top left of the icon: a branch's count mirrors its "+3", an exercise's flag clears the selection ring.
  function sessionMark(c: CanvasRenderingContext2D, marks: SessionMarks, d: Drawn, bare = false): SessionMark | null {
    const id = d.t.id, part = marks.inside.get(id), state = marks.flags.get(id);
    const x = sx(d.x), y = sy(d.y), here = id === marked.here;
    if (part && !bare) {
      const text = partText(part), w = textWidth(c, text, SESSION_FONT()) + 17;
      const off = 0.75 * (reachOf(d) + (here ? 6 : 0) + 15);   // placeBadge's top right spot, for a "+3" 20 wide
      return { d, text, cleared: part.cleared === part.total, box: { x: x - off + 10 - w, y: y - off - 7, w, h: 14 } };
    }
    if (!state && !part) return null;
    const off = 0.71 * (Math.max(sizeOf(d) + 4.5, reachOf(d) + 2.5) + (here ? 4 : 0) + 1) + 1;
    return { d, text: '', cleared: part ? part.cleared === part.total : state === 'cleared', box: { x: x - off - FLAG.w, y: y - off - FLAG.h, w: FLAG.w, h: FLAG.h } };
  }
  function drawSession(c: CanvasRenderingContext2D, { d, box: b, text, cleared }: SessionMark) {
    const alpha = Math.max(d.a, 0.45);
    if (!text) { drawFlag(c, b.x, b.y, cleared, theme, alpha); return; }
    c.globalAlpha = alpha;
    c.beginPath(); c.roundRect(b.x, b.y, b.w, b.h, 7);
    c.fillStyle = theme.bg; c.fill();
    c.save();
    c.translate(b.x + 4, b.y + 2.2); c.scale(0.8, 0.8);
    drawFlag(c, 0, 0, cleared, theme, alpha);
    c.restore();
    c.globalAlpha = alpha;
    c.strokeStyle = hueOf(d); c.lineWidth = 1;
    c.beginPath(); c.roundRect(b.x, b.y, b.w, b.h, 7); c.stroke();
    c.fillStyle = cleared ? theme.dim : theme.fg; c.font = SESSION_FONT(); c.textAlign = 'left';
    c.fillText(text, b.x + 12.5, b.y + 7.5);
    c.globalAlpha = 1;
  }

  // ---------- pointer

  const at = (e: MouseEvent) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const badgeAt = (p: { x: number; y: number }) => (icons.some((i) => p.x > i.x && p.x < i.x + i.w && p.y > i.y && p.y < i.y + i.h) ? undefined : badges.slice().reverse().find(({ box: b }) => p.x >= b.x - 3 && p.x <= b.x + b.w + 3 && p.y >= b.y - 3 && p.y <= b.y + b.h + 3));
  function nodeAt(p: { x: number; y: number }): string | null {
    let best: string | null = null, near = Infinity;
    for (const id of shown.keys()) {
      const d = drawn.get(id)!, far = Math.hypot(sx(d.x) - p.x, sy(d.y) - p.y);
      if (far < Math.max(sizeOf(d) + 4, 9) && far < near) { best = id; near = far; }
    }
    if (best) { grip = null; return best; }
    const over = (t: Tag) => {
      const dx = p.x - t.cx, dy = p.y - t.cy, cos = Math.cos(t.angle), sin = Math.sin(t.angle);
      return Math.abs(dx * cos + dy * sin) <= t.hw && Math.abs(dy * cos - dx * sin) <= t.hh;
    };
    const kept = gripped();
    if (kept && shown.has(kept.tag.id) && over(kept.tag)) return kept.tag.id;
    const tag = tags.slice().reverse().find(over);
    grip = tag ? { tag, px: p.x, py: p.y, ...cam } : null;
    return tag?.id ?? null;
  }
  function hover(id: string | null) {
    if (id === localHover) return;
    localHover = id;
    onhover?.(id && moreOf(id) !== null ? null : id);
    redraw();
  }

  function down(e: PointerEvent) {
    if (e.button > 1 || (e.button === 0 && e.ctrlKey && (MAC || !picking))) return;
    opening = null;
    dropped = false;   // before the fold marks: a touch the system cancels never comes up
    const p = at(e);
    if (e.button === 0 && badgeAt(p)) return;
    if (e.button === 1) e.preventDefault();
    const pans = spaceHeld && picks.on;
    if (pans) spaceUsed = true;
    if (e.button === 0 && isPick(e) && !pans) boxing = { from: toMap(p, cam), to: p, hit: null };
    const id = e.button === 0 && !pans ? nodeAt(p) : null, d = id ? drawn.get(id)! : null;
    glide = null;
    held = null;
    press = { id, pointer: e.pointerId, ...p, camX: cam.x, camY: cam.y, dx: d ? sx(d.x) - p.x : 0, dy: d ? sy(d.y) - p.y : 0, moved: false, pins: $state.snapshot(pins) as Record<string, Pin>, sim: null };
    canvas.setPointerCapture(e.pointerId);
  }
  function drag(e: PointerEvent) {
    const p = at(e);
    if (!press) {
      const mark = badgeAt(p), id = mark?.id ?? nodeAt(p);
      cursor = resting(id, e);
      over = { id, x: p.x, y: p.y };
      const was = held;
      held = !mark ? null : held?.id === mark.id ? held : { id: mark.id, x: mark.box.x + mark.box.w / 2, y: mark.box.y + 7 };
      if (held !== was) redraw();
      return hover(id);
    }
    if (!press.moved && Math.hypot(p.x - press.x, p.y - press.y) < 4) return;
    press.moved = true;
    if (boxing) { cursor = 'crosshair'; boxing.to = p; redraw(); return; }
    grip = null;   // a dragged item takes its name along
    cursor = 'grabbing';
    before = null;
    const d = press.id ? drawn.get(press.id)! : null;
    if (d && d.t.kind !== 'principle' && d.t.kind !== 'more') {
      if (!press.sim) {
        settling = null;
        move = null;
        press.sim = new MapSimulation(tree!, set, (n) => drawn.get(n.id)!);
      }
      press.pins[d.t.id] = pinAt(d.t, (p.x + press.dx - cam.x) / cam.k, (p.y + press.dy - cam.y) / cam.k);
      applyPins(tree!, press.pins);
      press.sim.rehome();
    } else {
      framing = null;
      cam = { ...cam, x: press.camX + p.x - press.x, y: press.camY + p.y - press.y };
    }
    redraw();
  }
  function up(e: PointerEvent) {
    const was = press;
    press = null;
    if (!was) { if (dropped) { dropped = false; return; } const mark = badgeAt(at(e)); if (mark && e.button === 0) { opening = mark.open ? null : mark.id; onfold?.(mark.id, !mark.open); } return; }
    cursor = resting(was.id, e);
    if (boxing && was.moved) { boxing.to = at(e); endBox(e.altKey); return; }
    boxing = chip = null;
    if (was.sim) {
      laidOut = JSON.stringify([was.pins, set.hold, set.center, set.repel, set.link, set.linkDistance]);
      settling = new MapSimulation(tree!, set);
      onpins?.(was.pins);
      redraw();
    } else if (!was.moved && e.button === 0) { if (was.id && moreOf(was.id) === null && isPick(e)) pickItem(was.id, e.shiftKey); else if (!isPick(e) || (was.id && !e.shiftKey && !isToggle(e))) pick(was.id); }
    else redraw();
  }
  function pick(id: string | null) {
    const branch = id && moreOf(id);
    if (branch) showMore(branch); else if (id && ondetails) ondetails(id); else onselect?.(id);
  }
  function cancelDrag() {
    if (!press) return;
    const dragged = press.sim;
    press = null;
    dropped = true;
    if (boxing) { boxing = chip = null; redraw(); }
    cursor = 'grab';
    if (dragged) {
      applyPins(tree!, $state.snapshot(pins) as Record<string, Pin>);
      settling = new MapSimulation(tree!, set);
      redraw();
    }
  }
  function double(e: MouseEvent) {
    if (isPick(e)) return;   // two picks, not a wish for the card
    const p = at(e), id = badgeAt(p) ? null : nodeAt(p);
    if (id && moreOf(id) === null) ondetails?.(id);
  }
  let menuKeyAt = -Infinity;
  function menu(e: MouseEvent) {
    e.preventDefault();
    if (performance.now() - menuKeyAt < 400) return;   // the key's own event already asked
    const p = at(e);
    const id = badgeAt(p)?.id ?? nodeAt(p);
    onmenu?.(id && (moreOf(id) ?? id), e.clientX, e.clientY);
  }
  function zoomAt(x: number, y: number, by: number) {
    const k = Math.min(4, Math.max(0.15, cam.k * by)), f = k / cam.k;
    glide = opening = null;
    held = framing = null;
    before = null;
    cam = { k, x: x - (x - cam.x) * f, y: y - (y - cam.y) * f };
    redraw();
  }
  function wheel(e: WheelEvent) {
    e.preventDefault();
    if (press) return;
    const p = at(e), px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1);
    zoomAt(p.x, p.y, Math.exp(-Math.max(-160, Math.min(160, px)) * (e.ctrlKey ? 0.01 : 0.0016)));
  }

  // ---------- keys: up to the parent, down into a child, left and right among siblings

  function keys(e: KeyboardEvent) {
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault();
      menuKeyAt = performance.now();
      const d = drawn.get(marked.selected ?? ''), r = canvas.getBoundingClientRect();
      onmenu?.(d ? d.t.id : null, r.left + (d ? sx(d.x) : width / 2), r.top + (d ? sy(d.y) + 12 : height / 2));
      return;
    }
    if (e.key === 'Escape' && press) { e.preventDefault(); cancelDrag(); return; }   // also with the box's modifier held
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const id = marked.selected && shown.has(marked.selected) ? marked.selected : null;
    const act: Record<string, () => void> = {
      ArrowUp: () => go(id, 'up'), ArrowDown: () => go(id, 'down'), ArrowLeft: () => go(id, 'left'), ArrowRight: () => go(id, 'right'),
      Enter: () => id && ondetails?.(id),
      ' ': () => { const v = id && shown.get(id); if (v && v.canOpen) { opening = v.folded > 0 ? v.node.id : null; onfold?.(v.node.id, v.folded > 0); } },
      // Without a drag, Escape belongs to the page: it closes the card, then the panel, then the selection.
      '+': () => zoomAt(width / 2, height / 2, 1.25), '=': () => zoomAt(width / 2, height / 2, 1.25), '-': () => zoomAt(width / 2, height / 2, 0.8),
      '0': fit, z: zoomOutAndBack,
    };
    if (picking && e.key.toLowerCase() === 'x' && id) { e.preventDefault(); pickItem(id, e.shiftKey); return; }
    // In Select mode a short Space picks when it is let go; held, it lets a drag pan.
    if (picks.on && picking && e.key === ' ') { e.preventDefault(); if (!e.repeat) { spaceHeld = true; spaceUsed = false; } return; }
    if (!act[e.key]) return;
    e.preventDefault();
    act[e.key]();
  }
  function keyUp(e: KeyboardEvent) {
    if (e.key !== ' ' || !spaceHeld) return;
    e.preventDefault();
    spaceHeld = false;
    const id = marked.selected;
    if (!spaceUsed && picks.on && id && shown.has(id)) pickItem(id, false);
  }
  /** An arrow key pressed while the card has the keyboard: the same step as on the canvas. */
  export function walk(key: string) {
    const way = ({ ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' } as const)[key];
    if (way) void go(marked.selected && shown.has(marked.selected) ? marked.selected : null, way);
    return !!way;
  }
  async function go(id: string | null, way: 'up' | 'down' | 'left' | 'right') {
    const kids = (parent: MapNode) => parent.children.map((n) => n.id);
    let to: string | null | undefined;
    if (!id) to = (marked.here && shown.has(marked.here) ? marked.here : null) ?? kids(tree!.root).find((k) => shown.has(k));
    else {
      const t = tree!.byId.get(id)!;
      if (way === 'up') {
        to = t.parent?.id;
        while (to && !shown.has(to)) to = tree!.byId.get(to)?.parent?.id;
        if (to) cameFrom.set(to, id);
      } else if (way === 'down') {
        const last = cameFrom.get(id), inIt = () => kids(tree!.byId.get(id) ?? t).filter((k) => shown.has(k));
        if (!inIt().length && shown.get(id)?.canOpen) { onfold?.(id, true); await tick(); }
        const from = inIt();
        to = last && from.includes(last) ? last : from[0];
      } else {
        const row = t.kind === 'principle' ? tree!.nodes.filter((n) => n.kind === 'principle' && shown.has(n.id)).map((n) => n.id) : kids(t.parent!).filter((k) => shown.has(k) && (way === 'right' || moreOf(k) === null));
        to = row[(row.indexOf(id) + (way === 'right' ? 1 : row.length - 1)) % row.length];
      }
    }
    if (!to) return;
    pick(to);
    bringIn(to);
  }
  // Pans only when the node is outside the view or close to its edge.
  function bringIn(id: string) {
    const d = drawn.get(id);
    if (!d) return;
    const target = glide?.to ?? cam, p = goal.get(id) ?? d, x = p.x * target.k + target.x, y = p.y * target.k + target.y;
    const mx = Math.min(140, width / 4), my = Math.min(80, height / 4);
    const dx = Math.max(mx - x, 0) + Math.min(width - mx - x, 0), dy = Math.max(my - y, 0) + Math.min(height - my - y, 0);
    if (dx || dy) glideTo({ ...target, x: target.x + dx, y: target.y + dy });
  }

  /** Pans, never zooms, until the children just unfolded are in view, or as many as fit beside their parent. */
  function bringKids(id: string) {
    const d = drawn.get(id), to = goal.get(id);
    const kids = (tree?.byId.get(id)?.children ?? []).flatMap((kid) => (shown.has(kid.id) ? goal.get(kid.id) ?? [] : []));
    if (!d || !to || !kids.length) return;
    // Where the view ends up when the parent keeps its place on screen while the items move.
    const k = cam.k, held = move?.hold ? drawn.get(move.hold) : null, heldTo = held && goal.get(held.t.id);
    const end = glide?.to ?? { k, x: cam.x + (held && heldTo ? (held.x - heldTo.x) * k : 0), y: cam.y + (held && heldTo ? (held.y - heldTo.y) * k : 0) };
    const between = (n: number, a: number, b: number) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), n));
    const shift = (at: number[], parent: number, size: number, margin: number) =>
      between(between(0, margin - Math.min(...at), size - margin - Math.max(...at)), margin - parent, size - margin - parent);
    const dx = shift(kids.map((p) => p.x * end.k + end.x), to.x * end.k + end.x, width, Math.min(140, width / 4));
    const dy = shift(kids.map((p) => p.y * end.k + end.y), to.y * end.k + end.y, height, Math.min(80, height / 4));
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    if (move) move.hold = null;   // counted in `end` already
    glideTo({ k: end.k, x: end.x + dx, y: end.y + dy });
  }

  // ---------- the view

  function glideTo(to: typeof cam) {
    held = null;
    framing = null;
    if (calm) { cam = to; glide = null; } else glide = { from: { ...cam }, to, at: performance.now() };
    redraw();
  }
  function whole(): typeof cam {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of shown.keys()) {
      const d = drawn.get(id);
      if (!d) continue;
      const p = goal.get(id) ?? d;
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
    }
    if (x0 === Infinity) return cam;
    const padX = Math.min(110, width * 0.1), padY = 30;
    const scale = (px: number, py: number) => Math.min(1.4, Math.max(0.15, Math.min((width - px * 2) / (x1 - x0 || 1), (height - py * 2) / (y1 - y0 || 1))));
    // Close enough for the outer names to be written: leave them room, or stay just below that.
    const named = NAMED_FROM.topic * set.labelZoom;
    let k = scale(padX, padY);
    if (k >= named) k = Math.max(scale(200, 190), Math.min(k, named - 0.01));
    return { k, x: width / 2 - ((x0 + x1) / 2) * k, y: height / 2 - ((y0 + y1) / 2) * k };
  }
  // Principles stand beside the circle, usually outside the view: turning them on
  // shows the whole field, turning them off goes back, or closes the gap they leave.
  let withPrinciples: boolean | null = null;
  type View = { k: number; x: number; y: number };
  let aside: { from: View; to: View; before: View | null; framing: string[] | null } | null = null;
  function framePrinciples(on: boolean) {
    const now = glide?.to ?? cam;
    if (on) {
      const kept = { from: { ...now }, before, framing }, to = whole();
      fit();
      aside = { ...kept, to };
      return;
    }
    const back = aside;
    aside = null;
    if (back && back.to.k === now.k && back.to.x === now.x && back.to.y === now.y) {
      glideTo(back.from);
      ({ before, framing } = back);
    } else if (tree?.nodes.some((n) => { const x = n.hx * now.k + now.x, y = n.hy * now.k + now.y; return n.kind === 'principle' && x > 0 && x < width && y > 0 && y < height; })) fit();
  }
  /** Shows everything that is drawn. */
  export function fit() { before = null; glideTo(whole()); }
  /** Puts an item in the middle, close enough to read the names around it. */
  export function centerOn(id: string) {
    const d = drawn.get(standsFor(id) ?? '');
    if (!d) return;
    before = null;
    const k = Math.max(cam.k, 0.95), p = goal.get(d.t.id) ?? d;
    glideTo({ k, x: width / 2 - p.x * k, y: height / 2 - p.y * k });
  }
  // A view that holds an item's whole path, names included, and leaves as little empty space as that allows.
  function pathView(ids: string[]) {
    const spots = ids.flatMap((id) => graph.pathUp(id).steps).flatMap((s) => { const d = drawn.get(standsFor(s.id) ?? ''); return d ? [goal.get(d.t.id) ?? d] : []; });
    if (!spots.length) return null;
    const range = (v: number[]) => [Math.min(...v), Math.max(...v)] as const;
    const all = [...shown.keys()].flatMap((n) => { const d = drawn.get(n); return d ? [goal.get(n) ?? d] : []; });
    const [x0, x1] = range(spots.map((p) => p.x)), [y0, y1] = range(spots.map((p) => p.y));
    const marginX = Math.min(200, width * 0.22), marginY = Math.min(90, height * 0.2);
    const k = Math.min(1.1, Math.max(ids.length > 1 ? 0.15 : 0.3, Math.min((width - marginX * 2) / (x1 - x0 || 1), (height - marginY * 2) / (y1 - y0 || 1))));
    const offset = (from: number, to: number, first: number, last: number, size: number, margin: number) => {
      const clamp = (v: number, low: number, high: number) => (low > high ? (low + high) / 2 : Math.max(low, Math.min(high, v)));
      const filled = clamp(size / 2 - ((from + to) / 2) * k, size - last * k - margin, margin - first * k);
      return clamp(filled, margin - from * k, size - margin - to * k);
    };
    const [ax, bx] = range(all.map((p) => p.x)), [ay, by] = range(all.map((p) => p.y));
    return { k, x: offset(x0, x1, ax, bx, width, marginX), y: offset(y0, y1, ay, by, height, marginY) };
  }
  /** Frames an item with everything above it, up to its domain. */
  export function framePath(id: string) { frameThem([id]); }
  /** Frames several items together, such as every step of a roadmap. */
  /** `whole`: every one of them must be seen, so the legend folds in a wide window too. */
  export function frameAll(ids: string[], whole = false) { frameThem(ids, whole); }
  let legend = $state<MapLegend>();
  function frameThem(ids: string[], whole = false) {
    if (whole || width < 800) legend?.fold();   // open, it would cover what the reader is taken to
    const view = width ? pathView(ids) : null;
    if (view) { before = null; glideTo(view); }
    framing = ids;
  }
  /** Where an item is drawn, in px from the canvas box; null when it is not. */
  export function placeOf(id: string) {
    const d = drawn.get(standsFor(id) ?? '');
    return d ? { x: d.x * cam.k + cam.x, y: d.y * cam.k + cam.y, r: sizeOf(d) } : null;
  }
  /** The view now, and back to one kept earlier. In window coordinates: the canvas may have moved in between. */
  export const measured = () => width > 0;   // before that there is no view to keep
  export function view(): View { const v = glide?.to ?? cam; return { k: v.k, x: v.x + left, y: v.y + top }; }
  export function returnTo(to: View) { before = framing = null; glideTo({ k: to.k, x: to.x - left, y: to.y - top }); }
  /** Out to the whole field; asked again, back to exactly where the reader was. */
  export function zoomOutAndBack() {
    const back = before, now = glide?.to ?? cam;
    if (back) { glideTo(back); before = null; } else { glideTo(whole()); before = { ...now }; }
  }

  function measure() {
    const r = box.getBoundingClientRect(), first = !width, ratio = window.devicePixelRatio || 1;
    if (!r.width || !r.height) return;
    held = null;
    const again = framing;
    // Keep every node where it is on the screen, even when the left edge is what moved.
    if (!first) {
      const moved = (v: View) => ({ ...v, x: v.x + left - r.left, y: v.y + top - r.top });
      cam = moved(cam);
      if (glide) glide = again ? null : { ...glide, from: moved(glide.from), to: moved(glide.to) };
    }
    ({ width, height, left, top } = r);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    if (first) {
      if (goal.size) openView();
    }
    if (again) cam = pathView(again) ?? cam;
    if (frame) cancelAnimationFrame(frame);
    step(performance.now());     // same frame, so a resize never flashes empty
  }
  // The first view: around the selected item, or everything when none is selected.
  function openView() {
    cam = whole();
    const start = drawn.get(marked.selected ?? '');
    if (start) { framing = [start.t.id]; cam = pathView(framing) ?? cam; }
  }
  function readTheme() {
    const css = getComputedStyle(box), get = (name: string, other: string) => css.getPropertyValue(name).trim() || other;
    const bg = get('--bg', '#1e1e1e');
    const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    probe.fillStyle = bg;
    probe.fillRect(0, 0, 1, 1);
    const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
    dark = r * 0.3 + g * 0.6 + b * 0.1 < 128;
    theme = {
      bg, dark, font: css.fontFamily, fg: get('--fg', dark ? '#d0d0d0' : '#1f2328'), dim: get('--dim', dark ? '#a0a0a0' : '#59636e'),
      line: dark ? '#565c66' : '#b4bac3', accent: get('--accent', dark ? '#58a6ff' : '#0969da'), warm: get('--warm', dark ? '#e58520' : '#b35900'),
    };
    redraw();
  }

  onMount(() => {
    const still = matchMedia('(prefers-reduced-motion: reduce)'), scheme = matchMedia('(prefers-color-scheme: dark)');
    calm = still.matches;
    readTheme();
    const size = new ResizeObserver(measure);
    size.observe(box);
    const look = new MutationObserver(readTheme);
    for (let el: HTMLElement | null = box.parentElement; el; el = el.parentElement) look.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    scheme.addEventListener('change', readTheme);
    canvas.addEventListener('wheel', wheel, { passive: false });
    return () => {
      size.disconnect();
      look.disconnect();
      scheme.removeEventListener('change', readTheme);
      cancelAnimationFrame(frame);
    };
  });
</script>

<svelte:window onkeydown={modifierKey} onkeyup={modifierKey} onblur={() => modifier(noKeys)} />
<div class="map" bind:this={box}>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions, a11y_no_interactive_element_to_noninteractive_role -->
  <canvas
    bind:this={canvas} tabindex="0" role="application" style:cursor
    aria-label="Map of everything to learn. Arrow up goes to the parent, down into a branch, left and right to its neighbours. Space folds, Enter shows details, x picks, Shift+x adds everything in a branch."
    onpointerdown={down} onpointermove={drag} onpointerup={up} onpointercancel={cancelDrag}
    onpointerleave={() => { over = null; if (!press) { held = grip = null; hover(null); } }}
    ondblclick={double} oncontextmenu={menu} onkeydown={keys} onkeyup={keyUp} onblur={() => (spaceHeld = false)}
  ></canvas>
  {#if tally && over && !chip && cursor !== 'grabbing'}<span class="chip" style:left="{over.x + 14}px" style:top="{over.y + 18}px">{tally}</span>{/if}
  {#if chip}<span class="chip" style:left="{chip.x}px" style:top="{chip.y}px">{chip.text}</span>{/if}
  {#if away && onhere}
    <button type="button" class="away" style:left="{away.x}px" style:top="{away.y}px" title="Your current exercise is outside this view. Show it (h)" onclick={onhere}>
      <i class="codicon codicon-arrow-right" style:transform="rotate({away.angle}rad)" aria-hidden="true"></i>You are here
    </button>
  {/if}
  {#if theme}{#key theme}<MapLegend bind:this={legend} {graph} look={theme} ink={HUES[dark ? 'dark' : 'light'][0]} heat={!!practice} any={!!practice?.size} session={!!session} picked={!!pickState} would={!!rings?.size} left={!!leftIn} />{/key}{/if}
  <span class="spoken" aria-live="polite">{spoken}</span>
</div>

<style>
  .map { position: relative; width: 100%; height: 100%; min-width: 0; min-height: 0; overflow: hidden; background: var(--bg, #1e1e1e); }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; user-select: none; }
  canvas:focus { outline: none; }
  canvas:focus-visible { box-shadow: inset 0 0 0 2px var(--accent, #58a6ff); }
  .chip { position: absolute; max-width: 240px; padding: 3px 8px; border: 1px solid var(--line, #444); border-radius: 4px; background: var(--bg, #1e1e1e); color: var(--fg, #ddd); font-size: 12px; pointer-events: none; }
  .spoken { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .away { position: absolute; transform: translate(-50%, -50%); display: flex; align-items: center; gap: 5px; padding: 3px 9px; border: 1px solid var(--accent, #58a6ff); border-radius: 12px; background: var(--bg, #1e1e1e); color: var(--fg, #d0d0d0); font: inherit; font-size: 12px; white-space: nowrap; cursor: pointer; }
</style>
