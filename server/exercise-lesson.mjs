// The lesson card of one exercise: the optional `.grade/lesson.json` the
// authoring agent writes next to task.md (principle, pattern, origin, level,
// time, tags, skill map ids).
//
// Nothing here may fail a listing. No file, a file over 8 KB, a symlink or
// invalid JSON gives null; a single bad field is dropped and the rest kept.
// The cloud service cleans the same fields with its own copy of these rules
// (cloud/progress-sync/index.mjs); change both together.
import { promises as fs } from 'node:fs';
import path from 'node:path';

const MAX_FILE = 8 * 1024;
const DIFFICULTIES = new Set(['intro', 'core', 'stretch']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TAG_RE = /^[a-z0-9-]{1,32}$/;
const SKILL_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const NODE_RE = /^[a-z0-9-]{1,40}(\.[a-z0-9-]{1,40}){1,7}$/;
const nodeId = (s) => (typeof s === 'string' && s.length <= 160 && NODE_RE.test(s) ? s : undefined);

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// A trimmed non-empty string up to `max` chars, else undefined.
function text(v, max) {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t && t.length <= max ? t : undefined;
}

// The good entries of a list, at most `limit` of them; undefined when none.
function list(v, limit, keep) {
  if (!Array.isArray(v)) return undefined;
  const out = [];
  for (const item of v) {
    const good = keep(item);
    if (good !== undefined && !out.includes(good)) out.push(good);
    if (out.length === limit) break;
  }
  return out.length > 0 ? out : undefined;
}

function cleanOrigin(raw) {
  if (!isObject(raw)) return undefined;
  const origin = {
    project: text(raw.project, 120),
    repo: text(raw.repo, 200),
    client: text(raw.client, 120),
    createdAt: typeof raw.createdAt === 'string' && DATE_RE.test(raw.createdAt) && !Number.isNaN(Date.parse(raw.createdAt)) ? raw.createdAt : undefined,
    story: text(raw.story, 500),
  };
  for (const k of Object.keys(origin)) if (origin[k] === undefined) delete origin[k];
  return Object.keys(origin).length > 0 ? origin : undefined;
}

// A parsed lesson.json → the fields that pass, or null when none does.
export function cleanLesson(raw) {
  if (!isObject(raw)) return null;
  const lesson = {
    principle: text(raw.principle, 280),
    pattern: text(raw.pattern, 280),
    origin: cleanOrigin(raw.origin),
    prerequisites: list(raw.prerequisites, 6, (p) => text(p, 120)),
    difficulty: DIFFICULTIES.has(raw.difficulty) ? raw.difficulty : undefined,
    minutes: Number.isInteger(raw.minutes) && raw.minutes >= 1 && raw.minutes <= 240 ? raw.minutes : undefined,
    tags: list(raw.tags, 8, (t) => (typeof t === 'string' && TAG_RE.test(t) ? t : undefined)),
    skills: list(raw.skills, 4, (s) => (typeof s === 'string' && s.length <= 200 && SKILL_RE.test(s) ? s : undefined)),
    // Roadmap node ids this exercise counts toward, the ones it leans on, and
    // the ideas it is the first to teach. Ids look like `roadmap.topic.leaf`.
    nodes: list(raw.nodes, 8, nodeId),
    buildsOn: list(raw.buildsOn, 8, nodeId),
    introduces: list(raw.introduces, 8, nodeId),
  };
  for (const k of Object.keys(lesson)) if (lesson[k] === undefined) delete lesson[k];
  if (Object.keys(lesson).length === 0) return null;
  // A newer schema is read field by field; the version itself is not shown.
  return { version: Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1, ...lesson };
}

// → lesson.json as written, or null: not cleaned, so for server use only.
export async function readLessonFile(exAbs) {
  try {
    const file = path.join(exAbs, '.grade', 'lesson.json');
    const st = await fs.lstat(file);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    const buf = await fs.readFile(file);
    if (buf.length > MAX_FILE) return null;
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

// → the cleaned lesson of the exercise folder `exAbs`, or null.
export const readLesson = async (exAbs) => cleanLesson(await readLessonFile(exAbs));

// A parsed `teaching-exercises/<topic>/topic.json` → the fields that pass, or
// null when none does. Same rules as a lesson card: a bad field is dropped.
export function cleanTopic(raw) {
  if (!isObject(raw)) return null;
  const topic = {
    title: text(raw.title, 120),
    about: text(raw.about, 400),
    tags: list(raw.tags, 12, (t) => (typeof t === 'string' && TAG_RE.test(t) ? t : undefined)),
    nodes: list(raw.nodes, 8, nodeId),
    origin: cleanOrigin(raw.origin),
  };
  for (const k of Object.keys(topic)) if (topic[k] === undefined) delete topic[k];
  return Object.keys(topic).length > 0 ? topic : null;
}

// → the cleaned topic.json of the topic folder `topicAbs`, or null.
export async function readTopicMeta(topicAbs) {
  try {
    const file = path.join(topicAbs, 'topic.json');
    const st = await fs.lstat(file);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    const buf = await fs.readFile(file);
    if (buf.length > MAX_FILE) return null;
    return cleanTopic(JSON.parse(buf.toString('utf8')));
  } catch {
    return null;
  }
}
