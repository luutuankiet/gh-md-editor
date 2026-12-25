// Only what the page uses.
/** A likely typing slip, heavier the closer it is; null when the words are too different. */
export function similarSpelling(typed: string, word: string): { how: string; weight: number } | null;
