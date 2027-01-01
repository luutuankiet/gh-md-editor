---
title: The server HTTP surface
covers: where an API handler lives in server/index.mjs, how paths are made safe, how symlinks are classified, and how secrets in settings.json are kept from the page, and how sign-in works with --auth
verified: 2026-12-23
---

# The server HTTP surface

`server/index.mjs` is **close to 8,000 lines**, roughly 360 KB, and holds around sixty
`apiXxx` handlers: nearly the whole HTTP surface of the server IDE. The exercise and
chat list routes are in `server/exercises.mjs`, see
[Exercises, grading and chat](exercises.md). It is published to
npm **unbundled**, so what you edit is literally what users execute.

**Never read this file whole.** At roughly 90,000 tokens it is the single most
expensive read in the repository. Grep the handler name instead and read the
range around it.

## Line anchors

Starting points, not addresses. Jump roughly there, confirm by what the code says,
and if a range is off by more than a screen, fix the number here and re-date this
page.

| symbol | line | what it is |
|---|---|---|
| `resolveSafe` | 217 | the path jail every handler funnels through |
| `apiTree` | 314 | the explorer tree |
| `apiBrowse` | 395 | directory listing for the workspace browser |
| `commitTemp` | 597 | the atomic-save write path |
| `apiDownload` | 813 | zip export, walks a subtree |

## `resolveSafe` is a lexical jail, not a real one

It is built on `path.resolve`, never `realpath`. It stops `../` traversal by
string arithmetic and nothing else. Two consequences that read as bugs and are
not:

- **An absolute path bypasses it by design.** The server is single-user on a
  trusted network; the jail exists to stop a malformed relative path, not an
  adversary.
- **It cannot see through a symlink**, because resolving links is exactly what it
  does not do. Anything that needs the real target must call `realpath` itself —
  which is why `commitTemp` does, and why it has to.

## Symlink policy is uniform at the boundary

`readdir` reports `lstat` types, so before v0.25.7 a symlinked directory arrived
at the client as a third entry shape the explorer had no branch for. The fix was
placed **entirely server-side**, at the boundary, and required zero client change:

- `apiTree` and `apiBrowse` classify a link by **what it points at** and emit
  `dir` or `file` plus a separate `link: true` flag.
- `commitTemp` resolves the final hop before `rename`. Renaming onto a link
  **replaces the link** and loses the edit silently — see
  `docs/traps/SAVING_A_FILE_THROUGH_A_SYMLINK_SILENTLY_LOSES_THE_EDIT.md`.
- `apiDownload` resolves the *selection* but the walk still refuses links met
  along the way, so a loop or an out-of-workspace escape cannot be zipped.
- All five ripgrep spawns pass `--follow`.

The client gates almost every behaviour on `type === 'dir'` — chevron, expand,
arrow keys, paste target, terminal-here, zip. Collapsing the third shape at the
server fixed all of them at once. That is the pattern to repeat: **normalise the
shape where it enters, not at each of twenty consumers.**

## settings.json: read per workspace, written one key at a time

`collectSettings` reads every `settings.json` the editor honours, in order:
VS Code's user files, `~/.config/gh-md-editor/settings.json`, then the
`.vscode/settings.json` of the workspace named by `?workspace=` (the browser's
`?folder=`, resolved like the language server endpoints), **not** of the served
root. A server rooted at `~/dev` with `~/dev/app` open reads
`~/dev/app/.vscode/settings.json`. `GET /api/lang-associations` and
`GET /api/settings` both build on it.

`PUT /api/settings` writes only the user file or that workspace file, chosen by
`scope`, and only the keys in `SETTINGS_KEYS`. It goes through `jsoncSetKey`, a
small JSONC editor that replaces one top-level value or inserts or removes one
member and leaves every other byte alone, then re-parses its own output and
refuses to write if the result does not hold exactly the requested value.
`POST /api/settings/file` creates either file as `{}` and returns its path; the
user file is outside the workspace and opens through the normal absolute-path
rule above.

## Signing in with `--auth`

`authorized` accepts the token from the query, the `x-auth-token` header or the
`gmd_token_<port>` cookie. Without one:

- **A page load** (`isPageLoad`: a GET outside `/api/` that accepts HTML) gets 401 with
  `SIGN_IN_PAGE`. The page posts the token to `/api/sign-in` and reloads, so the whole
  address survives, with the part after `#` that never reaches the server.
