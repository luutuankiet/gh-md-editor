// Exercises picked in the list, to make a focus session from. One set for every
// grouping, by `ex:` id, so an exercise shown in two places counts once.
// Kept while the window lives; a reload starts empty.

import { fleet, home } from './exercises-home.svelte';
import { map } from './map-store.svelte';
import type { LearningGraph } from './learning-graph';

type Kept = { ids: ReadonlySet<string>; left: readonly string[]; on: boolean; last: string };
let now = $state.raw<Kept>({ ids: new Set(), left: [], on: false, last: '' });

export const picks = {
  get ids() { return now.ids; },
  /** Left out when a parent or a range was picked: done, skipped or archived. */
  get left() { return now.left; },
  /** Select mode: a plain click picks. */
  get on() { return now.on; },
  /** Every row shows its checkbox. */
  get showing() { return now.on || now.ids.size > 0 || now.left.length > 0; },
};
export const snapshot = () => now;
export const restore = (to: Kept) => { now = to; };
export const clearPicks = () => { now = { ids: new Set(), left: [], on: false, last: '' }; };
export const selectMode = (on: boolean) => { now = { ...now, on }; };
export const includeLeft = () => { now = { ...now, ids: new Set([...now.ids, ...now.left]), left: [] }; };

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

/** 'all' ignores what a parent leaves out, unless there is nothing else under it. */
export function pickedOf(leaves: string[]): 'all' | 'some' | 'none' {
  const finished = over;
  let [picked, todo, todoPicked] = [0, 0, 0];
  for (const id of leaves) {
    const has = now.ids.has(id);
    if (has) picked++;
    if (!finished.has(id)) { todo++; if (has) todoPicked++; }
  }
  if (!picked) return 'none';
  return (todo ? todoPicked === todo : picked === leaves.length) ? 'all' : 'some';
}
function add(ids: string[], last: string) {
  const all = new Set([...now.ids, ...ids]);
  now = { ...now, ids: all, left: now.left.filter((id) => !all.has(id)), last };
}
function addUnder(leaves: string[], last: string) {
  const finished = over;  // read once: in a click handler every read checks all its sources again
  const left = new Set([...now.left, ...leaves.filter((id) => finished.has(id))]);
  now = { ...now, left: [...left] };
  add(leaves.filter((id) => !finished.has(id)), last);
}
function takeOut(ids: string[], last: string) {
  const gone = new Set(ids);
  now = { ...now, ids: new Set([...now.ids].filter((id) => !gone.has(id))), left: now.left.filter((id) => !gone.has(id)), last: gone.has(now.last) || now.last === last ? '' : now.last };
}

/** Every exercise under a node, archived ones too, in the order the outline lists them. */
export function leavesUnder(graph: LearningGraph, id: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    const n = graph.node(at);
    if (n?.kind === 'exercise') { out.push(at); return; }
    for (const kid of graph.children(at)) walk(kid);
  };
  walk(id);
  return out;
}

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const PICK_KEY = MAC ? 'Cmd' : 'Ctrl';
// On macOS Ctrl click is a right click, and stays one.
const isToggle = (e: MouseEvent) => (MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey);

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
    if (row.dataset.pick) { if (now.ids.has(key)) takeOut([key], key); else add([key], key); return; }
    const leaves = leavesOf(key);
    if (pickedOf(leaves) === 'all') takeOut(leaves, key); else addUnder(leaves, key);
  }
  function extend(row: HTMLElement) {
    const key = keyOf(row);
    if (!row.dataset.pick) { addUnder(leavesOf(key), key); return; }
    const rows = [...list.querySelectorAll<HTMLElement>('[data-pick], [data-pick-parent]')];
    const to = rows.indexOf(row);
    const from = rows.findIndex((r) => keyOf(r) === now.last);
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
    else if (isToggle(e) || onBox || (now.on && !(row.dataset.pickParent && t.closest('i.fold, .chev')))) toggle(row);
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
    else if (e.key === ' ' && now.on && e.target === row) toggle(row);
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
