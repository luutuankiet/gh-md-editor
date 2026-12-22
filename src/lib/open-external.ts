// One way out of the IDE for every external URL: the terminal's Cmd/Ctrl-click,
// the mermaid "open in mermaid.live" button, and (through the click listener in
// App-server.svelte) every external anchor in the preview, hovers and panels.
//
// The URL leaves through a real anchor clicked with the modifier a person would
// use: Shift for a window, Cmd (Ctrl off the Mac) for a tab. The browser then
// opens it exactly as it opens a link on any web page, so whatever the browser
// or its user customised for new windows applies. window.open with a features
// string takes another path: Firefox makes a popup window and sizes it from
// the features, which a userChrome script that resizes new windows on load
// does not win against.

import { setting } from './settings-schema.svelte';
import { IS_MAC, type LinkHow } from './link-gestures';

// Opens `url` the way a modified click on a link would. Must run inside a user
// gesture (a click handler), like any script-made link click.
export function openViaAnchor(url: string, how: LinkHow): void {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.hidden = true;
  document.body.append(a);
  const tab = how === 'tab';
  a.dispatchEvent(new MouseEvent('click', {
    bubbles: true,
    cancelable: true,
    view: window,
    shiftKey: !tab,
    metaKey: tab && IS_MAC,
    ctrlKey: tab && !IS_MAC,
  }));
  a.remove();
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
  openViaAnchor(url, where === 'tab' ? 'tab' : 'window');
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
