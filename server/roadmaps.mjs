// Personal roadmaps: the local routes the page and agents call, over a store
// that is a folder of JSON files when sync is off and the sync service's
// /v1 roadmap routes when sync is on.
//
//   GET  /api/roadmaps                    → {roadmaps: [{id, title, source, version, nodes, progress: {done, learning, skip}}]}
//   GET  /api/roadmaps/:id                → {roadmap, progress, nodes: [{id, state, readiness, review, links}], aim, recentStruggles}
//   PUT  /api/roadmaps/:id                {…Roadmap, version} → {roadmap}; 409 when version is not the stored one
//   PATCH /api/roadmaps/:id               {version, by?, force?, ops: [add|set|tailor|move|remove]} → {ok, version, changed}
//   POST /api/roadmaps/:id/progress       {node, state, source} → {node, entry}; state null clears;
//        id `skills` is the learner's skill map: a starter copy (server/skill-map.json, version 0) until the
//        first PUT or PATCH saves their own; every route lists and serves it like a roadmap
//   GET  /api/roadmaps/:id/progress       → {roadmap, progress} (works for `skills` too)
//   GET  /api/nodes/:nodeId/exercises     → {node, exercises: [ExerciseLink]} oldest first
//   POST /api/links                       {nodes, host?, exId, result, tries?} → {links}  (never sets progress)
//   GET  /api/checkins/:date              → {date, checkin | null}
//   PUT  /api/checkins/:date              {energy, minutesPlanned, minutesDone?, note?, plan?, summary?} → {date, checkin}
//   GET  /api/today[?roadmap=][&all=1]    → {date, checkin, streak, focus: {id, title, passed, total} | null, suggested: [{roadmap, id, why, reason, outsideFocus, open: [ExerciseLink]}]}
//   GET  /api/learner?roadmap=[&near=][&include=origin] → the learner view (src/lib/roadmap-fill.ts)
//   GET  /api/learner/brief[?topic=&near=&roadmap=&tag=&node=&host=&days=&budget=] → the `brief` text;
//        format=json → its JSON; node=<id>&prompt=1 → the exercise-build prompt (text); 404 for an unknown node, 400 for an unknown host
//
// Local store: <config>/roadmaps/ with roadmap-<id>.json, progress-<id>.json,
// links.json (key `node~host~exId` → link) and checkins.json (date → check-in).
// Cloud: GET /v1/roadmaps first; a 404 there means an older service with no
// roadmap routes, and the local store serves until restart. Every good cloud
// answer is also copied into the local folder, one way: roadmap-copy.mjs.
//
// The computation below is a twin of src/lib/roadmap-fill.ts (the server
// ships unbundled and cannot import TypeScript): change both.
// index.mjs passes in what it owns; this file never imports it.
import { AsyncLocalStorage } from 'node:async_hooks';
import { withFleet, addFleet } from './fleet-evidence.mjs';
import { hostFacts, unknownHost } from './fleet-hosts.mjs';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPendingMarks } from './pending-marks.mjs';
import { locked } from './map-data.mjs';
import { createRoadmapCopy, roadmapsLock } from './roadmap-copy.mjs';

const TIMEOUT = 10_000;
export const BRIEF_WAIT = 3_000; // the same for `brief`, which has local data to fall back on

// Inside run(), a call to the sync service waits at most `ms`, and after one call
// with no answer the next ones fail at once. So a dead service costs `ms` in total.
const waits = new AsyncLocalStorage();
export async function withWait(ms, run) {
  const wait = { ms, away: false, over: false };
  // `over`: work the run left behind, such as the delayed copy, has the normal limit.
  try { return await waits.run(wait, run); } finally { wait.over = true; }
}
const ID_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const ROADMAP_ID_RE = /^[a-z0-9-]{1,40}$/;
const HOST_RE = /^[a-z0-9-]{1,40}$/;
const EX_ID_RE = /^[a-f0-9]{16}$/; // exercise ids, same rule as the sync service
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TAG_RE = /^[a-z0-9-]{1,32}$/; // same rule as lesson.json tags
const MAX_ROADMAP_BYTES = 512 * 1024;
const KINDS = ['milestone', 'topic', 'skill'];
const SEND_EVERY_MS = 30_000; // state marks made offline
const STATES = ['done', 'learning', 'skip'];
const SOURCES = ['exercise', 'manual', 'agent'];
const RESULTS = ['pass', 'fail', 'open'];

class HttpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const defaultHost = () => os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'host';
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayOf = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : localDay(d); };

// ---------- validation ----------

