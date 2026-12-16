// One way out of the IDE for every external URL: the terminal's Cmd/Ctrl-click,
// the mermaid "open in mermaid.live" button, and (through the click listener in
// App-server.svelte) every external anchor in the preview, hovers and panels.
//
// A page cannot ask for a normal browser window. The closest it gets is a
// popup window (`popup` in the feature string): a separate OS window with an
// address bar and no tab strip. `gh-md-editor.links.openIn: "tab"` goes back
// to a plain new tab. Firefox with browser.link.open_newwindow.restriction=0
// turns every window.open into a tab whatever we ask for.

import { setting } from './settings-schema.svelte';
import type { LinkHow } from './link-gestures';

// A popup window about the size of the IDE window, so the link does not open
// as a postage stamp. Also used for "Open workspace in new window".
export function popupFeatures(): string {
  const w = Math.min(screen.availWidth || 1280, window.outerWidth || 1280);
  const h = Math.min(screen.availHeight || 900, window.outerHeight || 900);
  return `popup,width=${Math.round(w)},height=${Math.round(h)}`;
}

// `how` is where the click itself asked to go (Cmd-click, Shift-click); without
// one the gh-md-editor.links.openIn setting decides.
export function openExternal(url: string, how?: LinkHow): void {
  // The VS Code webview blocks window.open; webview/main.ts exposes the bridge
  // so the extension host opens the URL with vscode.env.openExternal.
  const vsApi = (globalThis as any).__vscodeApi;
  if (vsApi && typeof vsApi.postMessage === 'function') {
    vsApi.postMessage({ type: 'openExternal', url });
    return;
  }
  const where = how ?? setting<string>('gh-md-editor.links.openIn');
  window.open(url, '_blank', where === 'tab' ? 'noopener' : `noopener,${popupFeatures()}`);
}

// Whether a click on this anchor should leave through openExternal: a primary
// click with no modifier on an http(s) link to another origin, so the IDE tab
// never navigates away. A modified click (Cmd/Ctrl for a tab, Shift for a
// window) is the browser's own and none of them leaves the page, middle-click
// fires auxclick (never click), and same-origin links (in-app ?file= links,
// ports forwarded on this origin) stay with the app.
export function externalHref(e: MouseEvent): string | null {
  if (e.defaultPrevented || e.button !== 0) return null;
  if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return null;
  const a = (e.target as Element | null)?.closest?.('a[href]');
  if (!(a instanceof HTMLAnchorElement) || a.hasAttribute('download')) return null;
  let u: URL;
  try { u = new URL(a.href, location.href); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.origin === location.origin) return null;
  return u.href;
}
