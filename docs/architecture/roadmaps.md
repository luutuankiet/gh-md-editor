---
title: Personal roadmaps (server mode)
covers: where roadmaps, progress, exercise links and daily check-ins live; the local routes and their shapes; the local folder store versus the sync service store; how the learner view (state, frontier, readiness, suggestions) is computed and why it exists twice; known gaps
verified: 2026-12-22
---

# Personal roadmaps (server mode)

A roadmap is a tree of learning nodes (milestone, topic, skill) that the owner
or an agent writes. The server joins it with this host's exercises, explicit
exercise links and manual progress, and answers "where am I and what next".
Every route needs `exercises.enabled`; with it off they answer 403.

## Files

| file | owns |
|---|---|
| `src/lib/roadmap.ts` | types (`Roadmap`, `RoadmapNode`, `ProgressMap`, `ExerciseLink`, `CheckIn`, `ExerciseEvidence`), `roadmapProblems()` validator, `skillMapRoadmap()` which turns `skill-map.json` into the built-in roadmap `skills` (node `skills.<skill id>` aliasing that skill id) |
| `src/lib/roadmap-fill.ts` | the learner view: `aliasIndex`, `nodesOfLesson`, `evidenceByNode`, `treeOrder`, `fillRoadmap`, `nearNodes`, `streak` |
| `server/roadmaps.mjs` | the routes, both stores, and a JS twin of the validator and of every function in `roadmap-fill.ts` |
| `server/index.mjs` | imports `createRoadmaps`, mounts its `route()` on the `/api/(roadmaps|nodes|links|checkins|today|learner)` prefix, passes the config home as a getter |
| `server/package.json` | lists `roadmaps.mjs` in `files`, so it ships |

**The fill exists twice.** `server/index.mjs` and its siblings ship to npm
unbundled and cannot import TypeScript, so `server/roadmaps.mjs` carries a hand
copy. Change both. A parity run (bundle `roadmap-fill.ts` with esbuild, feed the
same fixture to both, compare JSON) is the only guard; there is no test runner.

**The config home is a getter.** `createRoadmaps()` is called before
`index.mjs` declares `LSP_CONFIG_HOME`, so passing the value threw at boot
(`Cannot access 'LSP_CONFIG_HOME' before initialization`). It passes
`() => LSP_CONFIG_HOME` and the local store is created on first use.

## Routes

| route | body | answer |
|---|---|---|
| `GET /api/roadmaps` | | `{roadmaps: [{id, title, source, version, updatedAt, nodes, progress: {done, learning, skip}}]}` |
| `GET /api/roadmaps/:id` | | `{roadmap, progress, nodes: [{id, state, readiness, review, links}]}`; 404 if absent |
| `PUT /api/roadmaps/:id` | roadmap plus `version` (the one read, 0 for new) | `{roadmap}` with `version + 1`; 409 on a stale version; 400 on validator problems or id `skills`; 413 over 512 KB |
| `POST /api/roadmaps/:id/progress` | `{node, state: done\|learning\|skip, source?}` | `{node, entry}` |
| `GET /api/nodes/:nodeId/exercises` | | `{node, exercises: [ExerciseLink]}` oldest first |
| `POST /api/links` | `{nodes, host?, exId (16 hex), result: pass\|fail\|open, tries?}` | `{links, done}`; `done` lists nodes a pass moved to done |
| `GET`/`PUT /api/checkins/:date` | `{energy 1..5, minutesPlanned, minutesDone?, note?, plan?, summary?}` | `{date, checkin}` (`null` when none) |
| `GET /api/today[?roadmap=]` | | `{date, checkin, streak, suggested}`, at most 3, planned nodes first, then one per roadmap in turn |
| `GET /api/learner?roadmap=[&near=]` | | the full learner view, cut to the subtree under `near` when given |

Validator rules (both copies): roadmap id 1 to 40 of `[a-z0-9-]`; every node id
starts with `<roadmap id>.`; `order` is a finite number; `kind` is milestone,
topic or skill; parents and prereqs exist; no prereq cycle; at most 20 prereqs
and 20 aliases per node.

A pass link moves a node to done (source `exercise`) only when no other
exercise linked to that node is still `open`, and never rewrites a node already
done. Link `tries` never go down: one value, the highest seen, goes on every node.

## Stores

`storeFor()` picks per request:

- **Local** when sync is off or not fully configured: the folder
  `<config home>/roadmaps/` (`$GH_MD_EDITOR_HOME/config/roadmaps/`, else
  `~/.config/gh-md-editor/roadmaps/`) holding `roadmap-<id>.json`,
  `progress-<id>.json`, `links.json` (key `node~host~exId`) and
  `checkins.json` (date to check-in). Writes go through one queue and land by
  rename.
- **Cloud** when sync is on: the sync service's `/v1/roadmaps`,
  `/v1/roadmaps/:id`, `/v1/progress/:rid`, `/v1/links`, `/v1/checkins[/:date]`.
  The first request probes `GET /v1/roadmaps`; a 404 there means an older
  service without roadmap routes, and the local store serves until restart.

Exercise evidence is always local: `snapshotItems()` from the progress sync
module, with `nodes` read straight from each exercise's `.grade/lesson.json`
because the cleaned lesson card keeps `skills` only.

## The learner view

- **state**: tailoring `skip` or progress `skip` is skip; progress `done` is
  done; a node with children is done when every child not skipped is done,
  learning when any child is done or learning; a leaf is done on any passed
  exercise, learning on any attempt.
- **evidence**: an exercise counts toward a node through its lesson's `nodes`
  directly, or through `skills` matched against node `aliases`. A skill no node
  aliases counts nowhere.
- **frontier**: leaves not done or skipped whose prereqs, and their ancestors'
  prereqs, are all done or skipped.
- **readiness**: 1 when done, else `0.6 x share of prereqs settled + 0.4 x pass rate` (0.5 with no evidence).
- **recentStruggles**: unpassed exercises with 3 or more graded tries, newest 5.
- **suggestedNext**: the frontier ranked by today's plan first, a node struggled
  with in the last day last-but-one key, optional after core, then tree order;
  done leaves over 60 days old with no pass since are appended as `review`.
- **streak**: consecutive days ending today (or yesterday) with a check-in, a
  pass link or a finished exercise.

## Known gaps

- The built-in `skills` roadmap is not served by the local server
  (`skill-map.json` is not in the npm package); the page builds it with
  `skillMapRoadmap()`, and the sync service owns it in cloud mode.
- In cloud mode the streak sees at most 400 days of check-ins (one page).
- The cloud accepts a check-in with `energy` null; the local route requires 1 to 5.
- No page uses these routes yet; agents and the future home tab are the callers.
