// What an exercise or a topic leads to: its roadmap topics and its skills on
// the skill map, with the names, path, state and exercise count a chip and its
// peek show. Every lookup on either map that the home needs goes through here.

import { home, fleet, titleOf, type FleetRow, type HomeExercise } from './exercises-home.svelte';
import { buildLineage, type Item, type Related } from './lineage';
import type { Lesson } from './lesson';
import { SKILLS_ROADMAP_ID, type Roadmap, type RoadmapNode } from './roadmap';
import type { LearnerView } from './roadmap-fill';
import { loadList, lookOf, rm, type Look } from './roadmaps.svelte';
import { fillSkillMap, loadSkillMap, mapExercises, skillMap, skillNode, skillParent, skillsInOrder, type MapExercise, type SkillMarks } from './skill-map.svelte';

export type Link = { kind: 'node' | 'skill'; id: string };
export const linkKey = (l: Link) => `${l.kind}:${l.id}`;

// A lesson may name a skill in `skills`, or in `nodes` as `skills.<id>`: both are the same skill.
const SKILL_PREFIX = 'skills.';
export const linkOfNode = (id: string): Link => (id.startsWith(SKILL_PREFIX) ? { kind: 'skill', id: id.slice(SKILL_PREFIX.length) } : { kind: 'node', id });
const rawLinks = (l: Lesson | null | undefined): Link[] => [...(l?.nodes ?? []).map(linkOfNode), ...(l?.skills ?? []).map((id): Link => ({ kind: 'skill', id }))];

// The links of one lesson, or of all lessons of a topic: most used first, each once.
export function linksOf(lessons: (Lesson | null | undefined)[], topicNodes: string[] = []): Link[] {
  const used = new Map<string, { link: Link; n: number }>();
  const add = (link: Link, n: number) => {
    const key = linkKey(link);
    const seen = used.get(key);
    if (seen) seen.n += n; else used.set(key, { link, n });
  };
  for (const lesson of lessons) {
    const once = new Map(rawLinks(lesson).map((link) => [linkKey(link), link]));
    for (const link of once.values()) add(link, 1);
  }
  for (const id of topicNodes) add(linkOfNode(id), 0);
  return [...used.values()].sort((a, b) => b.n - a.n).map((u) => u.link);
}

// ---------- the maps, loaded once per page and again after a grader run

// The first part of a node id is its roadmap's id.
export const roadmapOf = (nodeId: string) => nodeId.slice(0, nodeId.indexOf('.'));

type Loaded = {
  status: 'loading' | 'ready' | 'missing' | 'error';
  title: string; nodes: Map<string, RoadmapNode>; parents: Set<string>; view: LearnerView | null;
};
let byId = $state.raw<Record<string, Loaded>>({});
let marks = $state.raw<SkillMarks>({});
let skillsAsked = false;
const asked = new Set<string>();

async function loadMap(id: string): Promise<Loaded> {
  const blank: Loaded = { status: 'error', title: id, nodes: new Map(), parents: new Set(), view: null };
  const q = encodeURIComponent(id);
  try {
    const [full, learner] = await Promise.all([fetch(`/api/roadmaps/${q}`), fetch(`/api/learner?roadmap=${q}`)]);
    if (full.status === 404) return { ...blank, status: 'missing' };
    if (!full.ok) return blank;
    const { roadmap } = (await full.json()) as { roadmap: Roadmap };
    return {
      status: 'ready', title: roadmap.title,
      nodes: new Map(roadmap.nodes.map((n) => [n.id, n])),
      parents: new Set(roadmap.nodes.flatMap((n) => (n.parent ? [n.parent] : []))),
      view: learner.ok ? ((await learner.json()) as LearnerView) : null,
    };
  } catch {
    return blank;
  }
}
async function fetchInto(id: string) {
  const next = await loadMap(id);
  // A failed reload keeps what is on screen.
  if (next.status === 'error' && byId[id]?.status === 'ready') return;
  byId = { ...byId, [id]: next };
}
const fetchSkills = () => loadSkillMap().then((m) => { marks = m; }, () => {});