- **Everything else** gets 401 with JSON.

The cookie lasts 90 days, and `rememberSignIn` renews it on every page load. A page
opened with `?token=` is redirected to the same address without it. Starting the server
with another token ends every sign-in.

## Secrets in settings.json

*verified: 2026-12-22*

`sync.password` and `learnerSearch.apiKey` are secrets. The page never gets their
values from a settings route, only whether one is set: `sync.passwordSet`,
`learnerSearch.apiKeySet` (`/api/sync/settings` calls it `passwordSet`).

**A new secret must be registered in two places** in `server/index.mjs`:

| place | protects |
|---|---|
| `SECRET_KEYS` | `GET /api/settings` and `GET /api/lang-associations`, for every settings file |
| `redactSettings()` | `GET` and `PATCH /api/teach/settings`; it names each key itself and does not read `SECRET_KEYS` |

Missing either one sends the secret to the page with no error. Both match the
flat key only: `"sync": {"password": "..."}` is not recognised, neither as a
setting nor as a secret.

- **Parse errors carry only a line number.** `JSON.parse` quotes the text around a
  mistake, which can be the secret, so `parseJsonc` replaces its message. Never
  pass on a raw `JSON.parse` message for a settings file.
- **The user file is owner-only.** `commitTemp` sets mode 600 whenever it writes
  that file, and `POST /api/settings/file` creates it so. A file made by hand keeps
  its mode until the IDE next writes it.
- **The file itself is not hidden.** Opening `settings.json` in the editor shows
  every secret in it.

## Search and ignored files

`/api/search` respects `.gitignore` unless `ignored=1` is sent (the
"Include git-ignored files" checkbox in `SearchPanel.svelte`, persisted under
the localStorage key `ghmd.searchIgnored`). Then `apiSearch` adds
`--no-ignore-vcs`, which lifts git rules in the root and in every nested repo
but still honours `.ignore` and `.rgignore`, so a folder can be kept out of
search for good. Because a wide-open scan can be expensive, that mode also
excludes `node_modules` (unless the include glob names it), caps rg at 4
threads and kills it after 30 s, reporting `truncated`. The exclude glob is
pushed **after** the user's globs because rg lets the last matching glob win.
Quick open and `/api/defs` still respect `.gitignore`. The quick open folder
picker (`/api/quickopen?dirs=1`) is the exception: it lists with
`--no-ignore-vcs` and the same heavy-folder excludes, so a gitignored folder
such as `tmp/<topic>` can be picked and opened as a workspace.

## The workspace root is the ignore boundary

A workspace opened on a folder its enclosing repo ignores (`<repo>/tmp/<topic>`
with `tmp/` in the repo's `.gitignore`) behaves as a project of its own.
`wsIgnoredByParent(wsAbs)` in `server/index.mjs` asks git once, from the
workspace's parent, whether the workspace itself is ignored (cached 10 s). When
it is:

| feature | what changes |
|---|---|
| explorer (`/api/tree`) | the client sends `ws=<folder>`; `git check-ignore` runs with `GIT_CEILING_DIRECTORIES` at the workspace's parent, so nothing is dimmed except inside nested repos |
| search, quick open, `/api/defs` | rg gets `--no-ignore-parent`; the workspace's own `.gitignore` files and nested repos' rules still apply |
| source control (`/api/git/repos`) | no climb to the enclosing checkout: nested repos are listed, otherwise "no repository" |

Without this the explorer dimmed every row (git reports everything under an
ignored folder as ignored), source control showed the enclosing repo's whole
status, and a pattern in the enclosing `.gitignore` (`*.csv`) hid files from
search. A workspace that is not ignored gets `false` and behaves as before,
including a subfolder workspace, where the repo's rules keep applying. The
explorer does not apply the workspace's own `.gitignore` (git has no repo to
read it from there); search and quick open do. Language servers use their own
mechanism, see `language-servers.md`.

## Replace addresses the results on screen

`POST /api/replace` (`apiReplace` in `server/index.mjs`) never re-runs the search. The client sends the exact matches it is showing, by line and UTF-16 column, and the server re-finds each one with a JS regex built from the same query and options. A match whose span no longer lines up (the line was edited since the search, or Rust and JS regex disagree on the pattern) is counted as skipped, never written. Files are written one at a time through `commitTemp`, so symlinks and CRLF line endings survive, and a file that is not valid UTF-8 is refused. The client's preview uses a twin of the replacement rules in `src/lib/search-replace.ts`; change both together. After a replace the panel fires `gmd:git-refresh`, because no focus event follows a write the window made itself: clean open tabs reload, dirty ones get the "changed on disk" banner.

