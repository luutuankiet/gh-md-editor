// Exercises picked in the list, to make a focus session from. One set for every
// grouping, by `ex:` id, so an exercise shown in two places counts once.
// Kept in this browser: a reload keeps the picks, and tabs of one address share them.

import { fleet, home } from './exercises-home.svelte';
import { map } from './map-store.svelte';
import { UNPLACED_ID, type LearningGraph } from './learning-graph';
import { exercisesIn } from './select-index';
import { bringIn, BY_HAND, byGroup, inOrderOf, pack, PICK_LIMIT, rulesOf, takeAway, unpack, withoutRule, type PickedBy } from './pick-set';

/** `ordered`: the reader moved something, so `picked` itself is the order. Until then it follows the list.
 *  `rules`: in the order they were added, which `picked` cannot tell once it is reordered. */
type Kept = { picked: PickedBy; left: readonly string[]; name: string | null; ordered: boolean; rules: readonly string[] };
const NONE: Kept = { picked: new Map(), left: [], name: null, ordered: false, rules: [] };
const KEY = 'gmd.learn.picks';
const DAY_MS = 86_400_000, SAVE_MS = 200, UNDO_STEPS = 50;

function read() {
  try { return unpack(localStorage.getItem(KEY)); } catch { return null; }  // storage refused
}
const saved = read();
let now = $state.raw<Kept>(saved ?? NONE);
let on = $state(false);
let turn = $state(0);
const setMode = (to: boolean) => { if (to !== on) turn++; on = to; };
let last = '';                                  // where a Shift range starts
let undo = $state.raw<readonly Kept[]>([]);     // this tab only
let told = $state.raw<{ text: string } | null>(null);
/** The draft found at load was more than a day old: the panel opens folded. */
export const oldDraft = !!saved && Date.now() - saved.at > DAY_MS;

export const picks = {
  get ids() { return now.picked; },
  /** Left out when a parent or a range was picked: done, skipped or archived. */
  get left() { return now.left; },
  /** The name typed for the session, null while the suggested one stands. */
  get name() { return now.name; },
  /** The reader moved something: `ids` is in their order, group by group. */
  get ordered() { return now.ordered; },
  /** The rules that brought something in, in the order they were added. */
  get rules() { return rulesOf(now.picked, now.rules); },
  /** Select mode: a plain click picks. */
  get on() { return on; },
  /** Goes up each time Select mode starts or ends. */
  get turn() { return turn; },
  /** Every row shows its checkbox. */
  get showing() { return on || now.picked.size > 0 || now.left.length > 0; },
  get canUndo() { return undo.length > 0; },
  /** Why the last gesture did not do all it was asked. */
  get told() { return told; },
};

let timer: ReturnType<typeof setTimeout> | undefined;
function save() {
  if (timer === undefined) return;
  clearTimeout(timer);
  timer = undefined;
  try { localStorage.setItem(KEY, pack({ ...now, at: Date.now() })); } catch { /* works from memory */ }
}
function set(to: Kept) {
  now = to;
  clearTimeout(timer);
  timer = setTimeout(save, SAVE_MS);
}
/** A change the reader can undo. */
function change(to: Partial<Kept>) {
  undo = [...undo.slice(1 - UNDO_STEPS), now];
  told = null;
  const next = { ...now, ...to };
  next.rules = rulesOf(next.picked, now.rules);
  if (!next.picked.size) next.ordered = false;
  // Before the topics are loaded every group is a set, which would mix up the topics.
  else if (next.ordered && (map.loaded || map.graph)) next.picked = byGroup(next.picked, groupOf);
  set(next);
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', save);
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY && e.key !== null) return;
    clearTimeout(timer);
    timer = undefined;
    [now, undo, last, told] = [read() ?? NONE, [], '', null];
  });
}

