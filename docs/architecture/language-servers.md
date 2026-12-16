---
title: Language servers (LSP bridge and client)
covers: where hover, completion, diagnostics, go-to-definition and references from a real language server come from, what the node bridge does to the messages, and how a code tab attaches
verified: 2026-12-16
---

# Language servers (LSP bridge and client)

Language servers are **opt-in**. Nothing starts on its own: the user starts one
per (kind, folder) from the Language Servers panel or the command palette, and it
lives until Stop or until the node process exits. The browser runs the stock
`@codemirror/lsp-client` (pinned at `6.3.0`); everything that client cannot do is
done by a bridge in `server/index.mjs`.

## Where it lives

| file | symbol / line | what it is |
|---|---|---|
| `server/index.mjs` | `LSP_KINDS` ~4027 | the eighteen kinds, their binaries, download fallback, settings sections and defaults |
| `server/index.mjs` | `lspEffectiveSettings` ~4925, `lspConfigSection` | the settings tree a server is answered from |
| `server/index.mjs` | `lspAnswerServerRequest` ~5293 | answers the server's own requests |
| `server/index.mjs` | `lspSchedulePull` ~5327 | pull-to-push diagnostics, TypeScript 7 only |
| `server/index.mjs` | `lspFromServer` ~5359, `lspFromBrowser` ~5423 | the two directions of the bridge |
| `server/index.mjs` | `lspStart` ~5498, `lspStop` ~5634 | spawn, and shutdown → exit → SIGTERM → SIGKILL |
| `server/lsp-scripts.mjs` | `scriptScope`, `scriptEnvironment`, `scopeAllowed`, `folderPattern` | which Python files get a ty server of their own, and the uv environment for it; used by `lspScriptStart` and `lspScriptBuild` in `server/index.mjs` |
| `server/lsp-custom.mjs` | `customServers`, `customView` | checks the user's start options; what the panel shows of them |
| `server/index.mjs` | `lspWss.on('connection')` ~6403 | the WebSocket data plane and socket takeover |
| `src/lib/lsp-control.svelte.ts` | `startLanguageServer` | the POST, the download confirm, the `gmd:lsp-changed` event |
| `src/components/server/LspPanel.svelte` | | the bottom panel: every workspace's servers (`GET /api/lsp` without `?workspace=`), this workspace's first; Start, Restart, Stop for any of them |
| `src/lib/lsp/client.ts` | `refreshServers`, `lspFor`, `attach` | one `LSPClient` per running server, for the whole page |
| `src/lib/lsp/actions.ts` | `lspDefinition`, `lspReferences` | requests the editor makes itself, 4 s timeout |
| `src/lib/lsp/error-lens.ts` | `errorLens`, `lineHasDiagnostic` | inline diagnostics after the line end |
| `src/lib/lsp/peek.ts` | `peekInline`, `showPeek` | the inline peek under the line, shared by Peek Definition, Find All References and the codelens: an editable nested editor on the left (theme, language, settings-driven gutters and display, and the main editor's keys and find box from `src/lib/editor-core.ts`; Mod+S saves; F12 opens the definition in a tab, Alt+F12 or Mod+click and Shift+F12 re-aim the peek), hits grouped by file on the right; picking a row swaps the left pane, Enter or double-click opens it, F4 / Shift+F4 step through the hits, Tab moves from the list to the code; Escape closes the find box first, then the peek |
| `src/components/server/CodeTab.svelte` | `lspCompartment` | per-tab attach |
| `src/lib/editor-core.ts` | `editingCore`, `editingKeymap`, `editingTheme` | the editing keys (expand / shrink selection, multi-cursor, find, fold, Tab indent), find box and bracket styling shared by the main editor and the peek's code pane; a pane's own keymap goes before `editingKeymap` to win a chord |
| `src/lib/lsp/completion.ts` | `lspCompletion`, `serverCompletionSource` | completion in place of the stock source: resolves the highlighted or accepted item and applies its `additionalTextEdits` (auto-import) with the main text as one undo step; when the server only sends the import on resolve, accept waits for it up to `RESOLVE_WAIT_MS`, and text typed meanwhile is mapped through, never dropped |
| `src/lib/lsp/inlay.ts` | | inlay hints for the visible lines plus 40 either side, 300 ms after typing or scrolling, gated by `editor.inlayHints.enabled` |
| `src/lib/save-participants.ts` | | `editor.formatOnSave` and `editor.codeActionsOnSave` on the `gmd:before-save` event, at most 1.5 s per save |

## The bridge (server)

**Kinds.** `tsgo` is TypeScript 7 (`tsc --lsp --stdio`; a local `tsc` only counts
if `tsc --version` reports 7 or later) and `ty` is `ty server`, the only Python
server (basedpyright was removed, see
[ADR 0008](../adr/0008-ty-is-the-only-python-language-server.md)). The others
are `yaml`, `json`, `dockerfile`, `bash`, `gopls`, `rust-analyzer`, `svelte`,
`html`, `css` (also SCSS and Less), `php` (intelephense), `lua`, `clangd` (C and
C++; downloads through `uvx --from clangd`), `jdtls` (Java), `toml` (taplo),
`terraform` and `perl` (Perl Navigator). `lua`, `terraform`, `toml`, `gopls`,
`jdtls` and `rust-analyzer` are PATH only (`toml` because the npm `@taplo/cli`
build has no language server in it; the current `jdtls` snapshot needs Java 25). `rust-analyzer` and `jdtls` are
`explicitOnly`: never offered for an open file, started from the palette or
the panel, because each costs seconds and hundreds of MB. `jdtls` gets its
`-data` index folder from `argsFor(folderAbs)`, one per project under
`~/.cache/gh-md-editor/jdtls/`. Resolution is `<folder>/node_modules/.bin`,
then `PATH`. When neither has it, `POST /api/lsp` answers `409 {needsDownload,
command}` with the `npx` or `uvx` line it would run, and the browser asks before
retrying with `allowDownload: true`.

**Routes.** `GET /api/lsp` lists servers with resident memory of the whole
process tree; `POST /api/lsp {kind, folder, allowDownload?}` starts one (a second
POST for the same kind and folder gets the running entry); `DELETE
/api/lsp?id=` stops it. The WebSocket upgrade on `/api/lsp?id=` carries one
JSON-RPC body per text message, with the same auth as `/api/pty`. A remembered
autostart entry for a kind the registry no longer has is skipped when the
workspace settings are read, and dropped on their next write; a stored
`servers.<kind>` block or a settings.json key for such a kind is kept and never
read. A `POST` naming one answers `400 unknown kind`.

**`initialize` patching.** The first `initialize` is forwarded with
`workspace.configuration` and `workspace.workspaceFolders` forced on, the served
folder as the only workspace folder, and `textDocument.diagnostic` **deleted**,
because ty stops pushing diagnostics when the client advertises pull support. Later attaches get the cached result and their `initialized` is
swallowed: a server accepts only one `initialize`.

**Server requests are answered by the bridge,** because the stock client refuses
all of them. `workspace/configuration` is answered from the server's effective settings tree,
built in this order: the kind's defaults, values the bridge derives for the
folder (ty's Python interpreter), the settings.json sections the kind
lists, the user's start options for the kind, then the workspace's own store. A dotted section walks the tree; a
missing key gets `null`. Saving a settings file through the editor re-sends the
tree with `workspace/didChangeConfiguration`; an edit made outside the editor
reaches the server on the next such save or a restart;
`workspace/workspaceFolders` gets the root; registration and progress requests get
`null`. `workspace/applyEdit` and `window/showMessageRequest` are forwarded to the
browser.

**Pull to push, TypeScript 7 only.** TS 7 answers only `textDocument/diagnostic`;
the client only renders `textDocument/publishDiagnostics`. For `tsgo`, 400 ms
after a `didOpen` or `didChange` settles, the bridge sends its own pull (ids
`bridge-<n>`) and turns the result into a push. ty also advertises
`diagnosticProvider`, but it pushes as well, so pulling for it would show every
diagnostic twice.

**Gitignore filter.** At start the bridge lists ignored directories with `git
ls-files --others --ignored --exclude-standard --directory`. Results of
definition, declaration, type definition, implementation, references and
workspace symbol requests drop locations inside them, and pushed diagnostics for
ignored files are dropped. A definition that would filter down to nothing keeps
its original answer. This filter is the only thing that keeps ignored folders
out: the bridge sends no server an exclude list, and a server's own exclude
setting is no guarantee it stops indexing a folder. An ignored folder with a file
open under it is not filtered (`lspUriIgnored`): the user is working there.
Only folders strictly below the server's folder count; when the server's folder
is itself inside an ignored folder, git refuses the listing (exit 128) and
nothing is filtered.

**Socket takeover.** One socket per server. A newer attach closes the older one
with code **4000**; the bridge first sends `didClose` for every document the old
socket had open, so the new one starts clean. The server process never notices.
A server that exits closes its socket with 4001.

**Python files with a server of their own.** A file in
`teaching-exercises/<topic>/<exercise>/` gets a ty server rooted at that exercise,
whichever workspace is open. ty does not check files outside its root, and gives a
script with a `# /// script` header (PEP 723) no first-party roots, so the bridge
sends both as absolute paths: `environment.root` (the folder and its `snapshot/`)
and `environment.python` (the environment uv builds for the header, in uv's cache;
nothing is written beside the script). A file without a header, such as one under
`snapshot/`, borrows the header of the exercise's script.

- Exercises also get two `src` settings. ty takes the nearest parent
  `pyproject.toml` as its project and skips what git ignores there, and exercises
  live in an ignored `tmp/`. Definition and hover still worked, but references
  missed the exercise's own files, the class definition among them.
  `respect-ignore-files: false` brings the files in; `include`, the exercise
  folder as an absolute pattern, keeps the project's other folders out. Both
  replace the user's own values; the user's `rules` and `src.exclude` are still sent.
  A lone script does not get them: its folder can be a whole home.
- `folderPattern` escapes the folder for `include`. ty rejects a pattern with a
  bare space, `(` or `@` in it, then fails to load the project; an unescaped `*`
  would match a sibling exercise.
- Not covered: ty adds the lists of a parent's `[tool.ty.src]` to the ones sent
  here. A parent `include` lets that folder back into references, and a parent
  `exclude` that covers the exercise hides its files again; a `!` pattern in a
  sent `exclude` does not undo it. A `ty.toml` in the exercise folder does, because
  ty then takes the exercise as its project. Its `[[overrides]]` work with the
  settings above. A `pyproject.toml` there works only with a `[tool.ty]` table
  when the parent has one.
- The build never blocks the editor. A start waits at most `LSP_SCRIPT_WAIT_MS`
  for it; after that the server runs without packages, its status reads
  "installing packages for ...", and missing-import reports are held back. ty reads
  its environment only at start and ignores a later settings push, so the server
  is replaced when the build ends. Saving a changed header builds again.
- No uv, no network or a failed build: local imports still resolve, the missing
  packages are reported, and the status bar says "packages not installed" with
  the reason. Restart tries again at once.
- `python.scriptEnvironments` is `exercises` (default), `all` (every script with a
  header) or `off`. Building can run a package's code, so it is read from the
  user's `settings.json` only, never from the workspace. Exercises also need
  `exercises.enabled`.
- Servers stay opt-in: one starts by itself only if ty was turned on before, in
  any workspace. One the user stopped stays off until started by hand, or until
  the IDE's server restarts.
- At most `SCRIPT_SERVERS_MAX` (3) run at once; the one unused longest makes room,
  those with no open file first. The idle timer counts from its last open file,
  not from the socket, because an open page keeps a socket to every server.

**Spawn.** `lspStart` is the one place where a server's command line and
environment are put together, just above its `spawn` call. Anything added per
language belongs there.

**Start options.** `gh-md-editor.languageServers` in the user's `settings.json`
adds to one kind's start:

```json
"gh-md-editor.languageServers": {
  "ty": {
    "env": { "TY_LOG": "debug" },
    "settings": { "ty.configuration": { "rules": { "import-not-found": "ignore" } } }
  },
  "terraform": { "args": ["-log-file=/tmp/terraform-ls.log"] }
}
```

- The key is read with `readUserSettings()` only, so a project's
  `.vscode/settings.json` cannot set it.
- `args` go after the built-in ones. Flags that pick the transport (`--stdio`,
  `--socket`, `--port` and the like) are dropped: the bridge talks over stdin and
  stdout. A server may refuse arguments: `ty server` takes none.
- `env` wins over the server's own environment and the Go toolchain picker. The
  panel and the log show names, never values.
- `settings` use their settings.json names and must start with one of the kind's
  `sections`. `terraform` and `clangd` (`settingsAtInit`) take settings only in
  `initializationOptions`, so theirs go there under any name.
- A value that cannot be used is left out and named in the server's log and in
  `customProblems` of `GET /api/lsp`; the server still starts.
- `args` and `env` apply at the next start. The panel tags a server whose options
  changed with "restart to apply options".

## The client (browser)

`client.ts` fetches `GET /api/lsp` once on load and again on every
`gmd:lsp-changed` window event. A socket closed with 4000 marks the connection
*evicted*: it stays off until this window is used again (focus, or a start or
stop in the panel), because retrying on a timer would evict the other window in
turn, forever. Any other close retries after 3 s.

`lspFor(path)` picks the server whose folder holds the file and whose kind
matches the extension, deepest folder winning. A gitignored file is served like
any other; a server only gets `didOpen` for files the user opens, so this never
makes it index an ignored folder. `CodeTab.svelte` reconfigures `lspCompartment` with the
returned extension (completion, hover, signature help, `serverDiagnostics()`,
Error Lens), skips read-only and untitled tabs, and clears lint state when the
server goes away, since that state lives outside the compartment.

**Fallbacks.** Go-to-definition and Peek ask the server first; an error, a
timeout or an empty answer falls through to the older heuristics (same file,
then the imported module, then `/api/defs`). Find References does the same with
`/api/refs`, which is ripgrep. A peek of references
always includes the definition: `withDefinition` in `peek.ts` adds it when the
server's list lacks it, and `definitionInGrace` limits the wait for it. Only the editor-initiated requests in
`actions.ts` fall back; hover and completion simply show nothing.

**Error Lens** draws the most severe diagnostic of each line after its end over a
faint line tint, hints excluded, reading what `@codemirror/lint` already holds.
Inline blame hides on a line that has a diagnostic, since both draw in the same
place.
