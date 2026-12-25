// One graph of everything there is to learn. The trunk is the skills tree:
//
//   domain > area > skill > topic > exercise
//
// Every item on it has exactly one main parent (`main: true` on that edge), and
// only main edges fold. Every other link stays as an extra link across the tree.
// What has no place yet hangs from one group, `unplaced`. Roadmaps, milestones
// and principles are not on the trunk: a roadmap is a route over its topics, a
// principle runs across everything.
//
//   edge  in      "is part of": skill to area, exercise to topic
//         trains  topic or exercise to skill
//         shows   topic or exercise to principle
//         needs   "do this first"; may loop, so it is only followed one step
//         route   topic to milestone to roadmap
//   by    author     somebody wrote it
//         derived    counted from written links
//         suggested  a guess, with its reason: draw it dashed
//
// Ids: `ex:<folder>/<name>`, `roadmap:<id>`, `principle:<id>`; roadmap and skill
// map items keep their own id (`git.model`, `skills.se.api`).
// Framework-free and computed on read: nothing here is stored. Nodes come in
// tree order, parents first, whatever order the input arrived in, because the
// layout depends on it.

import { exerciseTitle } from '../../server/exercise-prompt.mjs';
import type { NodeState } from './roadmap-fill';
import { treeOrder } from './roadmap-fill';
import { SKILLS_ROADMAP_ID, type Roadmap } from './roadmap';
import type { Difficulty } from './lesson';

export const LEVELS = ['domain', 'area', 'skill', 'topic', 'exercise'] as const;
export type Level = (typeof LEVELS)[number];
export type GraphKind = Level | 'unplaced' | 'roadmap' | 'milestone' | 'principle';
export type EdgeKind = 'in' | 'trains' | 'shows' | 'needs' | 'route';
export type By = 'author' | 'derived' | 'suggested';
export type Confidence = number | string;  // 0 to 1, or high, medium, low
export type ExerciseState = 'new' | 'attempted' | 'done';

export type GraphCopy = { host: string | null; id: string | null; path: string | null; archived: boolean };
export type GraphNode = {
  id: string; kind: GraphKind; title: string;
  text?: string;                     // about, blurb or summary: what the card shows
  blurb?: string;                    // the short text, for search when `text` is the long one
  tags?: string[];
  suggested?: boolean;               // a skill or principle that is itself only proposed
  // Exercises only.
  set?: string; setTitle?: string;   // the folder it lives in
  state?: ExerciseState; copies?: GraphCopy[]; archived?: boolean;
  byHand?: boolean;                  // of a done item. false: a copy has a grader pass; true: only marked by the owner; missing: no copy says
  difficulty?: Difficulty;           // the hardest that any copy's lesson names; missing: no lesson says
  progress?: NodeState;              // topics and skills: what the server says of the item itself
  principleText?: string;
  unknown?: string[];                // ids the lesson names that no loaded map has
};
export type GraphEdge = {
  id: string; from: string; to: string; kind: EdgeKind; by: By;
  main?: boolean;                    // `to` is the main parent of `from`
  n?: number;                        // derived: how many exercises it was counted from
  reason?: string; confidence?: Confidence;  // of a guess; `reason` also says why an item was left unplaced
};

// Fits both a home page row and a fleet row.
export type GraphExercise = {
  topic: string; name: string; state: ExerciseState | null; byHand?: boolean;
  path?: string; dir?: string; clientPath?: string; topicPath?: string;
  host?: string; id?: string;
  missing?: boolean; localDeleted?: boolean; summary?: string | null;
  lesson?: { nodes?: string[]; skills?: string[]; buildsOn?: string[]; principles?: string[]; principle?: string; tags?: string[]; difficulty?: Difficulty } | null;
};
// Opened counts as in progress, as in every list (groupOf) and focus session.
export const stateOfRow = (row: GraphExercise): ExerciseState | null =>
  ((row.state ?? 'new') === 'new' && (row as { opened?: boolean }).opened ? 'attempted' : row.state);
export type GraphPrinciple = { id: string; title: string; blurb?: string };
export type ProposedSkill = { id: string; title: string; role?: 'area' | 'skill'; parent?: string; blurb?: string; why?: string };
export type GuessedLink = { from: string; to: string; kind: EdgeKind; main?: boolean; confidence?: Confidence; reason?: string };
export type Guesses = {
  version: number; links: readonly GuessedLink[];
  proposedSkills?: readonly ProposedSkill[]; principles?: readonly GraphPrinciple[];
  // Which of its written links is the main one. It only picks: it never adds a link.
  writtenMain?: readonly { from: string; to: string }[];
  unplaced?: readonly { id: string; why?: string }[];  // looked at, and no place fits
};
// What the owner corrected. It wins over guesses and over written links, and
// deleting an entry brings the earlier state back.
export type GraphOverrides = {
  version: 1;
  remove?: readonly { from: string; to: string; kind?: EdgeKind }[];  // no `kind`: every link between the two
  main?: Readonly<Record<string, string>>;                            // item id: the id of its main parent
};
export type LearningGraphInput = {
  exercises: readonly GraphExercise[];                         // this host's rows and every other host's, together
  roadmaps: readonly Roadmap[];
  progress?: Readonly<Record<string, NodeState>>;               // of roadmap and skill map items, by id
  skillMap?: Roadmap | null;                                   // else the roadmap with the skill map's id
  topicMeta?: Record<string, { title?: string; nodes?: string[] } | null | undefined>;  // by `topicPath`
  principles?: readonly GraphPrinciple[];
  guesses?: Guesses | null;
  overrides?: GraphOverrides | null;
};
export type InputReport = {
  used: number;                      // guessed links in the graph
  alreadyLinked: number;             // guesses that repeat a link which is there anyway
  removed: number;                   // guesses the owner rejected
  ignored: { what: 'guess' | 'override'; why: 'unknown id' | 'does not fit' | 'makes a loop' | 'no such link'; from: string; to: string }[];
};

export type PathStep = { id: string; kind: GraphKind; title: string; by: By | null };  // `by`: the link up to this step
export type Place = { steps: PathStep[]; stop: string | null };  // lowest first; `stop` says why it does not reach a domain
export type UpPath = Place & { more: Place[] };                  // `more`: the same item seen from its other parents

