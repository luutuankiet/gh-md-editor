// Practice activity per day, from `GET /api/activity?days=N` (server/activity.mjs).
// One store for every view, so the heatmap on one tab and the focus report on
// another share a single request. An older server without the route leaves
// `data` null and every surface that reads it stays hidden.
//
// Focus of a topic, tag or roadmap node = graded tries + 2 x passes of the
// exercises joined to it (passes count double). Nodes are joined with the same
// `nodesOfLesson` the roadmap fill uses, so there is no second join to drift.

import type { Roadmap } from './roadmap';
import type { Today } from './roadmaps.svelte';
import { aliasIndex, nodesOfLesson } from './roadmap-fill';

export type ActivityDay = { d: string; tries: number; passes: number; minutes: number };
export type ActivityExercise = {
  // `path` is the absolute exercise folder; '' from an older server.
  key: string; path: string; topic: string; tags: string[]; nodes: string[]; skills: string[];
  // date -> [tries, passes]
  byDay: Record<string, [number, number]>;
};
export type ActivityAnswer = { from: string; to: string; days: ActivityDay[]; exercises: ActivityExercise[] };

export const PASS_WEIGHT = 2;
export const focusOf = (tries: number, passes: number): number => tries + PASS_WEIGHT * passes;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// The answer is checked field by field: a bad row is dropped, never thrown on.
export function asActivity(v: unknown): ActivityAnswer | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.from !== 'string' || typeof o.to !== 'string') return null;
  const days = (Array.isArray(o.days) ? o.days : []).flatMap((r): ActivityDay[] => {
    const d = (r ?? {}) as Record<string, unknown>;
    return typeof d.d === 'string' && DAY_RE.test(d.d) ? [{ d: d.d, tries: num(d.tries), passes: num(d.passes), minutes: num(d.minutes) }] : [];
  });
  const exercises = (Array.isArray(o.exercises) ? o.exercises : []).flatMap((r): ActivityExercise[] => {
    const e = (r ?? {}) as Record<string, unknown>;
    if (typeof e.key !== 'string') return [];
    const byDay: Record<string, [number, number]> = {};
    for (const [d, pair] of Object.entries((e.byDay ?? {}) as Record<string, unknown>)) {
      if (DAY_RE.test(d) && Array.isArray(pair)) byDay[d] = [num(pair[0]), num(pair[1])];
    }
    return [{ key: e.key, path: typeof e.path === 'string' ? e.path : '', topic: typeof e.topic === 'string' ? e.topic : '', tags: strs(e.tags), nodes: strs(e.nodes), skills: strs(e.skills), byDay }];
  });
  return { from: o.from, to: o.to, days, exercises };
}

export const activity = $state<{
  data: ActivityAnswer | null; loading: boolean; error: string | null; days: number;
  load(days: number): Promise<void>;
}>({
  data: null, loading: false, error: null, days: 0,
  async load(days: number) {
    const mine = ++seq;
    activity.loading = true;
    try {
      const res = await fetch(`/api/activity?days=${Math.max(1, Math.min(366, Math.round(days)))}`);
      // 404: a server from before the route. Not an error worth showing.
      const body = res.ok ? await res.json() : null;
      if (mine !== seq) return;
      activity.data = asActivity(body);
      activity.days = days;
      activity.error = res.ok || res.status === 404 ? null : `HTTP ${res.status}`;
    } catch (e) {
      if (mine === seq) activity.error = String((e as Error)?.message ?? e);
    } finally {
      if (mine === seq) activity.loading = false;
    }
  },
});
let seq = 0;

// `YYYY-MM-DD` of the day `n` days before `day` (UTC calendar arithmetic, so
// no time zone can shift a date).
export function dayMinus(day: string, n: number): string {
  const t = Date.parse(`${day}T00:00:00Z`) - n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

// Focus per topic, tag or node over the last `sinceDays` days up to `a.to`
// (all days of the answer when omitted). `node` needs the roadmap whose nodes
// to count toward; without one it returns an empty map. Zero rows are left out.
export function focusBy(kind: 'node' | 'topic' | 'tag', a: ActivityAnswer, roadmap?: Roadmap, sinceDays?: number): Map<string, number> {
  const out = new Map<string, number>();
  if (kind === 'node' && !roadmap) return out;
  const from = sinceDays ? dayMinus(a.to, sinceDays - 1) : '';
  const aliases = roadmap ? aliasIndex(roadmap) : null;
  for (const e of a.exercises) {
    let score = 0;
    for (const [d, [tries, passes]] of Object.entries(e.byDay)) if (d >= from && d <= a.to) score += focusOf(tries, passes);
    if (!score) continue;
    const keys = kind === 'topic' ? (e.topic ? [e.topic] : [])
      : kind === 'tag' ? e.tags
      : nodesOfLesson({ nodes: e.nodes, skills: e.skills }, roadmap!, aliases!);
    for (const k of new Set(keys)) out.set(k, (out.get(k) ?? 0) + score);
  }
  return out;
}

// The one streak every surface shows: the server's `/api/today` count (days in
// a row with a check-in saved or an exercise passed). Kept today = today's
// check-in exists or today has a passed check in the activity answer.
export function learnStreak(t: Today | null, a: ActivityAnswer | null): { streak: number; keptToday: boolean } {
  const passedToday = !!t && !!a?.days.some((d) => d.d === t.date && d.passes > 0);
  return { streak: t?.streak ?? 0, keptToday: !!t?.checkin || passedToday };
}

// The `n` biggest entries of a focus map, biggest first.
export const topOf = (m: Map<string, number>, n = 5): [string, number][] =>
  [...m].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, n);
