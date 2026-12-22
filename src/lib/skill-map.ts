// The skill map: a hand-written tree (domain > area > skill) in skill-map.json,
// filled from the exercises that name its ids in their lesson card. The fill is
// worked out on every render and never stored, like the streak. Ids are
// permanent: rename a title freely, never rename or reuse an id.

import tree from './skill-map.json';
import type { FleetRow, HomeExercise } from './exercises-home.svelte';

export type SkillNode = { id: string; title: string; blurb?: string; children?: SkillNode[] };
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

// The lesson card is optional and typed by another module; read only `skills`.
function skillsOf(row: { lesson?: unknown }): string[] {
  const skills = (row.lesson as { skills?: unknown } | null | undefined)?.skills;
  return Array.isArray(skills) ? skills.filter((s): s is string => typeof s === 'string') : [];
}

// The exercises that count: local rows still on disk plus every remote row,
// archived ones included (a finish still counts after a delete). A remote row
// that some exercise was restored from is skipped, so it is not counted twice.
export function mapExercises(items: HomeExercise[], remote: FleetRow[], local: FleetRow[]): MapExercise[] {
  const restored = new Set<string>();
  for (const r of [...local, ...remote]) {
    const from = (r as { restoredFrom?: string | null }).restoredFrom;
    if (from) restored.add(from);
  }
  const out: MapExercise[] = [];
  for (const i of items) {
    if (i.missing) continue;
    out.push({
      key: `local:${i.path}`, name: i.name, topic: i.topic, state: i.state ?? 'new',
      skills: skillsOf(i as { lesson?: unknown }), host: null, archived: false, local: i, remote: null,
    });
  }
  for (const r of remote) {
    const key = `${r.host ?? ''}~${r.id}`;
    if (restored.has(key)) continue;
    out.push({
      key, name: r.name, topic: r.topic, state: r.state,
      skills: skillsOf(r as { lesson?: unknown }), host: r.host ?? null, archived: !!r.localDeleted, local: null, remote: r,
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

export function fillSkillMap(exercises: MapExercise[]): SkillMapFill {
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
        return { node: s, state: stateOf(list), exercises: list };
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
