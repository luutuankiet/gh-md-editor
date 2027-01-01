# Documentation

Every page here is written for a maintainer six months from now who opened
exactly this file from a search result and has nothing else loaded.

This index is generated. Run `scripts/gen-docs-index.sh` after adding or
renaming a page; `--check` fails if it is stale.

<!-- BEGIN GENERATED INDEX -- edit the pages, not this block -->

## Where things live

One page per area of the system. Read before going looking for where
something is implemented.

| page | covers | verified |
|---|---|---|
| [Branch compare panel (server mode)](architecture/branch-compare.md) | how the compare sidebar picks its default base, the filterable ref pickers, the commits-in-range list and how a commit opens in the graph tab, and how renames travel from the file list to the diff tab | 2027-01-01 |
| [dbt support (server mode)](architecture/dbt.md) | what the opt-in dbt features do and how to turn them on, which dbt versions work, the two engines (dbt-core python bridge and Fusion), where each feature lives in the code, its HTTP routes, and the measured speed | 2026-12-09 |
| [Exercises, grading and chat (server mode)](architecture/exercises.md) | which files find teaching-exercises folders, remember what was open, delete an exercise safely, grade a solution, and draw the Exercises sidebar, the Exercises home tab (its page menu and page addresses, lesson cards, skills list, archived copies with restore) and the Chat view of the right panel; the settings that turn them on; how folders are ignored and this host's cloud rows removed; how an exercise is done on another computer while its own is down, and how that work is merged back; and the rules a change must not break | 2027-01-01 |
| [External links (server mode)](architecture/external-links.md) | how every external URL leaves the IDE through one function, what Cmd-click, Shift-click and right click do on every kind of link, which clicks the global click listener takes over, the gh-md-editor.links.openIn setting, where Firefox puts a Shift- or Cmd-clicked link, how terminal and chat links that wrap over several rows or name another workspace open in this window, how an incoming link to a folder reveals it in the explorer, and what a heading anchor or a link to another file does in the markdown preview | 2026-12-22 |
| [Focus timer](architecture/focus-timer.md) | which file owns the timer's rules, storage, sync and pages; how often a host asks the sync service and why; how hosts tell each other to look; how recorded hours travel; where logged time, the tab title and the end of a timer show | 2026-12-25 |
| [Git graph tab (server mode)](architecture/git-graph.md) | where the graph's layout, drawing and tab behaviour live, and the rules that keep loaded rows still, lines visible over rows, and an open graph from reloading | 2027-01-01 |
| [Keyboard shortcuts (server mode)](architecture/keybindings.md) | the gh-md-editor.keybindings setting and its entry shape, the cross-OS mod key and the mac field, how entries from several settings files add up, the when-clause subset, where the resolver lives and who reads it, live rebinding of editor keys, the Keyboard Shortcuts tab, and which keys stay fixed and why | 2026-12-29 |
| [Language servers (LSP bridge and client)](architecture/language-servers.md) | where hover, completion, diagnostics, go-to-definition and references from a real language server come from, what the node bridge does to the messages, and how a code tab attaches | 2026-12-18 |
| [Learner search (server side)](architecture/learner-search.md) | which module owns collecting, ranking and embeddings for the search over exercises, roadmaps and skills; keyword search versus meaning search; the vector cache and what makes an item be sent again; retries and states; the saved copies of roadmaps and of other hosts' exercises; exactly what text leaves the host and what is stripped first; the learnerSearch settings; known limits | 2027-01-01 |
| [The Map (server mode)](architecture/learning-map.md) | where the Map's data, layout, canvas, side panels, addresses, keys and saved settings live; how the one tree from domain down to exercise is formed from written links, counted links and guesses; the guesses file, how to install it, and what happens to a broken one | 2027-01-01 |
| [Markdown images (server mode)](architecture/markdown-images.md) | how a pasted or dropped image is named, uploaded and referenced, how relative images load in the preview, and how the hover size toolbar finds and rewrites the source token | 2026-12-13 |
| [Release and delivery](architecture/release-and-delivery.md) | which manifest publishes what, what a v* tag triggers, and how a running server upgrades itself | 2026-08-20 |
| [Personal roadmaps (server mode)](architecture/roadmaps.md) | where roadmaps, progress, exercise links and daily check-ins live; the local routes and their shapes, including PATCH ops; skill map marks (the `skills` progress route, null to clear, reading them back); the local folder store versus the sync service store; the copy of cloud roadmaps kept on this computer and where edits are set aside; how the learner view (claimed, mastery, review boxes, rusty, readiness, aim, suggestions) is computed and why it exists twice; the brief CLI and route, its flags and its offline limit; the activity route; topic.json; the shared agent prompts and which skill each names; known gaps | 2027-01-01 |
| [The server HTTP surface](architecture/server-http-surface.md) | where an API handler lives in server/index.mjs, how paths are made safe, how symlinks are classified, and how secrets in settings.json are kept from the page, and how sign-in works with --auth | 2026-12-23 |
| [Source-line mapping and reveal-counterpart](architecture/source-line-mapping.md) | how a preview element knows which markdown line produced it, and why the panes do not scroll together | 2026-08-20 |
| [Tab lifecycle and per-tab view state](architecture/tab-lifecycle-and-view-state.md) | why state kept in a tab component disappears when you switch tabs, and where to put it instead | 2026-12-22 |
| [Two shells, one source tree](architecture/two-shells-one-repo.md) | which components belong to the browser editor, which to the server IDE, and why a change in src/lib touches both | 2026-08-20 |

