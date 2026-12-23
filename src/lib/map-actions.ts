// What the reader can do to an item of the Map, and how it is done. The preview
// card and the right-click menu both read this, so they never offer different things.
import type { GraphNode, LearningGraph } from './learning-graph';
import { fleet, loadFleet, markExerciseComplete, reopenExercise } from './exercises-home.svelte';
import { scopePrompt, type ScopeKind } from '../../server/exercise-prompt.mjs';
import { fetchProgress, setProgress } from './roadmaps.svelte';

export type Mark = 'learning' | 'done' | 'skip';
export type MarkEntry = { state: Mark; at?: string; source?: string };
export const MARKS: { mark: Mark; label: string; said: string }[] = [
  { mark: 'learning', label: 'In progress', said: 'Marked in progress' },
  { mark: 'done', label: 'Done', said: 'Marked done' },
  { mark: 'skip', label: 'Skip', said: 'Skipped' },
];

// Where a mark is stored: a node of a roadmap (the skill map is the roadmap
// `skills`), or an exercise folder on this host.
export type MarkTarget = { roadmap: string; node: string } | { path: string };

export function markTarget(graph: LearningGraph, node: GraphNode): MarkTarget | null {
  if (node.kind === 'domain' || node.kind === 'area' || node.kind === 'skill') return node.suggested ? null : { roadmap: 'skills', node: node.id };
  if (node.kind === 'topic') {
    const at = graph.routesOf(node.id).find((r) => r.topic === node.id);
    return at ? { roadmap: at.roadmap.replace(/^roadmap:/, ''), node: node.id } : null;  // the graph's id has a prefix, the stored one has not
  }
  const path = node.kind === 'exercise' ? localPath(node) : null;
  return path ? { path } : null;
}

// An exercise record has only new, attempted and done, so by hand it can only be done.
export const marksFor = (target: MarkTarget | null) => (!target ? [] : 'path' in target ? MARKS.filter((m) => m.mark === 'done') : MARKS);

// A pass comes from the checker. A mark by hand must not replace or hide it.
export const passed = (node: GraphNode) => (node.kind === 'exercise' ? node.state === 'done' && node.byHand !== true : node.progress === 'done');

// The words for a finished item: the checker's pass, the reader's own mark, or neither known.
export const doneWord = (node: GraphNode) => (node.kind !== 'exercise' || node.byHand === false ? 'Passed' : node.byHand ? 'Marked done' : 'Done');

export const localPath = (node: GraphNode) => node.copies?.find((c) => !c.host && c.path && !c.archived)?.path ?? null;

// Why Delete from disk cannot run here; null when it can.
export function deleteBlocked(node: GraphNode): string | null {
  if (localPath(node)) return null;
  const hosts = [...new Set((node.copies ?? []).flatMap((c) => (c.host && !c.archived ? [c.host] : [])))];
  return hosts.length ? `Only on ${hosts.join(', ')}. Delete it there.` : 'Its folder is already gone from disk.';
}

// The item's own mark. `node.progress` is not it: for a parent that is worked out from what is inside.
export async function readMark(target: MarkTarget, node: GraphNode): Promise<MarkEntry | null> {
  if ('path' in target) return node.state === 'done' && node.byHand === true ? { state: 'done', source: 'manual' } : null;
  return (await fetchProgress(target.roadmap))[target.node] ?? null;
}

// Writes a mark, or clears it with null. Undo passes the earlier entry back, with its source.
export async function writeMark(target: MarkTarget, entry: MarkEntry | null): Promise<void> {
  if ('path' in target) await (entry ? markExerciseComplete(target.path) : reopenExercise(target.path));
  else await setProgress(target.roadmap, target.node, entry?.state ?? null, entry?.source);
}

export type ItemPrompts = { practice: string | null; plan: string | null; empty: boolean };

// The texts of Copy practice prompt and Copy planning prompt; null where a kind
// has no such request. `empty`: nothing to practise with is inside it yet.
export function promptsFor(graph: LearningGraph, node: GraphNode): ItemPrompts {
  if (node.kind === 'unplaced' || node.kind === 'milestone') return { practice: null, plan: null, empty: false };
  const found = new Set<string>(node.kind === 'exercise' ? [node.id] : graph.route(node.id)?.exercises ?? []);
  const walk = (at: string) => { for (const kid of graph.children(at)) if (!found.has(kid)) { found.add(kid); walk(kid); } };
  if (node.kind === 'principle') for (const link of graph.links(node.id)) { if (link.to === node.id) found.add(link.from); }
  else if (node.kind !== 'exercise') walk(node.id);
  const refOf = (n: GraphNode) => n.id.replace(/^ex:/, '');  // <folder>/<name>; the title is a readable name, not the folder's
  const exercises = [...found].flatMap((id) => {
    const n = graph.node(id);
    if (n?.kind !== 'exercise') return [];
    return [{ ref: refOf(n), state: n.state, byHand: n.byHand, archived: n.archived, host: localPath(n) ? null : n.copies?.find((c) => c.host)?.host }];
  });
  const scope = {
    kind: node.kind as ScopeKind, id: node.kind === 'exercise' ? refOf(node) : node.id, title: node.title,
    about: node.text?.trim() || node.principleText?.trim() || undefined,
    path: graph.pathUp(node.id).steps.slice(1).reverse().map((s) => s.title), exercises,
  };
  return { practice: scopePrompt({ ask: 'practice', ...scope }), plan: scopePrompt({ ask: 'plan', ...scope }), empty: !exercises.length };
}

// Whether the sync service keeps a copy of the files after a delete here.
export type SyncedCopy = 'stays' | 'none' | 'off' | 'unknown';
export async function syncedCopy(path: string): Promise<SyncedCopy> {
  try {
    if (!fleet.loaded) await loadFleet();
    if (fleet.failed) return 'unknown';
    if (!fleet.enabled) return 'off';
    // A row's `path` is the real absolute one; `clientPath` is the one lists and cards use.
    const row = fleet.local.find((e) => e.clientPath === path || e.path === path);
    if (!row?.id) return 'unknown';
    const res = await fetch(`/api/sync/blueprint?${new URLSearchParams({ host: fleet.host, id: row.id })}`);
    if (!res.ok) return res.status === 404 ? 'none' : 'unknown';
    // A copy with no files cannot be restored, so it counts as none.
    return (await res.json()).files?.length ? 'stays' : 'none';
  } catch { return 'unknown'; }
}
