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
};
export type SkillGuideEntry = { skill: 'roadmap-coach' | 'teach-ide'; when: string };
export const SKILL_GUIDE: readonly SkillGuideEntry[];
/** Practice: first line names the teach-ide skill. */
export function exercisePrompt(node: PromptNode): string;
/** Plan: first line names the roadmap-coach skill; null asks what to learn next today. */
export function coachPrompt(node: PromptNode | null): string;