export const snapshot = () => now;
export const restore = (to: Kept) => { undo = []; set(to); };
/** Empty after a session was made of them: that has its own Undo. */
export const finishPicks = () => { setMode(false); [last, told] = ['', null]; restore(NONE); };
export const clearPicks = () => { last = ''; change(NONE); };
export function undoPicks() {
  const before = undo.at(-1);
  if (!before) return;
  undo = undo.slice(0, -1);
  // The count stays the same, so nothing else would say that this did something.
  told = sameButMoved(before, now) ? { text: 'Order put back.' } : null;
  set(before);
}
function sameButMoved(a: Kept, b: Kept) {
  if (a.picked.size !== b.picked.size || ![...a.picked.keys()].every((id) => b.picked.has(id))) return false;
  return a.ordered !== b.ordered || a.ordered && [...a.picked.keys()].join('\n') !== [...b.picked.keys()].join('\n');
}
/** The reader's own order, as one step to undo. */
export const orderPicks = (ids: readonly string[]) => change({ picked: inOrderOf(now.picked, ids), ordered: true });
/** Back to the order of the list. */
export const resetOrder = () => change({ ordered: false });
export const namePicks = (name: string | null) => { if (name !== now.name) set({ ...now, name }); };
export const selectMode = setMode;
/** For the panel: takes these out, wherever they were picked. */
export const takeOutPicks = (ids: string[]) => takeOut(ids, '');
export const includeLeft = () => add(now.left, last);
/** For a box on the Map: these come in by hand and `leftOut` is noted as left out, as one step to undo. */
export function addPicks(ids: readonly string[], leftOut: readonly string[] = []) {
  const left = new Set([...now.left, ...leftOut.filter((id) => !now.picked.has(id))]);
  if (left.size === now.left.length && ids.every((id) => now.picked.get(id)?.includes(BY_HAND))) return;
  add(ids, last, BY_HAND, [...left]);
}
/** For the rule line: what a rule brought in goes, unless another rule or the reader brought it in too. */
export const addByRule = (ids: string[], rule: string) => add(ids, last, rule);
export const dropRule = (rule: string) => change({ picked: withoutRule(now.picked, rule) });

export const pickId = (e: { topic: string; name: string }) => `ex:${e.topic}/${e.name}`;

// Finished on any host, archived, or under a topic or skill the reader skipped.
const over = $derived.by(() => {
  const ids = new Set<string>();
  for (const e of [...home.items, ...fleet.exercises, ...fleet.local]) if (e.state === 'done') ids.add(pickId(e));
  const graph = map.graph;
  for (const n of graph?.nodes ?? []) {
    if (n.kind !== 'exercise') continue;
    if (n.state === 'done' || n.archived || graph!.upward(n.id).some((up) => graph!.node(up)?.progress === 'skip')) ids.add(n.id);
  }
  return ids;
});
/** Done on any host, skipped or archived: what picking a parent leaves out. Read it once, then ask the set. */
export const finishedIds = (): ReadonlySet<string> => over;

/** 'all' ignores what a parent leaves out, unless there is nothing else under it. */
export function pickedOf(leaves: string[]): 'all' | 'some' | 'none' {
  const finished = over;
  let [picked, todo, todoPicked] = [0, 0, 0];
  for (const id of leaves) {
    const has = now.picked.has(id);
    if (has) picked++;
    if (!finished.has(id)) { todo++; if (has) todoPicked++; }
  }
  if (!picked) return 'none';
  return (todo ? todoPicked === todo : picked === leaves.length) ? 'all' : 'some';
}
function add(ids: readonly string[], from: string, by = BY_HAND, left = now.left) {
  const { picked, full } = bringIn(now.picked, ids, by);
  change({ picked, left: left.filter((id) => !picked.has(id)) });
  last = from;
  if (full) told = { text: `A focus session holds ${PICK_LIMIT.toLocaleString('en')} exercises. ${full.toLocaleString('en')} did not fit.` };
}
function addUnder(leaves: string[], from: string) {
  const finished = over;  // read once: in a click handler every read checks all its sources again
  if (!leaves.length) { told = { text: `No exercises in "${map.graph?.node(from)?.title ?? 'this group'}".` }; return; }
  add(leaves.filter((id) => !finished.has(id)), from, BY_HAND, [...new Set([...now.left, ...leaves.filter((id) => finished.has(id))])]);
}
/** The group the pick panel lists an exercise in: its closest topic, else its set. */
function groupOf(id: string): string {
  const graph = map.graph, up = graph?.node(id) ? graph.upward(id) : [];
  return up.find((at) => at !== UNPLACED_ID && graph!.node(at)?.kind === 'topic') ?? `set:${id.slice(3).split('/')[0]}`;
}
// A group taken out whole takes its left out ones along: `Include` would bring the group back.
function takeOut(ids: string[], from: string) {
  const gone = new Set(ids), picked = takeAway(now.picked, gone);
  let left = picked.size ? now.left.filter((id) => !gone.has(id)) : [];
  if (left.length) {
    const had = new Set([...now.picked.keys()].map(groupOf)), has = new Set([...picked.keys()].map(groupOf));
    left = left.filter((id) => { const group = groupOf(id); return has.has(group) || !had.has(group); });
  }
  change({ picked, left });
  if (gone.has(last) || last === from) last = '';
}

