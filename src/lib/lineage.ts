// What an exercise, a topic folder, a roadmap item or a skill is related to.
// Framework-free: plain data in, plain data out, so any view of the learning
// data (chips on a row, a drawer, one graph) can share the same answer.
//
// `how` says how sure a link is:
//   explicit  somebody wrote it: an exercise or a topic names a skill or a
//             roadmap item, an exercise sits in a topic's folder, or a roadmap
//             item lists a skill it covers.
//   guess     worked out from two written links; `via` names the item between.
// A pair that is both is explicit.

export type ItemKind = 'exercise' | 'topic' | 'node' | 'skill';
export type Item = { kind: ItemKind; id: string };
export type Related = Item & { how: 'explicit' | 'guess'; via?: Item };

export type LineageInput = {
  // `topic` is the id of the topic folder, absent when that folder is not listed here.
  exercises: { id: string; topic?: string | null; nodes?: string[]; skills?: string[] }[];
  topics: { id: string; nodes?: string[] }[];
  // Roadmap items; `aliases` are the skills an item covers.
  nodes: { id: string; aliases?: string[] }[];
};
export type Lineage = { of: (item: Item) => Related[] };

export const itemKey = (i: Item) => `${i.kind}:${i.id}`;

// A lesson may name a skill in `skills`, or in `nodes` as `skills.<id>`: both are the same skill.
const SKILL_PREFIX = 'skills.';
export const itemOfNode = (id: string): Item & { kind: 'node' | 'skill' } =>
  id.startsWith(SKILL_PREFIX) ? { kind: 'skill', id: id.slice(SKILL_PREFIX.length) } : { kind: 'node', id };

export function buildLineage({ exercises, topics, nodes }: LineageInput): Lineage {
  const links = new Map<string, Map<string, Related>>();
  const put = (from: Item, to: Item, how: Related['how'], via?: Item) => {
    const key = itemKey(from);
    let mine = links.get(key);
    if (!mine) links.set(key, (mine = new Map()));
    const seen = mine.get(itemKey(to));
    if (!seen || (seen.how === 'guess' && how === 'explicit')) mine.set(itemKey(to), { kind: to.kind, id: to.id, how, ...(via ? { via } : {}) });
  };
  const link = (a: Item, b: Item, how: Related['how'], via?: Item) => { put(a, b, how, via); put(b, a, how, via); };
  const skill = (id: string): Item => ({ kind: 'skill', id });

  const covering = new Map<string, Item[]>();
  for (const n of nodes) {
    const item = itemOfNode(n.id);
    if (item.kind === 'skill') continue;
    for (const s of new Set(n.aliases ?? [])) {
      link(item, skill(s), 'explicit');
      covering.set(s, [...(covering.get(s) ?? []), item]);
    }
  }

  const topicNodes = new Map(topics.map((t) => [t.id, (t.nodes ?? []).map(itemOfNode)]));
  for (const [id, named] of topicNodes) for (const n of named) link({ kind: 'topic', id }, n, 'explicit');

  for (const e of exercises) {
    const me: Item = { kind: 'exercise', id: e.id };
    const topic: Item | null = e.topic ? { kind: 'topic', id: e.topic } : null;
    const named: Item[] = [...(e.nodes ?? []).map(itemOfNode), ...(e.skills ?? []).map(skill)];
    if (topic) link(me, topic, 'explicit');
    for (const to of named) {
      link(me, to, 'explicit');
      if (topic) link(topic, to, 'guess', me);
      if (to.kind !== 'skill') continue;
      for (const n of covering.get(to.id) ?? []) {
        link(me, n, 'guess', to);
        if (topic) link(topic, n, 'guess', to);
      }
    }
    for (const to of topic ? topicNodes.get(topic.id) ?? [] : []) link(me, to, 'guess', topic!);
    // One exercise naming both a skill and a roadmap item suggests they belong together.
    for (const s of named) if (s.kind === 'skill') for (const n of named) if (n.kind === 'node') link(s, n, 'guess', me);
  }

  const sure = (r: Related) => (r.how === 'explicit' ? 0 : 1);
  return { of: (item) => [...(links.get(itemKey(item))?.values() ?? [])].sort((a, b) => sure(a) - sure(b)) };
}
