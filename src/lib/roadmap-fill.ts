// The learner view of one roadmap, computed on every read and never stored:
// which exercises count toward which node (alias resolution), each node's
// state and evidence, the frontier, readiness and the ranked suggestions.
//
// server/roadmaps.mjs carries a plain JavaScript twin of this file, because
// the server ships unbundled and cannot import TypeScript. Change both, then
// run the parity check that feeds one fixture through each.

import type { CheckIn, ExerciseEvidence, ExerciseLink, ProgressMap, Roadmap, RoadmapNode } from './roadmap';

export type NodeState = 'new' | 'learning' | 'done' | 'skip';
export interface NodeEvidence { done: number; attempted: number; tries: number; lastAt: string | null }
export interface LearnerNode { id: string; state: NodeState; evidence: NodeEvidence; readiness: number; review: boolean }
export interface Struggle { exercise: string; node: string; tries: number }
export interface Suggestion { id: string; why: string }
export interface LearnerView {
  roadmap: string;
  nodes: LearnerNode[];
  frontier: string[];
  recentStruggles: Struggle[];
  suggestedNext: Suggestion[];
}

export const STRUGGLE_TRIES = 3;          // an unpassed exercise with this many tries is a struggle
export const STRUGGLE_BREAK_MS = 86_400_000; // a struggled node waits a day before it ranks normally
export const REVIEW_AFTER_MS = 60 * 86_400_000;

// skill id → the ids of every node that aliases it.
export function aliasIndex(roadmap: Roadmap): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const n of roadmap.nodes) {
    for (const a of n.aliases ?? []) {
      const list = out.get(a) ?? [];
      if (!list.includes(n.id)) list.push(n.id);
      out.set(a, list);
    }
  }
  return out;
}

// The ids of the nodes of this roadmap one exercise counts toward: its
// lesson `nodes` that exist here, plus every node aliasing one of its `skills`.
export function nodesOfLesson(lesson: ExerciseEvidence['lesson'], roadmap: Roadmap, aliases = aliasIndex(roadmap)): string[] {
  if (!lesson) return [];
  const known = new Set(roadmap.nodes.map((n) => n.id));
  const out = new Set<string>();
  for (const id of lesson.nodes ?? []) if (known.has(id)) out.add(id);
  for (const s of lesson.skills ?? []) for (const id of aliases.get(s) ?? []) out.add(id);
  return [...out];
}

const later = (a: string | null, b: string | null): string | null => (!a ? b : !b ? a : a > b ? a : b);

// Node id → the evidence of every exercise counting toward it. Linked
// exercises count by their link; local exercises by their lesson card. One
// exercise counts once per node even when both say so.
export function evidenceByNode(roadmap: Roadmap, exercises: ExerciseEvidence[], links: ExerciseLink[]): Map<string, NodeEvidence> {
  const known = new Set(roadmap.nodes.map((n) => n.id));
  const aliases = aliasIndex(roadmap);
  // node → exercise key → {state, tries, at}
  const seen = new Map<string, Map<string, { state: ExerciseEvidence['state']; tries: number; at: string | null }>>();
  const add = (node: string, key: string, state: ExerciseEvidence['state'], tries: number, at: string | null) => {
    const per: Map<string, { state: ExerciseEvidence['state']; tries: number; at: string | null }> = seen.get(node) ?? new Map();
    const prev = per.get(key);
    const rank = { new: 0, attempted: 1, done: 2 } as const;
    per.set(key, {
      state: prev && rank[prev.state] > rank[state] ? prev.state : state,
      tries: Math.max(prev?.tries ?? 0, tries),
      at: later(prev?.at ?? null, at),
    });
    seen.set(node, per);
  };
  for (const ex of exercises) for (const node of nodesOfLesson(ex.lesson, roadmap, aliases)) add(node, ex.key, ex.state, ex.tries, ex.at);
  for (const l of links) {
    if (!known.has(l.node)) continue;
    const state = l.result === 'pass' ? 'done' : l.result === 'fail' || l.tries > 0 ? 'attempted' : 'new';
    add(l.node, `${l.host}~${l.exId}`, state, l.tries, l.at);
  }
  const out = new Map<string, NodeEvidence>();
  for (const [node, per] of seen) {
    const e: NodeEvidence = { done: 0, attempted: 0, tries: 0, lastAt: null };
    for (const x of per.values()) {
      if (x.state === 'done') e.done++;
      if (x.state !== 'new') e.attempted++;
      e.tries += x.tries;
      e.lastAt = later(e.lastAt, x.at);
    }
    out.set(node, e);
  }
  return out;
}

