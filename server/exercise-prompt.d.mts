// Types for exercise-prompt.mjs (imported by the page from src/).
export type PromptNeighbour = { id: string; title?: string; state?: string; passes?: number };
export type PromptExercise = {
  ref: string;
  host?: string;
  path?: string | null;
  readme?: string | null;
  archived?: boolean;
  pattern?: string;
  difficulty?: string;
  state?: string;
};
export type PromptNode = PromptNeighbour & {
  about?: string;
  tags?: string[];
  roadmap?: { id: string; title?: string };
  prereqs?: PromptNeighbour[];
  leadsTo?: PromptNeighbour[];
  exercises?: PromptExercise[];
  folder?: string;
  /** The repo folder it is for; the prompt then asks the agent to record it. */
  project?: string;
};
/** The one skill every prompt names on its first line. */
export const LEARNING_SKILL: string;
export type AskKind = 'plan' | 'practice' | 'review';
export type Ask = { ask: AskKind; label: string; when: string };
export const ASKS: readonly Ask[];
/** Practice: build exercises for one node. */
export function exerciseTitle(name: string): string;
export function remoteHref(e: { path: string; project?: string | null }, openUrl: string): string;

export function exercisePrompt(node: PromptNode): string;
/** Plan: where I stand on a node; null asks what to learn next today. */
export function coachPrompt(node: PromptNode | null): string;
/** Practice by topic name; without one the agent picks a weak topic. */
export function practicePrompt(topic?: string): string;
/** Look back on the session it is pasted into. */
export function reviewPrompt(): string;
export type ScopeKind = 'domain' | 'area' | 'skill' | 'topic' | 'set' | 'exercise' | 'roadmap' | 'principle';
export type ScopeExercise = { ref: string; state?: string | null; byHand?: boolean; host?: string | null; archived?: boolean };
export type Scope = {
  ask: 'practice' | 'plan'; kind: ScopeKind; id: string; title: string;
  about?: string; path?: string[]; exercises?: ScopeExercise[];
};
/** For any item of the Map or an exercise set; null when that kind has no such prompt. */
export function scopePrompt(scope: Scope): string | null;