export type Lineage = {
  above: string[];                   // the main path, nearest first
  below: string[];                   // what it holds or is linked from; for a roadmap its steps, in route order
  across: string[];
  all: Set<string>;                  // the item itself and all three
  edges: Set<string>;                // ids of the links that were followed
};
export type RouteStep = { id: string; title: string; number: number; milestone: string | null; path: string[] };  // `path`: main path above it
export type Route = {
  id: string; title: string; steps: RouteStep[];
  domains: string[]; areas: string[]; skills: string[]; principles: string[]; exercises: string[];
};
export type Neighbours = { nodes: { id: string; distance: number }[]; edges: string[] };

// What there is to chart in a whole branch, each once under its main parents: topics without topics inside,
// exercises that have no topic above them, and skills with neither. Skipped and archived ones are left out.
// passed + selfDone + doneUnknown = all done; add inProgress and not started for the total.
// doneUnknown: finished, but no copy says how, as with rows of other hosts. For an exercise: itself.
export type RollUp = { total: number; passed: number; selfDone: number; doneUnknown: number; inProgress: number; guessed: number; leaf?: boolean };   // leaf: it is one such unit, not a sum

export type VisibleNode = {
  node: GraphNode;
  under: string | null;              // its main parent
  open: boolean; canOpen: boolean;   // open: nothing directly in it is folded away
  folded: number;                    // items directly in it that opening it would draw
  left: number;                      // items directly in it held back by the limit, though it is open
  inside: { units: number; done: number; guessed: number };  // guessed: placed here only by a guess
  match: boolean; matchesInside: number;  // folded matches this node stands for
};
export type VisibleEdge = {
  id: string; from: string; to: string; kind: EdgeKind; by: By;
  count: number;                     // items behind the line
  edges: string[];                   // the graph edges it stands for
};
export type FoldedGraph = {
  nodes: VisibleNode[];
  // Links beside the tree, joined between the drawn nodes that stand for their
  // ends. Asked for by link or by drawn node, so a fold does not walk them all.
  linesOf: (edges: Iterable<string>) => VisibleEdge[];
  linesAt: (id: string) => VisibleEdge[];
  shownAs: (id: string) => string | null;  // any item: the drawn node that stands for it
  matchesElsewhere: string[];        // matches that are not drawn on the tree: roadmaps, principles
};
export type FoldOptions = {
  closedIds?: Iterable<string>;      // folded even though the level would open them; wins over opened
  matches?: Iterable<string>;
  principles?: boolean;              // draw principles too, beside the tree
  accept?: (id: string) => boolean;  // a refused item takes its whole branch with it; asked before the limit
  limit?: number;                    // most items drawn directly in one branch
  pages?: Readonly<Record<string, number>>;  // branch: how many more times `limit` it may draw
  revealed?: Iterable<string>;       // drawn beyond the limit, as is everything above them
};
export type Found = { ids: string[]; lineage: Set<string> };

export type LearningGraph = ReturnType<typeof buildLearningGraph>;

export const UNPLACED_ID = 'unplaced';
export const exerciseNodeId = (topic: string, name: string) => `ex:${topic}/${name}`;
export const roadmapNodeId = (id: string) => `roadmap:${id}`;
export const principleNodeId = (id: string) => (id.startsWith('principle:') ? id : `principle:${id}`);

const SKILL_PREFIX = `${SKILLS_ROADMAP_ID}.`;
export const skillNodeId = (id: string) => (id.startsWith(SKILL_PREFIX) ? id : SKILL_PREFIX + id);

const STATE_RANK: Record<ExerciseState, number> = { new: 0, attempted: 1, done: 2 };
const DIFFICULTIES: readonly Difficulty[] = ['stretch', 'core', 'intro'];  // hardest first
const BY_RANK: Record<By, number> = { author: 0, derived: 1, suggested: 2 };
const EDGE_KINDS: readonly string[] = ['in', 'trains', 'shows', 'needs'] satisfies EdgeKind[];
const collator = new Intl.Collator('en', { numeric: true });
const plain = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byName = (a: string, b: string) => collator.compare(a, b) || plain(a, b);
const surest = (a: By, b: By): By => (BY_RANK[a] <= BY_RANK[b] ? a : b);
// One grader pass among the done copies proves the exercise. Copies that do not say prove nothing.
const howDone = (done: readonly GraphExercise[]): boolean | undefined =>
  done.some((r) => r.byHand === false) ? false : done.some((r) => r.byHand === true) ? true : undefined;
const levelOf = (kind: GraphKind) => LEVELS.indexOf(kind as Level);  // -1: not a level
const sureness = (c: Confidence | undefined) => (typeof c === 'number' ? c : { high: 0.9, medium: 0.6, low: 0.3 }[c ?? ''] ?? 0);

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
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
  const compare = (a: GraphExercise, b: GraphExercise) =>
    byName(a.host ?? '', b.host ?? '') || byName(place(a), place(b)) || plain(JSON.stringify(a), JSON.stringify(b));
  for (const m of byKey.values()) m.rows.sort(compare);
  return [...byKey.values()].sort((a, b) => byName(a.topic, b.topic) || byName(a.name, b.name));
}

const union = (rows: GraphExercise[], pick: (l: NonNullable<GraphExercise['lesson']>) => string[] | undefined): string[] =>
  [...new Set(rows.flatMap((r) => (r.lesson && pick(r.lesson)) ?? []))];

// The items of a map in tree order, each with a parent that exists and does not
// lead back to the item itself.
function mapItems(map: Roadmap) {
  const items = treeOrder({ ...map, nodes: [...map.nodes].sort((a, b) => plain(a.id, b.id)) });
  const parentOf = new Map(items.map((n) => [n.id, n.parent]));
  const loops = (id: string) => {
    const seen = new Set<string>();
    for (let up = parentOf.get(id); up && !seen.has(up); up = parentOf.get(up)) {
      if (up === id) return true;
      seen.add(up);
    }
    return false;
  };
  return items.map((n) => ({ ...n, parent: n.parent && parentOf.has(n.parent) && !loops(n.id) ? n.parent : null }));
}

// ---------- the graph

