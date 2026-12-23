// The links shown for an item, made fit to read: one topic reached through
// several folders is one link, and two different items with one name say where each sits.
import type { Related } from './lineage';

/** The folder name a topic id ends in, whether it is a path here or `host:name/topic`. */
const folderOf = (id: string) => id.slice(id.lastIndexOf('/') + 1);
const isAway = (id: string) => id.startsWith('host:');
const byBest = (a: Related, b: Related) =>
  Number(a.how === 'guess') - Number(b.how === 'guess') || Number(isAway(a.id)) - Number(isAway(b.id)) || a.id.length - b.id.length;

/**
 * Folders of one name that share an exercise are one topic, as on the Map, where
 * folder name plus exercise name is one exercise. The link that stays is a written
 * one before a guess, a folder here before another host's, then the shortest path.
 */
export function mergeTopics(rows: readonly Related[], exercisesIn: (topic: string) => ReadonlySet<string>): Related[] {
  const groups: { rows: Related[]; names: Set<string> }[] = [];
  for (const row of rows) {
    if (row.kind !== 'topic') continue;
    const joined = { rows: [row], names: new Set(exercisesIn(row.id)) };
    for (const g of [...groups]) {
      if (folderOf(g.rows[0].id) !== folderOf(row.id) || ![...g.names].some((n) => joined.names.has(n))) continue;
      joined.rows.push(...g.rows);
      for (const n of g.names) joined.names.add(n);
      groups.splice(groups.indexOf(g), 1);
    }
    groups.push(joined);
  }
  const kept = new Set(groups.map((g) => g.rows.sort(byBest)[0]));
  return rows.filter((r) => r.kind !== 'topic' || kept.has(r));
}

/**
 * For rows that read the same, the nearest folder or parent that differs. `text` is
 * what a row shows, `place` its names from the item itself outward.
 */
export function tellApart<T>(rows: readonly T[], text: (row: T) => string, place: (row: T) => string[]): Map<T, string> {
  const out = new Map<T, string>();
  for (const row of rows) {
    const twins = rows.filter((r) => r !== row && text(r) === text(row)).map(place);
    if (!twins.length) continue;
    const own = place(row);
    const at = own.findIndex((name, i) => twins.every((t) => t[i] !== name));
    if (at >= 0) out.set(row, own[at]);
  }
  return out;
}
