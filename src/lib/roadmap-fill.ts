// The learner view of one roadmap, computed on every read and never stored:
// which exercises count toward which node (alias resolution), each node's
// state and evidence, the frontier, readiness and the ranked suggestions.
//
// server/roadmaps.mjs carries a plain JavaScript twin of this file, because
// the server ships unbundled and cannot import TypeScript. Change both, then
// run the parity check that feeds one fixture through each.

import type { CheckIn, ExerciseEvidence, ExerciseLink, ProgressMap, Roadmap, RoadmapNode } from './roadmap';

// `claimed`: the learner said they know it, with no grader evidence yet.
export type NodeState = 'new' | 'learning' | 'claimed' | 'done' | 'skip';
export type Level = 'intro' | 'core' | 'stretch';
export interface NodeEvidence {
  done: number; attempted: number; tries: number; lastAt: string | null;
  passes: number; days: number; nonIntro: number; unassisted: number; lastPass: string | null;
  box: number | null; due: boolean; rusty: boolean;
}
export interface LearnerNode { id: string; state: NodeState; evidence: NodeEvidence; readiness: number; review: boolean; rusty: boolean }
export interface Struggle { exercise: string; node: string; tries: number }
export interface Suggestion { id: string; why: string; difficulty: Level }
export interface Aim { difficulty: Level; firstTry: number; recent: number }
export interface LearnerView {
  roadmap: string;
  nodes: LearnerNode[];
  frontier: string[];
  recentStruggles: Struggle[];
  suggestedNext: Suggestion[];
  aim: Aim;
}

export const STRUGGLE_TRIES = 3;          // an unpassed exercise with this many tries is a struggle
export const STRUGGLE_BREAK_MS = 86_400_000; // a struggled node waits a day before it ranks normally
export const DAY_MS = 86_400_000;
export const BOX_DAYS = [1, 3, 7, 14, 30, 60]; // review intervals in days; a mastered node starts in box 2
export const LEVELS: Level[] = ['intro', 'core', 'stretch'];
export const AIM_WINDOW = 6;              // graded exercises the target difficulty looks at
export const AIM_LOW = 0.7;
export const AIM_HIGH = 0.85;
export const RECENCY_HALF_LIFE_DAYS = 14;
export const OVERLAP_WINDOW = 5;          // recent passed exercises the overlap term looks at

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

export const later = (a: string | null, b: string | null): string | null => (!a ? b : !b ? a : a > b ? a : b);
const dayKey = (iso: string): string => iso.slice(0, 10);
const levelOf = (lesson: ExerciseEvidence['lesson']): Level =>
  (lesson?.difficulty && (LEVELS as string[]).includes(lesson.difficulty) ? (lesson.difficulty as Level) : 'core');

interface Pass { key: string; at: string; level: Level; firstTry: boolean; assisted: boolean }
interface Outcome { key: string; nodes: string[]; tries: number; at: string | null; passes: string[]; firstTry: boolean; assisted: boolean; level: Level; skills: string[] }

// One exercise as the facts the rules read. Only grader passes count: a local
// exercise by its `passes` timestamps (a by-hand finish has none), a link by
// result `pass`. A row with neither is evidence of an attempt only. One
// exercise counts once even when its lesson card and a link both name it.
export function outcomes(roadmap: Roadmap, exercises: ExerciseEvidence[], links: ExerciseLink[]): Outcome[] {
  const known = new Set(roadmap.nodes.map((n) => n.id));
  const aliases = aliasIndex(roadmap);
  const byKey = new Map<string, Outcome>();
  const merge = (o: Outcome) => {
    const prev = byKey.get(o.key);
    if (!prev) { byKey.set(o.key, o); return; }
    for (const n of o.nodes) if (!prev.nodes.includes(n)) prev.nodes.push(n);
    for (const p of o.passes) if (!prev.passes.includes(p)) prev.passes.push(p);
    prev.passes.sort();
    prev.tries = Math.max(prev.tries, o.tries);
    prev.at = later(prev.at, o.at);
    prev.firstTry = prev.firstTry || o.firstTry;
  };
  for (const ex of exercises) {
    const passes = (ex.passes ?? []).filter((p) => typeof p === 'string').sort();
    merge({
      key: ex.key, nodes: nodesOfLesson(ex.lesson, roadmap, aliases), tries: ex.tries, at: ex.at, passes,
      firstTry: ex.firstTry === true && passes.length > 0, assisted: ex.assisted === true,
      level: levelOf(ex.lesson), skills: [...(ex.lesson?.skills ?? [])],
    });
  }
  for (const l of links) {
    if (!known.has(l.node)) continue;
    const pass = l.result === 'pass' && !!l.at;
    merge({ key: `${l.host}~${l.exId}`, nodes: [l.node], tries: l.tries, at: l.at, passes: pass ? [l.at] : [], firstTry: pass && l.tries <= 1, assisted: false, level: 'core', skills: [] });
  }
  return foldCopies([...byKey.values()], new Map(exercises.map((ex) => [ex.key, ex.same ?? ex.key])));
}

