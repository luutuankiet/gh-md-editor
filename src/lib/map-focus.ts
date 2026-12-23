// Focus sessions from an item of the Map: what would be queued, and the changes with
// their undo. The preview card and the right-click menu both read this.
import type { GraphNode, LearningGraph } from './learning-graph';
import { focus, putBack, resumeFocus, sessionFor, setFocusItems, startFocus, undoStart, type FocusSession, type FocusSource } from './focus.svelte';

export type FocusScope = {
  left: string[];                 // not done, not skipped, not archived, in the Map's order
  add: string[];                  // left, and not in the active session yet
  queued: string[];               // left, and in the active session
  skipped: number; archived: number;  // not done, and kept out of the queue
  active: FocusSession | null;
  own: boolean;                   // the active session was made from this item
  waiting: FocusSession | null;   // an unfinished session made from this item earlier, not the active one
};

/** The exercises under an item, each once. What is marked Skip, itself or by a branch inside the item, only counts with `skips`. */
function exercisesIn(graph: LearningGraph, node: GraphNode, skips: boolean): GraphNode[] {
  const found = new Map<string, GraphNode>();
  const seen = new Set<string>([node.id]);
  const visit = (id: string) => {
    const at = graph.node(id);
    if (!at || seen.has(id)) return;
    seen.add(id);
    if (at.progress === 'skip' && !skips) return;
    if (at.kind === 'exercise') { found.set(id, at); return; }
    graph.children(id).forEach(visit);
  };
  if (node.kind === 'exercise') return [node];
  const route = graph.route(node.id);
  if (route) { route.steps.forEach((s) => visit(s.id)); route.exercises.filter((id) => skips || !skippedAbove(graph, id)).forEach(visit); }
  else if (node.kind === 'principle') graph.links(node.id).filter((e) => e.to === node.id).forEach((e) => visit(e.from));
  else graph.children(node.id).forEach(visit);
  return [...found.values()];
}
const skippedAbove = (graph: LearningGraph, id: string) => graph.pathUp(id).steps.some((s) => graph.node(s.id)?.progress === 'skip');

const sourceOf = (node: GraphNode): FocusSource => (node.kind === 'roadmap'
  ? { kind: 'roadmap', id: node.id.replace(/^roadmap:/, '') } : { kind: 'node', id: node.id });

/** Null when focus is not offered: nothing inside, or a server without sessions. */
export function focusScope(graph: LearningGraph, node: GraphNode): FocusScope | null {
  if (!focus.loaded || !focus.available) return null;
  const inside = exercisesIn(graph, node, true);
  if (!inside.length) return null;
  const all = inside.filter((n) => n.state !== 'done');
  const kept = exercisesIn(graph, node, false).filter((n) => n.state !== 'done');
  const left = kept.filter((n) => !n.archived).map((n) => n.id);
  const active = (focus.active && focus.sessions[focus.active]) || null;
  const inQueue = new Set(active?.items);
  const earlier = sessionFor(sourceOf(node));
  return { skipped: all.length - kept.length, archived: kept.length - left.length, left, active, own: !!active && earlier?.id === active.id, add: left.filter((id) => !inQueue.has(id)), queued: left.filter((id) => inQueue.has(id)),
    waiting: earlier && earlier.id !== active?.id ? earlier : null };
}

export type FocusAct = 'start' | 'add' | 'remove';
export type FocusEntry = { act: FocusAct; label: string; title: string; lead?: boolean };  // lead: the one filled button
/** Why the counts of done and queued do not add up to all; empty when they do. */
function leftOut({ skipped, archived }: FocusScope): string {
  if (!skipped && !archived) return '';
  const what = [skipped && `${skipped} skipped`, archived && `${archived} archived`].filter(Boolean).join(' and ');
  return ` ${what} ${skipped + archived === 1 ? 'one' : 'ones'} left out.`;
}
export function focusEntries(scope: FocusScope | null, node: GraphNode): FocusEntry[] {
  if (!scope?.left.length) return [];
  const { active, own, waiting, left, add, queued } = scope;
  const entries: FocusEntry[] = [], lead = !active && node.kind !== 'exercise', out = leftOut(scope);
  if (active && add.length) entries.push({ act: 'add', label: `Add to focus (${add.length})`, title: `Adds ${count(add.length)} to "${active.title}".${out}` });
  if (waiting) entries.push({ act: 'start', label: 'Resume focus', lead, title: `Go back to the session "${waiting.title}".${active ? ` "${active.title}" is kept, and you can resume it later.` : ''}` });
  // Made from this item, or holding just this item: starting again would change nothing and still say it did.
  else if (!active || (!own && (add.length || active.items.length > left.length))) entries.push({ act: 'start', label: `Start focus (${left.length})`, lead, title: `A new session with the ${count(left.length)} left here.${out}${active ? ` "${active.title}" is kept, and you can resume it later.` : ''}` });
  if (active && queued.length) entries.push({ act: 'remove', label: `Take out (${queued.length})`, title: `Takes ${count(queued.length)} out of "${active.title}"` });
  return entries;
}
export const count = (n: number) => `${n} ${n === 1 ? 'exercise' : 'exercises'}`;

/** Said beside the buttons; empty when they say enough. */
export function focusLine(scope: FocusScope | null, node: GraphNode): string {
  if (!scope) return '';
  if (!scope.left.length) return node.kind === 'exercise' ? '' : `Nothing left to queue here.${leftOut(scope)}`;
  if (!scope.queued.length) return '';
  return node.kind === 'exercise' ? 'In your focus session' : `${scope.queued.length} of ${scope.left.length} left are in your focus session`;
}

export type FocusDone = { text: string; undo: () => Promise<void>;
  /** After a start over another session: makes that one active again and keeps the new one. */
  back?: { label: string; run: () => Promise<FocusDone> } };

/** After a start over another session: the earlier one is active again, and the new one is kept. */
export const backTo = (old: FocusSession, session: FocusSession): FocusDone['back'] => ({ label: `Go back to ${old.title}`, run: async () => {
  await resumeFocus(old.id);
  return { text: `Working on "${old.title}" again. "${session.title}" is kept.`, undo: () => undoStart(old.id, session.id, false) };
} });

/** Does it, and answers with what to say and how to undo it. */
export async function runFocus(act: FocusAct, scope: FocusScope, node: GraphNode): Promise<FocusDone> {
  if (act === 'start') {
    const before = focus.active, made = !scope.waiting;
    const { session } = await startFocus(sourceOf(node), node.title, scope.left);
    const old = made ? scope.active : null;
    return { text: made ? `Focus started with ${count(scope.left.length)}.${leftOut(scope)}${old ? ` "${old.title}" is kept.` : ''}` : `Working on "${session.title}" again.`, undo: () => undoStart(session.id, before, made),
      back: old ? backTo(old, session) : undefined };
  }
  const { id, items } = scope.active!;
  const chosen = new Set(act === 'add' ? scope.add : scope.queued);
  if (act === 'add') {
    await setFocusItems(id, [...items, ...scope.add]);
    return { text: `${chosen.size} added to "${scope.active!.title}".${leftOut(scope)}`, undo: async () => { await setFocusItems(id, (focus.sessions[id]?.items ?? []).filter((x) => !chosen.has(x))); } };
  }
  await setFocusItems(id, items.filter((x) => !chosen.has(x)));
  return { text: `Took ${count(chosen.size)} out of "${scope.active!.title}".`, undo: () => putBack(id, items, chosen) };
}
