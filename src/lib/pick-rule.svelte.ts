// The rule being typed in the pick panel, kept outside it: the text survives folding the panel.
// The list and the Map read `wouldAdd` to mark what the button `Add` would take.

const NOTHING: ReadonlySet<string> = new Set();
let text = $state('');
let wouldAdd = $state.raw(NOTHING);

export const pickRule = {
  get text() { return text; },
  set text(to: string) { text = to; },
  /** Exercise ids `Add` would bring in now: not picked yet. Empty while the rule does not work. */
  get wouldAdd() { return wouldAdd; },
};
export function showWouldAdd(ids: readonly string[]) {
  if (ids.length || wouldAdd.size) wouldAdd = ids.length ? new Set(ids) : NOTHING;
}