// Every problem with a roadmap a writer sent; the twin of roadmapProblems().
export function roadmapProblems(r) {
  const out = [];
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['not an object'];
  if (!ROADMAP_ID_RE.test(String(r.id))) out.push('id must be 1 to 40 lowercase letters, digits or dashes');
  if (typeof r.title !== 'string' || !r.title.trim()) out.push('title is empty');
  if (typeof r.summary === 'string' && r.summary.length > 500) out.push('summary is over 500 chars');
  if (!Array.isArray(r.nodes)) return [...out, 'nodes is not a list'];
  const ids = new Set();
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
  const next = new Map(r.nodes.filter((n) => typeof n?.id === 'string').map((n) => [n.id, n.prereqs ?? []]));
  const mark = new Map();
  const stack = [];
  const visit = (id) => {
    if (mark.get(id) === 2) return null;
    if (mark.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    mark.set(id, 1); stack.push(id);
    for (const p of next.get(id) ?? []) { if (!next.has(p)) continue; const f = visit(p); if (f) return f; }
    stack.pop(); mark.set(id, 2);
    return null;
  };
  for (const id of next.keys()) { const f = visit(id); if (f) { out.push(`prereq cycle: ${f.join(' > ')}`); break; } }
  return out;
}

// ---------- computation (twin of src/lib/roadmap-fill.ts, type-stripped from it; comments live there) ----------

const STRUGGLE_TRIES = 3;
const STRUGGLE_BREAK_MS = 864e5;
const DAY_MS = 864e5;
const BOX_DAYS = [1, 3, 7, 14, 30, 60];
const LEVELS = ["intro", "core", "stretch"];
const AIM_WINDOW = 6;
const AIM_LOW = 0.7;
const AIM_HIGH = 0.85;
const RECENCY_HALF_LIFE_DAYS = 14;
const OVERLAP_WINDOW = 5;
function aliasIndex(roadmap) {
  const out = /* @__PURE__ */ new Map();
  for (const n of roadmap.nodes) {
    for (const a of n.aliases ?? []) {
      const list = out.get(a) ?? [];
      if (!list.includes(n.id)) list.push(n.id);
      out.set(a, list);
    }
  }
  return out;
}
function nodesOfLesson(lesson, roadmap, aliases = aliasIndex(roadmap)) {
  if (!lesson) return [];
  const known = new Set(roadmap.nodes.map((n) => n.id));
  const out = /* @__PURE__ */ new Set();
  for (const id of lesson.nodes ?? []) if (known.has(id)) out.add(id);
  for (const s of lesson.skills ?? []) for (const id of aliases.get(s) ?? []) out.add(id);
  return [...out];
}
const later = (a, b) => !a ? b : !b ? a : a > b ? a : b;
const dayKey = (iso) => iso.slice(0, 10);
const levelOf = (lesson) => lesson?.difficulty && LEVELS.includes(lesson.difficulty) ? lesson.difficulty : "core";
function outcomes(roadmap, exercises, links) {
  const known = new Set(roadmap.nodes.map((n) => n.id));
  const aliases = aliasIndex(roadmap);
  const byKey = /* @__PURE__ */ new Map();
  const merge = (o) => {
    const prev = byKey.get(o.key);
    if (!prev) {
      byKey.set(o.key, o);
      return;
    }
    for (const n of o.nodes) if (!prev.nodes.includes(n)) prev.nodes.push(n);
    for (const p of o.passes) if (!prev.passes.includes(p)) prev.passes.push(p);
    prev.passes.sort();
    prev.tries = Math.max(prev.tries, o.tries);
    prev.at = later(prev.at, o.at);
    prev.firstTry = prev.firstTry || o.firstTry;
  };
  for (const ex of exercises) {
    const passes = (ex.passes ?? []).filter((p) => typeof p === "string").sort();
    merge({
      key: ex.key,
      nodes: nodesOfLesson(ex.lesson, roadmap, aliases),
      tries: ex.tries,
      at: ex.at,
      passes,
      firstTry: ex.firstTry === true && passes.length > 0,
      assisted: ex.assisted === true,
      level: levelOf(ex.lesson),
      skills: [...ex.lesson?.skills ?? []]
    });
  }
  for (const l of links) {
    if (!known.has(l.node)) continue;
    const pass = l.result === "pass" && !!l.at;
    merge({ key: `${l.host}~${l.exId}`, nodes: [l.node], tries: l.tries, at: l.at, passes: pass ? [l.at] : [], firstTry: pass && l.tries <= 1, assisted: false, level: "core", skills: [] });
  }
  return foldCopies([...byKey.values()], new Map(exercises.map((ex) => [ex.key, ex.same ?? ex.key])));
}
function foldCopies(list, same) {
  const out = /* @__PURE__ */ new Map();
  for (const o of list) {
    const id = same.get(o.key) ?? o.key;
    const prev = out.get(id);
    if (!prev) {
      out.set(id, o);
      continue;
    }
    const first = !prev.passes.length || o.passes.length && o.passes[0] < prev.passes[0] ? o : prev;
    out.set(id, {
      ...first,
      tries: prev.tries + o.tries,
      at: later(prev.at, o.at),
      nodes: [.../* @__PURE__ */ new Set([...prev.nodes, ...o.nodes])],
      skills: [.../* @__PURE__ */ new Set([...prev.skills, ...o.skills])],
      passes: [.../* @__PURE__ */ new Set([...prev.passes, ...o.passes])].sort()
    });
  }
  return [...out.values()];
}
function boxOf(passes, masteredOn) {
  if (!masteredOn) return null;
  let box = 2;
  let prev = masteredOn;
  for (const p of passes) {
    if (p.at <= masteredOn) continue;
    const spaced = Date.parse(p.at) - Date.parse(prev) >= 0.5 * BOX_DAYS[box] * DAY_MS;
    if (spaced && (box < 3 || p.firstTry && !p.assisted)) box = Math.min(box + 1, BOX_DAYS.length - 1);
    prev = p.at;
  }
  return box;
}
function masteredAt(firsts) {
  const seen = [];
  for (const p of firsts) {
    seen.push(p);
    const days = new Set(seen.map((x) => dayKey(x.at)));
    if (seen.length >= 2 && days.size >= 2 && seen.some((x) => x.level !== "intro") && seen.some((x) => !x.assisted)) return p.at;
  }
  return null;
}
function emptyEvidence() {
  return { done: 0, attempted: 0, tries: 0, lastAt: null, passes: 0, days: 0, nonIntro: 0, unassisted: 0, lastPass: null, box: null, due: false, rusty: false };
}
function evidenceByNode(roadmap, exercises, links, now = Date.now()) {
  const per = /* @__PURE__ */ new Map();
  for (const o of outcomes(roadmap, exercises, links)) for (const n of o.nodes) per.set(n, [...per.get(n) ?? [], o]);
  const out = /* @__PURE__ */ new Map();
  for (const [node, list] of per) {
    const firsts = list.filter((o) => o.passes.length).map((o) => ({ key: o.key, at: o.passes[0], level: o.level, firstTry: o.firstTry, assisted: o.assisted }));
    firsts.sort((a, b) => a.at.localeCompare(b.at));
    const all = list.flatMap((o) => o.passes.map((at, i) => ({ key: o.key, at, level: o.level, firstTry: i === 0 && o.firstTry, assisted: o.assisted })));
    all.sort((a, b) => a.at.localeCompare(b.at));
    const lastPass = all.length ? all[all.length - 1].at : null;
    const box = boxOf(all, masteredAt(firsts));
    const elapsed = lastPass ? now - Date.parse(lastPass) : 0;
    out.set(node, {
      done: firsts.length,
      attempted: list.filter((o) => o.passes.length || o.tries > 0).length,
      tries: list.reduce((s, o) => s + o.tries, 0),
      lastAt: list.reduce((s, o) => later(s, o.at), null),
      passes: firsts.length,
      days: new Set(firsts.map((p) => dayKey(p.at))).size,
      nonIntro: firsts.filter((p) => p.level !== "intro").length,
      unassisted: firsts.filter((p) => !p.assisted).length,
      lastPass,
      box,
      due: box !== null && elapsed >= BOX_DAYS[box] * DAY_MS,
      rusty: box !== null && elapsed >= 2 * BOX_DAYS[box] * DAY_MS
    });
  }
  return out;
}
function aimOf(roadmap, exercises, links) {
  const graded = outcomes(roadmap, exercises, links).filter((o) => o.passes.length || o.tries > 0);
  graded.sort((a, b) => (b.passes[0] ?? b.at ?? "").localeCompare(a.passes[0] ?? a.at ?? ""));
  const recent = graded.slice(0, AIM_WINDOW);
  const rate = recent.length ? Math.round(recent.filter((o) => o.firstTry).length / recent.length * 100) / 100 : 0;
  const shift = recent.length < 4 ? 0 : rate > AIM_HIGH ? 1 : rate < AIM_LOW ? -1 : 0;
  return { difficulty: LEVELS[1 + shift], firstTry: rate, recent: recent.length };
}
function treeOrder(roadmap) {
  const kids = /* @__PURE__ */ new Map();
  const known = new Set(roadmap.nodes.map((n) => n.id));
  for (const n of roadmap.nodes) {
    const p = n.parent && known.has(n.parent) ? n.parent : void 0;
    kids.set(p, [...kids.get(p) ?? [], n]);
  }
  const out = [];
  const done = /* @__PURE__ */ new Set();
  const walk = (p) => {
    for (const n of [...kids.get(p) ?? []].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1))) {
      if (done.has(n.id)) continue;
      done.add(n.id);
      out.push(n);
      walk(n.id);
    }
  };
  walk(void 0);
  for (const n of roadmap.nodes) if (!done.has(n.id)) out.push(n);
  return out;
}
const round2 = (x) => Math.round(x * 100) / 100;
function fillRoadmap(input) {
  const { roadmap, progress, exercises, links, checkin } = input;
  const now = input.now ?? Date.now();
  const ordered = treeOrder(roadmap);
  const byId = new Map(roadmap.nodes.map((n) => [n.id, n]));
  const children = /* @__PURE__ */ new Map();
  for (const n of ordered) if (n.parent && byId.has(n.parent)) children.set(n.parent, [...children.get(n.parent) ?? [], n.id]);
  const evidence = evidenceByNode(roadmap, exercises, links, now);
  const aim = aimOf(roadmap, exercises, links);
  const isClaim = (id) => progress[id]?.state === "done" && progress[id].source !== "exercise";
  const state = /* @__PURE__ */ new Map();
  for (const n of [...ordered].reverse()) {
    const p = progress[n.id];
    const kids = children.get(n.id) ?? [];
    const ev = evidence.get(n.id) ?? emptyEvidence();
    let s;
    if (n.tailoring?.priority === "skip" || p?.state === "skip") s = "skip";
    else if (kids.length) {
      const open = kids.filter((k) => state.get(k) !== "skip");
      s = open.length && open.every((k) => state.get(k) === "done") ? "done" : isClaim(n.id) || open.length && open.every((k) => ["done", "claimed"].includes(state.get(k) ?? "")) ? "claimed" : p?.state === "learning" || kids.some((k) => ["done", "learning", "claimed"].includes(state.get(k) ?? "")) ? "learning" : "new";
    } else if (ev.box !== null) s = "done";
    else if (isClaim(n.id)) s = "claimed";
    else if (p?.state === "learning" || ev.attempted > 0) s = "learning";
    else s = "new";
    state.set(n.id, s);
  }
  const settled = (id) => !byId.has(id) || ["done", "claimed", "skip"].includes(state.get(id) ?? "");
  const allPrereqs = (n) => {
    const out = [];
    const seen = /* @__PURE__ */ new Set();
    let cur = n;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      for (const p of cur.prereqs ?? []) if (!out.includes(p)) out.push(p);
      cur = cur.parent ? byId.get(cur.parent) : void 0;
    }
    return out;
  };
  const struggles = [];
  for (const l of links) {
    if (l.result !== "pass" && l.tries >= STRUGGLE_TRIES && byId.has(l.node)) struggles.push({ exercise: `${l.host}~${l.exId}`, node: l.node, tries: l.tries, at: l.at });
  }
  const aliases = aliasIndex(roadmap);
  for (const ex of exercises) {
    if ((ex.passes ?? []).length || ex.tries < STRUGGLE_TRIES) continue;
    for (const node of nodesOfLesson(ex.lesson, roadmap, aliases)) {
      if (!struggles.some((s) => s.exercise === ex.key && s.node === node)) struggles.push({ exercise: ex.key, node, tries: ex.tries, at: ex.at });
    }
  }
  struggles.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  const recentStruggles = struggles.slice(0, 5).map(({ exercise, node, tries }) => ({ exercise, node, tries }));
  const struggledRecently = new Set(struggles.filter((s) => s.at && now - Date.parse(s.at) < STRUGGLE_BREAK_MS).map((s) => s.node));
  const passed = outcomes(roadmap, exercises, links).filter((o) => o.passes.length);
  passed.sort((a, b) => b.passes[b.passes.length - 1].localeCompare(a.passes[a.passes.length - 1]));
  const recentSkills = new Set(passed.slice(0, OVERLAP_WINDOW).flatMap((o) => o.skills));
  const foundation = (id) => {
    const s = state.get(id);
    if (!byId.has(id) || s === "skip") return 1;
    if (s === "done") return evidence.get(id)?.rusty ? 0.7 : 1;
    return s === "claimed" ? 0.5 : 0;
  };
  const recency = (id) => {
    const last = evidence.get(id)?.lastPass;
    return last ? Math.pow(2, -((now - Date.parse(last)) / DAY_MS) / RECENCY_HALF_LIFE_DAYS) : 0;
  };
  const nodes = ordered.map((n) => {
    const ev = evidence.get(n.id) ?? emptyEvidence();
    const s = state.get(n.id) ?? "new";
    let readiness = 1;
    if (s !== "done") {
      const pre = allPrereqs(n);
      const strength = pre.length ? pre.reduce((t, p) => t + foundation(p), 0) / pre.length : 1;
      const fresh = pre.length ? Math.max(...pre.map(recency)) : 0.5;
      const own = n.aliases ?? [];
      const overlap = own.length ? own.filter((a) => recentSkills.has(a)).length / own.length : 0;
      let r = 0.5 * strength + 0.3 * fresh + 0.2 * overlap;
      if (struggledRecently.has(n.id)) r *= 0.5;
      if (s === "learning") r += 0.1;
      readiness = round2(Math.min(1, r));
    }
    return { id: n.id, state: s, evidence: ev, readiness, review: ev.due, rusty: ev.rusty };
  });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const frontier = ordered.filter((n) => !children.get(n.id)?.length).filter((n) => !settled(n.id)).filter((n) => allPrereqs(n).every(settled)).map((n) => n.id);
  const shift = LEVELS.indexOf(aim.difficulty) - 1;
  const difficultyOf = (base) => {
    let i = Math.max(0, Math.min(LEVELS.length - 1, LEVELS.indexOf(base) + shift));
    if (checkin && checkin.energy <= 2) i = Math.min(i, 1);
    return LEVELS[i];
  };
  const plan = new Set(checkin?.plan ?? []);
  const position = new Map(ordered.map((n, i) => [n.id, i]));
  const rank = (id) => {
    const n = byId.get(id);
    return [plan.has(id) ? 0 : 1, -(nodeById.get(id)?.readiness ?? 0), n.tailoring?.priority === "optional" ? 1 : 0, position.get(id) ?? 0];
  };
  const cmp = (a, b) => {
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return 0;
  };
  const why = (id) => {
    const n = byId.get(id);
    const parts = [
      plan.has(id) ? "in today's plan" : null,
      "prereqs done",
      state.get(id) === "learning" ? "in progress" : "not started",
      n.tailoring?.priority === "optional" ? "optional" : "core",
      struggledRecently.has(id) ? "struggled recently, after a break" : null
    ];
    return parts.filter(Boolean).join(", ");
  };
  const suggestedNext = [...frontier].sort(cmp).map((id) => {
    const base = state.get(id) === "learning" && (evidence.get(id)?.passes ?? 0) > 0 ? "core" : "intro";
    return { id, why: why(id), difficulty: difficultyOf(base) };
  });
  const due = nodes.filter((n) => n.review).sort((a, b) => Number(b.rusty) - Number(a.rusty) || (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
  for (const n of due) suggestedNext.push({ id: n.id, why: n.rusty ? "review, rusty" : "review", difficulty: difficultyOf("core") });
  return { roadmap: roadmap.id, nodes, frontier, recentStruggles, suggestedNext, aim };
}
function nearNodes(view, near) {
  if (!near) return view;
  const inside = (id) => id === near || id.startsWith(`${near}.`);
  return {
    ...view,
    nodes: view.nodes.filter((n) => inside(n.id)),
    frontier: view.frontier.filter(inside),
    recentStruggles: view.recentStruggles.filter((s) => inside(s.node)),
    suggestedNext: view.suggestedNext.filter((s) => inside(s.id))
  };
}
function streak(days, today) {
  const set = new Set(days);
  const step = (d2) => {
    const t = /* @__PURE__ */ new Date(`${d2}T12:00:00Z`);
    t.setUTCDate(t.getUTCDate() - 1);
    return t.toISOString().slice(0, 10);
  };
  let d = set.has(today) ? today : step(today);
  let n = 0;
  while (set.has(d)) {
    n++;
    d = step(d);
  }
  return n;
}
export {
  AIM_HIGH,
  AIM_LOW,
  AIM_WINDOW,
  BOX_DAYS,
  DAY_MS,
  LEVELS,
  OVERLAP_WINDOW,
  RECENCY_HALF_LIFE_DAYS,
  STRUGGLE_BREAK_MS,
  STRUGGLE_TRIES,
  aimOf,
  aliasIndex,
  emptyEvidence,
  evidenceByNode,
  fillRoadmap,
  later,
  nearNodes,
  nodesOfLesson,
  outcomes,
  streak,
  treeOrder
};

// ---------- the skill map ----------

// The starter skill tree (server/skill-map.json) as the roadmap `skills`: one
// node `skills.<skill id>` per skill, aliasing its own skill id, so lessons
// that name the skill count as evidence. Version 0 = the learner has not saved
// a map of their own. Read once; a missing or broken file means no starter
// rather than a crash.
const SKILLS_ID = 'skills';
let skillsCache;
function skillsRoadmap() {
  if (skillsCache !== undefined) return skillsCache;
  try {
    const tree = JSON.parse(readFileSync(new URL('./skill-map.json', import.meta.url), 'utf8'));
    const nodes = [];
    const walk = (list, parent, depth) => {
      (Array.isArray(list) ? list : []).forEach((s, order) => {
        const id = `${SKILLS_ID}.${s.id}`;
        nodes.push({
          id, title: s.title, kind: KINDS[Math.min(depth, 2)], order,
          ...(parent ? { parent } : {}), ...(s.blurb ? { blurb: s.blurb } : {}), ...(s.about ? { about: s.about } : {}),
          ...(s.prereqs?.length ? { prereqs: s.prereqs.map((p) => `${SKILLS_ID}.${p}`) } : {}), aliases: [s.id],
        });
        walk(s.children, id, depth + 1);
      });
    };
    walk(tree.nodes, undefined, 0);
    skillsCache = {
      id: SKILLS_ID, title: 'Skill map', summary: 'The skill map exercises name in their lesson card.',
      version: 0, updatedAt: '1970-01-01T00:00:00.000Z', source: 'builtin', nodes,
    };
  } catch (e) {
    console.log(`[roadmaps] no skills roadmap: skill-map.json did not load (${e?.message ?? e})`);
    skillsCache = null;
  }
  return skillsCache;
}

// A store that also lists, serves and saves `skills`: the learner's own map, or
// the starter while they have none. Progress and links pass through.
function withSkills(store) {
  const skills = async () => (await store.getSkillMap()) ?? structuredClone(skillsRoadmap());
  return {
    ...store,
    listRoadmaps: async () => {
      const [listed, map] = await Promise.all([store.listRoadmaps(), skills()]);
      return [...listed.filter((r) => r.id !== SKILLS_ID), ...(map ? [map] : [])];
    },
    getRoadmap: (id) => (id === SKILLS_ID ? skills() : store.getRoadmap(id)),
    putRoadmap: (r, expected) => (r.id === SKILLS_ID ? store.putSkillMap(r, expected) : store.putRoadmap(r, expected)),
  };
}

// The map is drawn as domain > area > skill, so a node's kind is its depth, and
// every node aliases its own bare id, or lessons naming it would not count.
// Fixes both on `r` and returns what it cannot fix.
function shapeSkillMap(r) {
  if (!Array.isArray(r.nodes)) return [];
  const byId = new Map(r.nodes.map((n) => [n?.id, n]));
  const problems = [];
  r.nodes = r.nodes.map((n) => {
    if (typeof n?.id !== 'string') return n;
    let depth = 0;
    for (let up = byId.get(n.parent); up && depth < KINDS.length; up = byId.get(up.parent)) depth++;
    if (depth >= KINDS.length) { problems.push(`${n.id} is deeper than domain > area > skill`); return n; }
    const own = n.id.slice(SKILLS_ID.length + 1);
    return { ...n, kind: KINDS[depth], aliases: [...new Set([own, ...(Array.isArray(n.aliases) ? n.aliases : [])])] };
  });
  return problems;
}

// ---------- stores ----------

// A folder of JSON files. Writes go through one queue and land by rename, so
// a reader never sees half a file and two writes never interleave. The lock
// keeps the copy of cloud roadmaps (roadmap-copy.mjs) out of a change here.
function localStore(dir) {
  let queue = Promise.resolve();
  const underLock = (fn) => () => locked(roadmapsLock(dir), fn);
  const serial = (fn) => { const run = queue.then(underLock(fn), underLock(fn)); queue = run.catch(() => {}); return run; };
  const file = (name) => path.join(dir, name);
  const read = async (name, fallback) => {
    try { return JSON.parse(await fs.readFile(file(name), 'utf8')); } catch (e) {
      if (e?.code === 'ENOENT') return fallback;
      throw new HttpError(500, `${file(name)} does not parse: ${e?.message ?? e}`);
    }
  };
  const write = async (name, value) => {
    await fs.mkdir(dir, { recursive: true });
    const tmp = file(`.${name}.${process.pid}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
    await fs.rename(tmp, file(name));
  };
  // One versioned document in its own file: a write must send the version it read.
  const putFile = (name, r, expected) => serial(async () => {
    const have = (await read(name, null))?.version ?? 0;
    if (expected !== have) throw new HttpError(409, `stale version: sent ${expected}, stored ${have}`);
    const next = { ...r, version: have + 1, updatedAt: new Date().toISOString() };
    await write(name, next);
    return next;
  });
  return {
    kind: 'local',
    async listRoadmaps() {
      const names = await fs.readdir(dir).catch(() => []);
      const out = [];
      for (const n of names.sort()) {
        const m = /^roadmap-([a-z0-9-]{1,40})\.json$/.exec(n);
        if (m) { const r = await read(n, null); if (r) out.push(r); }
      }
      return out;
    },
    getRoadmap: (id) => read(`roadmap-${id}.json`, null),
    putRoadmap: (r, expected) => putFile(`roadmap-${r.id}.json`, r, expected),
    getSkillMap: () => read('skill-map.json', null),
    putSkillMap: (r, expected) => putFile('skill-map.json', r, expected),
    getProgress: (rid) => read(`progress-${rid}.json`, {}),
    setProgress: (rid, node, entry) => serial(async () => {
      const p = await read(`progress-${rid}.json`, {});
      if (entry) p[node] = entry;
      else delete p[node];
      await write(`progress-${rid}.json`, p);
      return entry;
    }),
    listLinks: async (filter = {}) => Object.values(await read('links.json', {})).filter((l) => linkMatches(l, filter)),
    upsertLinks: (links) => serial(async () => {
      const all = await read('links.json', {});
      for (const l of links) all[`${l.node}~${l.host}~${l.exId}`] = l;
      await write('links.json', all);
      return links;
    }),
    listCheckins: () => read('checkins.json', {}),
    getCheckin: async (date) => (await read('checkins.json', {}))[date] ?? null,
    putCheckin: (date, c) => serial(async () => {
      const all = await read('checkins.json', {});
      all[date] = c;
      await write('checkins.json', all);
      return c;
    }),
  };
}

// filter: {node} | {roadmap} (every node under "<rid>.") | {exercise: "<host>~<exId>"} | {} (all, local only).
function linkMatches(l, f) {
  if (f.node) return l.node === f.node;
  if (f.roadmap) return String(l.node).startsWith(`${f.roadmap}.`);
  if (f.exercise) return `${l.host}~${l.exId}` === f.exercise;
  return true;
}

// This host's snapshot items as evidence rows.
export function ownEvidence(items, host) {
  return items.map((i) => ({
    key: `${i.host ?? host}~${i.id}`, same: `${i.topic}/${i.name}`, state: i.state ?? 'new', tries: i.attempts ?? 0, at: i.updatedAt ?? null, lesson: i.lesson ?? null,
    finishedDates: i.finishedDates ?? [],
    passes: Array.isArray(i.passes) ? i.passes : [], byHand: i.byHand === true, firstTry: i.firstTry === true,
    restoredFrom: i.restoredFrom ?? null,
  }));
}

// The local day of a pass, or null.
export const dayOfPass = (at) => (Number.isNaN(Date.parse(at)) ? null : localDay(new Date(at)));

// The sync service's /v1 routes, same calls as the local store.
function cloudStore(c) {
  async function call(method, route, body) {
    const headers = { accept: 'application/json', authorization: `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    const wait = waits.getStore()?.over === false ? waits.getStore() : null;
    if (wait?.away) throw new HttpError(502, 'the sync service did not answer the call before this one');
    const limit = Math.min(TIMEOUT, wait?.ms ?? TIMEOUT);
    let data;
    try {
      res = await fetch(`${c.endpoint}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(limit), redirect: 'error' });
      data = await res.json().catch((e) => { if (e instanceof SyntaxError) return null; throw e; }); // the time can also run out here
    } catch (e) {
      if (wait) wait.away = true;
      throw new HttpError(502, e?.name === 'TimeoutError' ? `the sync service gave no answer in ${limit / 1000} s` : `cannot reach the sync service: ${e?.cause?.code ?? e?.message ?? e}`);
    }
    if (res.ok) return data;
    if (res.status === 401) throw new HttpError(502, 'the sync service refused the username or password');
    if ([400, 404, 409, 413, 429].includes(res.status)) throw new HttpError(res.status, data?.error ?? `the sync service answered ${res.status}`);
    throw new HttpError(502, `the sync service answered ${res.status}${data?.error ? `: ${data.error}` : ''}`);
  }
  const orNull = (p) => p.catch((e) => { if (e?.code === 404) return null; throw e; });
  const enc = encodeURIComponent;
  // GET /v1/links needs exactly one filter and pages by key.
  async function links(filter) {
    const q = new URLSearchParams();
    if (filter.exercise) q.set('exercise', filter.exercise);
    else if (filter.node) q.set('node', filter.node);
    else if (filter.roadmap) q.set('roadmap', filter.roadmap);
    else throw new Error('links: pass node, roadmap or exercise');
    q.set('limit', '1000');
    const out = [];
    for (let page = 0; page < 20; page++) {
      const d = await call('GET', `/v1/links?${q}`);
      out.push(...(d?.links ?? []));
      if (!d?.next) return out;
      q.set('after', d.next);
    }
    out.partial = true; // more pages than we read
    return out;
  }
  return {
    kind: 'cloud',
    call,
    // The list carries no nodes (id, title, summary, version, updatedAt, source, nodeCount).
    listRoadmaps: async () => (await call('GET', '/v1/roadmaps'))?.roadmaps ?? [],
    getRoadmap: (id) => orNull(call('GET', `/v1/roadmaps/${enc(id)}`)),
    // The service answers {ok, id, nodeCount, version, updatedAt}, not the roadmap.
    putRoadmap: async (r, expected) => {
      const d = await call('PUT', `/v1/roadmaps/${enc(r.id)}`, { ...r, version: expected });
      return { ...r, nodeCount: d.nodeCount, version: d.version, updatedAt: d.updatedAt };
    },
    // A 404 is a user with no map yet, or a service from before the route: the starter shows for both.
    getSkillMap: () => orNull(call('GET', '/v1/skill-map')),
    putSkillMap: async (r, expected) => {
      const d = await orNull(call('PUT', '/v1/skill-map', { ...r, version: expected }));
      if (!d) throw new HttpError(502, 'the sync service is too old to store a skill map: deploy cloud/progress-sync 1.3.0 or newer');
      return { ...r, nodeCount: d.nodeCount, version: d.version, updatedAt: d.updatedAt };
    },
    getProgress: async (rid) => (await call('GET', `/v1/progress/${enc(rid)}`))?.nodes ?? {},
    setProgress: async (rid, node, entry, more = {}) => { await call('POST', `/v1/progress/${enc(rid)}`, { ...(entry ? { node, ...entry } : { node, state: null }), ...more }); return entry; },
    listLinks: (filter = {}) => links(filter),
    // One exercise per call: every link here shares host, exId, result, tries and at.
    upsertLinks: async (list) => {
      if (!list.length) return list;
      const [{ host, exId, result, tries, at }] = list;
      const d = await call('POST', '/v1/links', { nodes: list.map((l) => l.node), host, exId, result, tries, at });
      return d?.links ?? list;
    },
    // Newest first, one page of at most 400 days; keyed by date like the local file.
    listCheckins: async () => {
      const to = localDay();
      const from = localDay(new Date(Date.now() - 399 * 86_400_000));
      const d = await call('GET', `/v1/checkins?from=${from}&to=${to}`);
      return Object.fromEntries((d?.checkins ?? []).map((c) => [c.date, c]));
    },
    getCheckin: (date) => orNull(call('GET', `/v1/checkins/${enc(date)}`)),
    putCheckin: async (date, ch) => (await call('PUT', `/v1/checkins/${enc(date)}`, ch))?.checkin ?? ch,
  };
}

function syncConfig(s) {
  return {
    enabled: s['sync.enabled'] === true,
    endpoint: String(s['sync.endpoint'] ?? '').replace(/\/+$/, ''),
    username: String(s['sync.username'] ?? ''),
    password: String(s['sync.password'] ?? ''),
    host: String(s['sync.host'] ?? '') || defaultHost(),
  };
}

// The login leaves this host only over HTTPS; plain HTTP only to this machine.
function usableEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname));
  } catch { return false; }
}

// ---------- routes ----------

export function createRoadmaps(deps) {
  const { configHome, settings, offReason, sendJson, readBody, snapshotItems, openFocus } = deps;
  // configHome is a getter: index.mjs declares its config folder further down
  // the module than this call, so reading it here would throw.
  let localCache = null;
  const local = () => (localCache ??= localStore(path.join(configHome(), 'roadmaps')));
  // endpoint|user → 'ok' | 'off' (no roadmap routes on that service, until restart)
  const probed = new Map();
  let lastNote = '';
  const note = (line) => { if (line !== lastNote) { lastNote = line; console.log(`[roadmaps] ${line}`); } };

  const pending = createPendingMarks(() => path.join(configHome(), 'map', 'pending-marks.json'));
  const copy = createRoadmapCopy({
    configHome,
    localDay,
    stillOn: async ([endpoint, username]) => { const c = syncConfig(await settings()); return usesCloud(c) && c.endpoint === endpoint && c.username === username; },
  });
  const clouds = new Map(); // one store per login, so its delayed work is shared
  function cloudFor(c) {
    const key = JSON.stringify([c.endpoint, c.username, c.password]);
    if (!clouds.has(key)) clouds.set(key, copy.over(cloudStore(c), [c.endpoint, c.username]));
    return clouds.get(key);
  }
  // The service is away, refuses for now, or its daily limit is reached: the mark can go later.
  const canWait = (e) => [429, 502].includes(e?.code);

  // The cloud store, with the marks that wait on this host shown and kept.
  function withPending(cloud, account) {
    return {
      ...cloud,
      getProgress: async (rid) => pending.over(account, rid, await cloud.getProgress(rid)),
      setProgress: async (rid, node, entry) => {
        const at = entry?.at ?? new Date().toISOString();
        try {
          await cloud.setProgress(rid, node, entry, { at });
        } catch (e) {
          if (!canWait(e)) throw e;
          await pending.keep(account, rid, node, entry, at);
          return entry;
        }
        await pending.drop(account, rid, node, at);
        return entry;
      },
    };
  }

  let sending = false;
  async function sendPending() {
    if (sending) return;
    sending = true;
    try {
      const conf = await settings();
      const c = syncConfig(conf);
      if (!conf['exercises.enabled'] || !usesCloud(c) || !(await pending.waiting([c.endpoint, c.username]))) return;
      const { plain } = await storeFor(conf);
      const refused = await pending.send([c.endpoint, c.username], plain);
      for (const { roadmap, node, message } of refused) console.log(`[roadmaps] the service refused the state mark of ${node} in ${roadmap}: ${message}. It stays in map/pending-marks.json`);
      note(refused.length > 0 ? 'the other state marks made offline were sent' : 'the state marks made offline were sent');
    } catch (e) {
      note(`state marks wait on this host: ${e?.message ?? e}`);
    } finally { sending = false; }
  }
  setInterval(() => void sendPending(), SEND_EVERY_MS).unref();

  const usesCloud = (c) => !!(c.enabled && c.endpoint && c.username && c.password && usableEndpoint(c.endpoint));

  // The store for these settings: the cloud when sync is on and usable and
  // the service has roadmap routes; the local folder otherwise.
  // `mayBeAway`: also give the cloud store when the service cannot be asked.
  async function storeFor(conf, mayBeAway = false) {
    const c = syncConfig(conf);
    if (!usesCloud(c)) return { store: withSkills(local()), host: HOST_RE.test(c.host) ? c.host : defaultHost() };
    const key = `${c.endpoint}|${c.username}`;
    const cloud = cloudFor(c);
    if (!probed.has(key)) {
      try {
        await cloud.call('GET', '/v1/roadmaps');
        probed.set(key, 'ok');
        note('roadmaps are read from and written to the sync service');
      } catch (e) {
        if (canWait(e) && mayBeAway) return { store: withSkills(withPending(cloud, [c.endpoint, c.username])), host: c.host };
        if (e?.code !== 404) throw e;
        await copy.leaveOthers([c.endpoint, c.username]); // the local folder must not show another account's copy
        probed.set(key, 'off');
        note('the sync service has no roadmap routes (older version); the local store serves roadmaps until restart');
      }
    }
    const plain = probed.get(key) === 'ok' ? cloud : local();
    return { store: withSkills(plain === cloud ? withPending(cloud, [c.endpoint, c.username]) : plain), plain, host: c.host };
  }

  // Opening the Map asks for every roadmap at once, and each answer needs all
  // exercises. Requests that wait together share one read. A request never joins
  // a read that is already running: that one may have missed a newer change.
  let running = null;
  let queued = null;
  function readItems() {
    if (queued) return queued;
    const read = (running ?? Promise.resolve()).then(() => {
      queued = null;
      const mine = snapshotItems();
      running = mine.then(() => {}, () => {});
      return mine;
    });
    queued = read;
    return read;
  }

  // This host's exercises as evidence: key, state, tries, last activity, the
  // cleaned lesson card (which keeps `nodes`), and the grader passes. With sync
  // on, the other hosts' exercises come before them.
  async function localEvidence(host, load = null) {
    const [items, fleet] = await Promise.all([
      ((load && deps.loadItems?.(load)) || readItems()).catch(() => []),
      deps.fleetEvidence?.().catch(() => null),
    ]);
    return withFleet(ownEvidence(items, host), fleet).exercises;
  }


  async function viewOf(store, host, roadmap, checkin, load = null) {
    const [progress, links, exercises] = await Promise.all([store.getProgress(roadmap.id), store.listLinks({ roadmap: roadmap.id }), localEvidence(host, load)]);
    return { progress, links, view: fillRoadmap({ roadmap, progress, exercises, links, checkin }) };
  }

  const need = (cond, msg) => { if (!cond) throw new HttpError(400, msg); };

  async function apiList({ store }) {
    const roadmaps = await store.listRoadmaps();
    const out = [];
    for (const r of roadmaps) {
      const p = await store.getProgress(r.id);
      // The cloud list carries nodeCount but no nodes: count every progress entry then.
      const ids = r.nodes ? new Set(r.nodes.map((n) => n.id)) : null;
      const counts = { done: 0, learning: 0, skip: 0 };
      for (const [id, e] of Object.entries(p)) if ((!ids || ids.has(id)) && e?.state in counts) counts[e.state]++;
      out.push({ id: r.id, title: r.title, source: r.source, version: r.version, updatedAt: r.updatedAt, nodes: ids ? ids.size : r.nodeCount ?? 0, progress: counts });
    }
    return { roadmaps: out };
  }

  async function getOr404(store, id) {
    need(ROADMAP_ID_RE.test(id), 'bad roadmap id');
    const r = await store.getRoadmap(id);
    if (!r) throw new HttpError(404, `no roadmap ${id}`);
    return r;
  }

  async function apiGet({ store, host }, id, load = null) {
    const roadmap = await getOr404(store, id);
    const { progress, links, view } = await viewOf(store, host, roadmap, null, load);
    const linkCount = new Map();
    for (const l of links) linkCount.set(l.node, (linkCount.get(l.node) ?? 0) + 1);
    return { roadmap, progress, nodes: view.nodes.map((n) => ({ id: n.id, state: n.state, readiness: n.readiness, review: n.review, links: linkCount.get(n.id) ?? 0 })), aim: view.aim, recentStruggles: view.recentStruggles };
  }

  async function apiPut({ store }, id, body) {
    need(ROADMAP_ID_RE.test(id), 'bad roadmap id');
    need(body && typeof body === 'object', 'body must be a roadmap');
    const expected = body.version ?? 0;
    need(Number.isInteger(expected) && expected >= 0, 'version must be the version you read (0 for a new roadmap)');
    const r = { id, title: body.title, summary: String(body.summary ?? ''), source: ['builtin', 'agent', 'owner'].includes(body.source) ? body.source : 'agent', nodes: body.nodes };
    if (id === SKILLS_ID) r.source = body.source === 'owner' ? 'owner' : 'agent';
    need(r.source !== 'builtin', 'builtin roadmaps are read-only');
    if (body.id !== undefined && body.id !== id) throw new HttpError(400, `body id ${body.id} is not ${id}`);
    const problems = [...(id === SKILLS_ID ? shapeSkillMap(r) : []), ...roadmapProblems(r)];
    if (problems.length) throw new HttpError(400, problems.slice(0, 20).join('; '));
    if (Buffer.byteLength(JSON.stringify(r)) > MAX_ROADMAP_BYTES) throw new HttpError(413, 'a roadmap is capped at 512 KB');
    return { roadmap: await store.putRoadmap(r, expected) };
  }

  // Apply an op list to a copy of the roadmap. → {nodes, changed, failed}.
  // Each op checks its own precondition: add needs the id absent; set,
  // tailor, move and remove need it present. List fields in set take `+`
  // and `-` suffixes (prereqs+, aliases-, tags+). An owner tailoring stays unless force.
  function applyOps(roadmap, ops, by, force) {
    const nodes = roadmap.nodes.map((n) => ({ ...n }));
    const changed = new Set();
    const failed = [];
    const find = (id) => nodes.findIndex((n) => n.id === id);
    const at = new Date().toISOString();
    ops.forEach((o, i) => {
      const fail = (reason) => failed.push({ op: i, reason });
      if (!o || typeof o !== 'object') return fail('not an object');
      const id = o.op === 'add' ? o.node?.id : o.id;
      if (typeof id !== 'string' || !ID_RE.test(id)) return fail('bad node id');
      const k = find(id);
      if (o.op === 'add') {
        if (k >= 0) return fail(`${id} already exists`);
        nodes.push({ ...o.node });
      } else if (k < 0) {
        return fail(`${id} is not in the roadmap`);
      } else if (o.op === 'set') {
        const n = nodes[k];
        for (const [key, v] of Object.entries(o)) {
          if (key === 'op' || key === 'id') continue;
          const base = key.replace(/[+-]$/, '');
          if (!['title', 'kind', 'blurb', 'about', 'tags', 'prereqs', 'aliases', 'order', 'parent'].includes(base)) return fail(`set cannot change ${key}`);
          if (key.endsWith('+')) n[base] = [...new Set([...(n[base] ?? []), ...(Array.isArray(v) ? v : [v])])];
          else if (key.endsWith('-')) n[base] = (n[base] ?? []).filter((x) => !(Array.isArray(v) ? v : [v]).includes(x));
          else n[base] = v;
        }
      } else if (o.op === 'tailor') {
        const n = nodes[k];
        if (n.tailoring?.by === 'owner' && by !== 'owner' && !force) return fail(`${id} has an owner tailoring (send force to replace it)`);
        if (o.priority === null) delete n.tailoring;
        else {
          if (!['core', 'optional', 'skip'].includes(o.priority)) return fail('priority must be core, optional or skip');
          n.tailoring = { priority: o.priority, by, at, ...(o.note ? { note: String(o.note).slice(0, 280) } : {}) };
        }
      } else if (o.op === 'move') {
        if (o.parent !== undefined) { if (o.parent === null) delete nodes[k].parent; else nodes[k].parent = o.parent; }
        if (o.order !== undefined) nodes[k].order = o.order;
      } else if (o.op === 'remove') {
        // Progress and links stay in their files; a re-add restores them.
        nodes.splice(k, 1);
      } else return fail('op must be add, set, tailor, move or remove');
      changed.add(id);
    });
    return { nodes, changed: [...changed], failed };
  }

  // Read, apply, put with the version read. On a stale version the ops are
  // replayed once on a fresh read if every precondition still holds.
  async function apiPatch({ store }, id, body) {
    need(Array.isArray(body?.ops) && body.ops.length >= 1 && body.ops.length <= 100, 'ops must be 1 to 100 operations');
    const by = body.by === 'owner' ? 'owner' : 'agent';
    const sent = body.version;
    // Only the starter skill map is read at version 0.
    need(Number.isInteger(sent) && sent >= (id === SKILLS_ID ? 0 : 1), 'version must be the version you read');
    // A stale version replays the ops on the fresh read; so does losing a
    // race to another writer between the read and the put, once.
    for (let round = 0; ; round++) {
      const roadmap = await getOr404(store, id);
      need(roadmap.source !== 'builtin' || id === SKILLS_ID, 'builtin roadmaps are read-only');
      const stale = roadmap.version !== sent;
      const { nodes, changed, failed } = applyOps(roadmap, body.ops, by, body.force === true);
      if (failed.length) {
        const lines = failed.slice(0, 5).map((f) => `op ${f.op}: ${f.reason}`).join('; ');
        throw new HttpError(stale ? 409 : 400, stale ? `stale version: sent ${sent}, stored ${roadmap.version}; ${lines}` : lines);
      }
      const r = { id, title: roadmap.title, summary: roadmap.summary ?? '', source: roadmap.source === 'builtin' ? by : roadmap.source, nodes };
      const problems = [...(id === SKILLS_ID ? shapeSkillMap(r) : []), ...roadmapProblems(r)];
      if (problems.length) throw new HttpError(400, problems.slice(0, 5).join('; '));
      if (Buffer.byteLength(JSON.stringify(r)) > MAX_ROADMAP_BYTES) throw new HttpError(413, 'a roadmap is capped at 512 KB');
      try {
        const saved = await store.putRoadmap(r, roadmap.version);
        return { ok: true, version: saved.version, changed, ...(stale ? { replayed: true } : {}) };
      } catch (e) {
        if (e?.code !== 409 || round > 0) throw e;
      }
    }
  }

  async function apiProgress({ store }, id, body) {
    // `skills` comes from withSkills(), so its nodes are checked like any other.
    need(ROADMAP_ID_RE.test(id), 'bad roadmap id');
    // Without the service the roadmap cannot be read; the page took the node from it.
    const roadmap = await getOr404(store, id).catch((e) => { if (canWait(e)) return null; throw e; });
    need(typeof body?.node === 'string' && ID_RE.test(body.node) && (!roadmap || roadmap.nodes.some((n) => n.id === body.node)), `node must be a node of ${id}`);
    // state null clears the node, as the sync service does.
    if (body.state === null) { await store.setProgress(id, body.node, null); return { node: body.node, entry: null }; }
    need(STATES.includes(body.state), 'state must be done, learning, skip or null (clear)');
    const source = body.source ?? 'manual';
    need(SOURCES.includes(source), 'source must be exercise, manual or agent');
    const entry = { state: body.state, at: new Date().toISOString(), source };
    await store.setProgress(id, body.node, entry);
    return { node: body.node, entry };
  }

  async function apiNodeExercises({ store }, nodeId) {
    need(ID_RE.test(nodeId), 'bad node id');
    const links = await store.listLinks({ node: nodeId });
    links.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    return { node: nodeId, exercises: links };
  }

  // Link one exercise to nodes. A link only associates; it never changes
  // progress (passes count through the learner view's evidence rules).
  async function apiLink({ store, host: ownHost }, body) {
    const nodes = Array.isArray(body?.nodes) ? body.nodes : typeof body?.node === 'string' ? [body.node] : [];
    need(nodes.length > 0 && nodes.length <= 20 && nodes.every((n) => typeof n === 'string' && ID_RE.test(n)), 'nodes must be 1 to 20 node ids');
    const own = (body.host ?? ownHost) === ownHost;
    const origin = own && typeof body.exId === 'string' ? await deps.originOf?.(body.exId) : null; // work done for another host
    const host = origin?.host ?? body.host ?? ownHost;
    need(HOST_RE.test(host), 'host must be lowercase letters, digits and dashes, at most 40');
    need(typeof body.exId === 'string' && EX_ID_RE.test(body.exId), 'exId must be 16 lowercase hex characters');
    const exId = origin?.id ?? body.exId;
    const result = body.result ?? 'open';
    need(RESULTS.includes(result), 'result must be pass, fail or open');
    const tries = body.tries ?? 0;
    need(Number.isInteger(tries) && tries >= 0, 'tries must be a whole number');
    const at = new Date().toISOString();
    // Tries never go down; one value for every node so the cloud takes it in one call.
    const prev = await store.listLinks({ exercise: `${host}~${exId}` });
    const most = Math.max(tries, ...prev.map((l) => l.tries ?? 0));
    const links = [...new Set(nodes)].map((node) => ({ node, host, exId, blueprint: `${host}~${exId}`, result, tries: most, at }));
    await store.upsertLinks(links);
    // A link only associates an exercise with nodes; it never marks a node done.
    // Mastery comes from grader passes in the learner view.
    return { links };
  }

  function cleanCheckin(body) {
    need(body && typeof body === 'object', 'body must be a check-in');
    need(Number.isInteger(body.energy) && body.energy >= 1 && body.energy <= 5, 'energy must be 1 to 5');
    const minutes = (v, name) => { const n = v ?? 0; need(Number.isInteger(n) && n >= 0 && n <= 1440, `${name} must be 0 to 1440`); return n; };
    const plan = body.plan ?? [];
    need(Array.isArray(plan) && plan.length <= 10 && plan.every((n) => typeof n === 'string' && ID_RE.test(n)), 'plan must be up to 10 node ids');
    const out = { energy: body.energy, minutesPlanned: minutes(body.minutesPlanned, 'minutesPlanned'), minutesDone: minutes(body.minutesDone, 'minutesDone'), note: String(body.note ?? '').slice(0, 2000), plan };
    if (typeof body.summary === 'string' && body.summary) out.summary = body.summary.slice(0, 2000);
    return out;
  }

  async function apiCheckinGet({ store }, date) {
    need(DATE_RE.test(date), 'date must be YYYY-MM-DD');
    return { date, checkin: await store.getCheckin(date) };
  }

  async function apiCheckinPut({ store }, date, body) {
    need(DATE_RE.test(date), 'date must be YYYY-MM-DD');
    return { date, checkin: await store.putCheckin(date, cleanCheckin(body)) };
  }

  // The active focus session; null when there is none or it cannot be read.
  async function activeSession() {
    if (!openFocus) return null;
    return (await import('./focus-cli.mjs')).loadSession(openFocus).catch(() => null);
  }

  // `all=1` lists every topic in order, which is how `brief` gets the page's order.
  async function apiToday({ store, host }, q) {
    const date = localDay();
    const only = q.get('roadmap');
    const [checkins, exercises, listed] = await Promise.all([store.listCheckins(), localEvidence(host), store.listRoadmaps()]);
    // The cloud list has no nodes and links are read per roadmap.
    const roadmaps = [];
    const links = [];
    for (const r of listed) {
      if (only && r.id !== only) continue;
      const full = r.nodes ? r : await store.getRoadmap(r.id);
      if (!full) continue;
      roadmaps.push(full);
      links.push(...(await store.listLinks({ roadmap: r.id })));
    }
    const checkin = checkins[date] ?? null;
    const days = new Set(Object.keys(checkins));
    for (const l of links) if (l.result === 'pass') { const d = dayOf(l.at); if (d) days.add(d); }
    for (const ex of exercises) for (const d of ex.finishedDates) days.add(d);
    const lists = [];
    for (const roadmap of roadmaps) {
      const progress = await store.getProgress(roadmap.id);
      lists.push({ roadmap, view: fillRoadmap({ roadmap, progress, exercises, links, checkin }), links });
    }
    const [{ focusOf, rankSuggestions }, loaded] = await Promise.all([import('./today-ranking.mjs'), activeSession()]);
    const ranked = rankSuggestions(lists, exercises, loaded, checkin?.plan);
    const suggested = (q.get('all') === '1' ? ranked : ranked.slice(0, 3)).map((s) => ({ ...s, open: links.filter((l) => l.node === s.id && l.result === 'open') }));
    return { date, checkin, streak: streak(days, date), focus: focusOf(loaded), suggested };
  }

  async function apiLearner({ store, host }, q) {
    const rid = q.get('roadmap') ?? '';
    const roadmap = await getOr404(store, rid);
    const checkin = await store.getCheckin(localDay());
    const { view } = await viewOf(store, host, roadmap, checkin);
    return { ...nearNodes(view, q.get('near')), everyHost: true }; // an older server lacks the mark: it counts its own passes only
  }

  // The `brief` command's output from this server's own data: plain text by
  // default, the JSON form with format=json, the exercise-build prompt for one
  // node with node=<id>&prompt=1. null when node= names no node. workspace= is
  // the open folder, which a new exercise is for; without it, no project. The modules
  // are loaded here, not at the top: learner-cli.mjs imports this one.
  // `away`: why the sync service did not answer, when `store` is the local one for that reason.
  async function apiBrief({ store, host, away = null }, q) {
    const [{ cleanArgs, briefOutput, nameCards, newExercisePlace }, { buildActivity, readmeOf }] = await Promise.all([import('./learner-cli.mjs'), import('./activity.mjs')]);
    const raw = {};
    for (const k of ['topic', 'near', 'roadmap', 'tag', 'node', 'host', 'days', 'budget']) if (q.get(k)) raw[k] = q.get(k);
    const args = cleanArgs({ ...raw, json: q.get('format') === 'json', prompt: q.get('prompt') === '1' });
    let workspace = null;
    if (q.get('workspace')) {
      workspace = deps.resolveSafe(q.get('workspace'));
      need(workspace, 'path escapes root');
      need(await fs.stat(workspace).then((s) => s.isDirectory(), () => false), 'workspace is not a folder');
    }
    const checkin = await store.getCheckin(localDay());
    const items = [];
    for (const r of await store.listRoadmaps()) {
      const roadmap = r.nodes ? r : await store.getRoadmap(r.id);
      if (!roadmap) continue;
      const { view, links } = await viewOf(store, host, roadmap, checkin);
      items.push({ roadmap, view, links });
    }
    const [snap, loaded] = await Promise.all([snapshotItems().catch(() => []), deps.fleetEvidence?.().catch(() => null)]);
    // The other hosts' rows may have been read just before the service went away.
    const fleet = away && loaded && !loaded.error ? { ...loaded, error: away, savedAt: loaded.readAt } : loaded;
    const wrong = unknownHost(args.host, fleet && hostFacts({ ...fleet, readAt: null }), host);
    need(!wrong, wrong);
    const own = ownEvidence(snap, host);
    const { exercises, joined } = withFleet(own, fleet);
    const cards = await Promise.all(snap.map(async (i) => ({
      id: i.id, owner: i.host ?? host, ref: `${i.topic}/${i.name ?? path.basename(i.path)}`, topic: i.topic, lesson: i.lesson ?? null,
      dir: i.path, host, readme: await readmeOf(i.path, i.entry), archived: false,
    })));
    const checkins = await store.listCheckins().catch(() => ({}));
    const activity = await buildActivity({
      exercises: cards.map((k) => ({ key: `${k.owner}~${k.id}`, topic: k.topic, lesson: k.lesson, dir: k.dir, host, readme: k.readme })),
      checkins, days: args.days,
    });
    const data = { src: away ? 'local' : 'server', root: null, items, ...(args.node ? await newExercisePlace(workspace, await settings()) : {}) };
    if (openFocus && !args.prompt) await (await import('./focus-cli.mjs')).addSession(data, openFocus);
    data.ranked = (await import('./today-ranking.mjs')).rankSuggestions(items, exercises, data.session, checkin?.plan);
    if (openFocus) await nameCards(cards, await openFocus());
    addFleet({ data, cards, activity }, own, fleet, joined, dayOfPass, args.host);
    return briefOutput(data, cards, activity, args);
  }

  // Marks a handler result to be sent as plain text.
  const PLAIN = Symbol('plain text');

  const json = async (req) => {
    const raw = (await readBody(req)).toString('utf8');
    if (!raw.trim()) return {};
    try { return JSON.parse(raw); } catch { throw new HttpError(400, 'the body is not JSON'); }
  };

  // → true when the request was one of the routes above. Like sync, every
  // route needs exercises.enabled: roadmaps live on the exercises home tab.
  // `wait` (ms) is the longest a read may wait for the sync service; `brief` sends it.
  async function route(req, res, url) {
    const ms = url.pathname === '/api/learner/brief' ? BRIEF_WAIT : Number(url.searchParams.get('wait'));
    if (req.method !== 'GET' || !(ms > 0)) return answer(req, res, url);
    // The other hosts' rows have their own limit: ask now, so the two waits overlap.
    void settings().then((conf) => conf['exercises.enabled'] && deps.fleetEvidence?.()).catch(() => {});
    return withWait(ms, () => answer(req, res, url));
  }

  async function answer(req, res, url) {
    const p = url.pathname;
    const m = req.method;
    let handler = null;
    let seg;
    if (p === '/api/roadmaps' && m === 'GET') handler = (ctx) => apiList(ctx);
    else if ((seg = /^\/api\/roadmaps\/([^/]+)$/.exec(p)) && m === 'GET') handler = (ctx) => apiGet(ctx, decodeURIComponent(seg[1]), url.searchParams.get('load'));
    else if (seg && m === 'PUT') handler = async (ctx) => apiPut(ctx, decodeURIComponent(seg[1]), await json(req));
    else if (seg && m === 'PATCH') handler = async (ctx) => apiPatch(ctx, decodeURIComponent(seg[1]), await json(req));
    else if ((seg = /^\/api\/roadmaps\/([^/]+)\/progress$/.exec(p)) && m === 'POST') handler = async (ctx) => apiProgress(ctx, decodeURIComponent(seg[1]), await json(req));
    else if (seg && m === 'GET') handler = async ({ store }) => { const id = decodeURIComponent(seg[1]); need(ROADMAP_ID_RE.test(id), 'bad roadmap id'); return { roadmap: id, progress: await store.getProgress(id) }; };
    else if ((seg = /^\/api\/nodes\/([^/]+)\/exercises$/.exec(p)) && m === 'GET') handler = (ctx) => apiNodeExercises(ctx, decodeURIComponent(seg[1]));
    else if (p === '/api/links' && m === 'POST') handler = async (ctx) => apiLink(ctx, await json(req));
    else if ((seg = /^\/api\/checkins\/([^/]+)$/.exec(p)) && m === 'GET') handler = (ctx) => apiCheckinGet(ctx, decodeURIComponent(seg[1]));
    else if (seg && m === 'PUT') handler = async (ctx) => apiCheckinPut(ctx, decodeURIComponent(seg[1]), await json(req));
    else if (p === '/api/today' && m === 'GET') handler = (ctx) => apiToday(ctx, url.searchParams);
    else if (p === '/api/learner/brief' && m === 'GET') handler = async (ctx) => {
      const out = await apiBrief(ctx, url.searchParams);
      if (!out) throw new HttpError(404, `no node ${url.searchParams.get('node')}`);
      return out.type === 'json' ? out.body : { [PLAIN]: out.body };
    };
    else if (p === '/api/learner' && m === 'GET') handler = (ctx) => apiLearner(ctx, url.searchParams);
    if (!handler) return false;
    try {
      const conf = await settings();
      if (!conf['exercises.enabled']) throw new HttpError(403, offReason(conf, 'exercises.enabled'));
      const ask = async () => handler(await storeFor(conf, m === 'POST' && p.endsWith('/progress')));
      // Without the service, the brief answers from this host's own data, as the command does.
      const body = await ask().catch((e) => {
        if (p !== '/api/learner/brief' || !canWait(e)) throw e;
        return handler({ store: withSkills(local()), host: syncConfig(conf).host, away: e.message });
      });
      // Open pages show check-ins and marks made elsewhere without a reload.
      if (m !== 'GET') deps.changed?.();
      // The brief's text forms go out as plain text, everything else as JSON.
      if (body && typeof body[PLAIN] === 'string') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(body[PLAIN]);
        return true;
      }
      sendJson(res, 200, body);
    } catch (e) {
      sendJson(res, e instanceof HttpError ? e.code : 500, { error: String(e?.message ?? e) });
    }
    return true;
  }

  // For learner search. `remote` says that load() asks the sync service, so the
  // caller must not make anyone wait for it.
  async function roadmapSource() {
    const conf = await settings();
    const c = syncConfig(conf);
    const load = async () => {
      const { store, host } = await storeFor(conf);
      const [listed, exercises] = await Promise.all([store.listRoadmaps(), localEvidence(host)]);
      const views = await Promise.all(listed.map(async ({ id }) => {
        const [roadmap, progress, links] = await Promise.all([store.getRoadmap(id), store.getProgress(id), store.listLinks({ roadmap: id })]);
        if (!roadmap) return null;
        const { nodes } = fillRoadmap({ roadmap, progress, exercises, links, checkin: null });
        return { roadmap, states: Object.fromEntries(nodes.map((n) => [n.id, n.state])) };
      }));
      return views.filter(Boolean);
    };
    return { remote: usesCloud(c), key: `${c.endpoint}|${c.username}`, load };
  }

  return { route, roadmapSource, learnerStore: async () => storeFor(await settings()) };
}

// For the `gh-md-editor brief` command (learner-cli.mjs), which reads the same
// stores without a running server.
export { localDay, localStore, cloudStore, withSkills, skillsRoadmap, syncConfig, usableEndpoint, defaultHost };
