// One graph of everything there is to learn: exercises at the bottom, topics
// above them, roadmaps and fields at the top, skills and principles across.
// Framework-free and computed on read: nothing here is stored.
//
//   node  exercise | topic | skill | principle | group (field, area, roadmap, milestone)
//   edge  in      "is part of", the only edge that folds; it never loops
//         trains  exercise or topic to skill
//         shows   exercise to principle
//         needs   "do this first"; may loop, so it is only followed one step
//   by    author     somebody wrote it
//         derived    counted from written links
//         suggested  a guess: draw it dashed, never count it as progress
//
// Ids: `ex:<folder>/<name>`, `set:<folder>`, `roadmap:<id>`, `principle:<id>`;
// roadmap and skill map items keep their own id (`git.model`, `skills.se.api`).
// Every list comes back in one fixed order, which does not depend on the order
// the input arrived in, so a reload or a fold never reshuffles the picture.

import { treeOrder } from './roadmap-fill';
import { SKILLS_ROADMAP_ID, type Roadmap, type RoadmapNode } from './roadmap';

export type GraphKind = 'exercise' | 'topic' | 'skill' | 'principle' | 'group';
export type GroupRole = 'field' | 'area' | 'roadmap' | 'milestone';
export type EdgeKind = 'in' | 'trains' | 'shows' | 'needs';
export type By = 'author' | 'derived' | 'suggested';
export type ExerciseState = 'new' | 'attempted' | 'done';

export type GraphCopy = { host: string | null; id: string | null; path: string | null; archived: boolean };
export type GraphNode = {
  id: string; kind: GraphKind; title: string;
  role?: GroupRole;
  origin?: 'roadmap' | 'folder';     // a topic: from a roadmap, or only an exercise folder ("Not on a roadmap yet")
  text?: string;                     // blurb or summary
  tags?: string[];
  // Exercises only.
  set?: string; state?: ExerciseState; copies?: GraphCopy[]; archived?: boolean;
  principleText?: string;
  unknown?: string[];                // ids the lesson names that no loaded map has
};
export type GraphEdge = {
  id: string; from: string; to: string; kind: EdgeKind; by: By;
  primary?: boolean;                 // `in`: the main parent
  n?: number;                        // derived: how many exercises it was counted from
};

// Fits both a home page row and a fleet row.
export type GraphExercise = {
  topic: string; name: string; state: ExerciseState | null;
  path?: string; dir?: string; clientPath?: string; topicPath?: string;
  host?: string; id?: string;
  missing?: boolean; localDeleted?: boolean; summary?: string | null;
  lesson?: { nodes?: string[]; skills?: string[]; buildsOn?: string[]; principles?: string[]; principle?: string; tags?: string[] } | null;
};
export type LearningGraphInput = {
  exercises: readonly GraphExercise[];                         // this host's rows and every other host's, together
  roadmaps: readonly (Roadmap & { field?: string })[];         // `field`: the skill map item the roadmap belongs to
  skillMap?: Roadmap | null;
  topicMeta?: Record<string, { title?: string; nodes?: string[] } | null | undefined>;  // by `topicPath`
  principles?: readonly { id: string; title: string; blurb?: string }[];
  suggested?: readonly { from: string; to: string; kind: EdgeKind }[];
};

export type PathStep = { id: string; kind: GraphKind; role?: GroupRole; title: string; by: By | null };  // `by`: the link up to this step
export type PathStop = {
  at: string | null;                 // the last step that could be reached
  missing: 'item' | 'topic' | 'roadmap' | 'field' | 'parent';
  reason: string;
};
export type Place = { steps: PathStep[]; stop: PathStop | null };  // lowest first; `stop` is null when it reaches a field
export type UpPath = Place & { more: Place[]; moreLabel: string };

export type Lineage = {
  above: string[]; below: string[]; across: string[];
  all: Set<string>;                  // the item itself and all three
  edges: Set<string>;                // ids of the links that were followed
};

export type FoldLevel = 'roadmap' | 'topic' | 'exercise';
export type VisibleNode = {
  node: GraphNode;
  under: string | null;              // the open node it is drawn in
  open: boolean; canOpen: boolean;
  inside: { exercises: number; done: number };  // each exercise counted once, under its main parent
};
export type VisibleEdge = {
  id: string; from: string; to: string; kind: EdgeKind; by: By;
  count: number;                     // items behind the line; safe to add up over nodes
  also: number;                      // exercises behind it whose main place is elsewhere, so counted there
  edges: string[];                   // the graph edges it stands for
};
export type FoldedGraph = { nodes: VisibleNode[]; edges: VisibleEdge[] };

