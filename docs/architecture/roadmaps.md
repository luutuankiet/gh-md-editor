---
title: Personal roadmaps (server mode)
covers: where roadmaps, progress, exercise links and daily check-ins live; the local routes and their shapes, including PATCH ops; the local folder store versus the sync service store; how the learner view (claimed, mastery, review boxes, rusty, readiness, aim, suggestions) is computed and why it exists twice; the brief CLI and its offline limit; known gaps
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
| `server/learner-cli.mjs` | `gh-md-editor brief`: the plain-text learner brief and `--check`; dispatched by a dynamic import at the top of `index.mjs` |
| `server/package.json` | lists `roadmaps.mjs` and `learner-cli.mjs` in `files`, so they ship |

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
| `PATCH /api/roadmaps/:id` | `{version, by?: owner\|agent, force?, ops: [1..100]}` | `{ok, version, changed, replayed?}`; see below |
| `POST /api/roadmaps/:id/progress` | `{node, state: done\|learning\|skip, source?}` | `{node, entry}` |
| `GET /api/nodes/:nodeId/exercises` | | `{node, exercises: [ExerciseLink]}` oldest first |
| `POST /api/links` | `{nodes, host?, exId (16 hex), result: pass\|fail\|open, tries?}` | `{links}` |
| `GET`/`PUT /api/checkins/:date` | `{energy 1..5, minutesPlanned, minutesDone?, note?, plan?, summary?}` | `{date, checkin}` (`null` when none) |
| `GET /api/today[?roadmap=]` | | `{date, checkin, streak, suggested}`, at most 3, planned nodes first, then one per roadmap in turn |
| `GET /api/learner?roadmap=[&near=]` | | the full learner view, cut to the subtree under `near` when given |

Validator rules (both copies): roadmap id 1 to 40 of `[a-z0-9-]`; every node id
starts with `<roadmap id>.`; `order` is a finite number; `kind` is milestone,
topic or skill; parents and prereqs exist; no prereq cycle; at most 20 prereqs
and 20 aliases per node.

A link only associates an exercise with nodes; it never writes progress.
Mastery comes from grader passes in the learner view. Link `tries` never go
down: one value, the highest seen, goes on every node.

**PATCH ops.** `applyOps()` edits a copy, then the whole result goes through
the validator and one `putRoadmap`, so one failing op stores nothing. Each op
checks its own precondition: `add {node}` needs the id absent; `set {id, ...}`,
`tailor {id, priority: core|optional|skip|null, note?}`, `move {id, parent?,
order?}` and `remove {id}` need it present. `set` takes title, kind, blurb,
prereqs, aliases, order, parent; a list field with a `+` or `-` suffix
(`prereqs+`) adds or removes. `tailor` refuses to replace a tailoring made
`by: owner` unless the caller is the owner or sends `force: true`. `remove`
leaves progress and links in their files, so a re-add restores them; removing
a node still listed as a prereq fails the validator (400). A stale `version`
replays the ops once on the fresh read (`replayed: true`); if a precondition
then fails the answer is 409 naming both versions, else 400. A lost race
between the read and the put also retries once.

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
module, which sees only exercises under a folder named `teaching-exercises`
(`<root>/teaching-exercises/<topic>/<NN-slug>/`, or the same under
`tmp/YYYYMMDD/`); a lesson card anywhere else adds nothing, with no error; the cleaned lesson card carries `nodes`, `buildsOn` and `introduces`,
and each exercise carries its grader `passes` timestamps.

## The learner view

Only grader passes count as evidence: a local exercise by its `passes`
timestamps (a by-hand finish has none), a link by result `pass`. A row with
neither is an attempt only. One exercise counts once even when its lesson card
and a link both name it.

- **evidence**: an exercise counts toward a node through its lesson's `nodes`
  directly, or through `skills` matched against node `aliases`. A skill no node
  aliases counts nowhere.
- **mastery**: two passes, on two exercises, on two days, one above intro, one
  unassisted.
