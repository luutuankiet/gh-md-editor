// Every export needs a line here: scripts/check-server-names.sh reads a missing one as not defined.
type SearchItem = {
  id: string; kind: string; title: string; fields: Record<string, string | string[] | null | undefined>;
  links?: { to: string; relation: string }[];
};
type SearchIndex = { items: SearchItem[] };                           // plus what only rank() reads
type RankedRow = {
  item: SearchItem; score: number; full: boolean; focused: boolean; strong: boolean; words: string[]; matched: string[];
  reason: { field: string; how: string; term: string; group: number | null } | null;
  via: { item: SearchItem; relation: string; forward: boolean } | null;
};
export const ALIAS_GROUPS: string[][];
export function wordsOf(value: string | string[] | null | undefined): string[];
/** A likely typing slip, heavier the closer it is; null when the words are too different. */
export function similarSpelling(typed: string, word: string): { how: string; weight: number } | null;
export function buildIndex(items: SearchItem[], aliasGroups?: string[][]): SearchIndex;
export function rank(index: SearchIndex, query: string): RankedRow[];
export function hasFullMatch(ranked: RankedRow[]): boolean;
export function groupOrder(ranked: RankedRow[]): string[];
/** The name in what was typed: no quotes, no `ex:`, and for a pasted link the exercise it opens. */
export function typedName(query: string): string;
/** How `name` names the item, or null when it does not. */
export function nameMatchOf(item: SearchItem, name: string): 'title' | 'folder' | null;
export function looksLikeName(name: string): boolean;
