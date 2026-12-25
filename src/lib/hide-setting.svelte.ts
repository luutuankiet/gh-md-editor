// The `Hide done` button of the exercise list and the Map: one setting for both.
// Two choices are kept in this browser: one for Select mode, where it starts on, one for outside it.

import { finishedIds, picks } from './pick.svelte';

const KEY = 'gmd.learn.hideDone';
type Choice = { select: boolean; browse: boolean };

function stored(): Choice {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return { select: kept?.select !== false, browse: kept?.browse === true };
  } catch { return { select: true, browse: false }; }  // storage refused, or damaged text
}
let choice = $state.raw(stored());
let liftedIn = $state(-1);  // the turn of Select mode in which it was put off to show an item
const mode = () => (picks.on ? 'select' : 'browse');

export const hideDone = {
  get on() { return choice[mode()] && liftedIn !== picks.turn; },
  /** Off for now because the item asked for was hidden, not because the reader pressed the button. */
  get lifted() { return choice[mode()] && liftedIn === picks.turn; },
};
/** The reader pressed the button: this choice is remembered. */
export function setHideDone(to: boolean) {
  liftedIn = -1;
  choice = { ...stored(), [mode()]: to };
  try { localStorage.setItem(KEY, JSON.stringify(choice)); } catch { /* storage refused */ }
}
/** An item asked for by link, search or `next` is hidden: off until the button or Select is pressed. The choice stays. */
export const liftHideDone = () => { if (hideDone.on) liftedIn = picks.turn; };
/** Takes a lift back, when it did not bring the item on screen. */
export const unliftHideDone = () => { liftedIn = -1; };

/** The test for one exercise row, by `ex:` id. Null while nothing hides. A pick never hides. */
export function doneHides(): ((id: string) => boolean) | null {
  if (!hideDone.on) return null;
  const finished = finishedIds();
  return (id) => finished.has(id) && !picks.ids.has(id);
}