// Copies of one exercise in several workspaces become one outcome: the copy
// passed first speaks for level and first try, passes and tries add up.
function foldCopies(list: Outcome[], same: Map<string, string>): Outcome[] {
  const out = new Map<string, Outcome>();
  for (const o of list) {
    const id = same.get(o.key) ?? o.key;
    const prev = out.get(id);
    if (!prev) { out.set(id, o); continue; }
    const first = !prev.passes.length || (o.passes.length && o.passes[0] < prev.passes[0]) ? o : prev;
    out.set(id, {
      ...first, tries: prev.tries + o.tries, at: later(prev.at, o.at),
      nodes: [...new Set([...prev.nodes, ...o.nodes])], skills: [...new Set([...prev.skills, ...o.skills])],
      passes: [...new Set([...prev.passes, ...o.passes])].sort(),
    });
  }
  return [...out.values()];
}

// Leitner box from every grader pass toward a node, oldest first: box 2 once
// mastered, one up on a spaced pass (half the current interval or more since
// the previous pass), past box 3 only on a first-try unassisted pass.
function boxOf(passes: Pass[], masteredOn: string | null): number | null {
  if (!masteredOn) return null;
  let box = 2;
  let prev = masteredOn;
  for (const p of passes) {
    if (p.at <= masteredOn) continue;
    const spaced = Date.parse(p.at) - Date.parse(prev) >= 0.5 * BOX_DAYS[box] * DAY_MS;
    if (spaced && (box < 3 || (p.firstTry && !p.assisted))) box = Math.min(box + 1, BOX_DAYS.length - 1);
    prev = p.at;
  }
  return box;
}

// Mastery: two passes, on two exercises, on two days, one above intro, one unassisted.
// `firsts` holds the first pass of each exercise, oldest first.
function masteredAt(firsts: Pass[]): string | null {
  const seen: Pass[] = [];
  for (const p of firsts) {
    seen.push(p);
    const days = new Set(seen.map((x) => dayKey(x.at)));
    if (seen.length >= 2 && days.size >= 2 && seen.some((x) => x.level !== 'intro') && seen.some((x) => !x.assisted)) return p.at;
  }
  return null;
}

export function emptyEvidence(): NodeEvidence {
  return { done: 0, attempted: 0, tries: 0, lastAt: null, passes: 0, days: 0, nonIntro: 0, unassisted: 0, lastPass: null, box: null, due: false, rusty: false };
}

// Node id → the evidence of every exercise counting toward it. A mastered node
// sits in a review box; due once its interval has passed since the last pass,
// rusty at twice the interval.
export function evidenceByNode(roadmap: Roadmap, exercises: ExerciseEvidence[], links: ExerciseLink[], now = Date.now()): Map<string, NodeEvidence> {
  const per = new Map<string, Outcome[]>();
  for (const o of outcomes(roadmap, exercises, links)) for (const n of o.nodes) per.set(n, [...(per.get(n) ?? []), o]);
  const out = new Map<string, NodeEvidence>();
  for (const [node, list] of per) {
    const firsts: Pass[] = list.filter((o) => o.passes.length).map((o) => ({ key: o.key, at: o.passes[0], level: o.level, firstTry: o.firstTry, assisted: o.assisted }));
    firsts.sort((a, b) => a.at.localeCompare(b.at));
    const all: Pass[] = list.flatMap((o) => o.passes.map((at, i) => ({ key: o.key, at, level: o.level, firstTry: i === 0 && o.firstTry, assisted: o.assisted })));
    all.sort((a, b) => a.at.localeCompare(b.at));
    const lastPass = all.length ? all[all.length - 1].at : null;
    const box = boxOf(all, masteredAt(firsts));
    const elapsed = lastPass ? now - Date.parse(lastPass) : 0;
    out.set(node, {
      done: firsts.length,
      attempted: list.filter((o) => o.passes.length || o.tries > 0).length,
      tries: list.reduce((s, o) => s + o.tries, 0),
      lastAt: list.reduce<string | null>((s, o) => later(s, o.at), null),
      passes: firsts.length,
      days: new Set(firsts.map((p) => dayKey(p.at))).size,
      nonIntro: firsts.filter((p) => p.level !== 'intro').length,
      unassisted: firsts.filter((p) => !p.assisted).length,
      lastPass, box,
      due: box !== null && elapsed >= BOX_DAYS[box] * DAY_MS,
      rusty: box !== null && elapsed >= 2 * BOX_DAYS[box] * DAY_MS,
    });
  }
  return out;
}

