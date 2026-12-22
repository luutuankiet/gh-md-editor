// Personal roadmaps: a tree of things to learn for one subject, written in our
// own words, with the learner's progress, exercise links and daily check-ins
// kept beside it. The server stores these shapes as they are (server/roadmaps.mjs,
// and the cloud service when sync is on); roadmap-fill.ts computes the learner
// view from them. Nothing here is copied from roadmap.sh: a node may only point
// at a roadmap.sh page through `ref` (a slug and a node id).

import type { Lesson } from './lesson';
import skillTree from '../../server/skill-map.json';
// The prompt renderer the server and the `brief` command share (server/exercise-prompt.mjs).
export type { PromptNode, PromptExercise, PromptNeighbour, SkillGuideEntry } from '../../server/exercise-prompt.mjs';

export type NodeKind = 'milestone' | 'topic' | 'skill';
export type Priority = 'core' | 'optional' | 'skip';

export interface RoadmapNode {
  id: string;              // "sd.caching.cache-aside"; same grammar as skill ids
  title: string;
  kind: NodeKind;
  parent?: string;         // milestone > topic > skill
  order: number;           // position among siblings
  blurb?: string;          // own words, <= 280 chars
  about?: string;          // longer own words for the side panel, <= 600 chars
  tags?: string[];         // <= 12, each [a-z0-9-]{1,32}; exercise tags add to these
  prereqs?: string[];     // node ids that should be done first
  aliases?: string[];      // skill-map ids this node covers
  ref?: { site: 'roadmap.sh'; roadmap: string; node: string };  // a link, never content
  tailoring?: { priority: Priority; note?: string; by: 'agent' | 'owner'; at: string };
}

export interface Roadmap {
  id: string;              // short prefix, e.g. "py"; also the node id prefix
  title: string;
  summary: string;         // own words, <= 500 chars
  version: number;         // bumped on every write; a write sends the version it read
  updatedAt: string;       // ISO
  source: 'builtin' | 'agent' | 'owner';
  nodes: RoadmapNode[];
}

export type ProgressState = 'done' | 'learning' | 'skip';
export type ProgressSource = 'exercise' | 'manual' | 'agent';
export interface ProgressEntry { state: ProgressState; at: string; source: ProgressSource }
// One roadmap's progress: node id → entry. A node removed from the roadmap
// keeps its entry, so putting the node back restores it.
export type ProgressMap = Record<string, ProgressEntry>;

export type LinkResult = 'pass' | 'fail' | 'open';
export interface ExerciseLink {
  node: string; host: string; exId: string;
  blueprint: string;       // `{host}~{exId}`, the key of the archived copy
  result: LinkResult; tries: number; at: string;
}

export interface CheckIn {
  energy: number;          // 1 to 5
  minutesPlanned: number;
  minutesDone: number;
  note: string;
  plan: string[];          // node ids
  summary?: string;
}

// The lesson card as roadmaps read it: version 2 adds `nodes`, roadmap node
// ids the exercise trains. `skills` keeps its meaning; when both are present,
// both count.
export type RoadmapLesson = Lesson & { nodes?: string[] };

// One exercise as evidence for the learner view, local or from a link.
export interface ExerciseEvidence {
  key: string;             // `{host}~{exId}`
  same?: string;           // `{topic}/{name}`: copies in other workspaces share it and count once
  state: 'new' | 'attempted' | 'done';
  tries: number;
  at: string | null;       // last activity or pass, ISO
  lesson: RoadmapLesson | null;
  passes?: string[];       // ISO time of every grader pass; a by-hand finish has none
  byHand?: boolean;        // finished by hand, without a grader pass
  firstTry?: boolean;      // the first grader run passed
  assisted?: boolean;      // the learner asked the chat for help (nothing records it yet)
}

export const ID_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
export const ROADMAP_ID_RE = /^[a-z0-9-]{1,40}$/;
export const MAX_ROADMAP_BYTES = 512 * 1024;
export const TAG_RE = /^[a-z0-9-]{1,32}$/;   // same rule as lesson.json tags
export const SKILLS_ROADMAP_ID = 'skills';
const KINDS: NodeKind[] = ['milestone', 'topic', 'skill'];