// Nodes in tree order: parents before children, siblings by `order`.
export function treeOrder(roadmap: Roadmap): RoadmapNode[] {
  const kids = new Map<string | undefined, RoadmapNode[]>();
  const known = new Set(roadmap.nodes.map((n) => n.id));
  for (const n of roadmap.nodes) {
    const p = n.parent && known.has(n.parent) ? n.parent : undefined;
    kids.set(p, [...(kids.get(p) ?? []), n]);
  }
  const out: RoadmapNode[] = [];
  const done = new Set<string>();
  const walk = (p: string | undefined) => {
    for (const n of [...(kids.get(p) ?? [])].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1))) {
      if (done.has(n.id)) continue;
      done.add(n.id);
      out.push(n);
      walk(n.id);
    }
  };
  walk(undefined);
  for (const n of roadmap.nodes) if (!done.has(n.id)) out.push(n); // a parent cycle; keep the node anyway
  return out;
}

export interface FillInput {
  roadmap: Roadmap;
  progress: ProgressMap;
  exercises: ExerciseEvidence[];
  links: ExerciseLink[];
  checkin?: CheckIn | null;
  now?: number;            // ms, for tests
}

// The learner view of one roadmap.
//
// - state: the progress entry when there is one; else a node with children is
//   done when every child not skipped is done; else a passed exercise makes
//   it done and any attempt makes it learning. Tailoring `skip` is skip.
// - frontier: leaf nodes not done or skipped whose prereqs (and their
//   ancestors' prereqs) are all done or skipped.
// - readiness: 1 for a done node; else 0.6 x the share of prereqs done plus
//   0.4 x the pass rate of the exercises counting toward it (0.5 with none).
// - suggestedNext: the frontier ranked: today's plan first, then core before
//   optional, a node struggled with in the last day after the rest, tree
//   order last; then done nodes due a review (done over 60 days ago, no pass since).
export function fillRoadmap(input: FillInput): LearnerView {
  const { roadmap, progress, exercises, links, checkin } = input;
  const now = input.now ?? Date.now();
  const ordered = treeOrder(roadmap);
  const byId = new Map(roadmap.nodes.map((n) => [n.id, n]));
  const children = new Map<string, string[]>();
  for (const n of ordered) if (n.parent && byId.has(n.parent)) children.set(n.parent, [...(children.get(n.parent) ?? []), n.id]);
  const evidence = evidenceByNode(roadmap, exercises, links);
  const empty = (): NodeEvidence => ({ done: 0, attempted: 0, tries: 0, lastAt: null });

  // States, children before parents.
  const state = new Map<string, NodeState>();
  for (const n of [...ordered].reverse()) {
    const p = progress[n.id];
    const kids = children.get(n.id) ?? [];
    const ev = evidence.get(n.id) ?? empty();
    let s: NodeState;
    if (n.tailoring?.priority === 'skip' || p?.state === 'skip') s = 'skip';
    else if (p?.state === 'done') s = 'done';
    else if (kids.length) {
      const open = kids.filter((k) => state.get(k) !== 'skip');
      s = open.length && open.every((k) => state.get(k) === 'done') ? 'done'
        : p?.state === 'learning' || kids.some((k) => state.get(k) === 'done' || state.get(k) === 'learning') ? 'learning' : 'new';
    } else if (ev.done > 0) s = 'done';
    else if (p?.state === 'learning' || ev.attempted > 0) s = 'learning';
    else s = 'new';
    state.set(n.id, s);
  }
  const settled = (id: string) => !byId.has(id) || state.get(id) === 'done' || state.get(id) === 'skip';

  // Prereqs of a node and of every ancestor.
  const allPrereqs = (n: RoadmapNode): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    let cur: RoadmapNode | undefined = n;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      for (const p of cur.prereqs ?? []) if (!out.includes(p)) out.push(p);
      cur = cur.parent ? byId.get(cur.parent) : undefined;
    }
    return out;
  };

  const nodes: LearnerNode[] = ordered.map((n) => {
    const ev = evidence.get(n.id) ?? empty();
    const s = state.get(n.id) ?? 'new';
    const pre = allPrereqs(n);
    const share = pre.length ? pre.filter(settled).length / pre.length : 1;
    const passRate = ev.attempted ? ev.done / ev.attempted : 0.5;
    const readiness = s === 'done' ? 1 : Math.round((0.6 * share + 0.4 * passRate) * 100) / 100;
    const doneAt = progress[n.id]?.state === 'done' ? progress[n.id].at : null;
    const lastPass = ev.done ? ev.lastAt : null;
    const since = later(doneAt, lastPass);
    const review = s === 'done' && !(children.get(n.id)?.length) && !!since && now - Date.parse(since) > REVIEW_AFTER_MS;
    return { id: n.id, state: s, evidence: ev, readiness, review };
  });

  const frontier = ordered
    .filter((n) => !(children.get(n.id)?.length))
    .filter((n) => state.get(n.id) !== 'done' && state.get(n.id) !== 'skip')
    .filter((n) => allPrereqs(n).every(settled))
    .map((n) => n.id);

  // Struggles: exercises not passed with many tries, newest first.
  const struggles: (Struggle & { at: string | null })[] = [];
  for (const l of links) {
    if (l.result !== 'pass' && l.tries >= STRUGGLE_TRIES && byId.has(l.node)) struggles.push({ exercise: `${l.host}~${l.exId}`, node: l.node, tries: l.tries, at: l.at });
  }
  const aliases = aliasIndex(roadmap);
  for (const ex of exercises) {
    if (ex.state === 'done' || ex.tries < STRUGGLE_TRIES) continue;
    for (const node of nodesOfLesson(ex.lesson, roadmap, aliases)) {
      if (!struggles.some((s) => s.exercise === ex.key && s.node === node)) struggles.push({ exercise: ex.key, node, tries: ex.tries, at: ex.at });
    }
  }
  struggles.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  const recentStruggles = struggles.slice(0, 5).map(({ exercise, node, tries }) => ({ exercise, node, tries }));
  const struggledRecently = new Set(struggles.filter((s) => s.at && now - Date.parse(s.at) < STRUGGLE_BREAK_MS).map((s) => s.node));

  // Suggestions.
  const plan = new Set(checkin?.plan ?? []);
  const position = new Map(ordered.map((n, i) => [n.id, i]));
  const rank = (id: string) => {
    const n = byId.get(id)!;
    return [plan.has(id) ? 0 : 1, struggledRecently.has(id) ? 1 : 0, n.tailoring?.priority === 'optional' ? 1 : 0, position.get(id) ?? 0];
  };
  const cmp = (a: string, b: string) => {
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return 0;
  };
  const why = (id: string) => {
    const n = byId.get(id)!;
    const parts = [plan.has(id) ? "in today's plan" : null, 'prereqs done', state.get(id) === 'learning' ? 'in progress' : 'not started',
      n.tailoring?.priority === 'optional' ? 'optional' : 'core', struggledRecently.has(id) ? 'struggled recently, after a break' : null];
    return parts.filter(Boolean).join(', ');
  };
  const suggestedNext: Suggestion[] = [...frontier].sort(cmp).map((id) => ({ id, why: why(id) }));
  for (const n of nodes) if (n.review) suggestedNext.push({ id: n.id, why: 'review' });

  return { roadmap: roadmap.id, nodes, frontier, recentStruggles, suggestedNext };
}

// The learner view narrowed to `near` (a node id and everything under it).
export function nearNodes(view: LearnerView, near: string | null | undefined): LearnerView {
  if (!near) return view;
  const inside = (id: string) => id === near || id.startsWith(`${near}.`);
  return {
    ...view,
    nodes: view.nodes.filter((n) => inside(n.id)),
    frontier: view.frontier.filter(inside),
    recentStruggles: view.recentStruggles.filter((s) => inside(s.node)),
    suggestedNext: view.suggestedNext.filter((s) => inside(s.id)),
  };
}

// Days in a row, ending today or yesterday, with a check-in or a pass.
// `days` holds YYYY-MM-DD dates; `today` is one too.
export function streak(days: Iterable<string>, today: string): number {
  const set = new Set(days);
  const step = (d: string) => {
    const t = new Date(`${d}T12:00:00Z`);
    t.setUTCDate(t.getUTCDate() - 1);
    return t.toISOString().slice(0, 10);
  };
  let d = set.has(today) ? today : step(today);
  let n = 0;
  while (set.has(d)) { n++; d = step(d); }
  return n;
}
