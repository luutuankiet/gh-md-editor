// The one address for an exercise, shared by every "Copy link" and by the home
// tab's "Open ↗": ?folder=<project>&exercise=<which>, which ExercisesPanel opens
// on load. No auth token ever goes in it; a browser that has opened this server
// once carries the token as a cookie.
import { exerciseDirOf } from './teach.svelte';
import { servedRootPath } from './link-gestures';
import { toClipboard } from './clipboard';
import { info, error } from './toasts.svelte';
import { exerciseQuery, type LinkItem } from '../../server/exercise-address.mjs';

// `path` is any client path (relative to the served folder, or absolute) of an
// exercise folder or a file inside one. When the served folder is itself inside
// an exercise, the relative path carries no `teaching-exercises/` part, so the
// served folder's absolute path is tried as well.
export function exerciseDirFor(path: string): string | null {
  const direct = exerciseDirOf(path);
  if (direct) return direct;
  const root = servedRootPath();
  if (!root || path.startsWith('/')) return null;
  const rel = path.replace(/^\.?\/?/, '').replace(/\/+$/, '');
  return exerciseDirOf(rel ? `${root}/${rel}` : root);
}

type LinkOpts = { full?: boolean; item?: LinkItem | null };
/** The address from this page; exercise-address.mjs holds the rule. */
export function exerciseHref(path: string, opts: LinkOpts = {}): string | null {
  const dir = exerciseDirFor(path);
  return dir && `${location.pathname}${exerciseQuery(dir, opts)}`;
}

/** The absolute address, for pasting into notes outside the IDE. */
export function exerciseLink(path: string, opts: LinkOpts = {}): string | null {
  const href = exerciseHref(path, opts);
  return href ? `${location.origin}${href}` : null;
}

// A dated tmp/ folder names its project itself, so only other places are asked about.
async function itemOf(path: string): Promise<LinkItem | null> {
  const dir = exerciseDirFor(path);
  if (!dir || /(?:^|\/)tmp\/\d{8}\/teaching-exercises\//.test(dir)) return null;
  try {
    const res = await fetch(`/api/exercises/item?path=${encodeURIComponent(dir)}`);
    return res.ok ? (await res.json())?.item ?? null : null;
  } catch { return null; }
}

/** Copy it and say so. False when `path` is in no exercise. */
export async function copyExerciseLink(path: string, opts: LinkOpts = {}): Promise<boolean> {
  const link = exerciseLink(path, { ...opts, item: opts.item ?? await itemOf(path) });
  if (!link) {
    error('This is not inside an exercise (teaching-exercises/<topic>/<exercise>/).', [], { key: 'exercise-link' });
    return false;
  }
  try {
    if (!(await toClipboard(link))) throw new Error(`the browser did not allow it. The link is ${link}`);
  } catch (e) {
    error(`Could not copy the link: ${(e as Error)?.message ?? e}`, [], { key: 'exercise-link' });
    return false;
  }
  info(`Copied link to ${dirName(link)}`, { key: 'exercise-link' });
  return true;
}

const dirName = (link: string) =>
  (new URL(link).searchParams.get('exercise') ?? '').split('/').slice(-2).join('/');
