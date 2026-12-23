// Practice colours on the Map: how much each domain, area, skill, topic and
// roadmap was practised in the last 12 weeks, as one of four strengths of a single hue.
import { focusOf, type ActivityAnswer } from './activity.svelte';
import type { LearningGraph } from './learning-graph';

// step: 1 (least) to 4 (most), 0 for an item that has numbers but no colour. last: its latest day with a try.
export type Practice = { value: number; tries: number; passes: number; last: string; step: number };
export const PRACTICE_DAYS = 84;

// Each kind is measured against its own busiest item. The group for unplaced items gets numbers only:
// it is a waiting room, so its heat would say nothing about a subject.
const COLOURED = ['domain', 'area', 'skill', 'topic', 'exercise', 'roadmap'];

// Newer work counts more: in full for 14 days, half up to 42, a quarter up to 84.
function weightOf(day: string, today: string): number {
  const age = Math.round((Date.parse(today) - Date.parse(day)) / 86_400_000);
  return age < 14 ? 1 : age < 42 ? 0.5 : age < PRACTICE_DAYS ? 0.25 : 0;
}

/** Every item with practice, by id: its own exercises plus everything inside it, each exercise once. */
export function practiceOf(graph: LearningGraph, a: ActivityAnswer, guesses: boolean): Map<string, Practice> {
  const out = new Map<string, Practice>(), today = new Date().toLocaleDateString('sv');
  // A roadmap is a route, not a place above its steps, so the walk below never reaches it.
  const roadmapsAt = new Map<string, string[]>();
  for (const r of graph.nodes.filter((n) => n.kind === 'roadmap')) {
    const stops = new Set((graph.route(r.id)?.steps ?? []).flatMap((s) => (s.milestone ? [s.id, s.milestone] : [s.id])));
    for (const id of stops) roadmapsAt.set(id, [...(roadmapsAt.get(id) ?? []), r.id]);
  }
  for (const e of a.exercises) {
    const start = graph.resolve(e.path) ?? graph.resolve(e.key);
    if (!start) continue;
    let value = 0, tries = 0, passes = 0, last = '';
    for (const [day, [t, p]] of Object.entries(e.byDay)) { value += focusOf(t, p) * weightOf(day, today); tries += t; passes += p; if (day > last) last = day; }
    if (!tries) continue;
    // Everything above it, each item once. A topic's counted links to further
    // skills are skipped: they come from its other exercises, not from this one.
    const seen = new Set([start]);
    for (const id of seen) {
      for (const l of graph.links(id)) {
        if (l.from !== id || (l.kind !== 'in' && l.kind !== 'trains')) continue;
        if (l.by === 'suggested' && !guesses) continue;
        if (l.main || l.by !== 'derived' || l.kind === 'in') seen.add(l.to);
      }
    }
    for (const l of graph.links(start)) {
      if (l.from === start && l.kind === 'route' && (l.by !== 'suggested' || guesses)) seen.add(l.to);
    }
    for (const id of [...seen]) for (const r of roadmapsAt.get(id) ?? []) seen.add(r);
    for (const id of seen) {
      const sum = out.get(id) ?? { value: 0, tries: 0, passes: 0, last: '', step: 0 };
      out.set(id, { value: sum.value + value, tries: sum.tries + tries, passes: sum.passes + passes, last: last > sum.last ? last : sum.last, step: 0 });
    }
  }
  for (const kind of COLOURED) {
    const rows = [...out].filter(([id]) => graph.node(id)?.kind === kind).map(([, p]) => p);
    // At least 8, so one try after a quiet time does not get the strongest band. The root keeps one busy item from flattening the rest.
    const most = Math.max(8, ...rows.map((p) => p.value));
    for (const p of rows) p.step = p.value > 0 ? Math.max(1, Math.min(4, Math.ceil(4 * Math.sqrt(p.value / most)))) : 0;
  }
  return out;
}

/** "3 tries, 1 passed, last on 20 Dec 2026" */
export function practiceLine(p: Practice): string {
  const day = new Date(`${p.last}T12:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  return `${p.tries} ${p.tries === 1 ? 'try' : 'tries'}, ${p.passes} passed, last on ${day}`;
}
