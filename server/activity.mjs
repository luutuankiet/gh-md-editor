// Practice activity by day, for the focus heatmap and the brief's FOCUS section.
//
//   GET /api/activity?days=84[&roadmap=id] → {from, to, days: [{d, tries, passes, minutes}],
//       exercises: [{key, topic, tags, nodes, skills, host, path, readme, archived,
//                    byDay: {date: [tries, passes]}}]}
// `path` is the absolute exercise folder on `host`, `readme` its README.md or entry file
// (null when none); this host's exercises are never archived (archived ones
// live only in the sync service).
//
// A try is a `graded` row in <exercise>/.grade/attempts.jsonl; a pass is a
// graded row whose verdict is pass (the same rule as the learner view's
// grader passes). Minutes are the check-ins' minutesDone. Days and exercises
// with nothing in the window are left out, so the answer stays small; the
// page fills the empty days itself. `roadmap` keeps only exercises that count
// toward one of its nodes (lesson nodes, or skills matched to node aliases)
// and their tries; minutes are not per roadmap and stay whole.
//
// The page joins exercises to nodes itself (roadmap-fill.ts), so `nodes` here
// is the lesson card's own list, not the join.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { entryFile, topComment } from './exercise-entry.mjs';
import { nodesOfLesson } from './roadmaps.mjs';

export const MAX_DAYS = 366;
const DAY_MS = 864e5;
const ROADMAP_ID_RE = /^[a-z0-9-]{1,40}$/;

const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayOf = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : localDay(d); };

// The first day of a window of `days` days ending today (today counts as one).
export function windowStart(days, now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1), 12);
  return localDay(d);
}

// → [{ts, pass}] for every graded row of one exercise; a torn line is skipped.
export async function gradedRows(exAbs) {
  const text = await fs.readFile(path.join(exAbs, '.grade', 'attempts.jsonl'), 'utf8').catch(() => '');
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row?.event === 'graded' && typeof row.ts === 'string') out.push({ ts: row.ts, pass: row.verdict === 'pass' });
    } catch { /* skipped */ }
  }
  return out;
}

// exercises: [{key, topic, lesson, dir}]; checkins: {date: {minutesDone}};
// roadmap: a full roadmap to scope to, or null. → the answer above.
export async function buildActivity({ exercises, checkins, days, roadmap = null, now = new Date() }) {
  const from = windowStart(days, now);
  const to = localDay(now);
  const inWindow = (d) => d >= from && d <= to;
  const totals = new Map();
  const total = (d) => {
    if (!totals.has(d)) totals.set(d, { d, tries: 0, passes: 0, minutes: 0 });
    return totals.get(d);
  };

  // Per exercise: tries and passes per day.
  const out = [];
  for (const ex of exercises) {
    if (roadmap && nodesOfLesson(ex.lesson, roadmap).length === 0) continue;
    const byDay = {};
    for (const row of await gradedRows(ex.dir)) {
      const d = dayOf(row.ts);
      if (!d || !inWindow(d)) continue;
      const cell = (byDay[d] ??= [0, 0]);
      cell[0]++;
      if (row.pass) cell[1]++;
    }
    const dates = Object.keys(byDay).sort();
    if (!dates.length) continue;
    for (const d of dates) {
      total(d).tries += byDay[d][0];
      total(d).passes += byDay[d][1];
    }
    out.push({
      key: ex.key,
      topic: ex.topic,
      tags: ex.lesson?.tags ?? [],
      nodes: ex.lesson?.nodes ?? [],
      skills: ex.lesson?.skills ?? [],
      host: ex.host ?? null,
      path: ex.dir,
      readme: ex.readme ?? null,
      archived: ex.archived === true,
      byDay: Object.fromEntries(dates.map((d) => [d, byDay[d]])),
    });
  }

  // Minutes from the check-ins of the window.
  for (const [date, c] of Object.entries(checkins ?? {})) {
    const m = Number(c?.minutesDone) || 0;
    if (m > 0 && inWindow(date)) total(date).minutes += m;
  }

  const daysOut = [...totals.values()].sort((a, b) => a.d.localeCompare(b.d));
  return { from, to, days: daysOut, exercises: out };
}

// The file to open for an exercise: its README.md, else the `entry` given, else
// its entry file when that holds the instructions, else null.
export async function readmeOf(dir, entry) {
  const readme = path.join(dir, 'README.md');
  if (await fs.stat(readme).then((s) => s.isFile(), () => false)) return readme;
  if (entry) return path.join(dir, entry);
  const file = await entryFile(dir);
  const source = file ? await fs.readFile(path.join(dir, file), 'utf8').catch(() => '') : '';
  return topComment(source, file ?? '') ? path.join(dir, file) : null;
}

// `days` from a query string: 1 to 366, default 84.
export function daysParam(raw, fallback = 84) {
  const n = Number(raw ?? fallback);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_DAYS) : null;
}

// deps: settings, offReason, sendJson, snapshotItems (progress-sync), and
// learnerStore() from roadmaps.mjs → {store, host}.
export function createActivity({ settings, offReason, sendJson, snapshotItems, learnerStore }) {
  async function route(req, res, url) {
    if (url.pathname !== '/api/activity' || req.method !== 'GET') return false;
    try {
      const conf = await settings();
      if (!conf['exercises.enabled']) return sendJson(res, 403, { error: offReason(conf, 'exercises.enabled') }), true;
      const days = daysParam(url.searchParams.get('days'));
      if (!days) return sendJson(res, 400, { error: 'days must be a whole number from 1 to 366' }), true;
      const rid = url.searchParams.get('roadmap');
      if (rid !== null && !ROADMAP_ID_RE.test(rid)) return sendJson(res, 400, { error: 'bad roadmap id' }), true;
      const { store, host } = await learnerStore();
      let roadmap = null;
      if (rid) {
        roadmap = await store.getRoadmap(rid);
        if (!roadmap) return sendJson(res, 404, { error: `no roadmap ${rid}` }), true;
      }
      const [items, checkins] = await Promise.all([snapshotItems().catch(() => []), store.listCheckins().catch(() => ({}))]);
      const exercises = await Promise.all(items.map(async (i) => ({ key: `${i.host ?? host}~${i.id}`, topic: i.topic, lesson: i.lesson ?? null, dir: i.path, host, readme: await readmeOf(i.path, i.entry) })));
      sendJson(res, 200, await buildActivity({ exercises, checkins, days, roadmap }));
    } catch (e) {
      sendJson(res, 500, { error: String(e?.message ?? e) });
    }
    return true;
  }
  return { route };
}

export { DAY_MS };
