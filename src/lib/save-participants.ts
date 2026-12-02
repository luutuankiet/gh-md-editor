// What runs between Mod+S and the write: VS Code's editor.codeActionsOnSave
// and editor.formatOnSave, answered by the editor showing the file.

export type BeforeSave = { path: string; waits: Promise<void>[]; claimed: boolean; signal: AbortSignal };

// A save never waits longer than this on a slow or stuck language server.
const SAVE_PARTICIPANT_MS = 1500;

/** The kinds to run, in written order. VS Code takes "explicit", "always" or true as on; an old array form lists kinds. */
export function codeActionsOnSave(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((k): k is string => typeof k === 'string' && !!k);
  if (!v || typeof v !== 'object') return [];
  return Object.entries(v as Record<string, unknown>)
    .filter(([, on]) => on === true || on === 'explicit' || on === 'always')
    .map(([k]) => k);
}

/** Lets the editor for `path` edit its buffer first; resolves by the deadline either way. */
export async function runBeforeSave(path: string): Promise<void> {
  const ctl = new AbortController();
  const detail: BeforeSave = { path, waits: [], claimed: false, signal: ctl.signal };
  window.dispatchEvent(new CustomEvent('gmd:before-save', { detail }));
  if (!detail.waits.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((res) => { timer = setTimeout(res, SAVE_PARTICIPANT_MS); });
  await Promise.race([Promise.allSettled(detail.waits), deadline]);
  clearTimeout(timer);
  ctl.abort();
}
