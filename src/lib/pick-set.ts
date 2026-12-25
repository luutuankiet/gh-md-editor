// What is picked, and who brought each exercise in: the reader by hand, or a rule by its
// text. Plain functions without page state, so a node script can check them.

export const BY_HAND = '';
/** A focus session holds this many, so the picks do too. */
export const PICK_LIMIT = 5000;
/** Exercise id -> who brought it in: `BY_HAND`, rule texts, or both. In the order picked. */
export type PickedBy = ReadonlyMap<string, readonly string[]>;

/** Adds what fits; `full` is how many did not. */
export function bringIn(now: PickedBy, ids: Iterable<string>, by: string): { picked: PickedBy; full: number } {
  const picked = new Map(now);
  let full = 0;
  for (const id of new Set(ids)) {
    const who = picked.get(id);
    if (who?.includes(by)) continue;
    if (!who && picked.size >= PICK_LIMIT) { full++; continue; }
    picked.set(id, who ? [...who, by] : [by]);
  }
  return { picked, full };
}
/** Taken out by hand: gone, whoever brought it in. */
export function takeAway(now: PickedBy, ids: Iterable<string>): PickedBy {
  const picked = new Map(now);
  for (const id of ids) picked.delete(id);
  return picked;
}
/** Removing a rule takes out only what no other rule or hand pick brought in. */
export function withoutRule(now: PickedBy, rule: string): PickedBy {
  const picked = new Map<string, readonly string[]>();
  for (const [id, who] of now) {
    const others = who.filter((by) => by !== rule);
    if (others.length) picked.set(id, others);
  }
  return picked;
}

/** In the order of `ids`; what they do not name goes last. */
export function inOrderOf(now: PickedBy, ids: readonly string[]): PickedBy {
  const picked = new Map<string, readonly string[]>();
  for (const id of [...ids, ...now.keys()]) if (now.has(id)) picked.set(id, now.get(id)!);
  return picked;
}
/** Keeps each group together where its first one stands, so a new pick is the last of its group. */
export function byGroup(now: PickedBy, groupOf: (id: string) => string): PickedBy {
  const groups = new Map<string, string[]>();
  for (const id of now.keys()) {
    const key = groupOf(id), group = groups.get(key);
    if (group) group.push(id); else groups.set(key, [id]);
  }
  return inOrderOf(now, [...groups.values()].flat());
}

/** The rules that brought something in, in the order they were added: `known` first, then new ones. */
export function rulesOf(now: PickedBy, known: readonly string[]): string[] {
  const has = new Set([...now.values()].flat());
  has.delete(BY_HAND);
  return [...new Set([...known.filter((rule) => has.has(rule)), ...has])];
}

// ---------- the copy in the browser

export type Draft = { picked: PickedBy; left: readonly string[]; name: string | null; ordered: boolean; rules: readonly string[]; at: number };
const texts = (list: unknown): string[] => (Array.isArray(list) ? list.filter((x) => typeof x === 'string') : []);

export const pack = (d: Draft): string => JSON.stringify({ v: 1, picked: [...d.picked], left: d.left, name: d.name, ordered: d.ordered, rules: d.rules, at: d.at });
/** Null for nothing, damaged text, or a version this build does not know. */
export function unpack(text: string | null): Draft | null {
  try {
    const d = JSON.parse(text ?? 'null');
    if (d?.v !== 1 || !Array.isArray(d.picked)) return null;
    const rows = d.picked.filter((r: unknown) => Array.isArray(r) && typeof r[0] === 'string').slice(0, PICK_LIMIT);
    return {
      picked: new Map(rows.map(([id, who]: [string, unknown]) => [id, texts(who).length ? texts(who) : [BY_HAND]])),
      left: texts(d.left), name: typeof d.name === 'string' ? d.name : null, ordered: d.ordered === true, rules: texts(d.rules), at: Number(d.at) || 0,
    };
  } catch { return null; }
}