// Target difficulty: first-try success over the last 6 graded exercises kept
// between 70 and 85%. Above it one level up from core, below it one down;
// fewer than 4 graded says core.
export function aimOf(roadmap: Roadmap, exercises: ExerciseEvidence[], links: ExerciseLink[]): Aim {
  const graded = outcomes(roadmap, exercises, links).filter((o) => o.passes.length || o.tries > 0);
  graded.sort((a, b) => (b.passes[0] ?? b.at ?? '').localeCompare(a.passes[0] ?? a.at ?? ''));
  const recent = graded.slice(0, AIM_WINDOW);
  const rate = recent.length ? Math.round((recent.filter((o) => o.firstTry).length / recent.length) * 100) / 100 : 0;
  const shift = recent.length < 4 ? 0 : rate > AIM_HIGH ? 1 : rate < AIM_LOW ? -1 : 0;
  return { difficulty: LEVELS[1 + shift], firstTry: rate, recent: recent.length };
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

const round2 = (x: number): number => Math.round(x * 100) / 100;

// The learner view of one roadmap.
//
// - state (leaf): skip when tailored or marked so; done once mastered (see
//   masteredAt); claimed when the progress entry says done by hand or by an
//   agent; learning on any attempt or pass; else new. A progress `done` with
//   source `exercise` does not count on its own.
// - state (parent): done when every child not skipped is done; claimed when
//   its own entry says done by hand or agent, or when every child not skipped
//   is done or claimed (so a claimed leaf unlocks what needs its parent, at
//   claimed strength); learning when any child is done, learning or claimed;
//   else new.
// - frontier: leaves not done, claimed or skipped whose prereqs (and their
//   ancestors' prereqs) all are.
// - readiness: 1 when done; else 0.5 x prereq strength + 0.3 x recency +
//   0.2 x overlap, halved after a struggle in the last day, +0.1 while
//   learning, capped at 1. Strength is the mean foundation of the prereqs
//   (done 1, rusty 0.7, claimed 0.5, skip 1, else 0; 1 with none). Recency
//   is the best 2^(-days since a prereq's last pass / 14) (0.5 with none).
//   Overlap is the share of the node's aliases among the skills of the last
//   five passed exercises.
// - suggestedNext: the frontier by today's plan, readiness, core before
//   optional, tree order; then mastered nodes due a review, rusty first.
//   Each carries a difficulty: intro for an unpassed node, core otherwise,
//   shifted one step by the aim and held at core on a low-energy day.
export function fillRoadmap(input: FillInput): LearnerView {
  const { roadmap, progress, exercises, links, checkin } = input;
  const now = input.now ?? Date.now();
  const ordered = treeOrder(roadmap);
  const byId = new Map(roadmap.nodes.map((n) => [n.id, n]));
  const children = new Map<string, string[]>();
  for (const n of ordered) if (n.parent && byId.has(n.parent)) children.set(n.parent, [...(children.get(n.parent) ?? []), n.id]);
  const evidence = evidenceByNode(roadmap, exercises, links, now);
  const aim = aimOf(roadmap, exercises, links);
  const isClaim = (id: string) => progress[id]?.state === 'done' && progress[id].source !== 'exercise';

  // States, children before parents.
  const state = new Map<string, NodeState>();
  for (const n of [...ordered].reverse()) {
    const p = progress[n.id];
    const kids = children.get(n.id) ?? [];
    const ev = evidence.get(n.id) ?? emptyEvidence();
    let s: NodeState;
    if (n.tailoring?.priority === 'skip' || p?.state === 'skip') s = 'skip';
    else if (kids.length) {
      const open = kids.filter((k) => state.get(k) !== 'skip');
      s = open.length && open.every((k) => state.get(k) === 'done') ? 'done'
        : isClaim(n.id) || (open.length && open.every((k) => ['done', 'claimed'].includes(state.get(k) ?? ''))) ? 'claimed'
        : p?.state === 'learning' || kids.some((k) => ['done', 'learning', 'claimed'].includes(state.get(k) ?? '')) ? 'learning' : 'new';
    } else if (ev.box !== null) s = 'done';
    else if (isClaim(n.id)) s = 'claimed';
    else if (p?.state === 'learning' || ev.attempted > 0) s = 'learning';
    else s = 'new';
    state.set(n.id, s);
  }
  const settled = (id: string) => !byId.has(id) || ['done', 'claimed', 'skip'].includes(state.get(id) ?? '');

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

  // Struggles: exercises with no grader pass and many tries, newest first.
  const struggles: (Struggle & { at: string | null })[] = [];
  for (const l of links) {
    if (l.result !== 'pass' && l.tries >= STRUGGLE_TRIES && byId.has(l.node)) struggles.push({ exercise: `${l.host}~${l.exId}`, node: l.node, tries: l.tries, at: l.at });
  }
  const aliases = aliasIndex(roadmap);
  for (const ex of exercises) {
    if ((ex.passes ?? []).length || ex.tries < STRUGGLE_TRIES) continue;
    for (const node of nodesOfLesson(ex.lesson, roadmap, aliases)) {
      if (!struggles.some((s) => s.exercise === ex.key && s.node === node)) struggles.push({ exercise: ex.key, node, tries: ex.tries, at: ex.at });
    }
  }
  struggles.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  const recentStruggles = struggles.slice(0, 5).map(({ exercise, node, tries }) => ({ exercise, node, tries }));
  const struggledRecently = new Set(struggles.filter((s) => s.at && now - Date.parse(s.at) < STRUGGLE_BREAK_MS).map((s) => s.node));

  // Skills of the last five passed exercises, for the overlap term.
  const passed = outcomes(roadmap, exercises, links).filter((o) => o.passes.length);
  passed.sort((a, b) => b.passes[b.passes.length - 1].localeCompare(a.passes[a.passes.length - 1]));
  const recentSkills = new Set(passed.slice(0, OVERLAP_WINDOW).flatMap((o) => o.skills));

  const foundation = (id: string): number => {
    const s = state.get(id);
    if (!byId.has(id) || s === 'skip') return 1;
    if (s === 'done') return evidence.get(id)?.rusty ? 0.7 : 1;
    return s === 'claimed' ? 0.5 : 0;
  };
  const recency = (id: string): number => {
    const last = evidence.get(id)?.lastPass;
    return last ? Math.pow(2, -((now - Date.parse(last)) / DAY_MS) / RECENCY_HALF_LIFE_DAYS) : 0;
  };

  const nodes: LearnerNode[] = ordered.map((n) => {
    const ev = evidence.get(n.id) ?? emptyEvidence();
    const s = state.get(n.id) ?? 'new';
    let readiness = 1;
    if (s !== 'done') {
      const pre = allPrereqs(n);
      const strength = pre.length ? pre.reduce((t, p) => t + foundation(p), 0) / pre.length : 1;
      const fresh = pre.length ? Math.max(...pre.map(recency)) : 0.5;
      const own = n.aliases ?? [];
      const overlap = own.length ? own.filter((a) => recentSkills.has(a)).length / own.length : 0;
      let r = 0.5 * strength + 0.3 * fresh + 0.2 * overlap;
      if (struggledRecently.has(n.id)) r *= 0.5;
      if (s === 'learning') r += 0.1;
      readiness = round2(Math.min(1, r));
    }
    return { id: n.id, state: s, evidence: ev, readiness, review: ev.due, rusty: ev.rusty };
  });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  const frontier = ordered
    .filter((n) => !(children.get(n.id)?.length))
    .filter((n) => !settled(n.id))
    .filter((n) => allPrereqs(n).every(settled))
    .map((n) => n.id);

  // Difficulty: base intro or core, shifted by the aim, held at core on a low-energy day.
  const shift = LEVELS.indexOf(aim.difficulty) - 1;
  const difficultyOf = (base: Level): Level => {
    let i = Math.max(0, Math.min(LEVELS.length - 1, LEVELS.indexOf(base) + shift));
    if (checkin && checkin.energy <= 2) i = Math.min(i, 1);
    return LEVELS[i];
  };

  // Suggestions.
  const plan = new Set(checkin?.plan ?? []);
  const position = new Map(ordered.map((n, i) => [n.id, i]));
  const rank = (id: string) => {
    const n = byId.get(id)!;
    return [plan.has(id) ? 0 : 1, -(nodeById.get(id)?.readiness ?? 0), n.tailoring?.priority === 'optional' ? 1 : 0, position.get(id) ?? 0];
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
  const suggestedNext: Suggestion[] = [...frontier].sort(cmp).map((id) => {
    const base: Level = state.get(id) === 'learning' && (evidence.get(id)?.passes ?? 0) > 0 ? 'core' : 'intro';
    return { id, why: why(id), difficulty: difficultyOf(base) };
  });
  const due = nodes.filter((n) => n.review).sort((a, b) => Number(b.rusty) - Number(a.rusty) || (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
  for (const n of due) suggestedNext.push({ id: n.id, why: n.rusty ? 'review, rusty' : 'review', difficulty: difficultyOf('core') });

  return { roadmap: roadmap.id, nodes, frontier, recentStruggles, suggestedNext, aim };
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