## Traps

Failure modes that produce no error message, indexed by the symptom you
would observe. Read before debugging behaviour that is wrong but not
crashing.

| symptom | page | area | verified |
|---|---|---|---|
| Option+Arrow rings the bell and inserts a stray D or C instead of moving by word | [ALT_ARROW_TYPES_A_LETTER_IN_THE_TERMINAL_INSTEAD_OF_MOVING_BY_WORD](traps/ALT_ARROW_TYPES_A_LETTER_IN_THE_TERMINAL_INSTEAD_OF_MOVING_BY_WORD.md) | terminal / xterm.js | 2026-08-20 |
| the file is committed and on disk, but users report the command is not found | [A_FILE_IS_IN_GIT_BUT_MISSING_FROM_THE_NPM_TARBALL](traps/A_FILE_IS_IN_GIT_BUT_MISSING_FROM_THE_NPM_TARBALL.md) | npm packaging | 2026-08-20 |
| The chat pane's scroll up, scroll down and jump-to-newest buttons do nothing, usually after a page reload on a long chat | [A_FULL_SCREEN_CHAT_IGNORES_THE_SCROLL_BUTTONS_AFTER_A_RELOAD](traps/A_FULL_SCREEN_CHAT_IGNORES_THE_SCROLL_BUTTONS_AFTER_A_RELOAD.md) | terminal / pty replay | 2026-12-22 |
| I indexed a markdown file by heading and the list has entries that are not headings | [A_MARKDOWN_HEADING_INDEX_CONTAINS_LINES_THAT_ARE_NOT_HEADINGS](traps/A_MARKDOWN_HEADING_INDEX_CONTAINS_LINES_THAT_ARE_NOT_HEADINGS.md) | repository conventions / searching | 2026-08-20 |
| my scroll handler is registered but never runs, and the saved position is always zero | [A_SCROLL_LISTENER_NEVER_FIRES_AT_ALL](traps/A_SCROLL_LISTENER_NEVER_FIRES_AT_ALL.md) | Svelte effects / diff view | 2026-08-20 |
| driving the editor from a script, the caret lands one line below where I clicked | [A_SYNTHETIC_CLICK_PLACES_THE_CARET_ONE_LINE_OFF](traps/A_SYNTHETIC_CLICK_PLACES_THE_CARET_ONE_LINE_OFF.md) | browser verification | 2026-08-20 |
| I reload the browser and one kind of tab is gone, while every other tab came back | [A_TAB_DISAPPEARS_ON_BROWSER_RELOAD](traps/A_TAB_DISAPPEARS_ON_BROWSER_RELOAD.md) | session persistence | 2026-08-20 |
| git asks for a username and password in the integrated terminal, but the same command works in Terminal.app | [GIT_ASKS_FOR_A_PASSWORD_IN_THE_TERMINAL_BUT_NOT_IN_TERMINAL_APP](traps/GIT_ASKS_FOR_A_PASSWORD_IN_THE_TERMINAL_BUT_NOT_IN_TERMINAL_APP.md) | terminal / macOS keychain | 2026-08-20 |
| a search under src/ returned an enormous unreadable blob and I have no idea what matched | [GREP_ON_SRC_DUMPS_MEGABYTES_OF_ONE_LINE_SVG](traps/GREP_ON_SRC_DUMPS_MEGABYTES_OF_ONE_LINE_SVG.md) | repository layout / searching | 2026-08-20 |
| I saved a file, the editor reported success, and the change is not on disk | [SAVING_A_FILE_THROUGH_A_SYMLINK_SILENTLY_LOSES_THE_EDIT](traps/SAVING_A_FILE_THROUGH_A_SYMLINK_SILENTLY_LOSES_THE_EDIT.md) | server save path | 2026-08-20 |
| the scroll position drifts a little further down the file each time I reopen the tab | [SCROLL_POSITION_WALKS_FURTHER_DOWN_THE_FILE_EVERY_TIME_YOU_REOPEN_A_TAB](traps/SCROLL_POSITION_WALKS_FURTHER_DOWN_THE_FILE_EVERY_TIME_YOU_REOPEN_A_TAB.md) | tab view state / CodeMirror | 2026-08-20 |
| after git pull the dev server page never gets past its loading skeleton, and the network tab shows a 500 for a src/lib file | [THE_DEV_APP_HANGS_ON_ITS_SKELETON_AFTER_PULLING](traps/THE_DEV_APP_HANGS_ON_ITS_SKELETON_AFTER_PULLING.md) | dev environment / Vite | 2026-11-12 |
| The Outline panel shows one or two unrelated rows for a file that clearly has structure | [THE_OUTLINE_SHOWS_ONE_STRAY_ROW_FOR_A_WHOLE_FILE](traps/THE_OUTLINE_SHOWS_ONE_STRAY_ROW_FOR_A_WHOLE_FILE.md) | code outline | 2026-11-29 |

