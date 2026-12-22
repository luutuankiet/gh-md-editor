// The filter of the learning views: search words, picked tags and a state. The
// Exercises page keeps its own in `home.filter` (exercises-home.svelte.ts), so it
// survives a visit to another page; the skill map and the roadmaps each keep a
// local one. Pure functions only; the bar that edits a filter is
// components/server/learn/FilterBar.svelte.

export type LearnState = 'all' | 'new' | 'learning' | 'done' | 'due' | 'skip';
export type LearnFilter = { q: string; tags: string[]; state: LearnState };

export const emptyFilter = (): LearnFilter => ({ q: '', tags: [], state: 'all' });

// True when any part of the filter narrows the list.
export const isFiltering = (f: LearnFilter): boolean => !!f.q.trim() || f.tags.length > 0 || f.state !== 'all';

const wordsOf = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean);

// Words combine with AND over `text`, tags with AND over `tags`, and the state
// must be equal unless the filter says `all`; `due` items are done too, so Done
// keeps them. Case is ignored throughout.
export function matches(f: LearnFilter, item: { text: string; tags: string[]; state: string }): boolean {
  if (f.state !== 'all' && item.state !== f.state && !(f.state === 'done' && item.state === 'due')) return false;
  const have = new Set(item.tags.map((t) => t.toLowerCase()));
  if (!f.tags.every((t) => have.has(t.toLowerCase()))) return false;
  const text = `${item.text} ${item.tags.join(' ')}`.toLowerCase();
  return wordsOf(f.q).every((w) => text.includes(w));
}

// Every tag with the number of items carrying it, most used first, then by name.
export function tagCounts(items: { tags: string[] }[]): [string, number][] {
  const n = new Map<string, number>();
  for (const i of items) for (const t of new Set(i.tags)) n.set(t, (n.get(t) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// Adds the tag when absent, removes it when present. Returns a new list.
export const toggleTag = (tags: string[], tag: string): string[] =>
  tags.includes(tag) ? tags.filter((t) => t !== tag) : [...tags, tag];
