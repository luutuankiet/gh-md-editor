---
title: Git graph tab (server mode)
covers: where the graph's layout, drawing and tab behaviour live, and the rules that keep loaded rows still, lines visible over rows, and an open graph from reloading
verified: 2027-01-01
---

# Git graph tab (server mode)

| file | owns |
|---|---|
| `src/lib/git-graph.ts` | columns, lines, colors and line names. Pure functions |
| `src/lib/git-graph-draw.ts` | layout to SVG path data, and a commit's direct relatives. No DOM |
| `src/components/server/GitGraphTab.svelte` | loading, search, branch filter, drawing, sizes, details |
| `src/components/server/PickList.svelte` | a searchable list with ticks, groups and keyboard. Knows nothing about branches |

The endpoints, search, paging, keys and compare are described in
[The server HTTP surface](server-http-surface.md). The tab reads
`/api/git/log`, `/api/git/refs`, `/api/git/commit`, `/api/git/compare` and
`/api/git/contains`. `/api/git/mainline` and `/api/git/merged` exist in
`server/index.mjs`, but nothing in `src/` calls them.

## Layout: row N depends on rows 0..N only

The log comes in `--topo-order`, so every child arrives before its parent.
`layoutGraph` (`src/lib/git-graph.ts:156`) uses this: everything drawn for row N
is decided from rows 0..N. Loading more adds rows and fills in names. It never
moves, recolors or re-ids a shown row. **Do not add a rule that looks ahead.**
Facts that a later page may change are flagged in `GraphLine.final`.

The same promise holds for inputs. The tab fetches the branch list with the
first page only, and keeps it while more rows load.

A **line** is a path of first parents, not a column. Color belongs to the line.
Column 0 belongs to the main line. The column and color rules are listed in
[the server page](server-http-surface.md).

## Drawing

- `linePaths` (`src/lib/git-graph-draw.ts:57`) gives one path per line. Main and
  the current branch come last, so they lie on top. They are also thicker.
- `dotPaths` (`:77`) gives one path per color, made of zero-length strokes with
  round caps. This is one element per color, not one per commit.
- `edgesDown` (`:87`) follows each stroke that leaves a row to the commit where
  it ends. The tab uses it to thicken the edges to parents and from children.
- `relativesOf` (`:110`) gives the parents in git's order, then the children
  that are loaded.

## The tab

- **Strip.** Above the rows it names the main line and the current branch, each
  only while its line is in view. It holds the main line picker, which lists
  local and remote branches.
- **Flat list.** A message or author filter has no lines, so no layout and no
  strip. Dots are gray.
- **Lane width** is capped so that the text keeps its room. Extra lanes scroll
  sideways on their own bar, and a chevron marks a dot that is out of view.
  Drag the grip to resize, double-click to reset.
- **Narrow pane** (under 600 px): details open below the list, not beside it.
  The pane is measured, not the window, because sidebars and splits change it.
- **Relatives** of the selected commit get a ring on the dot (dashed for a
  child) and a `parent` or `child` tag on the row.
- **Cue bar.** It sits under the list while the selected commit is loaded. It
  says how far off-screen relatives are, and which parents are not loaded. A
  click scrolls there and keeps the selection. It has its own space because
  drawn over the rows it hid subjects.

## Highlight and filter search

Highlight is the default. It marks matches in the full graph and never changes
`commits`. Enter and Shift+Enter step through them. Marks beside the list show
where they are. Filter replaces the list with the matches.

Going to a commit that is not loaded means loading every row above it. The pages
are collected aside and added once, so Cancel leaves the graph as it was. Above
`ASK_ABOVE` rows the tab asks first.

## Branch filter

The filter replaces `--all` with the ticked branches, so the graph is the output
of `git log --graph --topo-order <branches>`. All branches are the default. No
ticked branch means all of them, or all local ones when remote branches are off.

- **A branch brings everything merged into it.** That is what git lists for it.
  The badge of a branch that is not ticked is dashed.
- **Shared history keeps main's color when main is not ticked.** The server sends
  `mainEntry`, the first commit of main's first-parent path that the shown
  branches hold, and the layout starts the main line there.
- **Search covers every branch.** The counter speaks about the shown ones, and
  matches outside them are listed apart, each with the branch to add.
- **The filter changes only by a click that says so**: a tick, a shortcut, `Add
  <branch>` or `Show all`. Going to a hidden commit offers its branches.
- **A remembered branch that is gone** is dropped with a note before the rows are
  asked for, because the server refuses unknown names.

## Rules that break without an error

**The tab waits for `/api/root`** (`rootAsked` in `App-server.svelte`). The
stored filter is keyed by the workspace folder. Without the wait the graph loads
every branch first, then loads again.

**`PickList` needs its `opener`.** The press on that button would close the list
as an outside press, and the click would open it again.

**`.lanebox` and `.lanebar` need their `z-index`.** Both lie over the rows. Each
row has `contain: strict`, which makes it a layer of its own. Without the
`z-index`, a selected or matched row paints its background over its own dot and
lines.

**Keep `contain: strict` on `.row`.** Without it a tag or mark on one row lays
out all the others.

**Load the list from `repoId`, not `repo`.** Another panel asks for a commit by
replacing the tab's `graph` object (`goTo`). An effect that reads the `repo`
prop can run again then. `repoId` is a `$derived` that changes only when the
repository does, so the loaded rows stay. The effects that restore the
remembered commit and handle `goTo` read `repo` too; their own guards stop them
from doing work twice.

**A refresh must keep the loaded rows.** `gmd:git-changed` also fires when any
file is saved, so an open graph refreshes all day. `load()` then reads as many
rows as were loaded and swaps them once, or not at all when nothing changed. A
jump that a refresh overtakes starts again on the new rows.

## Stored in the browser

| `localStorage` key | holds |
|---|---|
| `gmd-graph-widths` | JSON `{lanes, detail, detailH}` in px: lane width, details width, details height when stacked. One value for all repos. A missing field means automatic |
| `gmd-graph-base:<repo>` | name of the picked main line. Removed when the pick equals the default branch |
| `gmd-graph-branches:<root>:<repo>` | JSON `{refs, remotes}`: ticked branches by full name, and whether remote branches show. Removed when everything shows |

The selected commit, search mode (`graphFilter`), folded folders and scroll
offsets are tab view state, under the tab path `gmd-graph:<repo>`. See
[Tab lifecycle and view state](tab-lifecycle-and-view-state.md).