export type Touch = { id: string; title: string; by: By; exercises: string[]; done: number; topics: string[] };
export type Touches = { skills: Touch[]; principles: Touch[] };
export type Found = { ids: string[]; lineage: Set<string> };

export type LearningGraph = {
  nodes: GraphNode[]; edges: GraphEdge[];
  node: (id: string) => GraphNode | null;
  resolve: (id: string) => string | null;
  pathUp: (id: string, cameFrom?: string) => UpPath;
  lineage: (id: string) => Lineage;
  foldTo: (level: FoldLevel, openedIds?: Iterable<string>) => FoldedGraph;
  touches: (id: string) => Touches;
  find: (text: string) => Found;
};

export const exerciseNodeId = (topic: string, name: string) => `ex:${topic}/${name}`;
export const folderNodeId = (topic: string) => `set:${topic}`;
export const roadmapNodeId = (id: string) => `roadmap:${id}`;
export const principleNodeId = (id: string) => `principle:${id}`;

const SKILL_PREFIX = `${SKILLS_ROADMAP_ID}.`;
export const skillNodeId = (id: string) => (id.startsWith(SKILL_PREFIX) ? id : SKILL_PREFIX + id);

const STATE_RANK: Record<ExerciseState, number> = { new: 0, attempted: 1, done: 2 };
const BY_RANK: Record<By, number> = { author: 0, derived: 1, suggested: 2 };
const FOLDS_AT: Record<FoldLevel, number> = { roadmap: 1, topic: 2, exercise: 3 };
const names = new Intl.Collator('en', { numeric: true });
const byName = (a: string, b: string) => names.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
const surest = (a: By, b: By): By => (BY_RANK[a] <= BY_RANK[b] ? a : b);

function addTo<K, V>(map: Map<K, Set<V>>, key: K, value: V) {
  const set = map.get(key);
  if (set) set.add(value); else map.set(key, new Set([value]));
}

// ---------- copies of one exercise

type Merged = { topic: string; name: string; rows: GraphExercise[] };

// One entry per folder and name, on whatever host. This host's copy speaks
// first, because the synced list can lack the roadmap links; then by host name.
function mergeCopies(rows: readonly GraphExercise[]): Merged[] {
  const byKey = new Map<string, Merged>();
  for (const row of rows) {
    if (row.missing) continue;
    const key = exerciseNodeId(row.topic, row.name);
    const seen = byKey.get(key);
    if (seen) seen.rows.push(row); else byKey.set(key, { topic: row.topic, name: row.name, rows: [row] });
  }
  const place = (r: GraphExercise) => r.path ?? r.clientPath ?? r.id ?? '';
  for (const m of byKey.values()) m.rows.sort((a, b) => byName(a.host ?? '', b.host ?? '') || byName(place(a), place(b)));
  return [...byKey.values()].sort((a, b) => byName(a.topic, b.topic) || byName(a.name, b.name));
}

const union = (rows: GraphExercise[], pick: (l: NonNullable<GraphExercise['lesson']>) => string[] | undefined): string[] =>
  [...new Set(rows.flatMap((r) => (r.lesson && pick(r.lesson)) ?? []))];

// ---------- the graph

