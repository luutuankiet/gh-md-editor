// Orders topic suggestions around the active focus session: topics its unfinished
// exercises train come first, everything else is marked as outside it. Matching is by
// exact skill and topic ids, never by meaning. Used by /api/today and `brief`.
import { nodesOfLesson } from './roadmaps.mjs';

const LEFT = ['in-progress', 'not-started'];

/** `loaded` is loadSession()'s answer. → what /api/today calls `focus`, or null. */
export function focusOf(loaded) {
  if (!loaded?.session) return null;
  const { session, counts } = loaded;
  return { id: session.id, title: session.title, passed: counts.passed, total: counts.total };
}

// What the session says about one roadmap's topics: node → {at: place in line, title: unfinished exercise or null}.
function focusTopics(roadmap, exercises, loaded) {
  const out = new Map();
  if (!loaded?.session) return out;
  const byId = new Map(exercises.map((ex) => [`ex:${ex.ref ?? ex.same}`, ex]));
  const items = loaded.items.map((item) => ({ item, nodes: nodesOfLesson(byId.get(item.id)?.lesson, roadmap) }));
  const add = (node, title) => { if (!out.has(node)) out.set(node, { at: out.size, title }); };
  for (const { item, nodes } of items) if (LEFT.includes(item.state)) for (const node of nodes) add(node, byId.get(item.id).lesson?.title ?? item.title);
  for (const { nodes } of items) for (const node of nodes) add(node, null);
  const known = new Set(roadmap.nodes.map((n) => n.id));
  for (const concept of loaded.session.concepts ?? []) if (known.has(concept.node)) add(concept.node, null);
  return out;
}

function reasonOf(s, { topic, planned, open, hasPrereqs }) {
  if (topic?.title) return `The exercise "${topic.title}" in your focus session trains this.`;
  if (topic) return 'Your focus session is also about this.';
  if (planned) return 'You put this in your plan for today.';
  if (s.why.startsWith('review')) return 'You passed this before, and a review is due.';
  if (open) return 'You have an unfinished exercise for this.';
  if (s.why.includes('in progress')) return 'You have started this and not finished it.';
  return hasPrereqs ? 'Not started yet, and you have what it builds on.' : 'Not started yet, and nothing has to come before it.';
}

/**
 * One order from many roadmaps: the session's topics first, then today's plan, then topics
 * with an open exercise, then one from each roadmap in turn.
 * lists: [{roadmap, view, links}]; exercises: [{same: 'set/name', lesson, state}]; plan: node ids.
 * → every suggestion once, with `roadmap`, `reason` and `outsideFocus` added.
 */
export function rankSuggestions(lists, exercises, loaded, plan = []) {
  const planned = new Set(plan);
  const rows = lists.flatMap(({ roadmap, view, links = [] }, place) => {
    const topics = focusTopics(roadmap, exercises, loaded);
    const open = new Set(links.filter((l) => l.result === 'open').map((l) => l.node));
    for (const ex of exercises) if (ex.state !== 'done') for (const node of nodesOfLesson(ex.lesson, roadmap)) open.add(node);
    const needs = new Map(roadmap.nodes.map((n) => [n.id, !!n.prereqs?.length]));
    return view.suggestedNext.map((s, turn) => {
      const topic = topics.get(s.id);
      const inPlan = planned.has(s.id);
      const reason = reasonOf(s, { topic, planned: inPlan, open: open.has(s.id), hasPrereqs: needs.get(s.id) });
      return {
        s: { roadmap: roadmap.id, ...s, reason, outsideFocus: !!loaded?.session && !topic },
        // Planned topics go roadmap by roadmap, the others take turns.
        key: [topic ? 0 : 1, topic && !topic.title ? 1 : 0, topic?.at ?? 0, inPlan ? 0 : 1, open.has(s.id) ? 0 : 1, ...(inPlan ? [place, turn] : [turn, place])],
      };
    });
  });
  rows.sort((a, b) => {
    const at = a.key.findIndex((v, i) => v !== b.key[i]);
    return at < 0 ? 0 : a.key[at] - b.key[at];
  });
  const seen = new Set();
  return rows.map((r) => r.s).filter((s) => !seen.has(s.id) && seen.add(s.id));
}
