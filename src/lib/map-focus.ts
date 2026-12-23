// Focus sessions from an item of the Map: what would be queued, and the changes with
// their undo. The preview card and the right-click menu both read this.
import type { GraphNode, LearningGraph } from './learning-graph';
import { focus, putBack, sessionFor, setFocusItems, startFocus, undoStart, type FocusSession, type FocusSource } from './focus.svelte';

export type FocusScope = {
  all: number;                    // exercises inside, the item itself for an exercise
  left: string[];                 // not done, not skipped, not archived, in the Map's order
  add: string[];                  // left, and not in the active session yet
  queued: string[];               // left, and in the active session
  active: FocusSession | null;
  waiting: FocusSession | null;   // an unfinished session made from this item earlier, not the active one
};

/** The exercises under an item, each once. A branch marked Skip inside it is left out. */
function exercisesIn(graph: LearningGraph, node: GraphNode): GraphNode[] {
  const found = new Map<string, GraphNode>();
  const seen = new Set<string>([node.id]);
  const visit = (id: string) => {
    const at = graph.node(id);
    if (!at || seen.has(id)) return;
    seen.add(id);
    if (at.kind === 'exercise') { found.set(id, at); return; }
    if (at.progress === 'skip') return;
    graph.children(id).forEach(visit);
  };
  if (node.kind === 'exercise') return [node];
  const route = graph.route(node.id);
  if (route) { route.steps.forEach((s) => visit(s.id)); route.exercises.filter((id) => !skippedAbove(graph, id)).forEach(visit); }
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
  const all = exercisesIn(graph, node);
  if (!all.length) return null;
  const left = all.filter((n) => n.state !== 'done' && !n.archived).map((n) => n.id);
  const active = (focus.active && focus.sessions[focus.active]) || null;
  const inQueue = new Set(active?.items);
  const earlier = sessionFor(sourceOf(node));
  return { all: all.length, left, active, add: left.filter((id) => !inQueue.has(id)), queued: left.filter((id) => inQueue.has(id)),
    waiting: earlier && earlier.id !== active?.id ? earlier : null };
}

export type FocusAct = 'start' | 'add' | 'remove';
export type FocusEntry = { act: FocusAct; label: string; title: string };
export function focusEntries(scope: FocusScope | null): FocusEntry[] {
  if (!scope?.left.length) return [];
  const { active, waiting, left, add, queued } = scope;
  const entries: FocusEntry[] = [];
  if (waiting) entries.push({ act: 'start', label: 'Resume focus', title: `Go back to the session "${waiting.title}"` });
  // The whole active session is this item already: starting it again would change nothing.
  else if (!active || add.length || active.items.length > left.length) entries.push({ act: 'start', label: `Start focus (${left.length})`, title: `A new session with ${count(left.length)} left here${active ? `. "${active.title}" is kept for later` : ''}` });
  if (active && add.length) entries.push({ act: 'add', label: `Add to focus (${add.length})`, title: `Adds ${count(add.length)} to "${active.title}"` });
  if (active && queued.length) entries.push({ act: 'remove', label: `Take out (${queued.length})`, title: `Takes ${count(queued.length)} out of "${active.title}"` });
  return entries;
}
export const count = (n: number) => `${n} ${n === 1 ? 'exercise' : 'exercises'}`;

/** Said beside the buttons; empty when they say enough. */
export function focusLine(scope: FocusScope | null, node: GraphNode): string {
  if (!scope) return '';
  if (!scope.left.length) return node.kind === 'exercise' ? '' : 'Nothing left to queue here.';
  if (!scope.queued.length) return '';
  return node.kind === 'exercise' ? 'In your focus session' : `${scope.queued.length} of ${scope.left.length} left are in your focus session`;
}

/** Does it, and answers with what to say and how to undo it. */
export async function runFocus(act: FocusAct, scope: FocusScope, node: GraphNode): Promise<{ text: string; undo: () => Promise<void> }> {
  if (act === 'start') {
    const before = focus.active, made = !scope.waiting;
    const { session } = await startFocus(sourceOf(node), node.title, scope.left);
    return { text: made ? `Focus started with ${count(scope.left.length)}.` : `Working on "${session.title}" again.`, undo: () => undoStart(session.id, before, made) };
  }
  const { id, items } = scope.active!;
  const chosen = new Set(act === 'add' ? scope.add : scope.queued);
  if (act === 'add') {
    await setFocusItems(id, [...items, ...scope.add]);
    return { text: `Added ${count(chosen.size)} to "${scope.active!.title}".`, undo: async () => { await setFocusItems(id, (focus.sessions[id]?.items ?? []).filter((x) => !chosen.has(x))); } };
  }
  await setFocusItems(id, items.filter((x) => !chosen.has(x)));
  return { text: `Took ${count(chosen.size)} out of "${scope.active!.title}".`, undo: () => putBack(id, items, chosen) };
}