export function buildLearningGraph(input: LearningGraphInput): LearningGraph {
  const nodes = new Map<string, GraphNode>();      // filled in the fixed order
  const edges = new Map<string, GraphEdge>();
  const known = new Map<string, string>();         // other names of an exercise: its paths, `host~id`

  const addNode = (n: GraphNode) => { if (!nodes.has(n.id)) nodes.set(n.id, n); };
  const addEdge = (from: string, to: string, kind: EdgeKind, by: By, extra: Partial<GraphEdge> = {}) => {
    const id = `${from} ${kind} ${to}`;
    if (from !== to && !edges.has(id)) edges.set(id, { id, from, to, kind, by, ...extra });
  };

  // A roadmap or the skill map as nodes. A parent that is unknown, or that
  // leads back to the item itself, is ignored and the item sits at the top.
  const addMap = (map: Roadmap, top: string | null, looks: (n: RoadmapNode) => Partial<GraphNode> & { kind: GraphKind }) => {
    const parentOf = new Map(map.nodes.map((n) => [n.id, n.parent]));
    const safeParent = (id: string): string | null => {
      const parent = parentOf.get(id);
      if (!parent || !parentOf.has(parent)) return null;
      const seen = new Set<string>();
      for (let up: string | undefined = parent; up && !seen.has(up); up = parentOf.get(up)) {
        if (up === id) return null;
        seen.add(up);
      }
      return parent;
    };
    for (const n of treeOrder(map)) {
      addNode({ id: n.id, title: n.title, text: n.blurb, tags: n.tags, ...looks(n) });
      const parent = safeParent(n.id) ?? top;
      if (parent) addEdge(n.id, parent, 'in', 'author', { primary: true });
    }
  };

  const skillMap = input.skillMap ?? input.roadmaps.find((r) => r.id === SKILLS_ROADMAP_ID) ?? null;
  const roadmaps = input.roadmaps.filter((r) => r.id !== SKILLS_ROADMAP_ID).sort((a, b) => byName(a.id, b.id));
  if (skillMap) {
    addMap(skillMap, null, (n) => (n.kind === 'skill' ? { kind: 'skill' } : { kind: 'group', role: n.kind === 'milestone' ? 'field' : 'area' }));
  }
  for (const r of roadmaps) {
    addNode({ id: roadmapNodeId(r.id), kind: 'group', role: 'roadmap', title: r.title, text: r.summary });
    addMap(r, roadmapNodeId(r.id), (n) => (n.kind === 'milestone' ? { kind: 'group', role: 'milestone' } : { kind: 'topic', origin: 'roadmap' }));
  }
  const mapNodes = [...(skillMap?.nodes ?? []), ...roadmaps.flatMap((r) => r.nodes)];
  for (const n of mapNodes) for (const need of n.prereqs ?? []) if (nodes.has(need)) addEdge(n.id, need, 'needs', 'author');
  for (const r of roadmaps) {
    for (const n of r.nodes) for (const s of n.aliases ?? []) if (nodes.has(skillNodeId(s))) addEdge(n.id, skillNodeId(s), 'trains', 'author');
  }

  // Exercises, folder topics first so that they come before them in the order.
  const isPlace = (id: string) => { const n = nodes.get(id); return !!n && !id.startsWith(SKILL_PREFIX) && (n.kind === 'topic' || n.kind === 'group'); };
  const isSkill = (id: string) => id.startsWith(SKILL_PREFIX) && nodes.has(id);
  const exercises = mergeCopies(input.exercises).map((m) => {
    const id = exerciseNodeId(m.topic, m.name);
    const metas = m.rows.map((r) => (r.topicPath ? input.topicMeta?.[r.topicPath] : null)).filter((x) => !!x);
    const named = union(m.rows, (l) => l.nodes);
    const places = named.filter((n) => !n.startsWith(SKILL_PREFIX));
    const skills = [...new Set([...named.filter((n) => n.startsWith(SKILL_PREFIX)), ...union(m.rows, (l) => l.skills).map(skillNodeId)])];
    const own = places.filter(isPlace);
    // A folder that names exactly one roadmap item places its exercises there;
    // one that names several does not say which exercise belongs to which.
    const fromFolder = own.length ? [] : [...new Set(metas.flatMap((x) => x.nodes ?? []))].filter(isPlace);
    return {
      ...m, id, places, skills, fromFolder,
      folderTitle: metas.find((x) => x.title)?.title,
      parents: own.length ? own : fromFolder.length === 1 ? fromFolder : [folderNodeId(m.topic)],
      parentBy: (fromFolder.length === 1 ? 'derived' : 'author') as By,
    };
  });
  for (const e of exercises) {
    if (e.parents[0] === folderNodeId(e.topic)) addNode({ id: e.parents[0], kind: 'topic', origin: 'folder', title: e.folderTitle ?? e.topic });
  }
  for (const e of exercises) {
    const { rows } = e;
    const unknown = [...e.places.filter((n) => !isPlace(n)), ...e.skills.filter((s) => !isSkill(s))];
    const states = rows.map((r) => r.state ?? 'new');
    addNode({
      id: e.id, kind: 'exercise', title: e.name, set: e.topic,
      text: rows.find((r) => r.summary)?.summary ?? undefined,
      tags: union(rows, (l) => l.tags),
      state: states.reduce((a, b) => (STATE_RANK[b] > STATE_RANK[a] ? b : a)),
      copies: rows.map((r) => ({ host: r.host ?? null, id: r.id ?? null, path: r.path ?? r.clientPath ?? null, archived: !!r.localDeleted })),
      archived: rows.every((r) => r.localDeleted),
      principleText: rows.find((r) => r.lesson?.principle)?.lesson?.principle,
      ...(unknown.length ? { unknown } : {}),
    });
    for (const r of rows) {
      if (r.host && r.id) known.set(`${r.host}~${r.id}`, e.id);
      // A path alone names a file on this host; another host may use the same path for something else.
      if (!r.host) for (const p of [r.path, r.dir, r.clientPath]) if (p) known.set(p, e.id);
    }
  }
  for (const p of input.principles ?? []) addNode({ id: principleNodeId(p.id), kind: 'principle', title: p.title, text: p.blurb });

  const counted = new Map<string, Map<string, Set<string>>>();   // topic, skill, the exercises that join them
  for (const e of exercises) {
    e.parents.forEach((p, i) => addEdge(e.id, p, 'in', e.parentBy, { primary: i === 0 }));
    if (e.fromFolder.length > 1) for (const p of e.fromFolder) addEdge(e.id, p, 'in', 'suggested', { primary: false });
    for (const s of e.skills.filter(isSkill)) {
      addEdge(e.id, s, 'trains', 'author');
      for (const p of e.parents) {
        if (!counted.has(p)) counted.set(p, new Map());
        addTo(counted.get(p)!, s, e.id);
      }
    }
    for (const need of union(e.rows, (l) => l.buildsOn)) {
      const to = nodes.has(need) ? need : skillNodeId(need);
      if (nodes.has(to)) addEdge(e.id, to, 'needs', 'author');
    }
    for (const p of union(e.rows, (l) => l.principles).map(principleNodeId)) if (nodes.has(p)) addEdge(e.id, p, 'shows', 'author');
  }
  for (const [topic, skills] of counted) for (const [skill, by] of skills) addEdge(topic, skill, 'trains', 'derived', { n: by.size });

  const order = new Map([...nodes.keys()].map((id, i) => [id, i]));
  const at = (id: string) => order.get(id) ?? Infinity;
  const sorted = (ids: Iterable<string>) => [...ids].sort((a, b) => at(a) - at(b));

  const mainParent = (id: string): string | null => parentsOf(id).find((e) => e.primary)?.to ?? null;
  const outOf = new Map<string, GraphEdge[]>();
  const into = new Map<string, GraphEdge[]>();
  const index = () => {
    outOf.clear(); into.clear();
    for (const e of edges.values()) {
      (outOf.get(e.from) ?? outOf.set(e.from, []).get(e.from)!).push(e);
      (into.get(e.to) ?? into.set(e.to, []).get(e.to)!).push(e);
    }
  };
  const outs = (id: string, kind: EdgeKind) => (outOf.get(id) ?? []).filter((e) => e.kind === kind);
  const ins = (id: string, kind: EdgeKind) => (into.get(id) ?? []).filter((e) => e.kind === kind);
  const parentsOf = (id: string) => outs(id, 'in');
  index();

  // A roadmap sits in the field its owner names, else in the one most of its
  // exercises and topics train for. With neither, its path stops and says so.
  const topOf = (id: string) => { let top = id; for (let up = mainParent(top); up; up = mainParent(top)) top = up; return top; };
  const votes = new Map<string, Map<string, Set<string>>>();
  for (const e of [...edges.values()]) {
    if (e.kind !== 'trains' || e.by !== 'author') continue;
    const field = topOf(e.to);
    if (nodes.get(field)?.role !== 'field') continue;
    const places = nodes.get(e.from)?.kind === 'exercise' ? parentsOf(e.from).filter((p) => p.by !== 'suggested').map((p) => p.to) : [e.from];
    for (const top of new Set(places.map(topOf))) {
      if (!votes.has(top)) votes.set(top, new Map());
      addTo(votes.get(top)!, field, `${e.from} ${e.to}`);
    }
  }
  for (const r of roadmaps) {
    const id = roadmapNodeId(r.id);
    const named = r.field ? skillNodeId(r.field) : '';
    if (nodes.get(named)?.kind === 'group') { addEdge(id, named, 'in', 'author', { primary: true }); continue; }
    const [best] = [...(votes.get(id) ?? [])].sort((a, b) => b[1].size - a[1].size || at(a[0]) - at(b[0]));
    if (best) addEdge(id, best[0], 'in', 'derived', { primary: true, n: best[1].size });
  }
  // Guesses go last, so they never replace a written or counted link. An
  // exercise may be suggested a place; nothing else moves on a guess.
  for (const s of input.suggested ?? []) {
    if (!nodes.has(s.from) || !nodes.has(s.to)) continue;
    if (s.kind === 'in' && !(nodes.get(s.from)!.kind === 'exercise' && isPlace(s.to))) continue;
    addEdge(s.from, s.to, s.kind, 'suggested', s.kind === 'in' ? { primary: false } : {});
  }

  const primaryFirst = (e: GraphEdge) => (e.kind === 'in' && e.primary ? 0 : 1);
  const edgeList = [...edges.values()].sort((a, b) => at(a.from) - at(b.from) || primaryFirst(a) - primaryFirst(b));
  edges.clear();
  for (const e of edgeList) edges.set(e.id, e);
  index();

  const graph = {
    nodes: [...nodes.values()], edges: edgeList,
    node: (id: string) => nodes.get(resolve(id) ?? '') ?? null,
    resolve, pathUp, lineage, foldTo, touches, find,
  };
  return graph;

  // The graph id for any name an item goes by: its own id, a bare skill id, an
  // exercise's path on this host, `host~id`, or a learner search id (`node:...`).
  function resolve(id: string): string | null {
    for (const name of [id, id.replace(/^(node|exercise):/, '')]) {
      const hit = nodes.has(name) ? name : known.get(name) ?? (nodes.has(`ex:${name}`) ? `ex:${name}` : null) ?? (nodes.has(skillNodeId(name)) ? skillNodeId(name) : null);
      if (hit) return hit;
    }
    return null;
  }

  // Every item reachable through `in`, up or down, without the start.
  function walk(start: string, dir: 'up' | 'down', used?: Set<string>, skipGuesses = false): Set<string> {
    const seen = new Set<string>();
    const todo = [start];
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      for (const e of dir === 'up' ? parentsOf(id) : ins(id, 'in')) {
        if (skipGuesses && e.by === 'suggested') continue;
        used?.add(e.id);
        const next = dir === 'up' ? e.to : e.from;
        if (next !== start && !seen.has(next)) { seen.add(next); todo.push(next); }
      }
    }
    return seen;
  }

  // ---------- where am I

  function stopAt(id: string): PathStop | null {
    const n = nodes.get(id)!;
    if (n.role === 'field') return null;
    if (n.role === 'roadmap') return { at: id, missing: 'field', reason: 'This roadmap is not placed in a field yet.' };
    if (n.origin === 'folder') return { at: id, missing: 'roadmap', reason: 'Not on a roadmap yet: the exercise names no roadmap topic.' };
    if (n.kind === 'principle') return { at: id, missing: 'parent', reason: 'A principle runs across every field, so nothing sits above it.' };
    return { at: id, missing: 'parent', reason: 'Nothing is recorded above this item.' };
  }

  function placeFrom(id: string, first: GraphEdge | null): Place {
    const step = (at: string, by: By | null): PathStep => { const { kind, role, title } = nodes.get(at)!; return { id: at, kind, ...(role ? { role } : {}), title, by }; };
    const steps = [step(id, null)];
    for (let e = first; e; e = parentsOf(e.to).find((p) => p.primary) ?? null) steps.push(step(e.to, e.by));
    let stop = stopAt(steps[steps.length - 1].id);
    const lost = nodes.get(id)!.unknown?.filter((u) => !u.startsWith(SKILL_PREFIX)) ?? [];
    if (stop?.missing === 'roadmap' && lost.length) stop = { ...stop, missing: 'topic', reason: `The exercise names ${lost.join(', ')}, which no loaded roadmap has.` };
    return { steps, stop };
  }

  function pathUp(asked: string, cameFrom?: string): UpPath {
    const id = resolve(asked);
    if (!id) return { steps: [], stop: { at: null, missing: 'item', reason: `Nothing here goes by ${asked}.` }, more: [], moreLabel: '' };
    const parents = parentsOf(id);
    const places = parents.length ? parents.map((e) => placeFrom(id, e)) : [placeFrom(id, null)];
    const from = cameFrom ? resolve(cameFrom) : null;
    const came = from ? places.findIndex((p) => p.steps.slice(1).some((s) => s.id === from)) : -1;
    const [main] = places.splice(Math.max(came, 0), 1);
    return { ...main, more: places, moreLabel: places.length ? `+${places.length} more place${places.length > 1 ? 's' : ''}` : '' };
  }

  // ---------- what to highlight

  // Above and below follow `in`. Across is the other end of every trains and
  // shows link from the item or anything below it, with whatever holds that
  // end, plus the direct neighbours by `needs`. So a skill lights up the topics
  // and roadmaps that train it, and a roadmap lights up its skills.
  function lineage(asked: string): Lineage {
    const used = new Set<string>();
    const id = resolve(asked);
    if (!id) return { above: [], below: [], across: [], all: new Set(), edges: used };
    const above = walk(id, 'up', used);
    const below = walk(id, 'down', used);
    const across = new Set<string>();
    for (const me of [id, ...below]) {
      for (const e of [...outs(me, 'trains'), ...outs(me, 'shows'), ...ins(me, 'trains'), ...ins(me, 'shows')]) {
        used.add(e.id);
        const end = e.from === me ? e.to : e.from;
        across.add(end);
        for (const up of walk(end, 'up', used)) across.add(up);
      }
    }
    for (const e of [...outs(id, 'needs'), ...ins(id, 'needs')]) { used.add(e.id); across.add(e.from === id ? e.to : e.from); }
    for (const mine of [id, ...above, ...below]) across.delete(mine);
    return { above: sorted(above), below: sorted(below), across: sorted(across), all: new Set([id, ...above, ...below, ...across]), edges: used };
  }

  // ---------- folding

  // What a level shows: every group above it stands open, everything at it is
  // closed. `openedIds` opens more, in the order the reader opened them. An
  // opened node inside a closed one stays hidden and comes back with it.
  // An exercise is drawn once: in its main parent when that is open, else in
  // whichever of its other parents was opened first, and it stays there.
  function foldTo(level: FoldLevel, openedIds: Iterable<string> = []): FoldedGraph {
    const opened = new Map<string, number>();
    for (const raw of openedIds) { const id = resolve(raw); if (id && !opened.has(id)) opened.set(id, opened.size); }
    const depth = (n: GraphNode) => (n.kind === 'topic' ? 2 : n.role === 'field' ? 0 : n.kind === 'group' ? 1 : 3);
    const openRank = (id: string): number => (depth(nodes.get(id)!) < FOLDS_AT[level] ? -1 : opened.get(id) ?? Infinity);
    const isOpen = (id: string) => openRank(id) < Infinity && ins(id, 'in').length > 0;

    // The visible node that stands for each node, and the open node it is drawn in.
    const shownAs = new Map<string, string>();
    const under = new Map<string, string | null>();
    const shown = (id: string): string => {
      const seen = shownAs.get(id);
      if (seen) return seen;
      const parents = parentsOf(id);
      const ready = parents.filter((e) => e.by !== 'suggested' && isOpen(e.to) && shown(e.to) === e.to);
      const home = ready.sort((a, b) => openRank(a.to) - openRank(b.to) || at(a.to) - at(b.to));
      // The main parent wins a tie, and a parent the level itself opened beats a later click.
      const pick = home.find((e) => e.primary && openRank(e.to) === openRank(home[0].to)) ?? home[0];
      const main = parents.find((e) => e.primary);
      const as = pick || !main ? id : shown(main.to);
      shownAs.set(id, as);
      if (as === id) under.set(id, pick?.to ?? null);
      return as;
    };

    const inside = new Map<string, { exercises: number; done: number }>();
    for (const n of graph.nodes) {
      shown(n.id);
      if (n.kind !== 'exercise') continue;
      for (let up = mainParent(n.id); up; up = mainParent(up)) {
        const sum = inside.get(up) ?? inside.set(up, { exercises: 0, done: 0 }).get(up)!;
        sum.exercises += 1;
        if (n.state === 'done') sum.done += 1;
      }
    }
    const visible = graph.nodes.filter((n) => shownAs.get(n.id) === n.id).map((node): VisibleNode => ({
      node, under: under.get(node.id) ?? null, open: isOpen(node.id), canOpen: ins(node.id, 'in').length > 0,
      inside: inside.get(node.id) ?? { exercises: 0, done: 0 },
    }));

    type Line = { edge: VisibleEdge; written: By | null; main: Set<string>; other: Set<string> };
    const lines = new Map<string, Line>();
    const holds = (box: string, id: string) => { for (let up: string | null = id; up; up = under.get(up) ?? null) if (up === box) return true; return false; };
    const draw = (e: GraphEdge, from: string, to: string, main: boolean) => {
      if (from === to || (e.kind === 'in' && holds(to, from))) return;
      const id = `${from} ${e.kind} ${to}`;
      const line = lines.get(id) ?? lines.set(id, { edge: { id, from, to, kind: e.kind, by: 'suggested', count: 0, also: 0, edges: [] }, written: null, main: new Set(), other: new Set() }).get(id)!;
      if (!line.edge.edges.includes(e.id)) line.edge.edges.push(e.id);
      if (from === e.from && to === e.to) line.written = e.by;
      line.edge.by = surest(line.edge.by, e.by === 'author' ? 'derived' : e.by);
      (main ? line.main : line.other).add(e.from);
    };
    for (const e of edgeList) {
      const from = shown(e.from), to = shown(e.to);
      // Which box holds which is in `under`; only the lines to other places are left to draw.
      if (e.kind === 'in') { if (from === e.from && under.get(from) !== e.to) draw(e, from, to, true); continue; }
      // A counted topic to skill link repeats its exercises' own links, which are drawn or carried up here.
      if (e.by === 'derived') continue;
      draw(e, from, to, true);
      if (nodes.get(e.from)!.kind !== 'exercise') continue;
      for (const p of parentsOf(e.from)) {
        const place = shown(p.to);
        if (p.by !== 'suggested' && place !== from && !isOpen(place)) draw(e, place, to, false);
      }
    }
    const out = [...lines.values()].map(({ edge, written, main, other }) => {
      const isEx = (id: string) => nodes.get(id)!.kind === 'exercise';
      const mainEx = [...main].filter(isEx);
      // The exercises behind a line are the count; a link written on the topic itself counts only when it stands alone.
      const count = mainEx.length || (other.size ? 0 : main.size);
      return { ...edge, by: written ? surest(written, edge.by) : edge.by, count, also: [...other].filter((id) => !main.has(id)).length };
    });
    out.sort((a, b) => at(a.from) - at(b.from) || at(a.to) - at(b.to) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
    return { nodes: visible, edges: out };
  }

  // ---------- what a roadmap is good for

  // Works for a milestone, a topic or an exercise too. An empty `exercises`
  // means the link is written on a topic and nothing practises it yet.
  function touches(asked: string): Touches {
    const id = resolve(asked) ?? resolve(roadmapNodeId(asked));
    const found = new Map<string, { by: By; exercises: Set<string>; topics: Set<string> }>();
    if (id) {
      const all = new Set([id, ...walk(id, 'down', undefined, true)]);
      for (const me of all) {
        for (const e of [...outs(me, 'trains'), ...outs(me, 'shows')]) {
          const hit = found.get(e.to) ?? found.set(e.to, { by: e.by, exercises: new Set(), topics: new Set() }).get(e.to)!;
          hit.by = surest(hit.by, e.by);
          if (nodes.get(me)!.kind !== 'exercise') { hit.topics.add(me); continue; }
          hit.exercises.add(me);
          for (const p of parentsOf(me)) if (p.by !== 'suggested' && all.has(p.to)) hit.topics.add(p.to);
        }
      }
    }
    const rows = sorted(found.keys()).map((to): Touch & { kind: GraphKind } => {
      const { by, exercises, topics } = found.get(to)!;
      const { title, kind } = nodes.get(to)!;
      return { id: to, title, kind, by, exercises: sorted(exercises), done: [...exercises].filter((x) => nodes.get(x)!.state === 'done').length, topics: sorted(topics) };
    });
    const of = (principle: boolean) => rows.filter((r) => (r.kind === 'principle') === principle).map(({ kind: _, ...r }) => r);
    return { skills: of(false), principles: of(true) };
  }

  // ---------- filtering

  // Items holding every word, in graph order, with everything related to them.
  // Ranking belongs to the learner search; its ids go through `resolve`.
  function find(text: string): Found {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const ids = !words.length ? [] : graph.nodes.filter((n) => {
      const all = [n.id, n.title, n.text, n.principleText, ...(n.tags ?? [])].join('\n').toLowerCase();
      return words.every((w) => all.includes(w));
    }).map((n) => n.id);
    const related = new Set<string>();
    for (const id of ids) for (const r of lineage(id).all) related.add(r);
    return { ids, lineage: related };
  }
}
