// The guide of the practice space (`gh-md-editor demo`): six steps, each done
// when the app itself shows it was done. An ordinary server answers null and
// nothing of the guide exists there. Facts are kept by the practice server.
import { read } from './live';
import { home } from './exercises-home.svelte';
import { focus } from './focus.svelte';
import { nodeOf, place } from './learn-place.svelte';
import { map } from './map-store.svelte';

export type StepId = 'passed' | 'mapped' | 'up' | 'queued' | 'noted' | 'returned';
export type Fact = StepId | 'listed';
type Progress = {
  startedAt: string | null; closed: boolean; facts: Partial<Record<Fact, string>>; skipped: StepId[];
  /** Read from the first exercise by the server, since `startedAt`. */
  passed: boolean; tries: number; missing: boolean; exercise: string;
};
type Step = { id: StepId; say: string; result: string };

// A later step that starts a session from the Map card, or uses the By map
// list, goes in this array: words here, its fact in factsNow, its control in GuideStrip.
export const STEPS: Step[] = [
  { id: 'passed', say: 'Replace the blank with one word, then press Check solution.', result: 'Passed. That is how every exercise ends: a check, not a guess.' },
  { id: 'mapped', say: 'Press Stay here, then press Map at the top of the left panel. It opens on the exercise you just passed.', result: 'Same exercise, same path. Its icon is filled because you passed it.' },
  { id: 'up', say: 'Click "Finding your way" in the path above the Map to go up one level.', result: 'This skill has 4 exercises, and the count shows how many are done. Every level works like this, up to the whole domain.' },
  { id: 'queued', say: 'Queue the others: press Start focus session in the left panel, then Start.', result: 'Queued. Next takes you through the rest.' },
  { id: 'noted', say: 'Press Add a note in the left panel and write one line: what do you want to remember?', result: 'Saved with this session. You can read it again after you finish.' },
  { id: 'returned', say: 'Press Exercises to see the same item in a list. Then press Exercise to return.', result: 'You are back where you were. These three buttons always show the same item.' },
];

export const guide = $state<{ progress: Progress | null; error: string }>({ progress: null, error: '' });

export async function loadGuide(change?: Record<string, unknown>) {
  try {
    const res = await (change ? fetch : read)('/api/walkthrough', change && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    guide.progress = await res.json();
    guide.error = '';
  } catch (e) {
    if (guide.progress) guide.error = `The guide could not save: ${(e as Error).message}`;
    return false;
  }
}

/** What is true on the screen now. `inHome`: the Exercises page is in front. */
export function factsNow(p: Progress, inHome: boolean, openExercise: string | null): Fact[] {
  const done: Fact[] = [];
  if (p.passed) done.push('passed');
  if (!p.passed && !p.facts.passed && !p.skipped.includes('passed')) return done;
  const node = map.graph?.node(nodeOf(map.graph, place.at) ?? '');
  if (inHome && home.page === 'map' && node?.kind === 'exercise') done.push('mapped');
  if (inHome && home.page === 'map' && node?.title === 'Finding your way') done.push('up');
  const session = focus.active ? focus.sessions[focus.active] : null;
  if (session && !session.endedAt && session.createdAt >= (p.startedAt ?? '')) {
    done.push('queued');
    if (session.notes?.trim()) done.push('noted');
  }
  if (inHome && home.page === 'exercises' && node?.kind === 'exercise') done.push('listed');
  if (!inHome && openExercise && p.facts.listed) done.push('returned');
  return done;
}