/** For the Map. `leaves`: what a parent brings, null for an exercise. `hidden`: how many of them its filter hides. */
export function togglePick(id: string, leaves: string[] | null, hidden = 0) {
  if (!leaves) { if (now.picked.has(id)) takeOut([id], id); else add([id], id); }
  else if (leaves.length && pickedOf(leaves) === 'all') takeOut(leaves, id);
  else pickUnder(id, leaves, hidden);
}
/** Only adds. `between`: the exercises from the last pick to this one, or null. */
export function extendPick(id: string, leaves: string[] | null, between: (last: string) => string[] | null, hidden = 0) {
  if (leaves) { pickUnder(id, leaves, hidden); return; }
  const range = last ? between(last) : null;
  if (range) addUnder(range, id); else add([id], id);
}
function pickUnder(id: string, leaves: string[], hidden: number) {
  if (!leaves.length && hidden) told = { text: `Filter on: ${hidden === 1 ? '1 exercise here is' : `${hidden.toLocaleString('en')} exercises here are`} hidden.` };
  else addUnder(leaves, id);
}

// Every parent on screen asks again after each pick, and a graph never changes once built.
const leavesOfGraph = new WeakMap<LearningGraph, Map<string, string[]>>();
/** Every exercise under a node, archived ones too, in the order the outline lists them. Do not change the array. */
export function leavesUnder(graph: LearningGraph, id: string): string[] {
  let known = leavesOfGraph.get(graph);
  if (!known) leavesOfGraph.set(graph, known = new Map());
  let ids = known.get(id);
  if (!ids) {
    const node = graph.node(id);
    known.set(id, ids = node ? exercisesIn(graph, node, true).map((n) => n.id) : []);
  }
  return ids;
}

/** Every exercise, in the order the outline lists them. */
export function outlineOrder(graph: LearningGraph): string[] {
  const roots = graph.nodes.map((n) => n.id).filter((id) => id !== UNPLACED_ID && graph.upward(id).length === 1);
  return [...roots, UNPLACED_ID].flatMap((id) => leavesUnder(graph, id));
}

/** How much of a parent is picked, by the rule of its tick box. Null when it holds no exercise. */
export function pickedLine(leaves: readonly string[]): string | null {
  if (!leaves.length) return null;
  const counted = leaves.filter((id) => !over.has(id) || now.picked.has(id));
  return `${counted.filter((id) => now.picked.has(id)).length} of ${counted.length} picked`;
}
/** A button that does what `togglePick` does with the same `leaves` and `hidden`. */
export type PickEntry = { label: string; title: string; out: boolean; off: string | null };
export function pickEntry(title: string, id: string, leaves: string[] | null, hidden = 0): PickEntry {
  const entry = (label: string, tip: string, out = false, off: string | null = null): PickEntry => ({ label, title: `${tip} (x)`, out, off });
  if (!leaves) return now.picked.has(id) ? entry('Take out of picked', 'Takes it out of the picks', true) : entry('Pick', 'Picks it for a focus session');
  if (!leaves.length) return entry('Pick', '', false, hidden ? 'Hidden by the filter' : `No exercises in "${title}"`);
  const finished = over;
  if (pickedOf(leaves) === 'all') return entry(`Take out of picked (${leaves.filter((one) => now.picked.has(one)).length})`, 'Takes everything in here out of the picks', true);
  const adds = leaves.filter((one) => !finished.has(one) && !now.picked.has(one)).length;
  return entry(`Pick (${adds})`, adds ? 'Picks what is left to do in here' : 'Everything in here is done, skipped or archived. The panel can include it');
}

