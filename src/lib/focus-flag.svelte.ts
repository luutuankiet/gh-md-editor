// Which exercises are already in a focus session that is not ended.
import { focus, unfinished } from './focus.svelte';

export type FocusFlagOf = { active: boolean; count: number; titles: string[] };

// Built once for all rows: exercise id to the sessions that hold it.
const held = $derived.by(() => {
  const by = new Map<string, { active: boolean; titles: string[] }>();
  for (const session of unfinished()) for (const id of session.items) {
    const at = by.get(id) ?? { active: false, titles: [] };
    at.active ||= session.id === focus.active;
    at.titles.push(session.title);
    by.set(id, at);
  }
  return by;
});

/** For one exercise, or for the exercises under a topic, skill or roadmap. Those of the active session count alone when it has any. */
export function focusFlagOf(ids: string[]): FocusFlagOf | null {
  const all = ids.flatMap((id) => held.get(id) ?? []);
  const active = all.filter((h) => h.active);
  const shown = active.length ? active : all;
  return shown.length ? { active: active.length > 0, count: shown.length, titles: [...new Set(shown.flatMap((h) => h.titles))] } : null;
}
