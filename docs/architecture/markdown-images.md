---
title: Markdown images (server mode)
covers: how a pasted or dropped image is named, uploaded and referenced, how relative images load in the preview, and how the hover size toolbar finds and rewrites the source token
verified: 2026-12-13
---

# Markdown images (server mode)

Three behaviours, all server mode only, all wired in
`src/components/server/MarkdownTab.svelte`. The shared editor and preview
(`src/components/Editor.svelte`, `src/components/Preview.svelte`,
`src/lib/markdown.ts`) are not changed in behaviour, so the browser-only app and
the VS Code webview keep rendering exactly as before. The server is not changed
either: the feature uses the existing `/api/exists`, `/api/upload` and
`/api/raw` endpoints.

| file | owns |
|---|---|
| `src/lib/md-images.ts` | pure string work, no DOM: preview `src` rewrite, image token find, locate and resize, paste naming |
| `src/lib/md-image-paste.ts` | the CodeMirror paste, drop and dragover handlers and the upload |
| `src/components/server/MarkdownTab.svelte` | wiring, the hover toolbar, the notice toast |
| `src/lib/settings-schema.svelte.ts` | the two `gh-md-editor.markdown.pasteImage.*` settings |

## Paste and drop

`Editor.svelte` takes an optional `extraExtensions` prop, spread first in its
extension list so these DOM handlers run before CodeMirror's built-in paste and
drop. Only `MarkdownTab` passes anything.

- **Which events are taken.** A paste is taken when the clipboard holds at least
  one file and no `text/plain` (an office app or web page puts text beside a
  picture; the text wins). A drag is taken when its types include `Files` and
  not the IDE's own tab or path drag types from `src/lib/dnd.ts`. The handler
  cancels `dragover` itself, because the shell's `.content` dragover in
  `App-server.svelte` ignores file drags and the browser would otherwise open
  the file. Non-image files get a notice and are not inserted.
- **The files are read before any await.** `DataTransfer` is emptied when the
  handler returns, so `File` objects are copied out synchronously.
- **Naming.** Folder = the `pasteImage.folder` setting (default
  `assets/${documentBaseName}`) with `${documentBaseName}` replaced by the file
  name without `.md`, every character outside `[A-Za-z0-9._-]` turned into `-`
  (`My Plan.md` gives `assets/My-Plan`). File = local time `YYYYMMDD-HHMMSS`
  plus the extension from the MIME type. The server path is the folder joined
  to the markdown file's own folder; the inserted reference is relative to the
  markdown file.
- **Never overwrite.** `/api/upload` overwrites silently, so the client probes
  twenty candidates (`stamp.png`, `stamp-1.png`, ...) in one `/api/exists`
  call and also skips names it handed out earlier in this tab (an in-memory
  set), since a second paste can start before the first upload lands.
- **Where it lands.** The paste position (or drop coordinates) is remembered
  and mapped through every edit made while the upload runs, so typing during an
  upload does not misplace the reference. The insert is one transaction; it
  selects the alt text `image`.
- **Inserted text.** `![image](ref)`, or `<img src="ref" alt="image" width="N">`
  when `pasteImage.width` is above 0.

## Preview

`MarkdownTab` renders with
`rewritePreviewImages(parseMarkdown(doc), viewKey, folder)`. Every `<img>` whose
`src` is a local path is rewritten to `/api/raw?path=<server path>` and keeps
the original in `data-md-src`. Relative paths resolve against the markdown
file's folder, `/x.png` against the workspace folder (`?folder=`), through the
same `resolveHref` that preview links use (`src/lib/preview-links.ts`).
`https:`, `data:`, `//host` and `/api/` sources are left alone. Code blocks are
safe because the renderer has already escaped them to `&lt;img`. The rewrite is
a string pass before morphdom, so the `src` is stable across re-renders and an
image does not reload on every keystroke.

`/api/raw` serves only media extensions and sends `cache-control: no-store`.
The server accepts absolute paths too, so a markdown file opened from outside
the served root still shows its images.

## Size toolbar

Hovering an image inside `article.markdown-body` shows a fixed-position toolbar
`S 320 / M 480 / L 720 / Full` at the image's top-right corner. It hides on
mouse-out (after a short delay so the pointer can reach it) and on preview
scroll. The preset matching the image's current `width` is highlighted.

Finding the source token for the hovered image:

1. Walk `[data-source-line], img` in the preview in document order. The last
   `data-source-line` element before the image gives the line; images with the
   same source after that element give `nth`. A standalone raw `<img>` block
   has no `data-source-line` of its own, so the block above anchors it.
2. The source string is `data-md-src`, else `data-gh-original-src` (GitHub
   attachment images are swapped to `blob:` URLs by the preview), else `src`.
3. `locateImage(text, line, src, nth)` scans `![alt](src)` and `<img>` tokens,
   skipping fenced code, inline code and HTML comments, and compares sources
   after decoding entities and percent-escapes. It falls back to the `nth`
   match anywhere if the line no longer holds it.

A size writes `<img src alt width>` (width only; any `height` is dropped so the
aspect ratio holds). `Full` writes `![alt](src)`, wrapping the path in `<...>`
when it contains spaces or brackets. The change is one transaction, so one undo
restores the original. Raw `<img width>` is the only sizing form that renders
sized on both GitHub and VS Code; `{width=}` attributes and `=400x` suffixes
show as literal text on GitHub.

## Testing without a browser

`md-images.ts` imports nothing that needs a DOM, so it bundles for node:
`npx esbuild --bundle --platform=node --format=esm <test.ts> --outfile=out.mjs && node out.mjs`.
`parseMarkdown` from `src/lib/markdown.ts` also bundles and runs under node,
so the preview rewrite can be tested against the real renderer.
