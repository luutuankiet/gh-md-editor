`--json` output is now only JSON, so a script can always read it.

## Fixed

- **`focus select`, `unplaced` and `search` with `--json` no longer print a log line before the JSON.** It happened with exercise sync on and no server running: a line such as `[roadmaps] roadmaps are read from and written to the sync service` came first, and a program reading the output failed. `brief --json` could do the same when the starter skill map did not load.

## Good to know

- With `--json`, those log lines now go to stderr. Without `--json`, and in a running server, nothing changes.
- When there is no learner data, `brief --json` now says so on stderr and leaves stdout empty. The exit code is still 3.
