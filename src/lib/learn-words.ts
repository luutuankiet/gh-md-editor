// The one place for the words that say how far an exercise is, and what each means.
// `Done` is only the total of Passed and Marked done, or used when a host did not say which.
export const STATE_WORDS = {
  passed: { word: 'Passed', means: 'The grader accepted your solution.' },
  marked: { word: 'Marked done', means: 'You said it is done. The grader did not check it.' },
  done: { word: 'Done', means: 'Finished: passed by the grader, or marked done by you.' },
  progress: { word: 'In progress', means: 'You opened or checked it, and it is not done yet.' },
  new: { word: 'Not started', means: 'You have not opened it yet.' },
  missing: { word: 'Not available', means: 'Its folder is gone from this host.' },
  archived: { word: 'Archived', means: 'Deleted on its host. Sync keeps a copy you can read or restore.' },
} as const;
export type StateWord = keyof typeof STATE_WORDS;
/** Which kind of done: byHand is true for marked, false for passed, missing when not known. */
export const doneKind = (byHand?: boolean | null): 'passed' | 'marked' | 'done' =>
  byHand === true ? 'marked' : byHand === false ? 'passed' : 'done';
export const SET_MEANS = 'An exercise set is a folder of exercises made together.';
/** Why picking a group did not take everything under it. */
export const LEFT_OUT_WORDS = 'done, skipped or archived';

/** The one wording of the streak. Empty below two days: there is nothing to keep or to lose. */
export const streakWords = (days: number) => (days > 1 ? `${days} days in a row` : '');
