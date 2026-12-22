// The lesson card of one exercise: what `.grade/lesson.json` says it teaches,
// where it came from and how big it is. The server cleans the file; the page
// only reads the result, and every field may be missing.

export type Difficulty = 'intro' | 'core' | 'stretch';
export type Lesson = {
  principle?: string; pattern?: string;
  origin?: { project?: string; repo?: string; client?: string; createdAt?: string; story?: string };
  prerequisites?: string[]; difficulty?: Difficulty; minutes?: number; tags?: string[]; skills?: string[];
  // Roadmap node ids: counted toward, built on, first taught here.
  nodes?: string[]; buildsOn?: string[]; introduces?: string[];
};

export const DIFFICULTY: Record<Difficulty, string> = {
  intro: 'One idea, guided',
  core: 'One idea in real code',
  stretch: 'Joins several ideas',
};

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const texts = (v: unknown): string[] | undefined => {
  const out = Array.isArray(v) ? v.map(text).filter((s): s is string => !!s) : [];
  return out.length ? out : undefined;
};
const NODE_RE = /^[a-z0-9-]{1,40}(\.[a-z0-9-]{1,40}){1,7}$/;
const nodeIds = (v: unknown): string[] | undefined => {
  const out = Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === 'string' && s.length <= 160 && NODE_RE.test(s)))].slice(0, 8) : [];
  return out.length ? out : undefined;
};

// A row from an older server has no `lesson`, and a hand-made reply may carry
// anything; both come out as null or as only the fields that hold up.
export function asLesson(v: unknown): Lesson | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const src = o.origin && typeof o.origin === 'object' ? (o.origin as Record<string, unknown>) : {};
  const origin = {
    project: text(src.project), repo: text(src.repo), client: text(src.client),
    createdAt: text(src.createdAt), story: text(src.story),
  };
  const l: Lesson = {
    principle: text(o.principle), pattern: text(o.pattern),
    origin: Object.values(origin).some(Boolean) ? origin : undefined,
    prerequisites: texts(o.prerequisites), tags: texts(o.tags), skills: texts(o.skills),
    nodes: nodeIds(o.nodes), buildsOn: nodeIds(o.buildsOn), introduces: nodeIds(o.introduces),
    difficulty: typeof o.difficulty === 'string' && o.difficulty in DIFFICULTY ? (o.difficulty as Difficulty) : undefined,
    minutes: typeof o.minutes === 'number' && Number.isFinite(o.minutes) && o.minutes > 0 ? Math.round(o.minutes) : undefined,
  };
  return Object.values(l).some((x) => x !== undefined) ? l : null;
}

// The words the home tab search looks in.
export function lessonText(l: Lesson | null | undefined): string {
  if (!l) return '';
  return [l.principle, l.pattern, l.origin?.project, ...(l.tags ?? [])].filter(Boolean).join(' ');
}

// `owner/name` goes to GitHub, an http(s) address to itself; anything else is plain text.
export function repoHref(repo: string): string | null {
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return `https://github.com/${repo}`;
  try {
    const u = new URL(repo);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

// A prerequisite naming another exercise: `NN-slug` in the same topic, or `topic/NN-slug`.
export function exerciseRef(ref: string): { topic: string | null; name: string } | null {
  const m = /^(?:([A-Za-z0-9][A-Za-z0-9._-]*)\/)?(\d+[-_.][A-Za-z0-9._-]+)$/.exec(ref);
  return m ? { topic: m[1] ?? null, name: m[2] } : null;
}

// Skill titles come from the skill map. It is read through a glob so this file
// builds before the map exists; an id the map does not know shows as itself.
type SkillNode = { id: string; title: string; blurb?: string; children?: SkillNode[] };
const maps = import.meta.glob<{ nodes?: SkillNode[] }>('../../server/skill-map.json', { eager: true, import: 'default' });
const skillIndex = new Map<string, SkillNode>();
const walk = (nodes: SkillNode[] | undefined) => {
  for (const n of nodes ?? []) {
    skillIndex.set(n.id, n);
    walk(n.children);
  }
};
for (const m of Object.values(maps)) walk(m?.nodes);
export const skillOf = (id: string): { title: string; blurb: string | null } => {
  const n = skillIndex.get(id);
  return { title: n?.title ?? id, blurb: n?.blurb ?? null };
};

// What `teaching-exercises/<topic>/topic.json` says about a whole topic. The
// server cleans the file; every field may be missing. With no file the home
// tab falls back to what the topic's exercises say (`topicFallback`).
export type TopicMeta = {
  title?: string; about?: string; tags?: string[]; nodes?: string[];
  origin?: { project?: string; repo?: string; story?: string };
};

export function asTopicMeta(v: unknown): TopicMeta | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const src = o.origin && typeof o.origin === 'object' ? (o.origin as Record<string, unknown>) : {};
  const origin = { project: text(src.project), repo: text(src.repo), story: text(src.story) };
  const about = text(o.about);
  const m: TopicMeta = {
    title: text(o.title), about: about && about.length > 400 ? `${about.slice(0, 399)}…` : about,
    tags: texts(o.tags)?.slice(0, 12), nodes: nodeIds(o.nodes),
    origin: Object.values(origin).some(Boolean) ? origin : undefined,
  };
  return Object.values(m).some((x) => x !== undefined) ? m : null;
}

// A topic without topic.json: the union of its exercises' tags (most used
// first) and the project most of them name.
export function topicFallback(lessons: (Lesson | null | undefined)[]): TopicMeta {
  const tags = new Map<string, number>();
  const projects = new Map<string, number>();
  for (const l of lessons) {
    for (const t of new Set(l?.tags ?? [])) tags.set(t, (tags.get(t) ?? 0) + 1);
    if (l?.origin?.project) projects.set(l.origin.project, (projects.get(l.origin.project) ?? 0) + 1);
  }
  const top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
  const project = top(projects)[0];
  return { tags: top(tags).slice(0, 12), origin: project ? { project } : undefined };
}
