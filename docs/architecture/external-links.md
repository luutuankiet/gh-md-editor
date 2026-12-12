---
title: External links (server mode)
covers: how every external URL leaves the IDE through one function, which clicks the global click listener takes over and which it leaves to the browser, the gh-md-editor.links.openIn setting, why Firefox may still show a tab, and how an incoming link to a folder reveals it in the explorer
verified: 2026-12-12
---

# External links (server mode)

Every external URL leaves the IDE through `openExternal(url)` in `src/lib/open-external.ts`. By default it opens a separate browser window sized like the IDE window, so following a link never replaces the IDE tab and never buries it among new tabs.

## The one exit: `openExternal`

- Inside the VS Code webview, `window.open` is blocked, so it posts `{ type: 'openExternal', url }` to the bridge `globalThis.__vscodeApi` and the extension host opens the URL.
- Otherwise it calls `window.open(url, '_blank', features)`:

| `gh-md-editor.links.openIn` | features string |
|---|---|
| `window` (default) | `noopener,popup,width=<w>,height=<h>` |
| `tab` | `noopener` |

`popupFeatures()` sizes the window to the IDE window (`window.outerWidth` / `outerHeight`, capped at `screen.availWidth` / `availHeight`, 1280x900 when unknown). "Open workspace in new window" uses the same helper.

A page cannot ask for an ordinary browser window. `popup` gives a separate OS window with an address bar and no tab strip; that is the closest a page gets.

## Who calls it

| caller | file |
|---|---|
| terminal link Cmd-click (macOS) or Ctrl-click, plain URLs and OSC 8 hyperlinks | `src/components/server/TerminalView.svelte`, `follow()` |
| mermaid "Open in mermaid.live" button | `src/lib/mermaid.ts` |
| any external `<a>` anywhere in the page: preview, hovers, Outline GitHub icon, panels | the capture-phase window `click` listener in `src/components/App-server.svelte`, deciding through `externalHref(e)` |

The terminal's `follow()` still opens a same-origin `?file=` link for this workspace inside the editor (the `gmd:open-link` event) before it reaches `openExternal`.

## Which anchor clicks the listener takes

`externalHref(e)` returns a URL only for a primary-button `click` on an `http:` or `https:` anchor whose origin differs from the IDE's. It takes:

- a plain click;
- a Ctrl-click or Cmd-click, the gesture people use to mean "open this elsewhere", but only when the setting is `window`. With `tab` these keep the browser's own new-tab behaviour.

It leaves alone: Shift-click and Alt-click, middle-click (that fires `auxclick`, never `click`), clicks a component already called `preventDefault()` on, anchors with `download`, non-http schemes, and same-origin links (in-app `?file=` links, heading anchors, relative `.md` links, ports forwarded on this origin).

The listener runs in the capture phase so a component that stops propagation cannot let a click fall through to a plain navigation. Before it existed, a bare anchor in the preview or a hover navigated the IDE tab itself away.

## Firefox may still show a tab

Firefox's `browser.link.open_newwindow.restriction` decides what `window.open` with a features string does. At `0` every `window.open` becomes a tab whatever the page asks for; at `2` (the default) a call with features gets a window. If links open as tabs in Firefox with `openIn: window`, check that preference first.

## Incoming links to a folder

A link into the IDE can name a folder instead of a file. The explorer then expands its ancestors, selects and focuses the folder row and flashes it; no editor tab opens.

| URL | behaviour |
|---|---|
| `?folder=<ws>&dir=<rel>` | reveals `<rel>`; preferred, because nothing is probed |
| `?folder=<ws>&file=<rel>` with no `line` | probed with `GET /api/tree?path=`; a directory is revealed, anything else opens as a file |
| `?folder=<ws>&file=<rel>&line=N` | always a file |
| `&dir=` empty or `.` | the workspace root: only shows the explorer |

- `server/web/main.ts` reads `dir` and hands it over like a file link: `tryHandoff()` in `src/lib/link-handoff.ts` carries a `dir` flag, so an IDE tab already open on the same `folder` reveals the folder and the new tab closes itself. The handoff matches on the `folder` value exactly, so a tab booted without `folder=` never answers a link that has one.
- In the terminal, `follow()` in `TerminalView.svelte` passes the same flag for a same-origin `?dir=` link.
- `revealAndFocus()` in `src/components/server/FileTree.svelte` waits for the boot replay of expanded folders (`expandedRestored`) before revealing. Without that wait, the replay's own reveal of the active file steals the highlight.

The same reveal backs the command `Reveal Active File in Explorer` (`workbench.files.action.showActiveFileInExplorer`, default key `mod+k r`) and the tab context menu entry `Reveal in Explorer`.