// Loads the maps these links live on, each once.
export function needMaps(links: Link[]) {
  for (const l of links) {
    if (l.kind === 'skill') {
      if (!skillsAsked) { skillsAsked = true; void fetchSkills(); }
      continue;
    }
    const id = roadmapOf(l.id);
    if (!asked.has(id)) { asked.add(id); void fetchInto(id); }
  }
}
export function refreshMaps() {
  if (skillsAsked) void fetchSkills();
  for (const id of asked) void fetchInto(id);
}

// ---------- what a chip and its peek show

const exercises = $derived(mapExercises(home.items, fleet.enabled ? fleet.exercises : [], fleet.enabled ? fleet.local : []));
const skillStates = $derived(new Map(skillsInOrder(fillSkillMap(exercises, marks)).map((s) => [s.node.id, s.state])));

export type LinkInfo = {
  // null while the map loads or when it could not be read.
  known: boolean | null;
  map: string; title: string;
  // From the top of the map down to the thing itself.
  path: string[];
  about: string; look: Look | null;
};

function skillInfo(id: string): LinkInfo {
  const node = skillNode(id);
  if (!node) return { known: skillMap.roadmap ? false : null, map: '', title: id, path: [], about: '', look: null };
  const path = [node.title];
  for (let up = skillParent(id); up; up = skillParent(up.id)) path.unshift(up.title);
  const state = skillStates.get(id);
  const look: Look | null = marks[id] === 'skip' ? 'skip' : state === undefined ? null : state === 'done' ? 'done' : state === 'started' ? 'learning' : 'todo';
  return { known: true, map: skillParent(id)?.title ?? 'Skill map', title: node.title, path, about: node.about ?? node.blurb ?? '', look };
}

function nodeInfo(id: string): LinkInfo {
  const map = byId[roadmapOf(id)];
  const node = map?.nodes.get(id);
  if (!map || !node) {
    const known = map && (map.status === 'ready' || map.status === 'missing') ? false : null;
    return { known, map: map?.status === 'ready' ? map.title : '', title: id, path: [], about: '', look: null };
  }
  const path = [node.title];
  for (let up = map.nodes.get(node.parent ?? ''); up; up = map.nodes.get(up.parent ?? '')) path.unshift(up.title);
  const state = map.view?.nodes.find((n) => n.id === id);
  const look = state ? lookOf(state, new Set(map.view!.frontier), !map.parents.has(id)) : null;
  return { known: true, map: map.title, title: node.title, path: [map.title, ...path], about: node.about ?? node.blurb ?? '', look };
}

export const describe = (l: Link): LinkInfo => (l.kind === 'skill' ? skillInfo(l.id) : nodeInfo(l.id));

// The exercises that count toward a link, on every host. A roadmap topic also
// counts the ones that name a skill it covers, as its own page does.
export function countOf(l: Link): { done: number; total: number } {
  const covers = l.kind === 'node' ? byId[roadmapOf(l.id)]?.nodes.get(l.id)?.aliases ?? [] : [];
  const wanted = new Set([linkKey(l), ...covers.map((id) => linkKey({ kind: 'skill', id }))]);
  const lessonOf = (e: MapExercise) => e.local?.lesson ?? e.remote?.lesson;
  const rows = exercises.filter((e) => rawLinks(lessonOf(e)).some((x) => wanted.has(linkKey(x))));
  return { done: rows.filter((e) => e.state === 'done').length, total: rows.length };
}

// ---------- where an item sits: exercise, topic, skill, roadmap

