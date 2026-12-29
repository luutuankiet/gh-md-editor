// The skill map: the learner's own tree (domain > area > skill), read from the IDE
// server as the roadmap `skills` (a starter copy until they first change it) and
// filled from the exercises that name its ids in their lesson card. The fill is
// worked out on every render and never stored, like the streak. Ids are
// permanent: rename a title freely, never rename or reuse an id.

import type { FleetRow, HomeExercise } from './exercises-home.svelte';
import type { Lesson } from './lesson';
import { SKILLS_ROADMAP_ID, type Roadmap } from './roadmap';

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

const PREFIX = `${SKILLS_ROADMAP_ID}.`;
const bare = (nodeId: string) => (nodeId.startsWith(PREFIX) ? nodeId.slice(PREFIX.length) : nodeId);

// The loaded map; `roadmap` stays null until the first load answers.
let loaded = $state.raw<{ roadmap: Roadmap | null; error: string }>({ roadmap: null, error: '' });
export const skillMap = {
  get roadmap() { return loaded.roadmap; },
  get error() { return loaded.error; },
};

// The roadmap's flat nodes as a tree of bare skill ids, with every node and its parent by id.
function treeOf(roadmap: Roadmap | null) {
  const byId = new Map<string, SkillNode>();
  const parentById = new Map<string, SkillNode>();
  const tree: SkillNode[] = [];
  const flat = [...(roadmap?.nodes ?? [])].sort((a, b) => a.order - b.order);
  for (const n of flat) byId.set(bare(n.id), { id: bare(n.id), title: n.title, blurb: n.blurb, about: n.about, prereqs: n.prereqs?.map(bare) });
  for (const n of flat) {
    const node = byId.get(bare(n.id))!;
    const parent = n.parent ? byId.get(bare(n.parent)) : undefined;
    if (parent) { (parent.children ??= []).push(node); parentById.set(node.id, parent); } else tree.push(node);
  }
  return { tree, byId, parentById };
}
const index = $derived(treeOf(loaded.roadmap));

export const skillNode = (id: string): SkillNode | null => index.byId.get(id) ?? null;
// The title to show for an id; an id the map does not know shows as itself.
export const skillTitle = (id: string): string => index.byId.get(id)?.title ?? id;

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
    if (restored.has(key) || items.some((i) => i.origin?.host === r.host && i.origin?.id === r.id)) continue;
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

  const domains = index.tree.map((d): FilledDomain => {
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
export const skillParent = (id: string): SkillNode | null => index.parentById.get(id) ?? null;

// The skills that name this id as a prerequisite: what learning it unlocks.
export const skillLeadsTo = (id: string): SkillNode[] => [...index.byId.values()].filter((n) => n.prereqs?.includes(id));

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
const MAP_URL = `/api/roadmaps/${SKILLS_ROADMAP_ID}`;

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data;
}

// Loads the map and answers every mark, keyed by the bare skill id. A failed
// reload keeps the map on screen.
export async function loadSkillMap(): Promise<SkillMarks> {
  try {
    const { roadmap, progress } = await call<{ roadmap: Roadmap; progress: Record<string, { state: SkillMark }> }>(MAP_URL);
    loaded = { roadmap, error: '' };
    return Object.fromEntries(Object.entries(progress).map(([node, e]) => [bare(node), e.state]));
  } catch (e) {
    loaded = { ...loaded, error: (e as Error).message };
    throw e;
  }
}

// Set or clear (null) one skill's mark.
export const saveSkillMark = (id: string, state: SkillMark | null) =>
  call(`${MAP_URL}/progress`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ node: PREFIX + id, state, source: 'manual' }) });