export function buildLearningGraph(input: LearningGraphInput) {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const known = new Map<string, string>();         // other names of an exercise: its paths, `host~id`
  const mainOf = new Map<string, string>();        // item to main parent
  const report: InputReport = { used: 0, alreadyLinked: 0, removed: 0, ignored: [] };
  const { guesses, overrides } = input;

  const addNode = (n: GraphNode) => { if (!nodes.has(n.id)) nodes.set(n.id, n); };
  const kindOf = (id: string) => nodes.get(id)?.kind;
  const isPlace = (id: string) => kindOf(id) === 'topic' || kindOf(id) === 'milestone';
  const isSkill = (id: string) => ['domain', 'area', 'skill'].includes(kindOf(id) ?? '');

  // Any name an item goes by: its own id, a bare skill or principle id, an
  // exercise's path on this host, `host~id`, or a learner search id (`node:...`).
  const resolve = (id: string): string | null => {
    for (const name of [id, id.replace(/^(node|exercise):/, '')]) {
      if (known.has(name)) return known.get(name)!;
      for (const full of [name, `ex:${name}`, skillNodeId(name), principleNodeId(name)]) if (nodes.has(full)) return full;
    }
    return null;
  };

  // ---------- items

  const skillMap = input.skillMap ?? input.roadmaps.find((r) => r.id === SKILLS_ROADMAP_ID) ?? null;
  const skillItems = skillMap ? mapItems(skillMap) : [];
  const roadmaps = input.roadmaps.filter((r) => r.id !== SKILLS_ROADMAP_ID).sort((a, b) => plain(a.id, b.id))
    .map((r) => ({ id: roadmapNodeId(r.id), title: r.title, summary: r.summary, items: mapItems(r) }));
  const proposed = [...(guesses?.proposedSkills ?? [])].sort((a, b) => plain(a.id, b.id));
  const byId = (a: GraphPrinciple, b: GraphPrinciple) => plain(a.id, b.id);

  for (const n of skillItems) {
    addNode({ id: n.id, kind: n.kind === 'skill' ? 'skill' : n.kind === 'milestone' ? 'domain' : 'area', title: n.title, text: n.about || n.blurb, blurb: n.blurb, tags: n.tags });
  }
  for (const p of proposed) addNode({ id: skillNodeId(p.id), kind: p.role === 'area' ? 'area' : 'skill', title: p.title, text: p.blurb ?? p.why, suggested: true });
  for (const r of roadmaps) {
    for (const n of r.items) addNode({ id: n.id, kind: n.kind === 'milestone' ? 'milestone' : 'topic', title: n.title, text: n.about || n.blurb, blurb: n.blurb, tags: n.tags });
  }
  const exercises = mergeCopies(input.exercises).map((m) => {
    const { rows } = m;
    const id = exerciseNodeId(m.topic, m.name);
    const metas = rows.map((r) => (r.topicPath ? input.topicMeta?.[r.topicPath] : null)).filter((x) => !!x);
    const named = union(rows, (l) => l.nodes);
    const places = named.filter((n) => !n.startsWith(SKILL_PREFIX));
    const skills = [...new Set([...named.filter((n) => n.startsWith(SKILL_PREFIX)), ...union(rows, (l) => l.skills).map(skillNodeId)])];
    const unknown = [...places.filter((n) => !isPlace(n)), ...skills.filter((s) => !isSkill(s))];
    const states = rows.map((r) => r.state ?? 'new');
    addNode({
      id, kind: 'exercise', title: exerciseTitle(m.name || id.split('/').pop() || id), set: m.topic, setTitle: metas.find((x) => x.title)?.title,
      text: rows.find((r) => r.summary)?.summary ?? undefined,
      tags: union(rows, (l) => l.tags),
      state: states.reduce((a, b) => (STATE_RANK[b] > STATE_RANK[a] ? b : a)),
      byHand: howDone(rows.filter((r) => r.state === 'done')),
      difficulty: DIFFICULTIES.find((d) => rows.some((r) => r.lesson?.difficulty === d)),
      copies: rows.map((r) => ({ host: r.host ?? null, id: r.id ?? null, path: r.path ?? r.clientPath ?? null, archived: !!r.localDeleted })),
      archived: rows.every((r) => r.localDeleted),
      principleText: rows.find((r) => r.lesson?.principle)?.lesson?.principle,
      ...(unknown.length ? { unknown } : {}),
    });
    for (const r of rows) {
      if (r.host && r.id) known.set(`${r.host}~${r.id}`, id);
      // A path alone names a file on this host; another host may use the same path for something else.
      if (!r.host) for (const p of [r.path, r.dir, r.clientPath]) if (p) known.set(p, id);
    }
    const own = places.filter(isPlace);
    return {
      id, rows, own, skills: skills.filter(isSkill),
      fromFolder: own.length ? [] : [...new Set(metas.flatMap((x) => x.nodes ?? []))].filter(isPlace),
    };
  });
  for (const r of roadmaps) addNode({ id: r.id, kind: 'roadmap', title: r.title, text: r.summary });
  for (const p of [...(input.principles ?? [])].sort(byId)) addNode({ id: principleNodeId(p.id), kind: 'principle', title: p.title, text: p.blurb });
  for (const p of [...(guesses?.principles ?? [])].sort(byId)) addNode({ id: principleNodeId(p.id), kind: 'principle', title: p.title, text: p.blurb, suggested: true });

  // ---------- links: written, then counted, then guessed

  const edgeId = (from: string, kind: EdgeKind, to: string) => `${from} ${kind} ${to}`;
  const removed = new Set<string>();
  for (const { from, to, kind } of overrides?.remove ?? []) {
    const a = resolve(from), b = resolve(to);
    if (!a || !b) { report.ignored.push({ what: 'override', why: 'unknown id', from, to }); continue; }
    for (const k of kind ? [kind] : EDGE_KINDS) removed.add(edgeId(a, k as EdgeKind, b));
  }
  const addEdge = (from: string, to: string, kind: EdgeKind, by: By, extra: Partial<GraphEdge> = {}): boolean => {
    const id = edgeId(from, kind, to);
    if (from === to || edges.has(id) || (removed.has(id) && kind !== 'route')) return false;
    edges.set(id, { id, from, to, kind, by, ...extra });
    return true;
  };

  for (const n of skillItems) if (n.parent) addEdge(n.id, n.parent, 'in', 'author');
  for (const r of roadmaps) {
    for (const n of r.items) {
      // A topic inside a topic is part of it; both are still steps of the roadmap.
      if (n.parent && kindOf(n.parent) === 'topic') addEdge(n.id, n.parent, 'in', 'author');
      else addEdge(n.id, n.parent ?? r.id, 'route', 'author');
      for (const s of n.aliases ?? []) if (isSkill(skillNodeId(s))) addEdge(n.id, skillNodeId(s), 'trains', 'author');
    }
  }
  for (const n of [...skillItems, ...roadmaps.flatMap((r) => r.items)]) for (const need of n.prereqs ?? []) if (nodes.has(need)) addEdge(n.id, need, 'needs', 'author');

  const holding = (id: string): EdgeKind => (kindOf(id) === 'milestone' ? 'route' : 'in');
  for (const e of exercises) {
    for (const p of e.own) addEdge(e.id, p, holding(p), 'author');
    // A folder that names one roadmap item places its exercises there; one that
    // names several does not say which exercise belongs to which.
    if (e.fromFolder.length === 1) addEdge(e.id, e.fromFolder[0], holding(e.fromFolder[0]), 'derived');
    for (const s of e.skills) addEdge(e.id, s, 'trains', 'author');
    for (const need of union(e.rows, (l) => l.buildsOn)) {
      const to = nodes.has(need) ? need : skillNodeId(need);
      if (nodes.has(to)) addEdge(e.id, to, 'needs', 'author');
    }
    for (const p of union(e.rows, (l) => l.principles).map(principleNodeId)) if (nodes.has(p)) addEdge(e.id, p, 'shows', 'author');
  }

  // Counted: a topic trains the skills that its own exercises say they train.
  const counted = new Map<string, Map<string, number>>();
  for (const e of exercises) {
    const topics = [...e.own, ...e.fromFolder].filter((p) => kindOf(p) === 'topic' && edges.has(edgeId(e.id, 'in', p)));
    for (const topic of topics) {
      const sums = counted.get(topic) ?? counted.set(topic, new Map()).get(topic)!;
      for (const s of e.skills) if (edges.has(edgeId(e.id, 'trains', s))) sums.set(s, (sums.get(s) ?? 0) + 1);
    }
  }
  for (const [topic, sums] of counted) for (const [skill, n] of sums) addEdge(topic, skill, 'trains', 'derived', { n });

  // Guesses go last, so they never replace a written or counted link.
  const guessedMain = new Set<string>();
  const fits = (from: string, to: string, kind: EdgeKind): boolean => {
    const a = kindOf(from)!, b = kindOf(to)!;
    const item = a === 'topic' || a === 'exercise';
    if (from === to) return false;
    if (kind === 'in') return a === 'exercise' ? b === 'topic' : (a === 'skill' && (b === 'area' || b === 'domain')) || (a === 'area' && b === 'domain');
    if (kind === 'trains') return item && isSkill(to);
    if (kind === 'shows') return item && b === 'principle';
    return kind === 'needs' && levelOf(a) >= 0 && levelOf(b) >= 0;
  };
  const wanted: GuessedLink[] = proposed.flatMap((p) =>
    (p.parent ? [{ from: skillNodeId(p.id), to: p.parent, kind: 'in' as const, main: true, reason: p.why }] : []));
  const guessKey = (g: GuessedLink) => JSON.stringify([g.from, g.to, g.kind, !g.main, -sureness(g.confidence), g.reason ?? '']);
  const links = [...wanted, ...(guesses?.links ?? [])].map((g) => ({ g, key: guessKey(g) })).sort((a, b) => plain(a.key, b.key));
  for (const { g } of links) {
    const from = resolve(g.from), to = resolve(g.to);
    if (!from || !to) { report.ignored.push({ what: 'guess', why: 'unknown id', from: g.from, to: g.to }); continue; }
    const kind = g.kind === 'in' && isSkill(to) && !isSkill(from) ? 'trains' : g.kind;
    if (!fits(from, to, kind)) { report.ignored.push({ what: 'guess', why: 'does not fit', from: g.from, to: g.to }); continue; }
    const id = edgeId(from, kind, to);
    if (removed.has(id)) { report.removed += 1; continue; }
    if (g.main) guessedMain.add(id);
    const added = addEdge(from, to, kind, 'suggested', { reason: g.reason, confidence: g.confidence });
    if (added) report.used += 1; else report.alreadyLinked += 1;
  }
  const ignoreGuess = (why: InputReport['ignored'][number]['why'], from: string, to: string) => { report.ignored.push({ what: 'guess', why, from, to }); };
  const writtenMain = new Set<string>();
  for (const w of [...(guesses?.writtenMain ?? [])].sort((a, b) => plain(a.from, b.from) || plain(a.to, b.to))) {
    const from = resolve(w.from), to = resolve(w.to);
    if (!from || !to) { ignoreGuess('unknown id', w.from, w.to); continue; }
    const ids = [edgeId(from, 'in', to), edgeId(from, 'trains', to)];
    const link = ids.find((id) => edges.has(id) && edges.get(id)!.by !== 'suggested');
    if (link) writtenMain.add(link); else if (!ids.some((id) => removed.has(id))) ignoreGuess('no such link', w.from, w.to);
  }
  const leftOut = new Map<string, string | undefined>();   // item id: why no place fits
  for (const u of [...(guesses?.unplaced ?? [])].sort((a, b) => plain(a.id, b.id) || plain(a.why ?? '', b.why ?? ''))) {
    const id = resolve(u.id);
    if (!id) ignoreGuess('unknown id', u.id, UNPLACED_ID);
    else if (kindOf(id) !== 'topic' && kindOf(id) !== 'exercise') ignoreGuess('does not fit', u.id, UNPLACED_ID);
    else if (!leftOut.has(id)) leftOut.set(id, u.why);
  }
  // The weakest guess: which of the folder's topics it is, nobody said.
  for (const e of exercises) {
    if (e.fromFolder.length > 1) for (const p of e.fromFolder) {
      if (removed.has(edgeId(e.id, holding(p), p))) report.removed += 1;
      else addEdge(e.id, p, holding(p), 'suggested', { reason: 'Its folder names this item.' });
    }
  }

  // ---------- one main parent for each item on the trunk

  const outOf = new Map<string, GraphEdge[]>();
  const into = new Map<string, GraphEdge[]>();
  for (const e of edges.values()) push(outOf, e.from, e);

  const setMain = (id: string, to: string): boolean => {
    for (let up: string | undefined = to; up; up = mainOf.get(up)) if (up === id) return false;
    mainOf.set(id, to);
    return true;
  };
  const chosen = new Set<string>();
  for (const [from, to] of Object.entries(overrides?.main ?? {}).sort((a, b) => plain(a[0], b[0]))) {
    const id = resolve(from), parent = resolve(to);
    const ignore = (why: InputReport['ignored'][number]['why']) => { report.ignored.push({ what: 'override', why, from, to }); };
    if (!id || !parent) { ignore('unknown id'); continue; }
    const mine = levelOf(kindOf(id)!), above = levelOf(kindOf(parent)!);
    const nested = mine === above && (kindOf(id) === 'skill' || kindOf(id) === 'topic');
    if (above < 0 || !(above < mine || nested)) { ignore('does not fit'); continue; }
    if (!setMain(id, parent)) { ignore('makes a loop'); continue; }
    chosen.add(id);
    const kind = isSkill(parent) && !isSkill(id) ? 'trains' : 'in';
    const link = edgeId(id, kind, parent);
    const { n, reason, confidence, ...kept } = edges.get(link) ?? { id: link, from: id, to: parent, kind };
    const edge: GraphEdge = { ...kept, by: 'author' };   // the owner said so
    if (!edges.has(link)) push(outOf, id, edge);
    else outOf.set(id, outOf.get(id)!.map((e) => (e.id === link ? edge : e)));
    edges.set(link, edge);
  }

  // Best first, and a guess counts only when it was offered as the main place.
  // For a topic: a skill written on it, then a main guess, then the counted skill
  // (whoever guessed knew the counts), but a guess never lifts a topic out of the
  // topic it was written into.
  function parentsInOrder(id: string): GraphEdge[] {
    const up = (outOf.get(id) ?? []).filter((e) => e.kind === 'in' || e.kind === 'trains');
    const sorted = up.map((e, i) => ({ e, i })).filter(({ e }) => e.by !== 'suggested' || guessedMain.has(e.id)).sort((a, b) =>
      Number(writtenMain.has(b.e.id)) - Number(writtenMain.has(a.e.id))
      || BY_RANK[a.e.by] - BY_RANK[b.e.by] || (b.e.n ?? 0) - (a.e.n ?? 0)
      || Number(guessedMain.has(b.e.id)) - Number(guessedMain.has(a.e.id))
      || sureness(b.e.confidence) - sureness(a.e.confidence) || a.i - b.i).map(({ e }) => e);
    if (kindOf(id) === 'topic') {
      const skills = (by: By) => sorted.filter((e) => e.kind === 'trains' && e.by === by);
      const inside = sorted.filter((e) => e.kind === 'in');
      return inside.length
        ? [...skills('author'), ...skills('derived'), ...inside, ...skills('suggested')]
        : [...skills('author'), ...skills('suggested'), ...skills('derived')];
    }
    if (kindOf(id) !== 'exercise') return sorted;
    // A topic is a closer place than a skill, even a guessed topic in another
    // branch: whoever guessed it knew the written skill, which stays a link.
    return [...sorted.filter((e) => e.kind === 'in'), ...sorted.filter((e) => e.kind === 'trains')];
  }
  // An item named as unplaced stays out even when it has a written or counted
  // skill. A written topic or a main guess does place it.
  const staysOut = (id: string, best: GraphEdge | undefined) => leftOut.has(id) && !(best && (best.kind === 'in' || best.by === 'suggested'));
  const trunk = [...nodes.values()].filter((n) => levelOf(n.kind) >= 0);
  for (const level of LEVELS) {
    for (const { id, kind } of trunk) {
      if (kind !== level || chosen.has(id) || kind === 'domain') continue;
      const parents = parentsInOrder(id);
      if (!staysOut(id, parents[0]) && parents.some((e) => setMain(id, e.to))) continue;
      addNode({ id: UNPLACED_ID, kind: 'unplaced', title: 'Not placed yet' });
      mainOf.set(id, UNPLACED_ID);
      addEdge(id, UNPLACED_ID, 'in', 'derived', leftOut.get(id) ? { reason: leftOut.get(id) } : {});
    }
  }

  // ---------- one fixed order: the tree, then roadmaps, then principles

  const kids = new Map<string, string[]>();
  for (const { id } of trunk) if (mainOf.has(id)) push(kids, mainOf.get(id)!, id);
  const levelAt = (id: string) => levelOf(kindOf(id)!);
  for (const list of kids.values()) list.sort((a, b) => levelAt(a) - levelAt(b));  // stable: keeps map order within a level
  const order = new Map<string, number>();
  const visit = (id: string) => { order.set(id, order.size); for (const kid of kids.get(id) ?? []) visit(kid); };
  for (const { id, kind } of trunk) if (kind === 'domain') visit(id);
  if (nodes.has(UNPLACED_ID)) visit(UNPLACED_ID);
  for (const r of roadmaps) { visit(r.id); for (const n of r.items) if (kindOf(n.id) === 'milestone' && !order.has(n.id)) visit(n.id); }
  for (const n of nodes.values()) if (!order.has(n.id)) visit(n.id);
  const at = (id: string) => order.get(id)!;
  const sorted = (ids: Iterable<string>) => [...ids].sort((a, b) => at(a) - at(b));

  const nodeList = sorted(order.keys()).map((id) => nodes.get(id)!);
  const isMain = (e: GraphEdge) => (e.kind === 'in' || e.kind === 'trains') && mainOf.get(e.from) === e.to;
  const edgeList = [...edges.values()].map((e) => (isMain(e) ? { ...e, main: true } : e)).sort((a, b) =>
    at(a.from) - at(b.from) || Number(!!b.main) - Number(!!a.main) || at(a.to) - at(b.to) || plain(a.kind, b.kind));
  edges.clear(); outOf.clear();
  const mainEdge = new Map<string, GraphEdge>();
  for (const e of edgeList) {
    edges.set(e.id, e); push(outOf, e.from, e); push(into, e.to, e);
    if (e.main) mainEdge.set(e.from, e);
  }
  const outs = (id: string) => outOf.get(id) ?? [];
  const ins = (id: string) => into.get(id) ?? [];
  const isUp = (e: GraphEdge) => e.kind === 'in' || e.kind === 'trains';

  // ---------- progress of every branch, added up once

  for (const n of nodeList) if (input.progress?.[n.id] && n.kind !== 'exercise') n.progress = input.progress[n.id];

  const rollUps = new Map<string, RollUp>();
  const unit = (state: 'none' | 'proven' | 'self' | 'unknown' | 'doing' | 'new'): RollUp => ({
    total: state === 'none' ? 0 : 1, passed: Number(state === 'proven'), selfDone: Number(state === 'self'),
    doneUnknown: Number(state === 'unknown'), inProgress: Number(state === 'doing'), guessed: 0,
  });
  const ownUnit = (id: string, tried: boolean): RollUp => {
    const now = nodes.get(id)!.progress;
    return { ...unit(now === 'skip' ? 'none' : now === 'done' ? 'proven' : now === 'claimed' ? 'self' : now === 'learning' || tried ? 'doing' : 'new'), leaf: true };
  };
  const available = new Map<string, number>();  // exercises left inside, by the rule of the picks; an exercise counts under its main parent only
  const skipped = new Set<string>();            // marked Skip, or under something that is
  for (const { id, kind, state, byHand, archived, progress } of nodeList) {
    if (progress === 'skip' || skipped.has(mainOf.get(id) ?? '')) skipped.add(id);
    available.set(id, Number(kind === 'exercise' && state !== 'done' && !archived && !skipped.has(id)));
    const how = byHand === false ? 'proven' : byHand ? 'self' : 'unknown';
    rollUps.set(id, kind !== 'exercise' ? unit('none') : { ...unit(archived ? 'none' : state === 'done' ? how : state === 'attempted' ? 'doing' : 'new'), leaf: true });
  }
  const holdsDone = new Set<string>();  // is, or has inside, something done; exercises under a topic count here
  const holdsLeft = new Set<string>();  // the same for something still to do
  const tried = new Set<string>();      // a topic with an exercise that was attempted or finished
  for (let i = nodeList.length - 1; i >= 0; i -= 1) {   // children come after their parent
    const { id, kind, progress, state, archived } = nodeList[i], link = mainEdge.get(id);
    const alone = kind === 'topic' ? !(kids.get(id) ?? []).some((kid) => kindOf(kid) === 'topic') : kind === 'skill' && !rollUps.get(id)!.total && !(kids.get(id) ?? []).some((kid) => kindOf(kid) !== 'exercise');
    if (alone) rollUps.set(id, ownUnit(id, tried.has(id)));
    else if (progress === 'skip') rollUps.set(id, unit('none'));
    const now = rollUps.get(id)!, finished = now.passed + now.selfDone + now.doneUnknown;
    if (finished) holdsDone.add(id);
    if (finished < now.total) holdsLeft.add(id);
    if (progress === 'skip') holdsLeft.delete(id);
    if (!link) continue;
    available.set(link.to, available.get(link.to)! + available.get(id)!);
    if (holdsDone.has(id)) holdsDone.add(link.to);
    if (holdsLeft.has(id)) holdsLeft.add(link.to);
    if (kind === 'exercise' && kindOf(link.to) === 'topic') {   // the topic is what gets charted, not its exercises
      if ((state === 'attempted' || state === 'done') && !archived) tried.add(link.to);
      continue;
    }
    const own = rollUps.get(id)!, up = rollUps.get(link.to)!;
    up.total += own.total; up.passed += own.passed; up.selfDone += own.selfDone; up.doneUnknown += own.doneUnknown; up.inProgress += own.inProgress;
    up.guessed += link.by === 'suggested' ? own.total : own.guessed;
  }
  const NOTHING: RollUp = { total: 0, passed: 0, selfDone: 0, doneUnknown: 0, inProgress: 0, guessed: 0 };

  // Where drawing starts.
  const tops = nodeList.filter((n) => !mainOf.has(n.id) && (n.kind === 'domain' || n.kind === 'unplaced' || n.kind === 'principle'));

  // Main ancestors, nearest first.
  function ancestors(id: string, used?: Set<string>): string[] {
    const up: string[] = [];
    for (let e = mainEdge.get(id); e; e = mainEdge.get(e.to)) { up.push(e.to); used?.add(e.id); }
    return up;
  }
  // Everything whose main path runs through the item.
  function descendants(id: string, used?: Set<string>): string[] {
    return (kids.get(id) ?? []).flatMap((kid) => { used?.add(mainEdge.get(kid)!.id); return [kid, ...descendants(kid, used)]; });
  }

  return {
    nodes: nodeList, edges: edgeList, report, resolve,
    node: (id: string): GraphNode | null => nodes.get(resolve(id) ?? '') ?? null,
    edge: (id: string): GraphEdge | null => edges.get(id) ?? null,
    links: (id: string): GraphEdge[] => { const own = resolve(id); return own ? [...outs(own), ...ins(own)] : []; },
    /** Progress of the item's whole branch, closed or open. Computed with the graph, so reading it is free. */
    rollUp: (id: string): Readonly<RollUp> => rollUps.get(id) ?? rollUps.get(resolve(id) ?? '') ?? NOTHING,
    /** Whether the branch holds, or is, an item with no exercise in it. */
    holds: (id: string, what: 'done' | 'left'): boolean => (what === 'done' ? holdsDone : holdsLeft).has(id),
    /** How many exercises picking the item adds: not done, skipped or archived. Null for a roadmap, milestone or principle: they hold links, so ask `availableIn`. */
    available: (id: string): number | null => {
      const own = nodes.get(id) ?? nodes.get(resolve(id) ?? '');
      return !own ? 0 : levelOf(own.kind) < 0 && own.kind !== 'unplaced' ? null : available.get(own.id)!;
    },
    /** The item itself and its main ancestors, nearest first. */
    upward: (id: string): string[] => { const own = resolve(id); return own ? [own, ...ancestors(own)] : []; },
    children: (id: string): string[] => [...(kids.get(resolve(id) ?? '') ?? [])],
    ofKind: (kind: GraphKind): string[] => nodeList.filter((n) => n.kind === kind).map((n) => n.id),
    pathUp, lineage, route, routesOf, neighbours, sharing, foldTo, find,
  };

  // ---------- where am I

  function placeFrom(id: string, first: GraphEdge | undefined): Place {
    const step = (at: string, by: By | null): PathStep => { const { kind, title } = nodes.get(at)!; return { id: at, kind, title, by }; };
    const steps = [step(id, null)];
    for (let e = first; e; e = mainEdge.get(e.to)) steps.push(step(e.to, e.by));
    const top = steps[steps.length - 1];
    if (top.kind === 'domain') return { steps, stop: null };
    if (top.kind === 'roadmap' || top.kind === 'milestone') return { steps, stop: 'A roadmap is a route across the skills, so it has no single place.' };
    if (top.kind === 'principle') return { steps, stop: 'A principle runs across every domain, so nothing sits above it.' };
    const last = nodes.get(steps[steps.length - 2]?.id ?? id)!;
    const why = mainEdge.get(last.id)?.reason;
    if (why) return { steps, stop: why };
    const lost = last.unknown?.length ? ` It names ${last.unknown.join(', ')}, which no loaded map has.` : '';
    return { steps, stop: `This ${last.kind} has no ${last.kind === 'exercise' ? 'topic or skill' : last.kind === 'topic' ? 'skill' : 'parent'} yet.${lost}` };
  }

  function pathUp(asked: string): UpPath {
    const id = resolve(asked);
    if (!id) return { steps: [], stop: `Nothing here goes by ${asked}.`, more: [] };
    const main = placeFrom(id, mainEdge.get(id));
    const onPath = new Set(main.steps.map((s) => s.id));
    return { ...main, more: outs(id).filter((e) => isUp(e) && !onPath.has(e.to)).map((e) => placeFrom(id, e)) };
  }

  // ---------- roadmaps

  // The ordered steps of a roadmap, or of one of its milestones.
  function stepsOf(id: string): { id: string; milestone: string | null }[] {
    const roadmap = roadmaps.find((r) => r.id === id || (kindOf(id) === 'milestone' && r.items.some((n) => n.id === id)));
    if (!roadmap) return [];
    const parentOf = new Map(roadmap.items.map((n) => [n.id, n.parent]));
    return roadmap.items.filter((n) => kindOf(n.id) === 'topic').flatMap((n) => {
      const above: string[] = [];
      for (let up = parentOf.get(n.id); up; up = parentOf.get(up)) above.push(up);
      if (id !== roadmap.id && !above.includes(id)) return [];
      return [{ id: n.id, milestone: above.find((up) => kindOf(up) === 'milestone') ?? null }];
    });
  }

  function route(asked: string): Route | null {
    const id = resolve(asked) ?? resolve(roadmapNodeId(asked));
    if (!id || (kindOf(id) !== 'roadmap' && kindOf(id) !== 'milestone')) return null;
    const steps = stepsOf(id).map((s, i): RouteStep => ({ ...s, title: nodes.get(s.id)!.title, number: i + 1, path: ancestors(s.id) }));
    const holders = [id, ...steps.flatMap((s) => (s.milestone ? [s.milestone, s.id] : [s.id])), ...ins(id).filter((e) => kindOf(e.from) === 'milestone').map((e) => e.from)];
    const practice = new Set(holders.flatMap((h) => ins(h).filter((e) => (e.kind === 'in' || e.kind === 'route') && kindOf(e.from) === 'exercise').map((e) => e.from)));
    const touched = new Set(steps.flatMap((s) => s.path));
    const principles = new Set<string>();
    for (const item of [...steps.map((s) => s.id), ...practice]) {
      for (const e of outs(item)) {
        if (e.kind === 'shows') principles.add(e.to);
        if (e.kind === 'trains') for (const up of [e.to, ...ancestors(e.to)]) touched.add(up);
      }
    }
    const of = (kind: GraphKind) => sorted([...touched].filter((t) => kindOf(t) === kind));
    return { id, title: nodes.get(id)!.title, steps, domains: of('domain'), areas: of('area'), skills: of('skill'), principles: sorted(principles), exercises: sorted(practice) };
  }

  // The roadmaps that run through an item: which step it is, or its topic is.
  function routesOf(asked: string): { roadmap: string; step: number; of: number; topic: string }[] {
    const id = resolve(asked);
    if (!id) return [];
    const topics = new Set([id, ...outs(id).filter((e) => e.kind === 'in').map((e) => e.to)]);
    return roadmaps.flatMap((r) => {
      const steps = stepsOf(r.id);
      return steps.flatMap((s, i) => (topics.has(s.id) ? [{ roadmap: r.id, step: i + 1, of: steps.length, topic: s.id }] : []));
    });
  }

  // ---------- what to highlight

  function lineage(asked: string): Lineage {
    const edgesUsed = new Set<string>();
    const id = resolve(asked);
    if (!id) return { above: [], below: [], across: [], all: new Set(), edges: edgesUsed };
    const across = new Set<string>();
    const reach = (e: GraphEdge, end: string) => { edgesUsed.add(e.id); for (const x of [end, ...ancestors(end, edgesUsed)]) across.add(x); };
    const result = (above: string[], below: string[]): Lineage => {
      for (const mine of [id, ...above, ...below]) across.delete(mine);
      return { above, below, across: sorted(across), all: new Set([id, ...above, ...below, ...across]), edges: edgesUsed };
    };

    const path = route(id);
    if (path) {
      const milestones = path.steps.flatMap((s) => (s.milestone ? [s.milestone] : []));
      const below = [...new Set([...milestones, ...path.steps.map((s) => s.id), ...path.exercises])].filter((x) => x !== id);
      const mine = new Set([id, ...below]);
      const up = kindOf(id) === 'milestone' ? outs(id).filter((e) => e.kind === 'route') : [];
      for (const e of up) edgesUsed.add(e.id);
      for (const item of below) {
        for (const e of outs(item)) {
          if (mine.has(e.to) && e.kind !== 'needs') edgesUsed.add(e.id);
          else if (isUp(e) || e.kind === 'shows') reach(e, e.to);
        }
      }
      return result(up.map((e) => e.to), below);
    }

    const above = ancestors(id, edgesUsed);
    // The group for unplaced items says nothing about how they are related.
    const below = new Set(descendants(id, edgesUsed));
    for (const e of ins(id)) {
      if (!isUp(e) || e.main) continue;
      edgesUsed.add(e.id);
      for (const x of [e.from, ...descendants(e.from, edgesUsed)]) below.add(x);
    }
    for (const me of [id, ...below]) {
      for (const e of outs(me)) {
        if (e.kind === 'needs' || e.main) continue;
        reach(e, e.to);
        if (kindOf(e.to) === 'milestone') for (const r of outs(e.to)) if (r.kind === 'route') reach(r, r.to);
      }
    }
    // An exercise is on the roadmaps of its topics.
    for (const topic of kindOf(id) === 'exercise' ? outs(id).filter((e) => e.kind === 'in').map((e) => e.to) : []) {
      for (let e = outs(topic).find((x) => x.kind === 'route'); e; e = outs(e.to).find((x) => x.kind === 'route')) reach(e, e.to);
    }
    if (kindOf(id) === 'principle') for (const e of ins(id)) reach(e, e.from);
    for (const e of [...outs(id), ...ins(id)]) if (e.kind === 'needs') { edgesUsed.add(e.id); across.add(e.from === id ? e.to : e.from); }
    return result(above, sorted(below));
  }

  // Everything up to `steps` links away, nearest first. The group for unplaced
  // items is not passed through: sharing it means nothing.
  function neighbours(asked: string, steps = 1, kinds?: readonly EdgeKind[]): Neighbours {
    const start = resolve(asked);
    if (!start) return { nodes: [], edges: [] };
    const distance = new Map([[start, 0]]);
    let ring = [start];
    for (let d = 1; d <= steps && ring.length; d += 1) {
      const next: string[] = [];
      for (const id of ring) {
        if (id === UNPLACED_ID && id !== start) continue;
        for (const e of [...outs(id), ...ins(id)]) {
          const end = e.from === id ? e.to : e.from;
          if ((kinds && !kinds.includes(e.kind)) || distance.has(end)) continue;
          distance.set(end, d);
          next.push(end);
        }
      }
      ring = next;
    }
    return {
      nodes: [...distance].map(([id, d]) => ({ id, distance: d })).sort((a, b) => a.distance - b.distance || at(a.id) - at(b.id)),
      edges: edgeList.filter((e) => (!kinds || kinds.includes(e.kind)) && distance.has(e.from) && distance.has(e.to)).map((e) => e.id),
    };
  }

  // All topics and exercises that share a skill (or area, domain), a principle or a roadmap.
  function sharing(asked: string): string[] {
    const id = resolve(asked) ?? resolve(roadmapNodeId(asked));
    if (!id) return [];
    const path = route(id);
    if (path) return sorted([...path.steps.map((s) => s.id), ...path.exercises]);
    const { below } = lineage(id);
    const found = kindOf(id) === 'principle' ? ins(id).map((e) => e.from) : [...below, ...below.filter(isSkill).flatMap((s) => ins(s).filter(isUp).map((e) => e.from))];
    return sorted(new Set(found.filter((x) => kindOf(x) === 'topic' || kindOf(x) === 'exercise')));
  }

  // ---------- folding

  // Draws every item down to `level`, plus whatever sits directly in an opened
  // node. An opened node inside a folded one stays hidden and comes back with it.
  // Only drawn items and their direct children are visited, so a closed branch
  // costs nothing however much it holds.
  function foldTo(level: Level, openedIds: Iterable<string> = [], options: FoldOptions = {}): FoldedGraph {
    const ids = (list: Iterable<string> = []) => new Set([...list].map(resolve).filter((x) => x !== null));
    const opened = ids(openedIds), closed = ids(options.closedIds), matches = ids(options.matches);
    const accept = options.accept ?? (() => true), limit = options.limit ?? Infinity, deepest = LEVELS.indexOf(level);
    const forced = new Set([...ids(options.revealed)].flatMap((id) => [id, ...ancestors(id)]));
    const visible: VisibleNode[] = [], drawn = new Set<string>();

    const visit = (id: string, under: string | null) => {
      const inIt = (kids.get(id) ?? []).filter(accept);
      const unfolded = closed.has(id) ? [] : opened.has(id) ? inIt : inIt.filter((kid) => levelAt(kid) <= deepest);
      const room = limit * (1 + (options.pages?.[id] ?? 0));
      const now = unfolded.length <= room ? unfolded : unfolded.filter((kid, i) => i < room || forced.has(kid));
      const sum = kindOf(id) === 'exercise' ? NOTHING : rollUps.get(id)!;
      drawn.add(id);
      visible.push({
        node: nodes.get(id)!, under,
        open: inIt.length > 0 && unfolded.length === inIt.length, canOpen: inIt.length > 0,
        folded: inIt.length - unfolded.length, left: unfolded.length - now.length,
        inside: { units: sum.total, done: sum.passed + sum.selfDone + sum.doneUnknown, guessed: sum.guessed },
        match: matches.has(id), matchesInside: 0,
      });
      for (const kid of now) visit(kid, id);
    };
    for (const { id, kind } of tops) if ((kind !== 'principle' || options.principles) && accept(id)) visit(id, null);

    const known = new Map<string, string | null>();
    const shownAs = (asked: string): string | null => {
      const id = resolve(asked);
      if (!id) return null;
      let found = known.get(id);
      if (found !== undefined) return found;
      let up: string | undefined = id;
      while (up && !drawn.has(up)) up = mainOf.get(up);
      found = up ?? null;
      known.set(id, found);
      return found;
    };
    const elsewhere: string[] = [], hiddenMatches = new Map<string, number>();
    for (const id of matches) {
      const stand = shownAs(id);
      if (!stand) elsewhere.push(id);
      else if (stand !== id) hiddenMatches.set(stand, (hiddenMatches.get(stand) ?? 0) + 1);
    }
    for (const v of visible) v.matchesInside = hiddenMatches.get(v.node.id) ?? 0;

    const linesOf = (wanted: Iterable<string>): VisibleEdge[] => {
      const lines = new Map<string, { edge: VisibleEdge; items: Set<string> }>();
      for (const e of [...wanted].flatMap((id) => edges.get(id) ?? [])) {
        if (e.main || e.by === 'derived') continue;   // a counted link repeats its exercises' own links
        const from = shownAs(e.from), to = shownAs(e.to);
        if (!from || !to || from === to) continue;
        const exact = from === e.from && to === e.to;
        // The tree already says this one: the other end holds the item.
        if (e.kind !== 'needs' && ancestors(from).includes(to)) continue;
        const id = edgeId(from, e.kind, to);
        const line = lines.get(id) ?? lines.set(id, { edge: { id, from, to, kind: e.kind, by: 'suggested', count: 0, edges: [] }, items: new Set() }).get(id)!;
        line.edge.by = surest(line.edge.by, !exact && e.by === 'author' ? 'derived' : e.by);
        line.edge.edges.push(e.id);
        line.items.add(e.from);
      }
      return [...lines.values()].map(({ edge, items }) => ({ ...edge, count: items.size })).sort((a, b) =>
        at(a.from) - at(b.from) || at(a.to) - at(b.to) || plain(a.kind, b.kind));
    };
    const asked = new Map<string, VisibleEdge[]>();
    const linesAt = (id: string): VisibleEdge[] => {
      if (!drawn.has(id)) return [];
      let lines = asked.get(id);
      if (!lines) {
        const held = [id, ...descendants(id)].filter((x) => shownAs(x) === id);
        lines = linesOf(new Set(held.flatMap((x) => [...outs(x), ...ins(x)].map((e) => e.id))));
        asked.set(id, lines);
      }
      return lines;
    };
    return { nodes: visible, linesOf, linesAt, shownAs, matchesElsewhere: sorted(elsewhere) };
  }

  // ---------- filtering

  // Items holding every word, in tree order, with everything related to them.
  // Ranking belongs to the learner search; its ids go through `resolve`.
  function find(text: string): Found {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const ids = !words.length ? [] : nodeList.filter((n) => {
      if (n.kind === 'unplaced') return false;
      const all = [n.id, n.title, n.text, n.blurb, n.setTitle, n.principleText, ...(n.tags ?? [])].join('\n').toLowerCase();
      return words.every((w) => all.includes(w));
    }).map((n) => n.id);
    const related = new Set<string>();
    for (const id of ids) for (const r of lineage(id).all) related.add(r);
    return { ids, lineage: related };
  }
}
