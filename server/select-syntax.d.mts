// Types for select-syntax.mjs (imported by the page from src/).
export type SelectNode = {
  id: string; kind: string; title: string;
  tags: readonly string[]; sets: readonly string[]; hosts: readonly string[];
  state: 'new' | 'attempted' | 'done' | null;   // exercises only
  byHand?: boolean; archived: boolean; skipped: boolean;
  difficulty?: 'intro' | 'core' | 'stretch';      // missing: not known, or not an exercise
};
export type SelectLink = { id: string; guess: boolean };
export type SelectIndex = {
  nodes: readonly SelectNode[];                   // in the list's order
  byId: ReadonlyMap<string, SelectNode>;
  kids: ReadonlyMap<string, readonly string[]>;   // what naming an item brings with it
  needs: ReadonlyMap<string, readonly SelectLink[]>; neededBy: ReadonlyMap<string, readonly SelectLink[]>;
  hasGuesses: boolean;
  upward: (id: string) => readonly string[];      // the item itself and what it is inside, nearest first
  routeOrder: ReadonlyMap<string, readonly string[]>;  // roadmap: its exercises, in step order
  sessions: readonly { id: string; title: string; items: ReadonlySet<string> }[];
};
export type SelectTerm = { method: string | null; value: string; at: boolean; before: number; after: number; pos: number; like: (name: string) => boolean; pattern: boolean };
export type Parsed = { include: SelectTerm[][]; exclude: SelectTerm[][] };
export type SelectNote = {
  kind: 'no-match' | 'same-name' | 'nothing-before' | 'nothing-after' | 'no-exercises' | 'guessed';
  text: string; items: { id: string; title: string; path: string }[];
};
export type Selection = { ids: Set<string>; picked: string[]; left: string[]; notes: SelectNote[] };
export class SelectError extends Error { at: number; fix: string; constructor(message: string, at: number, fix?: string); }
export function parse(text: string): Parsed;
export function select(index: SelectIndex, text: string): Selection;
export function countPicked(index: SelectIndex, text: string): number;
export function readback(parsed: Parsed, index: SelectIndex): string;
export const TYPES: readonly string[];
export const STATES: Readonly<Record<string, string>>;               // as typed: what it means
export const DIFFICULTIES: readonly string[];
export const METHODS: readonly string[];
export const SAME_METHOD: Readonly<Record<string, string>>;
export const FINISHED: readonly string[];
export function plain(name: string): string;                         // two names are the same when these are
export function isPattern(value: string): boolean;
export function withInside(index: SelectIndex, ids: Iterable<string>): Set<string>;
export function isFinished(node: SelectNode): boolean;
export function hasState(node: SelectNode, state: string): boolean;
export function directMatches(index: SelectIndex, term: SelectTerm): string[];  // the ids it names, without what is inside them