export const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const PICK_KEY = MAC ? 'Cmd' : 'Ctrl';
// On macOS Ctrl click is a right click, and stays one.
export const isToggle = (e: { ctrlKey: boolean; metaKey: boolean }) => (MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey);

/**
 * The gestures, as one set of listeners on the list. A row says what it is with
 * `data-pick` (an exercise id) or `data-pick-parent` (a key `leavesOf` knows).
 * They run before the row's own click, and stop it only when they picked.
 */
export function pickGestures(list: HTMLElement, leavesOf: (key: string) => string[]) {
  const rowOf = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>('[data-pick], [data-pick-parent]');
  const keyOf = (row: HTMLElement) => row.dataset.pick ?? row.dataset.pickParent!;
  function toggle(row: HTMLElement) {
    const key = keyOf(row);
    if (row.dataset.pick) { if (now.picked.has(key)) takeOut([key], key); else add([key], key); return; }
    const leaves = leavesOf(key);
    if (pickedOf(leaves) === 'all') takeOut(leaves, key); else addUnder(leaves, key);
  }
  function extend(row: HTMLElement) {
    const key = keyOf(row);
    if (!row.dataset.pick) { addUnder(leavesOf(key), key); return; }
    const rows = [...list.querySelectorAll<HTMLElement>('[data-pick], [data-pick-parent]')];
    const to = rows.indexOf(row);
    const from = rows.findIndex((r) => keyOf(r) === last);
    if (from < 0 || from === to) { add([key], key); return; }
    // A folded parent inside the range stands for everything under it.
    const folded = (r: HTMLElement) => (r.matches('[aria-expanded]') ? r : r.querySelector('[aria-expanded]'))?.getAttribute('aria-expanded') === 'false';
    const between = rows.slice(Math.min(from, to), Math.max(from, to) + 1);
    addUnder(between.flatMap((r) => r.dataset.pick ?? (folded(r) ? leavesOf(keyOf(r)) : [])), key);
  }
  // The row's own buttons, links and card text keep their clicks.
  function isRowClick(e: Event) {
    const control = (e.target as HTMLElement).closest('a, button, input, select, summary, .body, .acts, [role=menu]');
    return !control || !list.contains(control) || control.matches('.pickbox, .title, .fold');
  }
  function click(e: MouseEvent) {
    const row = rowOf(e);
    if (!row || e.altKey || (MAC && e.ctrlKey) || !isRowClick(e)) return;
    const t = e.target as HTMLElement;
    const onBox = !!t.closest('.pickbox');
    if (e.shiftKey) extend(row);
    else if (isToggle(e) || onBox || (on && !(row.dataset.pickParent && t.closest('i.fold, .chev')))) toggle(row);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  // Shift click would select the text between two rows.
  const down = (e: MouseEvent) => { if (e.shiftKey && rowOf(e) && isRowClick(e)) e.preventDefault(); };
  function key(e: KeyboardEvent) {
    const row = rowOf(e);
    if (!row || e.ctrlKey || e.metaKey || e.altKey || !isRowClick(e) || (e.target as HTMLElement).closest('input, textarea, select')) return;
    if (e.key.toLowerCase() === 'x') { if (e.shiftKey) extend(row); else toggle(row); }
    else if (e.key === ' ' && on && e.target === row) toggle(row);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  list.addEventListener('click', click, true);
  list.addEventListener('mousedown', down, true);
  list.addEventListener('keydown', key, true);
  return {
    update(next: (key: string) => string[]) { leavesOf = next; },
    destroy() {
      list.removeEventListener('click', click, true);
      list.removeEventListener('mousedown', down, true);
      list.removeEventListener('keydown', key, true);
    },
  };
}
