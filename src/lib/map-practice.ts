// Practice colours on the Map: how much each skill and topic was practised in
// the last 12 weeks, as one of four strengths of a single hue.
import { focusOf, type ActivityAnswer } from './activity.svelte';
import type { LearningGraph } from './learning-graph';

export type Practice = { tries: number; passes: number; step: number };  // step: 1 (least) to 4 (most)
export const PRACTICE_DAYS = 84;

// Magenta: away from the orange of the reader's place and the blue of a route.
export const PRACTICE_INK = {
  dark: ['#6a3f74', '#96509f', '#c766d0', '#f79bff'],
  light: ['#e6bfec', '#cb82d6', '#a441b4', '#6a0f7c'],
};

/** Skills and topics with practice, by item id. Each kind is measured against its own most practised item. */
export function practiceOf(graph: LearningGraph, a: ActivityAnswer, guesses: boolean): Map<string, Practice> {
  const out = new Map<string, Practice>();
  for (const e of a.exercises) {
    const start = graph.resolve(e.path) ?? graph.resolve(e.key);
    if (!start) continue;
    let tries = 0, passes = 0;
    for (const [t, p] of Object.values(e.byDay)) { tries += t; passes += p; }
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
    for (const id of seen) {
      const kind = graph.node(id)?.kind;
      if (kind !== 'skill' && kind !== 'topic') continue;
      const sum = out.get(id) ?? { tries: 0, passes: 0, step: 0 };
      out.set(id, { tries: sum.tries + tries, passes: sum.passes + passes, step: 0 });
    }
  }
  for (const kind of ['skill', 'topic']) {
    const rows = [...out].filter(([id]) => graph.node(id)?.kind === kind).map(([, p]) => p);
    const most = Math.max(1, ...rows.map((p) => focusOf(p.tries, p.passes)));
    for (const p of rows) p.step = Math.max(1, Math.ceil((4 * focusOf(p.tries, p.passes)) / most));
  }
  return out;
}
