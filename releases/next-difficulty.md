`focus select` can now pick exercises by difficulty.

## Added

- **`difficulty:intro`, `difficulty:core` and `difficulty:stretch`** in `gh-md-editor focus select '<expression>'`. It is the level an exercise row shows, for example `Level: core`.
  - `git,difficulty:intro,state:new` lists the intro exercises in Git you have not started.
  - `git --exclude difficulty:stretch` leaves the hardest ones out.
- Any other value is refused, and the message names the three you can use.

## Good to know

- An exercise with no level matches none of the three. `git --exclude difficulty:stretch` keeps it.
- When copies of one exercise on two hosts have different levels, the harder one counts.
- As with other filters, finished, archived and skipped exercises are counted but not listed. `--all` lists them.
