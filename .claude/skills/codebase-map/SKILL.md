---
name: codebase-map
description: Where behaviour lives in this repo — a per-area map of which files and line ranges own what, so you can open the right file instead of searching for it. Use before hunting for where something is implemented, before adding a feature that touches existing behaviour, and when a change seems to need edits in more places than expected.
---

# Where things live

This repo is large enough that finding the right file costs more than reading it.
The pages below are maps: for each area, which files own it and roughly where in
them.

**Pick the area, open that one page, then go straight to the file.** Do not read
every page — that defeats the point.

<!-- BEGIN GENERATED INDEX -- edit the pages, not this block -->

## Where things live

One page per area of the system. Read before going looking for where
something is implemented.

| page | covers | verified |
|---|---|---|
| [Branch compare panel (server mode)](../../../docs/architecture/branch-compare.md) | how the compare sidebar picks its default base, the filterable ref pickers, the commits-in-range list and how a commit opens in the graph tab, and how renames travel from the file list to the diff tab | 2027-01-01 |
| [dbt support (server mode)](../../../docs/architecture/dbt.md) | what the opt-in dbt features do and how to turn them on, which dbt versions work, the two engines (dbt-core python bridge and Fusion), where each feature lives in the code, its HTTP routes, and the measured speed | 2026-12-09 |
| [Exercises, grading and chat (server mode)](../../../docs/architecture/exercises.md) | which files find teaching-exercises folders, remember what was open, delete an exercise safely, grade a solution, and draw the Exercises sidebar, the Exercises home tab (its page menu and page addresses, lesson cards, skills list, archived copies with restore) and the Chat view of the right panel; the settings that turn them on; how folders are ignored and this host's cloud rows removed; how an exercise is done on another computer while its own is down, and how that work is merged back; and the rules a change must not break | 2027-01-01 |
| [External links (server mode)](../../../docs/architecture/external-links.md) | how every external URL leaves the IDE through one function, what Cmd-click, Shift-click and right click do on every kind of link, which clicks the global click listener takes over, the gh-md-editor.links.openIn setting, where Firefox puts a Shift- or Cmd-clicked link, how terminal and chat links that wrap over several rows or name another workspace open in this window, how an incoming link to a folder reveals it in the explorer, and what a heading anchor or a link to another file does in the markdown preview | 2026-12-22 |
| [Focus timer](../../../docs/architecture/focus-timer.md) | which file owns the timer's rules, storage, sync and pages; how often a host asks the sync service and why; how hosts tell each other to look; how recorded hours travel; where logged time, the tab title and the end of a timer show | 2026-12-25 |
| [Git graph tab (server mode)](../../../docs/architecture/git-graph.md) | where the graph's layout, drawing and tab behaviour live, and the rules that keep loaded rows still, lines visible over rows, and an open graph from reloading | 2027-01-01 |
| [Keyboard shortcuts (server mode)](../../../docs/architecture/keybindings.md) | the gh-md-editor.keybindings setting and its entry shape, the cross-OS mod key and the mac field, how entries from several settings files add up, the when-clause subset, where the resolver lives and who reads it, live rebinding of editor keys, the Keyboard Shortcuts tab, and which keys stay fixed and why | 2026-12-29 |
| [Language servers (LSP bridge and client)](../../../docs/architecture/language-servers.md) | where hover, completion, diagnostics, go-to-definition and references from a real language server come from, what the node bridge does to the messages, and how a code tab attaches | 2026-12-18 |
| [Learner search (server side)](../../../docs/architecture/learner-search.md) | which module owns collecting, ranking and embeddings for the search over exercises, roadmaps and skills; keyword search versus meaning search; the vector cache and what makes an item be sent again; retries and states; the saved copies of roadmaps and of other hosts' exercises; exactly what text leaves the host and what is stripped first; the learnerSearch settings; known limits | 2027-01-01 |
| [The Map (server mode)](../../../docs/architecture/learning-map.md) | where the Map's data, layout, canvas, side panels, addresses, keys and saved settings live; how the one tree from domain down to exercise is formed from written links, counted links and guesses; the guesses file, how to install it, and what happens to a broken one | 2027-01-01 |
| [Markdown images (server mode)](../../../docs/architecture/markdown-images.md) | how a pasted or dropped image is named, uploaded and referenced, how relative images load in the preview, and how the hover size toolbar finds and rewrites the source token | 2026-12-13 |
| [Release and delivery](../../../docs/architecture/release-and-delivery.md) | which manifest publishes what, what a v* tag triggers, and how a running server upgrades itself | 2026-08-20 |
| [Personal roadmaps (server mode)](../../../docs/architecture/roadmaps.md) | where roadmaps, progress, exercise links and daily check-ins live; the local routes and their shapes, including PATCH ops; skill map marks (the `skills` progress route, null to clear, reading them back); the local folder store versus the sync service store; the copy of cloud roadmaps kept on this computer and where edits are set aside; how the learner view (claimed, mastery, review boxes, rusty, readiness, aim, suggestions) is computed and why it exists twice; the brief CLI and route, its flags and its offline limit; the activity route; topic.json; the shared agent prompts and which skill each names; known gaps | 2027-01-01 |
| [The server HTTP surface](../../../docs/architecture/server-http-surface.md) | where an API handler lives in server/index.mjs, how paths are made safe, how symlinks are classified, and how secrets in settings.json are kept from the page, and how sign-in works with --auth | 2026-12-23 |
| [Source-line mapping and reveal-counterpart](../../../docs/architecture/source-line-mapping.md) | how a preview element knows which markdown line produced it, and why the panes do not scroll together | 2026-08-20 |
| [Tab lifecycle and per-tab view state](../../../docs/architecture/tab-lifecycle-and-view-state.md) | why state kept in a tab component disappears when you switch tabs, and where to put it instead | 2026-12-22 |
| [Two shells, one source tree](../../../docs/architecture/two-shells-one-repo.md) | which components belong to the browser editor, which to the server IDE, and why a change in src/lib touches both | 2026-08-20 |

