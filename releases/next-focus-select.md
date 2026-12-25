A new command lists the exercises an expression names, and three commands work again when no server is running.

## Added

- **`gh-md-editor focus select '<expression>'`** lists exercises by topic, state, tag, roadmap, session and more, with the state and folder of each. It only reads: it does not create or change a session.
  - `git sql` means either. `git,state:new` means both.
  - `+git` adds what to do before Git, `git+` what comes after it, `@git` both. `2+git` goes two steps back.
  - `git --exclude merge` leaves something out.
  - A name with spaces needs double quotes inside the shell's quotes: `'"Git basics"'`.
- Finished, archived and skipped exercises are counted but not listed, unless you name them or ask for that state. `--all` lists them too, and `--json` gives the same as data.
- The answer starts by saying in words how the expression was read. It also says when a name matches nothing or more than one item, and when an exercise comes only through a guessed link.
- A mistake in the expression shows the place and how to fix it, and the command ends with exit code 2.

## Fixed

- With no server running, `focus`, `unplaced` and `guesses --dry-run` could not read this host's exercises and reported "refreshChats is not a function". This was broken since v0.175.0.
- `unplaced` and `guesses --dry-run` now see the same states as the Map: an exercise you have opened is in progress, and what you marked as skipped on a roadmap is skipped.

## Good to know

- Only the command line understands these expressions for now. The Map's own search and Focus button work as before.
