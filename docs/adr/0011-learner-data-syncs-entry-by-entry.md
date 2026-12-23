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