// Every problem with a roadmap a writer sent, empty when it is fine: bad ids,
// duplicate ids, unknown parents or prereqs, a prereq cycle, a node outside
// the roadmap's prefix, text over its cap.
export function roadmapProblems(r: Roadmap): string[] {
  const out: string[] = [];
  if (!r || typeof r !== 'object') return ['not an object'];
  if (!ROADMAP_ID_RE.test(String(r.id))) out.push('id must be 1 to 40 lowercase letters, digits or dashes');
  if (typeof r.title !== 'string' || !r.title.trim()) out.push('title is empty');
  if (typeof r.summary === 'string' && r.summary.length > 500) out.push('summary is over 500 chars');
  if (!Array.isArray(r.nodes)) return [...out, 'nodes is not a list'];

  const ids = new Set<string>();
  for (const n of r.nodes) {
    if (!n || typeof n.id !== 'string' || !ID_RE.test(n.id)) { out.push(`bad node id ${JSON.stringify(n?.id)}`); continue; }
    if (ids.has(n.id)) out.push(`${n.id} appears twice`);
    ids.add(n.id);
    if (!n.id.startsWith(`${r.id}.`)) out.push(`${n.id} does not start with ${r.id}.`);
    if (typeof n.order !== 'number' || !Number.isFinite(n.order)) out.push(`${n.id} order must be a number`);
    if ((n.prereqs ?? []).length > 20 || (n.aliases ?? []).length > 20) out.push(`${n.id} has over 20 prereqs or aliases`);
    if (typeof n.title !== 'string' || !n.title.trim()) out.push(`${n.id} has no title`);
    if (!KINDS.includes(n.kind)) out.push(`${n.id} kind must be milestone, topic or skill`);
    if (typeof n.blurb === 'string' && n.blurb.length > 280) out.push(`${n.id} blurb is over 280 chars`);
    if (n.about !== undefined && (typeof n.about !== 'string' || n.about.length > 600)) out.push(`${n.id} about must be text of at most 600 chars`);
    if (n.tags !== undefined && (!Array.isArray(n.tags) || n.tags.length > 12 || !n.tags.every((t) => typeof t === 'string' && TAG_RE.test(t)))) out.push(`${n.id} tags must be up to 12 of [a-z0-9-]{1,32}`);
    for (const a of n.aliases ?? []) if (!ID_RE.test(a)) out.push(`${n.id} alias ${JSON.stringify(a)} is not a skill id`);
  }
  for (const n of r.nodes) {
    if (!n || typeof n.id !== 'string') continue;
    if (n.parent !== undefined && !ids.has(n.parent)) out.push(`${n.id} parent ${n.parent} is not in the roadmap`);
    for (const p of n.prereqs ?? []) if (!ids.has(p)) out.push(`${n.id} prereq ${p} is not in the roadmap`);
  }
  const cycle = prereqCycle(r.nodes);
  if (cycle) out.push(`prereq cycle: ${cycle.join(' > ')}`);
  return out;
}

// The first prereq cycle found, as a list of ids, or null.
function prereqCycle(nodes: RoadmapNode[]): string[] | null {
  const next = new Map(nodes.map((n) => [n.id, n.prereqs ?? []]));
  const mark = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    if (mark.get(id) === 2) return null;
    if (mark.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    mark.set(id, 1);
    stack.push(id);
    for (const p of next.get(id) ?? []) {
      if (!next.has(p)) continue;
      const found = visit(p);
      if (found) return found;
    }
    stack.pop();
    mark.set(id, 2);
    return null;
  };
  for (const id of next.keys()) {
    const found = visit(id);
    if (found) return found;
  }
  return null;
}

// The shipped skill map (server/skill-map.json) as a read-only roadmap with id `skills`, so every
// skill id is also a node and each node aliases its own id. Its version is
// the skill map's version. Twin of skillsRoadmap() in server/roadmaps.mjs: change both.
type SkillTreeNode = { id: string; title: string; blurb?: string; about?: string; prereqs?: string[]; children?: SkillTreeNode[] };
export function skillMapRoadmap(): Roadmap {
  const tree = skillTree as { version: number; nodes: SkillTreeNode[] };
  const nodes: RoadmapNode[] = [];
  const kindAt: NodeKind[] = ['milestone', 'topic', 'skill'];
  const walk = (list: SkillTreeNode[] | undefined, parent: string | undefined, depth: number) => {
    (list ?? []).forEach((s, order) => {
      nodes.push({
        id: `${SKILLS_ROADMAP_ID}.${s.id}`, title: s.title, kind: kindAt[Math.min(depth, 2)], order,
        ...(parent ? { parent } : {}), ...(s.blurb ? { blurb: s.blurb } : {}), ...(s.about ? { about: s.about } : {}),
        ...(s.prereqs?.length ? { prereqs: s.prereqs.map((p) => `${SKILLS_ROADMAP_ID}.${p}`) } : {}), aliases: [s.id],
      });
      walk(s.children, `${SKILLS_ROADMAP_ID}.${s.id}`, depth + 1);
    });
  };
  walk(tree.nodes, undefined, 0);
  return {
    id: SKILLS_ROADMAP_ID, title: 'Skill map', summary: 'The skill map exercises name in their lesson card.',
    version: tree.version, updatedAt: '1970-01-01T00:00:00.000Z', source: 'builtin', nodes,
  };
}
