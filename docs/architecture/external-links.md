---
title: External links (server mode)
covers: how every external URL leaves the IDE through one function, what Cmd-click, Shift-click and right click do on every kind of link, which clicks the global click listener takes over, the gh-md-editor.links.openIn setting, where Firefox puts a Shift- or Cmd-clicked link, how terminal and chat links that wrap over several rows or name another workspace open in this window, how an incoming link to a folder reveals it in the explorer, and what a heading anchor or a link to another file does in the markdown preview
verified: 2026-12-22
---

# External links (server mode)

A plain click on an external URL leaves the IDE through `openExternal(url)` in `src/lib/open-external.ts`. By default it opens a new browser window, so following a link never replaces the IDE tab and never buries it among new tabs.

## What each click does

Cmd is Ctrl off the Mac.

| link | plain click | Cmd-click | Shift-click |
|---|---|---|---|
| external, in the preview, a hover or a panel | per `links.openIn` | browser tab | browser window |
| workspace file or heading, in the preview | inside the IDE | IDE in a browser tab, at that file | the same in a window |
| URL in a terminal, the chat or a code tab | nothing | browser tab | window |
| file path in a terminal, the chat or a code tab | nothing | editor tab in this IDE | IDE in a window, at that file |

- **Real anchors** get all of this from the browser. The IDE only has to stay out of the way and make `href` true.
- **Drawn links** (xterm, CodeMirror) have no anchor. `src/lib/link-gestures.ts` reads the click (`linkGesture`) and builds the address (`ideFileUrl`). In both, Shift-click with text already selected extends the selection instead.
- An address built for a new page carries `newtab=1`; without it the link handoff would give the file back to the tab it came from.

## Right click

A right click on a link shows the browser's own menu. Shift+right-click shows it anywhere, over the IDE's menus too: a capture-phase `contextmenu` listener in `src/components/App-server.svelte` keeps the event from the IDE's handlers. It skips terminals, where xterm's handler is what makes Copy and Paste work in the browser's menu.

For a drawn link, `offerLinkMenu()` puts a transparent real anchor over the page on the mouse press, because the browser builds its menu from the element under the pointer when `contextmenu` fires. It is removed right after.

## The one exit: `openExternal`

- Inside the VS Code webview, `window.open` is blocked, so it posts `{ type: 'openExternal', url }` to the bridge `globalThis.__vscodeApi` and the extension host opens the URL.
- Otherwise `openViaAnchor()` makes a hidden real anchor (`target=_blank`, `rel=noopener`) and dispatches a click on it with the modifier a person would use: Shift for a window, Cmd (Ctrl off the Mac) for a tab. The caller can pass `tab` or `window` when the click said which; otherwise `gh-md-editor.links.openIn` decides (`window` by default, or `tab`). "Open workspace in new window" uses the same helper.

The browser treats that click like a modified click on any web page's link: Firefox opens an ordinary browser window with its own tab strip. So a browser or user setting for new windows applies to links from the IDE as it does elsewhere. It must run inside a user gesture, like any script-made link click.

Do not go back to `window.open(url, '_blank', 'popup,width=..,height=..')`. Firefox then makes a popup window sized from the features, and a userChrome script that resizes new browser windows on their `load` event (a common "fixed new-window size" customization) did not apply to it: Shift-clicked links from the IDE opened big while every other site's links respected the customization. Verified in Firefox: a script-made Shift-click on an anchor opens a normal new window, Ctrl-click a tab.

## Who calls it

| caller | file |
|---|---|
| terminal and chat links, plain URLs and OSC 8 hyperlinks | `src/components/server/TerminalView.svelte`, `follow()` |
| links in a code tab | `src/lib/cm-path-links.ts` |
| mermaid "Open in mermaid.live" button | `src/lib/mermaid.ts` |
| any external `<a>` anywhere in the page: preview, hovers, Outline GitHub icon, panels | the capture-phase window `click` listener in `src/components/App-server.svelte`, deciding through `externalHref(e)` |

## Links in a terminal or chat

