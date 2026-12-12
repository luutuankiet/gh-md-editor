---
title: Branch compare panel (server mode)
covers: how the compare sidebar picks its default base, the filterable ref pickers, the commits-in-range list and how a commit opens in the graph tab, and how renames travel from the file list to the diff tab
verified: 2026-12-12
---

# Branch compare panel (server mode)

The compare sidebar is `src/components/server/TreeComparePanel.svelte`. It talks
to three endpoints in `server/index.mjs`: `/api/git/refs` (`apiGitRefs`),
`/api/git/compare` (`apiGitCompare`) and `/api/git/diff` (`apiGitDiff`, through
`rawDiff`).

## Default base

`apiGitRefs` returns `defaultBase` and `upstream` beside the ref list. The
default is the first of these that exists as a ref: the target of
`origin/HEAD`, the target of any other remote's `HEAD`, `main`, `master`,
`origin/main`, `origin/master`, then the current branch's upstream. The remote
`HEAD` targets come from the `%(symref:short)` field of `for-each-ref`; those
symref entries are not offered as pickable refs.

The panel uses a remembered pick first (stored per folder and repo in
`localStorage`), then `defaultBase`, then `upstream`. Only when all are empty
does it fall back to the first ref that is not the current branch. Before this,
that fallback was the only rule, and because refs are sorted newest first it
picked whichever other branch moved last, often a scratch branch.

## Ref pickers

Both sides use `src/components/server/RefPicker.svelte`, a combobox that
filters by case-insensitive substring. Groups: Recent (current branch, then the
last five picks per repo), Local branches, Remote branches, Tags. Typed text
that matches no ref exactly is offered as `Use '<text>'`, which is how a commit
hash is entered; the server's `resolveRef` decides whether it names a commit.
The incoming picker also has a `working tree` row (value `''`). Swap stays
disabled while the incoming side is the working tree, since the working tree
cannot be a base.

## Commits in range

`apiGitCompare` adds `ahead` and `behind` from
`git rev-list --left-right --count <base>...<tip>` (left is behind, right is
ahead), and `commits` from `git log <base>..<tip>` capped at 200, with
`commitsTruncated` when `ahead` is larger. These are measured against the base
ref itself, not the merge base, so `behind` says how far the base moved since
the fork. `<tip>` is the incoming ref, or `HEAD` for the working tree.

Clicking a commit calls `openCommit()` in `App-server.svelte`. The graph tab
reads its selected commit from tab view state once, when it is created, so
`openCommit()` writes the sha with `patchTabView('gmd-graph:<repo>', { sha })`,
opens the graph, and bumps `graph.nonce` on the tab. The graph mount is wrapped
in `{#key at.graph.nonce}`, so an already-open graph is re-created and picks up
the new selection.

## Renames

`apiGitCompare` runs `git diff -M --name-status -z`. With `-z`, a rename or copy
entry is three fields (`R087`, old path, new path) and every other status is
two, so the parser advances by three for `R` and `C`. A rename row carries
`{ status: 'R', path: <new>, from: <old> }` and the panel shows `old -> new`.

`from` travels through `openDiff()` into the diff tab's `git.from` and the
`DiffTab` prop of the same name. The diff tab reads the left side from `from` at
the base sha, sends `from` to `/api/git/diff`, and its base-side open-at button
opens `from`. On the server, `rawDiff` passes `-M -- <from> <path>` so git pairs
the two paths and returns only the edit made on top of the move. `from` is
rejected without a base. A pure rename (100% similar) has no hunks.
