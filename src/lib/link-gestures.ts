// The browser's link gestures for links that are not real anchors: the ones
// drawn in a terminal or a code editor. Cmd-click (Ctrl-click off the Mac)
// means a tab, Shift-click a new window, and a right click gets the browser's
// own link menu. Real anchors need none of this, the browser does it.
import { relativeTo } from './preview-links';

export type LinkHow = 'tab' | 'window';

export const IS_MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
export const MOD_NAME = IS_MAC ? 'Cmd' : 'Ctrl';

// Where a click on a drawn link should go; null when it is not a link gesture.
// A plain click stays free for the caret, selecting text and focusing.
export function linkGesture(e: MouseEvent): LinkHow | null {
  if (e.button !== 0 || e.altKey) return null;
  // Ctrl-click on a Mac is a right click.
  if (IS_MAC && e.ctrlKey) return null;
  if (IS_MAC ? e.metaKey : e.ctrlKey) return 'tab';
  return e.shiftKey ? 'window' : null;
}

export function isMenuPress(e: MouseEvent): boolean {
  return e.button === 2 || (IS_MAC && e.button === 0 && e.ctrlKey);
}

// Called on the mouse press that is about to open a context menu. The browser
// builds its menu from whatever element is under the pointer when `contextmenu`
// fires, so a real anchor over the page at that moment gives the full link menu
// (new tab, new window, copy address). It covers the viewport rather than
// sitting at the pointer so that no zoom or transform can make it miss.
export function offerLinkMenu(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  a.dataset.linkMenu = '';
  a.style.cssText = 'position:fixed;inset:0;z-index:2147483647;opacity:0';
  const remove = () => {
    clearTimeout(timer);
    a.remove();
    window.removeEventListener('mousedown', remove, true);
    window.removeEventListener('keydown', remove, true);
  };
  // Windows sends `contextmenu` on release, so a held button gets a while.
  let timer = setTimeout(remove, 3000);
  a.addEventListener('contextmenu', () => { clearTimeout(timer); timer = setTimeout(remove, 100); });
  document.documentElement.append(a);
  // After this press has finished, the next one belongs to the page again.
  setTimeout(() => {
    if (!a.isConnected) return;
    window.addEventListener('mousedown', remove, true);
    window.addEventListener('keydown', remove, true);
  });
}

let servedRoot = '';
// The server names files under its root relatively and others absolutely; the
// root is what lets a link to either be written against the workspace.
export function setServedRoot(root: string, sep: string): void {
  servedRoot = sep === '/' ? root.replace(/\/+$/, '') : '';
}
/** The served folder's absolute path; '' until /api/root answers, or on Windows. */
export const servedRootPath = (): string => servedRoot;

const absOf = (p: string) => (p.startsWith('/') ? p : `${servedRoot}/${p}`).replace(/\/+$/, '');

/**
 * A file of one workspace, written relative to another (with `..` where it has
 * to climb). null while the served root is unknown.
 */
export function fileFromWorkspace(here: string, folder: string, file: string): string | null {
  if (!servedRoot) return null;
  return relativeTo(absOf(here), `${absOf(folder)}/${file.replace(/^\/+/, '')}`);
}

// The address that opens a file of this server in a new IDE page. `newtab`
// keeps that page from handing the file to the tab it was opened from.
export function ideFileUrl(
  folder: string,
  path: string,
  at: { line?: number; endLine?: number } = {},
): string {
  return workspaceFileUrl(folder, relativeTo(absOf(folder), absOf(path)), {
    line: at.line ? `${at.line}${at.endLine ? `-${at.endLine}` : ''}` : null,
  });
}

/** The same, for a path already written relative to the workspace. */
export function workspaceFileUrl(
  folder: string,
  file: string,
  at: { line?: string | null; anchor?: string | null; dir?: boolean } = {},
): string {
  const u = new URL(location.origin + location.pathname);
  if (folder) u.searchParams.set('folder', folder);
  u.searchParams.set(at.dir ? 'dir' : 'file', file);
  if (at.line) u.searchParams.set('line', at.line);
  u.searchParams.set('newtab', '1');
  if (at.anchor) u.hash = encodeURIComponent(at.anchor);
  return u.href;
}
