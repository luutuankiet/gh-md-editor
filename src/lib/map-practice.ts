// Practice colours on the Map: how much each domain, area, skill, topic and
// roadmap was practised in the last 12 weeks, as one of four strengths of a single hue.
import { focusOf, type ActivityAnswer } from './activity.svelte';
import type { LearningGraph } from './learning-graph';

// step: 1 (least) to 4 (most), 0 for an item that has numbers but no colour. last: its latest day with a try.
export type Practice = { tries: number; passes: number; last: string; step: number };
export const PRACTICE_DAYS = 84;

// Magenta: away from the orange of the reader's place and the blue of a route.
export const PRACTICE_INK = {
  dark: ['#6a3f74', '#96509f', '#c766d0', '#f79bff'],
  light: ['#e6bfec', '#cb82d6', '#a441b4', '#6a0f7c'],
};

// Each kind is measured against its own most practised item. Exercises and the
// group for unplaced items get numbers only: an exercise shows its state, and
// that group is a waiting room, so its heat would say nothing about a subject.
const COLOURED = ['domain', 'area', 'skill', 'topic', 'roadmap'];

/** Every item with practice, by id: its own exercises plus everything inside it, each exercise once. */
export function practiceOf(graph: LearningGraph, a: ActivityAnswer, guesses: boolean): Map<string, Practice> {
  const out = new Map<string, Practice>();
  // A roadmap is a route, not a place above its steps, so the walk below never reaches it.
  const roadmapsAt = new Map<string, string[]>();
  for (const r of graph.nodes.filter((n) => n.kind === 'roadmap')) {
    const stops = new Set((graph.route(r.id)?.steps ?? []).flatMap((s) => (s.milestone ? [s.id, s.milestone] : [s.id])));
    for (const id of stops) roadmapsAt.set(id, [...(roadmapsAt.get(id) ?? []), r.id]);
  }
  for (const e of a.exercises) {
    const start = graph.resolve(e.path) ?? graph.resolve(e.key);
    if (!start) continue;
    let tries = 0, passes = 0, last = '';
    for (const [day, [t, p]] of Object.entries(e.byDay)) { tries += t; passes += p; if (day > last) last = day; }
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
      const sum = out.get(id) ?? { tries: 0, passes: 0, last: '', step: 0 };
      out.set(id, { tries: sum.tries + tries, passes: sum.passes + passes, last: last > sum.last ? last : sum.last, step: 0 });
    }
  }
  for (const kind of COLOURED) {
    const rows = [...out].filter(([id]) => graph.node(id)?.kind === kind).map(([, p]) => p);
    const most = Math.max(1, ...rows.map((p) => focusOf(p.tries, p.passes)));
    for (const p of rows) p.step = Math.max(1, Math.ceil((4 * focusOf(p.tries, p.passes)) / most));
  }
  return out;
}

/** "3 tries, 1 passed, last on 20 Dec 2026" */
export function practiceLine(p: Practice): string {
  const day = new Date(`${p.last}T12:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  return `${p.tries} ${p.tries === 1 ? 'try' : 'tries'}, ${p.passes} passed, last on ${day}`;
}