## The search editor writes lines, guarded by their shown text

`POST /api/edit-lines` (`apiEditLines` in `server/index.mjs`) takes `{files: [{path, lines: [{line, from, to}]}]}` from the search editor tab (`src/components/server/SearchEditorTab.svelte`). `from` is the line's text as the search showed it; a line whose text on disk is no longer `from` is skipped, never overwritten. Each file's reply carries `skippedLines: [{line, reason}]` (changed on disk, file now shorter, a line break in `to`, malformed), which the tab lists in its summary. Line endings, CRLF and a missing final newline included, are kept, and the write goes through `commitTemp`.

The server is only half of it. A file open in a tab never reaches this endpoint: the search editor puts the lines into that tab's buffer through `src/lib/lsp/doc-share.ts` (`tabText`, `setTabText`) after checking them against the buffer, and saves through the tab's own save (`saveViaTabAndWait`, which is `saveTab` with its mtime conflict check). A tab that already had unsaved edits gets the lines but is not saved, so nothing the user did not ask to write reaches disk.

Unsaved result edits survive a tab switch and a reload: the editor is destroyed on every switch and searches again on mount, so on destroy it stores them in the tab view state (`edits` in `src/lib/tab-view-state.svelte.ts`) and the next search lays each one back onto the line with the same path, line number and original text. Edits the new results do not show stay held, still count as unsaved and are still written by Apply; only Discard drops them.

## Scope is a parameter, never a re-derivation

`?folder=` is the anchored workspace, root-relative, empty string meaning the whole
served root. `src/components/App-server.svelte` derives it once (around line 59)
and it is authoritative. Anything that searches must **receive** it.

The three lookup endpoints — `/api/defs`, `/api/refs`, `/api/refcounts` — all take
`path=<scope>`. Before v0.25.8, `/api/defs` sent no path at all and so answered
go-to-definition from the whole served root, returning symbols out of sibling
checkouts; `refs` and `refcounts` guessed the workspace from the open file's first
path segment, which is right only when the workspace sits exactly one level below
the served root.

One call site is still unscoped: `src/components/server/MergeTab.svelte:510`
renders `<CodeTab>` with `gitPath=""` and **no `folder`**, so its lookups fall back
to `'.'`.

## The git graph: search, paging, keyboard, compare

*verified: 2027-01-01*

The graph tab (`src/components/server/GitGraphTab.svelte`, see
[Git graph tab](git-graph.md)) gets its rows and search from `/api/git/log`
(`apiGitLog()` in `server/index.mjs`).

- **Highlight is the default and never changes the list.** It asks
  `/api/git/log?find=1` with the same filters and gets `{matches: [{sha, index}],
  total, unreachable}`: `index` is the position in the unfiltered `--topo-order`
  walk, and `unreachable` is a sha that exists but that no ref contains. A match
  below the loaded rows is reached by loading every row above it, because lanes
  are computed from the top; past `ASK_ABOVE` rows the graph asks first.
  The points below about flat lists and `shaMatch` are about Filter mode.
- **`ref` and `scope` choose where the walk starts** (`graphScope()`). `ref` is
  repeated and takes full names (`refs/heads/main`); `scope=local` is every local
  branch and HEAD; neither means `--all`. An unknown name gives 400, so none can
  be read as an option. Names go to git on stdin. The same fields can be sent as
  a form body with POST, because hundreds of branches do not fit in a URL.
- **With a scope, `find=1` also returns `hidden` and `hiddenTotal`**: matches that
  the chosen branches do not hold, as `{sha, date, subject, branch, others}`.
  `branch` is the one to offer, `others` says that more contain it. The list
  stops at 1,000; the count does not. `mainline=<full name>` makes that branch
  the first choice, and on a first page it also returns `mainEntry`, where that
  branch's first-parent path enters the shown commits (empty when it never does).
- **Rows carry `fullRefs` beside `refs`**, in the same order (`refs/heads/feature/a`
  for `feature/a`), so a badge goes by ref type and not by a slash in the name.
- **Another panel's commit is a request to the open graph** (`goTo`), not a new
  graph, so the loaded rows stay.
