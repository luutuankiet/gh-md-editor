// The skill map: a hand-written tree (domain > area > skill) in server/skill-map.json,
// filled from the exercises that name its ids in their lesson card. The fill is
// worked out on every render and never stored, like the streak. Ids are
// permanent: rename a title freely, never rename or reuse an id.

import tree from '../../server/skill-map.json';
import type { FleetRow, HomeExercise } from './exercises-home.svelte';
import type { Lesson } from './lesson';

// `about`: what it is and why it matters, in plain words. `prereqs`: skill ids worth knowing first.
export type SkillNode = { id: string; title: string; blurb?: string; about?: string; prereqs?: string[]; children?: SkillNode[] };
export type SkillState = 'empty' | 'planned' | 'started' | 'done';

// One exercise as the map counts it, local or from another host.
export type MapExercise = {
  key: string; name: string; topic: string; state: 'new' | 'attempted' | 'done';
  skills: string[]; host: string | null; archived: boolean;
  local: HomeExercise | null; remote: FleetRow | null;
};
export type FilledSkill = { node: SkillNode; state: SkillState; exercises: MapExercise[] };
export type FilledArea = {
  node: SkillNode; skills: FilledSkill[]; direct: MapExercise[];
  done: number; total: number; state: SkillState;
};
export type FilledDomain = { node: SkillNode; areas: FilledArea[]; done: number; total: number };
export type SkillMapFill = { domains: FilledDomain[]; unmapped: FilledSkill[]; counted: number; linked: number };

export const SKILL_MAP = tree as { version: number; nodes: SkillNode[] };

// Every node by id, so a lookup is one step.
const byId = new Map<string, SkillNode>();
(function index(nodes: SkillNode[]) {
  for (const n of nodes) { byId.set(n.id, n); if (n.children) index(n.children); }
})(SKILL_MAP.nodes);

export const skillNode = (id: string): SkillNode | null => byId.get(id) ?? null;
// The title to show for an id; an id the map does not know shows as itself.
export const skillTitle = (id: string): string => byId.get(id)?.title ?? id;

// The skill ids a lesson card names; a row with no card names none.
const skillsOf = (row: { lesson?: Lesson | null }): string[] => row.lesson?.skills ?? [];

// The exercises that count: local rows still on disk plus every remote row,
// archived ones included (a finish still counts after a delete). A remote row
// that some exercise was restored from is skipped, so it is not counted twice.
export function mapExercises(items: HomeExercise[], remote: FleetRow[], local: FleetRow[]): MapExercise[] {
  const restored = new Set<string>();
  for (const r of [...local, ...remote]) {
    const from = r.restoredFrom;
    if (from) restored.add(from);
  }
  const out: MapExercise[] = [];
  for (const i of items) {
    if (i.missing) continue;
    out.push({
      key: `local:${i.path}`, name: i.name, topic: i.topic, state: i.state ?? 'new',
      skills: skillsOf(i), host: null, archived: false, local: i, remote: null,
    });
  }
  for (const r of remote) {
    const key = `${r.host ?? ''}~${r.id}`;
    if (restored.has(key)) continue;
    out.push({
      key, name: r.name, topic: r.topic, state: r.state,
      skills: skillsOf(r), host: r.host ?? null, archived: !!r.localDeleted, local: null, remote: r,
    });
  }
  return out;
}

const RANK: Record<MapExercise['state'], SkillState> = { done: 'done', attempted: 'started', new: 'planned' };
const ORDER: SkillState[] = ['empty', 'planned', 'started', 'done'];

// The best state any of the exercises reached: one done exercise makes it done.
function stateOf(exercises: MapExercise[]): SkillState {
  let best = 0;
  for (const e of exercises) best = Math.max(best, ORDER.indexOf(RANK[e.state]));
  return ORDER[best];
}

