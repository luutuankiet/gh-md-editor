// Which groups of the exercise list are open, remembered for each view on this browser.
// `all` is the last "Collapse all" or "Expand all"; `keys` are the groups changed after it.
type Folds = { all?: boolean; keys: Record<string, boolean> };
const KEY = 'gmd.learn.folds';

function stored(): Record<string, Folds> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw as Record<string, Partial<Folds>>)
      .filter(([, f]) => f && typeof f === 'object')
      .map(([view, f]) => [view, { ...(typeof f.all === 'boolean' ? { all: f.all } : {}), keys: f.keys && typeof f.keys === 'object' ? { ...f.keys } : {} }]));
  } catch { return {}; }
}

const folds = $state<{ views: Record<string, Folds> }>({ views: stored() });

/** What was chosen for this group, or undefined when nothing was. */
export const foldOf = (view: string, key: string): boolean | undefined => folds.views[view]?.keys[key] ?? folds.views[view]?.all;

function save() {
  try { localStorage.setItem(KEY, JSON.stringify(folds.views)); } catch { /* private mode */ }
}
export function setFold(view: string, key: string, open: boolean) {
  const now = folds.views[view];
  folds.views[view] = { ...now, keys: { ...now?.keys, [key]: open } };
  save();
}
export function setAllFolds(view: string, open: boolean) {
  folds.views[view] = { all: open, keys: {} };
  save();
}