## Reference

Simply true, and expensive to re-derive.

| page | summary | verified |
|---|---|---|
| [Releasing](reference/releasing.md) | the screenshots a release of the web IDE needs, where they go and how they are checked | 2027-01-01 |
| [Stack choices and the numbers behind them](reference/stack-choices.md) | what each layer is, and the measured evidence that picked it over the obvious alternative | 2026-08-20 |
| [What the teach-ide extension shares with this repo](reference/teach-ide-extension.md) | which files and data formats the VS Code extension teach-ide copied from here, and what to update there when one of them changes | 2027-01-01 |
| [Terminal key chords and their byte sequences](reference/terminal-key-chords.md) | the escape sequences the integrated terminal sends for line-editing chords, and the prior art they come from | 2026-08-20 |
| [Terminal ownership and workspace scope](reference/terminal-ownership-and-workspace-scope.md) | where a new terminal starts, and how the panel decides which shells belong to the open workspace | 2026-12-26 |

## Decisions

Why the repo is the way it is. A merged decision is immutable -- supersede
it with a new one rather than editing it.

- [No coupled scroll between the editor and the preview](adr/0001-no-coupled-scroll-between-editor-and-preview.md)
- [A broken worktree link is detected and blocked, never repaired](adr/0002-worktree-links-are-detected-never-repaired.md)
- [One git repository anchor, chosen once, shared by every panel](adr/0003-one-git-anchor-shared-by-every-git-panel.md)
- [A published documentation catalogue replaces the private journal](adr/0004-a-published-docs-catalogue-replaces-the-private-journal.md)
- [References come only from the language server](adr/0005-references-come-only-from-the-language-server.md)
- [Language server settings live outside the project](adr/0006-language-server-settings-live-outside-the-project.md)
- [No VS Code extension host, for now](adr/0007-no-vscode-extension-host-for-now.md)
- [ty is the only Python language server](adr/0008-ty-is-the-only-python-language-server.md)
- [dbt runs in the project's own Python, started only on request](adr/0009-dbt-runs-in-the-projects-own-python.md)
- [The skill map is learner data, with a starter copy in the package](adr/0010-the-skill-map-is-learner-data.md)
- [Learner data syncs entry by entry, through a ledger beside the files](adr/0011-learner-data-syncs-entry-by-entry.md)

<!-- END GENERATED INDEX -->
