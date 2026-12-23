// Where the active focus session sits on the Map: which exercises it holds, what is
// cleared, which one is next, and how much of it lies inside each branch.
import { isCleared, wayBack, type FocusRow, type FocusSession } from './focus.svelte';
import type { LearningGraph } from './learning-graph';

export type SessionPart = { total: number; cleared: number };
export type SessionMarks = {
  /** Every session exercise that still exists, by its id in the graph. */
  flags: Map<string, 'left' | 'cleared'>;
  /** The exercise "Working on" leads back to. */
  next: string | null;
  /** Every branch above a session exercise. It follows main parents, as the branch's own "6/9" does. */
  inside: Map<string, SessionPart>;
};

/** Null without a session, so nothing is worked out or drawn. */
export function sessionMarks(graph: LearningGraph, session: FocusSession | null, rows: FocusRow[]): SessionMarks | null {
  if (!session) return null;
  const flags: SessionMarks['flags'] = new Map(), inside: SessionMarks['inside'] = new Map();
  for (const row of rows) {
    if (row.state === 'archived' || row.state === 'missing') continue;   // the session's own count leaves them out too
    const [id, ...above] = graph.upward(row.id);
    if (!id || flags.has(id)) continue;   // gone from the graph, or listed under an older id as well
    const cleared = isCleared(row);
    flags.set(id, cleared ? 'cleared' : 'left');
    for (const up of above) {
      const part = inside.get(up) ?? { total: 0, cleared: 0 };
      part.total += 1; part.cleared += Number(cleared);
      inside.set(up, part);
    }
  }
  const next = wayBack(session.id, rows);
  return { flags, next: next && graph.resolve(next), inside };
}

/** "2/5": cleared, of all session exercises in this branch. */
export const partText = (p: SessionPart) => `${p.cleared}/${p.total}`;