- **Search runs in git, not in the browser.** The box parses `message:`,
  `author:` and `path:` (quoted values allowed; plain text is a message match,
  and a lone hex word is also tried as a sha). The server passes each value as
  one argv element (`--grep=<v>`, `--author=<v>`) or after `--` for a path, with
  `--fixed-strings --regexp-ignore-case`, so `feat(` is literal and no value can
  become a flag. Values over 500 characters, or a filter git rejects, give 400.
  A `sha` param pins the matching commit on top of the first page (`shaMatch`).
- **A path search keeps lanes; message and author searches draw a flat list.**
  With a path the server adds `--parents`, so `%P` holds rewritten parents and
  the lanes stay connected. Message and author matches have no rewriting, so
  the client drops the lanes rather than draw edges to commits not in the list.
- **Paging is offset-based.** Pages are 400 commits (`PAGE`); the client counts
  what it fetched and sends it as `skip`, and `--topo-order --all` over the same
  refs returns the same order, so pages join. Scrolling near the end, walking
  off it with the keyboard, or the "Load 400 more" row fetches the next page,
  and the lanes are recomputed over the whole list. A refresh re-reads every
  loaded row. A `loadToken` drops a response that a newer search or refresh has
  replaced.
- **Keyboard: the list is one tab stop.** Rows are `tabindex="-1"` and the
  `.rows` listbox owns the keys: arrows, Page Up/Down, Home/End move the
  selection; Enter opens details, and on an open commit the first file's diff;
  `/` focuses search; `h` jumps to HEAD; Shift+F10 or the ContextMenu key opens
  the row menu, which then takes focus and walks with the arrow keys. Escape
  peels one layer: menu, then compare, then details.
- **Compare is drawn in the graph's own details pane.** "Select for Compare"
  marks a base (badge on the row, pill in the header); "Compare with Selected"
  or "Compare with HEAD" calls `/api/git/compare?mode=direct` and shows the file
  tree there, with a swap button. A file click opens a diff of base and head.

### Lines, main-only and branch comparison

*verified: 2027-01-01*

`src/lib/git-graph.ts` lays out commits and names their lines. A line is a path
of first parents. What it draws for a row depends only on that row and the rows
above it, so loading a page never moves or recolors a row already on screen.
Facts that a later page may change are marked in `final`.

Columns and colors follow four rules:

- **A freed column rests for 3 rows** (`COLUMN_REST_ROWS`) before a new line may
  take it. Column 0 belongs to main only.
- **Color belongs to the line.** A new line avoids the colors beside it. With more
  than 8 lines side by side colors repeat, but never that of the previous line in
  the same column.
- **A curve to a first parent has the commit's own color; a merge curve has the
  color of the line it takes in**, reserved colors included.
- **A merge curve into a line not known yet keeps a free color for good.** It is
  known when the parent is the next commit of main, HEAD's commit merged by main,
  or a commit that a lane already leads to. The usual unknown case is an older
  main commit merged into a branch: main's rows in between are not read yet, so
  nothing says that the commit is on main. `joins` names the real line once its
  row is loaded, but the curve is not recolored.

All three endpoints take `repo`, and return commits in the `/api/git/log` shape
plus `at` (commit time in seconds). `truncated` means there is another page.

- **`/api/git/mainline?base&skip&limit`** is `git log --first-parent <base>`.
  Send the returned `resolved` sha as `base` for the next page, so a branch that
  moves in between cannot shift the rows.
- **`/api/git/merged?sha&skip&limit`** is exactly `git log M^1..M`, so the merge
  itself is the first entry. An octopus merge returns one list for all its
  branches; `parents` has their tips. Any other commit gives 400.
- **`/api/git/contains?sha&base`** returns the `branches` that hold a commit and
  `reached`, its way into `base`: `direct` (on the first-parent path, which
  includes fast-forward and squash), `merge` (with the merge commit), `none`, or
  `unknown` when the history is too large to read. Without `base` it is null.
- **`/api/git/compare`** also returns `mergeBase`, `unrelated` (no shared
  history; the files are then a direct diff), and `baseCommits`, what only the
  base has. Those follow first parents unless `baseLog=all`, so they can be fewer
  than `behind`. `commitTimes` matches `commits` by index. With `mode=direct`
  no split point is looked up and these fields stay empty.

## The general rule

The server owns normalisation. When a filesystem concept has more shapes than the
client has branches, collapse it at the handler — and pass scope down explicitly
rather than letting each consumer infer it, because every consumer will infer it
slightly differently.
