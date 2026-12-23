// What the reader can do to an item of the Map, and how it is done. The preview
// card and the right-click menu both read this, so they never offer different things.
import type { GraphNode, LearningGraph } from './learning-graph';
import { markExerciseComplete, reopenExercise } from './exercises-home.svelte';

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
    return at ? { roadmap: at.roadmap, node: node.id } : null;
  }
  const path = node.kind === 'exercise' ? localPath(node) : null;
  return path ? { path } : null;
}

// An exercise record has only new, attempted and done, so by hand it can only be done.
export const marksFor = (target: MarkTarget | null) => (!target ? [] : 'path' in target ? MARKS.filter((m) => m.mark === 'done') : MARKS);

// A pass comes from the checker. A mark by hand must not replace or hide it.
export const passed = (node: GraphNode) => (node.kind === 'exercise' ? node.state === 'done' && node.byHand !== true : node.progress === 'done');

export const localPath = (node: GraphNode) => node.copies?.find((c) => !c.host && c.path && !c.archived)?.path ?? null;

// Why Delete from disk cannot run here; null when it can.
export function deleteBlocked(node: GraphNode): string | null {
  if (localPath(node)) return null;
  const hosts = [...new Set((node.copies ?? []).flatMap((c) => (c.host && !c.archived ? [c.host] : [])))];
  return hosts.length ? `Only on ${hosts.join(', ')}. Delete it there.` : 'Its folder is already gone from disk.';
}

async function progressCall<T>(roadmap: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/roadmaps/${encodeURIComponent(roadmap)}/progress`, body === undefined ? undefined
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw new Error(answer?.error ?? `The server answered ${res.status}.`);
  return answer as T;
}

// The item's own mark. `node.progress` is not it: for a parent that is worked out from what is inside.
export async function readMark(target: MarkTarget, node: GraphNode): Promise<MarkEntry | null> {
  if ('path' in target) return node.state === 'done' && node.byHand === true ? { state: 'done', source: 'manual' } : null;
  const { progress } = await progressCall<{ progress: Record<string, MarkEntry> }>(target.roadmap);
  return progress[target.node] ?? null;
}

// Writes a mark, or clears it with null. Undo passes the earlier entry back, with its source.
export async function writeMark(target: MarkTarget, entry: MarkEntry | null): Promise<void> {
  if ('path' in target) await (entry ? markExerciseComplete(target.path) : reopenExercise(target.path));
  else await progressCall(target.roadmap, { node: target.node, state: entry?.state ?? null, source: entry?.source ?? 'manual' });
}
