// Orders topic suggestions around the active focus session: topics its unfinished
// exercises train come first, everything else is marked as outside it. Matching is by
// exact skill and topic ids, never by meaning. Used by /api/today and `brief`.
import { nodesOfLesson } from './roadmaps.mjs';

const LEFT = ['in-progress', 'not-started'];

/** `loaded` is loadSession()'s answer. → what /api/today calls `focus`, or null. */
export function focusOf(loaded) {
  if (!loaded?.session) return null;
  const { session, counts, items } = loaded;
  const next = items.find((i) => LEFT.includes(i.state)) ?? null;
  return { id: session.id, title: session.title, total: counts.total, passed: counts.passed, left: counts.left, next };
}

/** `exercises` are rows of {same: 'set/name', lesson, state}. → the suggestions of one roadmap with the added fields. */
export function markSuggestions(roadmap, suggestions, exercises, loaded) {
  const left = new Set((loaded?.items ?? []).filter((i) => LEFT.includes(i.state)).map((i) => i.id.slice(3)));
  const related = new Set((loaded?.session?.concepts ?? []).map((c) => c.node).filter(Boolean));
  const openFor = new Map();
  for (const ex of exercises) {
    for (const node of nodesOfLesson(ex.lesson, roadmap)) {
      if (left.has(ex.same)) related.add(node);
      if (ex.state !== 'done' && !openFor.has(node)) openFor.set(node, ex.same);
    }
  }
  return suggestions.map((s) => {
    const inFocus = related.has(s.id);
    return {
      roadmap: roadmap.id, ...s, exercise: openFor.get(s.id) ?? null, outsideFocus: !!loaded?.session && !inFocus,
      reason: inFocus && loaded?.session ? 'Trains a skill in your focus session' : s.why,
    };
  });
}

/** One order from many roadmaps: focus first, then today's plan, then topics with an open exercise, then each roadmap in turn. */
export function orderSuggestions(lists, plan = []) {
  const planned = new Set(plan);
  const rows = lists.flatMap((list, roadmap) => list.map((s, turn) => ({ s, key: [Number(s.outsideFocus), planned.has(s.id) ? 0 : 1, s.exercise ? 0 : 1, turn, roadmap] })));
  rows.sort((a, b) => { const i = a.key.findIndex((v, n) => v !== b.key[n]); return i < 0 ? 0 : a.key[i] - b.key[i]; });
  const seen = new Set();
  return rows.map((r) => r.s).filter((s) => !seen.has(s.id) && seen.add(s.id));
}