On Cmd-click `follow()` opens a same-origin `?file=` link inside the editor (the `gmd:open-link` event) before it reaches `openExternal`, whichever workspace of this server the link names. `fileFromWorkspace()` in `src/lib/link-gestures.ts` turns the other workspace's path into one this window can open. A folder of another workspace, an `exercise=` link and anything on another origin keep going to `openExternal`. The origin must match the page exactly, so a link written with the server's host name opens a new window when the page was opened by IP address.

| step | where |
|---|---|
| put wrapped rows back together | `logicalLine()` in `src/lib/term-rows.ts` |
| find web addresses in the joined line | `findUrls()` in the same file |
| find file paths in it | `findPaths()` in `src/lib/term-links.ts` |
| keep only paths that exist | `GET /api/term-paths`, `apiTermPaths` in `server/index.mjs` |

- **Rows are joined on a guess.** xterm marks the rows it wrapped itself, but a full-screen program such as Claude Code wraps its own text and draws each row separately. A row counts as continued when its text reaches the right edge and the next row starts with text. Paths are therefore tried on the joined line and on the row alone, and only files that exist become links. Nothing can confirm a web address, so one that would have fitted on a row stops at the join.
- **Relative paths** are tried against the folder the program runs in, then each parent up to the top of its git repository, nearest first. `./x` and `../x` name their folder, so they are tried there only. Outside a git repository no parent is tried.

## Which anchor clicks the listener takes

`externalHref(e)` returns a URL only for a primary-button `click` with no modifier key on an `http:` or `https:` anchor whose origin differs from the IDE's.

It leaves alone: Cmd-, Ctrl-, Shift- and Alt-clicks, middle-click (that fires `auxclick`, never `click`), clicks a component already called `preventDefault()` on, anchors with `download`, non-http schemes, and same-origin links (in-app `?file=` links, heading anchors, relative `.md` links, ports forwarded on this origin). Inside the markdown preview the same-origin ones are handled by the preview itself, below.

The listener runs in the capture phase so a component that stops propagation cannot let a click fall through to a plain navigation. Before it existed, a bare anchor in the preview or a hover navigated the IDE tab itself away.

## Where Firefox puts the link

A Shift-click always means a new window and a Cmd/Ctrl-click a new tab, whatever the preferences. `browser.link.open_newwindow` only decides a plain click on a `target=_blank` link (`3` a tab, `2` a window); the IDE never sends that one.

## Links inside the markdown preview

The preview's document URL is the IDE page itself, so letting the browser follow a same-origin link in it reloads the whole IDE. `followLink()` in `src/components/Preview.svelte` takes a primary click with no modifier key before that can happen; Ctrl/Cmd/Shift/Alt-clicks keep their browser meaning.

The browser would resolve `other.md` against the IDE page, so `giveAddress()` replaces the anchor's `href` with the file's real IDE address when the pointer or focus reaches it, and keeps the written one in `data-gmd-href`. A re-render restores the written `href`. Read `data-gmd-href` first if you need what the author wrote.

| link | what happens |
|---|---|
| `#some-heading` | the preview scrolls to that heading, centred and flashed; the URL does not change |
| `other.md`, `sub/other.md`, `/docs/x.md` | opens as an editor tab. A relative path resolves against the markdown file, one starting with `/` against the workspace root, as on GitHub |
| `other.md#heading` | opens the file, then jumps to that heading's line |
| `?folder=<ws>&file=<path>` for this workspace | opens as an editor tab, same as an incoming link |
| `?folder=` naming another workspace | `openExternal`, so the new window's boot hands it to any tab already on that workspace |
| another origin | the window capture listener above, which runs first |

- Every heading carries its GitHub anchor as its `id` (the `heading_ids` rule in `src/lib/markdown.ts`): lowercased, punctuation dropped, spaces to hyphens, a repeat gets `-1`, `-2`. `## Third: Part B!` is `#third-part-b`.
- A preview scrolls inside its own pane, so the browser's own hash jump moves nothing; that is why the preview handles `#` links itself.
- The file cases go through `previewLinkTarget()` in `src/lib/preview-links.ts`, then `MarkdownTab.svelte` dispatches `gmd:open-link` with the heading in `anchor`. `openLinked()` in `App-server.svelte` opens the file and finds the heading's line with `headingLineForAnchor()`.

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