- **state (leaf)**: skip when tailored or marked so; done once mastered;
  *claimed* when the progress entry says done with source `manual` or `agent`
  (the learner says they know it, no grader evidence); learning on any attempt
  or pass; else new. A progress `done` with source `exercise` does not count on
  its own. **state (parent)**: done when every child not skipped is done;
  claimed on its own manual or agent `done`, or when every child not skipped
  is done or claimed; learning when any child is done, learning or claimed.
  So a claimed leaf unlocks what depends on its parent, at claimed strength
  (0.5) in readiness; one claimed and one new child leave the parent learning.
- **review boxes**: a mastered node starts in Leitner box 2 of
  `BOX_DAYS = [1, 3, 7, 14, 30, 60]`; a spaced pass (half the interval or more
  since the previous) moves it up one, and past box 3 only on a first-try
  unassisted pass. Due once the interval has passed since the last pass,
  *rusty* at twice the interval.
- **frontier**: leaves not done, claimed or skipped whose prereqs, and their
  ancestors' prereqs, are all done, claimed or skipped.
- **readiness**: 1 when done; else `0.5 x prereq strength + 0.3 x recency +
  0.2 x overlap`, halved after a struggle in the last day, +0.1 while learning,
  capped at 1. Strength is the mean of the prereqs (done 1, rusty 0.7, claimed
  0.5, skip 1, else 0; 1 with none); recency is the best
  `2^(-days since a prereq's last pass / 14)` (0.5 with none); overlap is the
  share of the node's aliases among the skills of the last five passed
  exercises.
- **aim**: first-try success over the last 6 graded exercises, kept between 70
  and 85%: above it the target is one level up from core (stretch), below it
  one down (intro); fewer than 4 graded says core.
- **recentStruggles**: unpassed exercises with 3 or more graded tries, newest 5.
- **suggestedNext**: the frontier by today's plan, readiness, core before
  optional, tree order; then mastered nodes due a review, rusty first. Each
  carries a difficulty: intro for an unpassed node, core otherwise, shifted one
  step by the aim and held at core on a low-energy day.
- **streak**: consecutive days ending today (or yesterday) with a check-in or a
  pass.

## The brief CLI

`gh-md-editor brief [--topic t] [--near node] [--roadmap a,b] [--budget N]`
prints a plain-text brief for an agent about to write an exercise: a header,
an `aim:` line, then SUGGEST, GAPS (prereqs of an in-scope frontier or
struggle node that are not done or skipped and have no pass, so claimed counts
as a gap), NEAR (lesson cards in scope, so the agent does not duplicate one)
and IDS (node and skill ids to put in `lesson.json`). `--budget` (default 1500)
counts tokens as chars / 3.6, the same ratio as the design doc's size script;
sections drop from the bottom, SUGGEST never below 3 rows, and the last line
always says what was cut. Exit 3 means no learner data.

**Data, first that answers:** a live server on this host (the daemon registry
under `$GH_MD_EDITOR_HOME`, else `~/.cache/gh-md-editor`), then the sync
service when sync is fully configured, then the local roadmap folder. NEAR
reads lesson cards under `teaching-exercises/<topic>/<NN-slug>/.grade/` below
the working folder, or below the server's root when a server answered.

**Offline there are no grader passes.** Without a server, lesson cards become
exercises with state new and no passes, so mastery, struggles and aim come from
manual progress only; the header then carries a `note: offline` line.

`gh-md-editor brief --check <exercise folder>` validates `.grade/lesson.json`:
JSON, fields the cleaner drops, and node ids against the known roadmaps. Skill
ids are checked for format only; there is no skill map to look them up in.

## Known gaps

- The built-in `skills` roadmap is not served by the local server
  (`skill-map.json` is not in the npm package); the page builds it with
  `skillMapRoadmap()`, and the sync service owns it in cloud mode.
- In cloud mode the streak sees at most 400 days of check-ins (one page).
- The cloud accepts a check-in with `energy` null; the local route requires 1 to 5.
- The Roadmaps view on the exercises home tab (`src/components/server/roadmaps/`) calls these routes; agents and the brief CLI call them too.