<!-- END GENERATED INDEX -->

The same table, browsable, is [docs/README.md](../../../docs/README.md).

## How to read a line range

Every entry is `file — lines — what lives there`. **The line numbers are a
starting point, not an address.** They drift with every commit that touches the
file above them, and nothing regenerates them.

So: jump to roughly that line, then confirm you are in the right place by what the
code says, not by the number. If a range is off by more than a screen or two, fix
it in the page and re-date it — that is a one-line edit and it is how the map
stays worth having.

Line ranges are given at all because the files that matter most here are big:
`server/index.mjs` is close to 8,000 lines and holds nearly the whole HTTP surface, `src/components/App-server.svelte` is around 210 KB and `src/components/server/CodeTab.svelte` around 110 KB. "It's in `server/index.mjs`" is not an answer. Grep the handler or symbol
name first, then read the range around it — never read those three whole.

## What this map does not tell you

It tells you **where**, not **why it is dangerous**. Several of the areas below
have failure modes that produce no error message. Those are catalogued
separately, by symptom, in the `repo-maintenance` skill and in
[docs/README.md](../../../docs/README.md). If you are about to change shared state
or anything on the per-tab view state in `src/lib/tab-view-state.svelte.ts`, or the session snapshot and restore pair in `src/components/App-server.svelte`, look there first.

## Keeping it accurate

A map that lies is worse than none, because it sends people confidently to the
wrong file. Two habits keep it honest:

- **Re-date what you touch.** If you worked in an area and the page was right,
  bump `verified:`. If it was wrong, fix it and bump.
- **Add an area when you create one, not later.** A new subsystem with no page is
  invisible; the next person re-derives its shape from scratch.

To add a page, follow the same rules as any other doc — see the `repo-maintenance`
skill. Frontmatter for an area page is `title`, `covers` (what someone would be
looking for, phrased as they would phrase it), and `verified`. Then run
`bash scripts/gen-docs-index.sh`; the block above is generated and hand edits to it
are overwritten.