// `marks` set by hand outrank the exercises: done counts as done, learning as started.
export function fillSkillMap(exercises: MapExercise[], marks: SkillMarks = {}): SkillMapFill {
  // Which exercises point at each id.
  const pointing = new Map<string, MapExercise[]>();
  for (const e of exercises) {
    for (const id of new Set(e.skills)) pointing.set(id, [...(pointing.get(id) ?? []), e]);
  }
  const used = new Set<string>();
  const take = (id: string) => { used.add(id); return pointing.get(id) ?? []; };

  const domains = SKILL_MAP.nodes.map((d): FilledDomain => {
    const areas = (d.children ?? []).map((a): FilledArea => {
      const skills = (a.children ?? []).map((s): FilledSkill => {
        const list = take(s.id);
        const found = stateOf(list);
        const state = marks[s.id] === 'done' ? 'done' : marks[s.id] === 'learning' && found !== 'done' ? 'started' : found;
        return { node: s, state, exercises: list };
      });
      const direct = take(a.id);
      return {
        node: a, skills, direct,
        done: skills.filter((s) => s.state === 'done').length, total: skills.length,
        state: stateOf([...skills.flatMap((s) => s.exercises), ...direct]),
      };
    });
    take(d.id);
    return { node: d, areas, done: areas.reduce((n, a) => n + a.done, 0), total: areas.reduce((n, a) => n + a.total, 0) };
  });

  // Ids no node knows, kept visible with their exercises.
  const unmapped = [...pointing].filter(([id]) => !used.has(id)).sort(([a], [b]) => a.localeCompare(b))
    .map(([id, list]): FilledSkill => ({ node: { id, title: id }, state: stateOf(list), exercises: list }));

  return { domains, unmapped, counted: exercises.length, linked: exercises.filter((e) => e.skills.length).length };
}

// The node above an id (area for a skill, domain for an area), or null at the top.
const parentById = new Map<string, SkillNode>();
(function link(nodes: SkillNode[], parent: SkillNode | null) {
  for (const n of nodes) { if (parent) parentById.set(n.id, parent); if (n.children) link(n.children, n); }
})(SKILL_MAP.nodes, null);
export const skillParent = (id: string): SkillNode | null => parentById.get(id) ?? null;

// The skills that name this id as a prerequisite: what learning it unlocks.
export const skillLeadsTo = (id: string): SkillNode[] => [...byId.values()].filter((n) => n.prereqs?.includes(id));

// Every filled skill in map order, so "next" and arrow keys walk the same line.
export function skillsInOrder(fill: SkillMapFill): FilledSkill[] {
  return fill.domains.flatMap((d) => d.areas.flatMap((a) => a.skills));
}

// The one thing to do next: continue a started skill with an open exercise,
// else start a skill that has an exercise waiting, else build one for the first
// skill whose prerequisites are done (or have none).
export type NextStep = { skill: FilledSkill; exercise: MapExercise | null; why: string };
export function nextSkillStep(fill: SkillMapFill): NextStep | null {
  const all = skillsInOrder(fill);
  const stateById = new Map(all.map((s) => [s.node.id, s.state]));
  const open = (s: FilledSkill) => s.exercises.find((e) => e.state !== 'done' && !e.archived) ?? s.exercises.find((e) => e.state !== 'done') ?? null;
  const started = all.find((s) => s.state === 'started' && open(s));
  if (started) return { skill: started, exercise: open(started), why: 'You started this skill. Finish its exercise.' };
  const unlocked = (s: FilledSkill) => (s.node.prereqs ?? []).every((p) => stateById.get(p) === 'done');
  const waiting = all.find((s) => s.state === 'planned' && open(s) && unlocked(s));
  if (waiting) return { skill: waiting, exercise: open(waiting), why: 'An exercise is waiting for this skill.' };
  const ready = all.find((s) => (s.state === 'empty' || (s.state === 'started' && !s.exercises.length)) && unlocked(s));
  return ready ? { skill: ready, exercise: null, why: 'No exercise yet, and nothing it depends on is missing.' } : null;
}

// ---------- marks: learning / done / skip set by hand
// Stored as roadmap progress under the built-in id `skills`, node `skills.<skill id>`
// (POST /api/roadmaps/skills/progress; state null clears). A mark outranks the
// exercise fill: done shows done, learning shows started, skip shows skip.
export type SkillMark = 'learning' | 'done' | 'skip';
export type SkillMarks = Record<string, SkillMark>;
const MARK_URL = '/api/roadmaps/skills/progress';

async function markCall(init?: RequestInit): Promise<{ progress?: Record<string, { state: SkillMark }> }> {
  const res = await fetch(MARK_URL, init);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data ?? {};
}

// Every mark, keyed by the bare skill id.
export async function loadSkillMarks(): Promise<SkillMarks> {
  const { progress = {} } = await markCall();
  const out: SkillMarks = {};
  for (const [node, e] of Object.entries(progress)) if (node.startsWith('skills.')) out[node.slice(7)] = e.state;
  return out;
}

// Set or clear (null) one skill's mark.
export const saveSkillMark = (id: string, state: SkillMark | null) =>
  markCall({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ node: `skills.${id}`, state, source: 'manual' }) });