// Every roadmap, not only the ones a lesson names: a skill's roadmap items can be on any of them.
let everyAsked = false;
async function askEvery() {
  if (!rm.list.data) await loadList();
  for (const { id } of rm.list.data ?? []) if (id !== SKILLS_ROADMAP_ID && !asked.has(id)) { asked.add(id); void fetchInto(id); }
}
export function needAllMaps() {
  if (everyAsked) return;
  everyAsked = true;
  if (!skillsAsked) { skillsAsked = true; void fetchSkills(); }
  void askEvery();
}

// An exercise here goes by its path, one on another host by host and id.
export function exerciseItem(item?: HomeExercise, remote?: FleetRow): Item {
  const own = item ?? (remote && (!remote.host || remote.host === fleet.host)
    ? home.items.find((i) => [i.path, i.dir].some((p) => p && (p === remote.clientPath || p === remote.path))) : undefined);
  return { kind: 'exercise', id: own?.path ?? remoteId(remote) };
}
const remoteId = (r?: FleetRow) => (r ? `${r.host ?? ''}~${r.id}` : '');

// A topic on another host has no folder here, so its id names the host.
const HOST_TOPIC = 'host:';
const hostTopic = (host: string, topic: string) => `${HOST_TOPIC}${host}/${topic}`;
export function parseHostTopic(id: string): { host: string; topic: string } | null {
  if (!id.startsWith(HOST_TOPIC)) return null;
  const rest = id.slice(HOST_TOPIC.length), cut = rest.indexOf('/');
  return { host: rest.slice(0, cut), topic: rest.slice(cut + 1) };
}

const lineage = $derived(buildLineage({
  exercises: exercises.map((e) => {
    const lesson = e.local?.lesson ?? e.remote?.lesson;
    return {
      id: e.local?.path ?? remoteId(e.remote ?? undefined),
      topic: e.local?.topicPath ?? hostTopic(e.host ?? '', e.topic),
      nodes: lesson?.nodes, skills: lesson?.skills,
    };
  }),
  topics: [...new Set(home.items.map((i) => i.topicPath))].map((id) => ({ id, nodes: home.topicMeta[id]?.nodes })),
  nodes: Object.values(byId).flatMap((m) => [...m.nodes.values()]),
}));
export const lineageOf = (item: Item): Related[] => lineage.of(item);

export type Step = { title: string; map: string; host: string; look: Look | null; known: boolean | null };
export function stepOf(item: Item): Step {
  if (item.kind === 'node' || item.kind === 'skill') return { host: '', ...describe({ kind: item.kind, id: item.id }) };
  const plain = { map: '', host: '', look: null, known: true };
  if (item.kind === 'topic') {
    const away = parseHostTopic(item.id);
    return { ...plain, title: titleOf(away?.topic ?? item.id.split('/').pop() ?? item.id), host: away?.host ?? '' };
  }
  const e = exercises.find((x) => (x.local?.path ?? remoteId(x.remote ?? undefined)) === item.id);
  return { ...plain, title: titleOf(e?.name ?? item.id.split('/').pop() ?? item.id), host: e?.host ?? '' };
}

// What holds a skill or a roadmap item on its own map, nearest first, the roadmap last.
export function holdersOf(item: Item): { kind: 'skill' | 'node' | 'roadmap'; id: string; title: string }[] {
  const out: { kind: 'skill' | 'node' | 'roadmap'; id: string; title: string }[] = [];
  if (item.kind === 'skill') for (let up = skillParent(item.id); up; up = skillParent(up.id)) out.push({ kind: 'skill', id: up.id, title: up.title });
  if (item.kind === 'node') {
    const map = byId[roadmapOf(item.id)];
    for (let up = map?.nodes.get(map.nodes.get(item.id)?.parent ?? ''); up; up = map!.nodes.get(up.parent ?? '')) out.push({ kind: 'node', id: up.id, title: up.title });
    if (map?.status === 'ready') out.push({ kind: 'roadmap', id: roadmapOf(item.id), title: map.title });
  }
  return out;
}
