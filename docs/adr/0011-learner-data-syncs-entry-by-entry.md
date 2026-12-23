# Learner data syncs entry by entry, through a ledger beside the files

Map pins, corrections, guesses and focus sessions sync between hosts one entry at
a time. `<config home>/map/sync.json`, the ledger, holds each entry's value and
the time it changed, or that it was removed. For each entry the later change
wins. The files themselves keep their format and know nothing of sync.

Verified: 2026-12-23, against `server/learner-sync.mjs` and
`cloud/progress-sync/learner.mjs`.

## Why not send whole files

Two hosts that changed different things while apart would lose one side. A whole
file also cannot tell "removed here" from "not known here yet".

## Why a ledger, and not times inside the files

The command line and older versions write these files too, and an older version
refuses a file it cannot read. Comparing file and ledger finds a change whoever
made it, and the files stay readable for every version.

## What follows

- Map settings do not sync: they belong to one screen.
- The times come from the hosts' clocks. A host always writes a time later than
  the entry it replaces, so a wrong clock cannot undo a change it has seen. Two
  edits made apart are decided by the clocks, and a fast clock wins.
- A broken file is never written over, and nothing is read from it as a removal.
  Sync of that file stops until it is repaired. A missing file is written again
  from the ledger. A broken ledger is renamed `sync.broken-<time>.json` and
  rebuilt from the files and the service.
- Session notes are an entry of their own, so a note and a queue change on two
  hosts are both kept. A note written after its session was removed elsewhere
  does not bring the session back.
- Changes are recorded in the ledger while sync is off or the service is away, so they
  keep the time they were made.
- Each document in the ledger names its account (endpoint and username). On the first
  merge with another account this host brings what it holds and leaves its removals
  behind: they were not meant for the entries of that account.
- Before that merge the file is copied to `<name>.before-sync-<time>.json`. The old ledger,
  when there is one, is copied to `sync.before-<name>-<time>.json`. `<name>` is `map-state`,
  `guesses` or `focus`. Nothing deletes these copies.
- The ledger keeps the time of each file when it was last compared. A file older than
  that is a backup put back: what it lacks is not a removal and comes back from the
  service. A value that differs from the ledger counts as changed just after the last
  change this host knew.
- The id of a removed session cannot be used again: its notes stay in the ledger and would
  come back under the new session. `PATCH /api/focus` answers 409.

## Known limits

- One file has one time. Edits made while no server runs, or by the command line between
  two looks at the files (one minute apart), all get the time of the file's last save.
- A backup copied back **without its old file time** looks like an edit: what it lacks
  counts as removed, on every host. The same happens when the file is saved again before
  the next look. Stop the servers of that config folder first, copy with `cp -p`, and move
  `sync.json` away.
- A clock set back between two saves makes a removal look like a backup put back. The
  removed entry returns; remove it again.
