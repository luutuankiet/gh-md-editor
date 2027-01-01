---
title: Personal roadmaps (server mode)
covers: where roadmaps, progress, exercise links and daily check-ins live; the local routes and their shapes, including PATCH ops; skill map marks (the `skills` progress route, null to clear, reading them back); the local folder store versus the sync service store; the copy of cloud roadmaps kept on this computer and where edits are set aside; how the learner view (claimed, mastery, review boxes, rusty, readiness, aim, suggestions) is computed and why it exists twice; the brief CLI and route, its flags and its offline limit; the activity route; topic.json; the shared agent prompts and which skill each names; known gaps
verified: 2027-01-01
---

# Personal roadmaps (server mode)

A roadmap is a tree of learning nodes (milestone, topic, skill) that the owner
or an agent writes. The server joins it with this host's exercises, explicit
exercise links and manual progress, and answers "where am I and what next".
Every route needs `exercises.enabled`; with it off they answer 403.

## Files

| file | owns |
|---|---|
| `src/lib/roadmap.ts` | types (`Roadmap`, `RoadmapNode`, `ProgressMap`, `ExerciseLink`, `CheckIn`, `ExerciseEvidence`), `roadmapProblems()` validator |
| `src/lib/skill-map.svelte.ts` | the page's copy of the skill map: `loadSkillMap()`, `saveSkillMark()`, lookups by skill id, `fillSkillMap()` |
| `server/skill-map.json` | the starter skill map, shown until the learner saves their own |
| `src/lib/roadmap-fill.ts` | the learner view: `aliasIndex`, `nodesOfLesson`, `evidenceByNode`, `treeOrder`, `fillRoadmap`, `nearNodes`, `streak` |
| `server/roadmaps.mjs` | the routes, both stores, and a JS twin of the validator and of every function in `roadmap-fill.ts` |
| `server/roadmap-copy.mjs` | the copy of the cloud store's answers in the local folder, and the folder for files it sets aside |
| `server/index.mjs` | imports `createRoadmaps`, mounts its `route()` on the `/api/(roadmaps|nodes|links|checkins|today|learner)` prefix, passes the config home as a getter |
| `server/learner-cli.mjs` | `gh-md-editor search` ([learner search](learner-search.md)) and `gh-md-editor brief`: the plain-text learner brief and `--check`; dispatched by a dynamic import at the top of `index.mjs` |
| `server/activity.mjs` | `GET /api/activity`: per-day tries, passes and check-in minutes over a window, and per-exercise rows; mounted by `index.mjs` next to the roadmap routes |
| `server/exercise-prompt.mjs` (+ `.d.mts`) | the agent prompts the page copies: `exercisePrompt(node)`, `coachPrompt(node or null)`, `practicePrompt(topic)`, `reviewPrompt()`, `ASKS`; plain JS with no imports, shared by the page, the brief route and the CLI |
| `server/package.json` | lists `roadmaps.mjs`, `roadmap-copy.mjs`, `learner-cli.mjs`, `activity.mjs`, `exercise-rows.mjs`, `exercise-address.mjs`, `exercise-prompt.mjs` and `exercise-prompt.d.mts` in `files`, so they ship |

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
| `PUT /api/roadmaps/:id` | roadmap plus `version` (the one read, 0 for new) | `{roadmap}` with `version + 1`; 409 on a stale version; 400 on validator problems; 413 over 512 KB; id `skills` saves the learner's skill map |
| `PATCH /api/roadmaps/:id` | `{version, by?: owner\|agent, force?, ops: [1..100]}` | `{ok, version, changed, replayed?}`; see below |
| `POST /api/roadmaps/:id/progress` | `{node, state: done\|learning\|skip\|null, source?}` | `{node, entry}`; `state: null` deletes the node's entry and answers `entry: null`; id `skills` takes any node `skills.<skill id>` (see below) |
| `GET /api/roadmaps/:id/progress` | | `{roadmap, progress}`, the raw progress map; an unknown roadmap gives `{}`, not 404 |
| `GET /api/nodes/:nodeId/exercises` | | `{node, exercises: [ExerciseLink]}` oldest first |
| `POST /api/links` | `{nodes, host?, exId (16 hex), result: pass\|fail\|open, tries?}` | `{links}` |
| `GET`/`PUT /api/checkins/:date` | `{energy 1..5, minutesPlanned, minutesDone?, note?, plan?, summary?}` | `{date, checkin}` (`null` when none) |
| `GET /api/today[?roadmap=][&all=1]` | | `{date, checkin, streak, focus, suggested}`, at most 3 unless `all=1`; order below |
| `GET /api/learner?roadmap=[&near=]` | | the full learner view, cut to the subtree under `near` when given |
| `GET /api/learner/brief[?topic=&near=&roadmap=&tag=&node=&host=&days=&budget=]` | | the `brief` text as `text/plain`; `format=json` gives its JSON; `node=<id>&prompt=1` gives `exercisePrompt` for that node as text; 404 `{error}` when `node` names no node, 400 when `host` names no synced host. Built from this server's own exercises and grader passes and, with sync on, those of every synced host |
| `GET /api/activity[?days=1..366][&roadmap=]` | | `{from, to, days: [{d, tries, passes, minutes}], exercises: [{key, topic, tags, nodes, skills, host, path, readme, archived, byDay: {date: [tries, passes]}}]}`; only active days are listed (the page fills gaps); default 84 days; `roadmap` keeps exercises joined to that roadmap, 404 for an unknown one |

**Order of suggestions** (`server/today-ranking.mjs`), the same for `/api/today`,
`GET /api/learner/brief` and the `brief` command: topics trained by the active focus
session's unfinished exercises, in the session's order; its other topics; today's plan;
topics with an open exercise; then one per roadmap in turn. With a session,
every other topic has `outsideFocus: true`. Matching is by exact skill and topic ids,
never by meaning, and only this host's lesson cards are read: a session exercise that
is only on another host counts through the session's `concepts`. `focus` is
`{id, title, passed, total}`, or null when no session is active or it cannot be read.
`reason` is a sentence for people, `why` the raw rule. With no server running, or an
older one, `brief` works out the same order from the files, saved check-in included.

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

**The skill map** is the roadmap `skills`, one per learner
([why](../adr/0010-the-skill-map-is-learner-data.md)). `withSkills()` in
`server/roadmaps.mjs` wraps every store so the list, read, PUT and PATCH routes
all take the id `skills`. Until the first save they answer with the starter,
built by `skillsRoadmap()` from `server/skill-map.json`, at version 0; the first
PUT or PATCH at version 0 saves the learner's own copy at version 1. Nodes are
`skills.<skill id>`. `shapeSkillMap()` sets each node's kind from its depth
(domain, area, skill), adds the bare skill id as an alias so lessons naming it
count, and refuses a fourth level. A service without `/v1/skill-map` shows the
starter, and a save answers 502 asking to update the service.

**Skill map marks.** The page lets the owner mark a skill Learning, Done or
Skip, or clear it. `saveSkillMark()` in `src/lib/skill-map.svelte.ts` posts
`{node: "skills.<skill id>", state, source: "manual"}` to `POST
/api/roadmaps/skills/progress`; `loadSkillMap()` reads the map and the marks in
one `GET /api/roadmaps/skills`. `apiProgress()` checks the node against the
learner's map: an unknown or bare skill id such as `de.sql.joins` is a 400. `state: null` clears in both stores: the
local store deletes the key from `progress-<id>.json`, the cloud store posts
`{node, state: null}` to `/v1/progress/:rid`. A mark outranks the exercise
fill on the map: done shows done, learning shows at least started. The same
marks go into `fillSkillMap(exercises, marks)`, so the area counters move too.

## Stores

`storeFor()` picks per request:

- **Local** when sync is off or not fully configured: the folder
  `<config home>/roadmaps/` (`$GH_MD_EDITOR_HOME/config/roadmaps/`, else
  `~/.config/gh-md-editor/roadmaps/`) holding `roadmap-<id>.json`,
  `progress-<id>.json`, `skill-map.json` (once saved), `links.json` (key `node~host~exId`) and
  `checkins.json` (date to check-in). Writes go through one queue, under the lock
  `.writing.lock` in that folder, and land by rename.
- **Cloud** when sync is on: the sync service's `/v1/roadmaps`,
  `/v1/roadmaps/:id`, `/v1/skill-map`, `/v1/progress/:rid`, `/v1/links`, `/v1/checkins[/:date]`.
  The first request probes `GET /v1/roadmaps`; a 404 there means an older
  service without roadmap routes, and the local store serves until restart.

### The copy on this computer

With sync on, `server/roadmap-copy.mjs` also writes what the service answers into
the local folder, in the local store's format, so programs that read those files
(the [teach-ide extension](../reference/teach-ide-extension.md)) see the same
roadmaps. It goes one way: nothing in the folder is ever sent to the service.

- **When.** After every good answer and every save. Two seconds after a list, a
  catch-up fetches roadmaps that are missing, changed or edited here, and the
  marks, links and check-ins never fetched so far. Links added on another computer
  arrive when that roadmap is opened or changes; check-ins, when Home is opened.
- **Never in the way.** No request waits for these writes. A failure gives one log
  line until a write works again.
- **What it wrote.** `<config home>/roadmaps-copy/state.json` holds the account and
  the hash of each file. A file with another hash is somebody's own work and goes to
  `<config home>/roadmaps-copy/kept/<time>/` before it is replaced or removed.
- **Removal.** A roadmap goes, with its marks, only when a whole, well-formed list
  lacks it and the service answers 404 for it by name. Its links stay. An outage or
  a partial list removes nothing.
- **Another account.** The first good answer for a new account removes everything the
  copy wrote for the old one. Until then the old files stay, and the offline brief
  can still read them. A roadmap the copy did not write stays.

**With sync off** the page shows this copy and the learner can edit it. When sync
comes back the cloud wins: each edited file moves to `kept/`. It is not merged or
sent, so to use such an edit, make it again with sync on. The same happens to files
from before sync was first turned on, and turning sync off does not put them back. A
roadmap the cloud does not have stays in the folder; the page shows it only while
sync is off. Nothing deletes `kept/`.

A program that writes these files without the lock is covered by a second look right
before the swap; a write in the instant between the two can still be replaced.

Exercise evidence is always local: `snapshotItems()` from the progress sync
module, which sees only exercises under a folder named `teaching-exercises`
(`<root>/teaching-exercises/<topic>/<NN-slug>/`, or the same under
`tmp/YYYYMMDD/`); a lesson card anywhere else adds nothing, with no error; the cleaned lesson card carries `nodes`, `buildsOn` and `introduces`,
and each exercise carries its grader `passes` timestamps.

## The learner view

Only grader passes count as evidence: a local exercise by its `passes`
timestamps (a by-hand finish has none), a link by result `pass`. A row with
neither is an attempt only. One exercise counts once even when its lesson card
and a link both name it. Copies of one exercise in several workspaces also count
once: `foldCopies()` (both twins) groups rows by `same`, which is
`{topic}/{name}`, adds up their tries and merges their passes. Two different
exercises that share both folder names are therefore read as copies.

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

`gh-md-editor brief [--topic t] [--near node] [--roadmap a,b] [--tag a,b] [--node id] [--host name] [--days N] [--json] [--prompt] [--budget N]`
prints a plain-text brief for an agent about to write an exercise: a header,
an `aim:` line, then SUGGEST, GAPS (prereqs of an in-scope frontier or
struggle node that are not done or skipped and have no pass, so claimed counts
as a gap), NEAR (lesson cards in scope, so the agent does not duplicate one)
and IDS (node and skill ids to put in `lesson.json`). `--budget` (default 1500)
counts tokens as chars / 3.6, the same ratio as the design doc's size script;
sections drop from the bottom, SUGGEST never below 3 rows, and the last line
always says what was cut. Exit 3 means no learner data.

SESSION, above SUGGEST, is the active focus session: progress, next item, the first 280 characters
of its notes and what is left. It is there only when a session is active or could not be read. The
row with the progress and the next item survives any `--budget`, and so does an INCOMPLETE row.
Each exercise left is a title that links to it, then its id, state and host (the link rule is in
[exercise rows](exercises.md#the-row-and-the-link-agents-get)). While a session is active, a SUGGEST
row it does not cover says `OUTSIDE the focus session`.
In the JSON it is `session`, with the full notes. `addSession` in `server/focus-cli.mjs` builds it
for the command and for `GET /api/learner/brief`. FOCUS is something else: recent activity.

Further sections and flags: FOCUS lists topic, tag and node rows from graded
attempts over the last `--days` (default 14), ranked by tries + 2 x passes; a
node row appears only when the exercise's `lesson.json` names a node id that
exists in a roadmap (an unknown id still counts toward its topic and tag rows).
TAGS lists the tags already in use, so new cards reuse them. `--tag` keeps nodes
and exercises carrying every listed tag. `--node <id>` adds a NODE section (the
node, its prerequisites, what it leads to, its exercises and the folder to write
in); exit 2 when no roadmap has that id. `--json` prints the same data as JSON;
`--node <id> --prompt` prints `exercisePrompt` for it. The route
`GET /api/learner/brief` answers the same three forms from a running server.

With sync on, a `hosts:` line (`fleet` in the JSON) names every synced host with its last
report; a running host reports every 15 minutes, so an old time means a silent host.
`--host name` narrows NEAR, FOCUS, TAGS and the exercises under NODE to that host. The
aim, SUGGEST and GAPS still count every host. An unknown name exits 2.

**Data, first that answers:** a live server on this host (the daemon registry
under `$GH_MD_EDITOR_HOME`, else `~/.cache/gh-md-editor`), then the sync
service when sync is fully configured, then the local roadmap folder. The server is
the one whose folder holds the working folder, nearest first; if none does, any
running server. NEAR
prints the same exercise rows as `search`, each followed by its lesson's pattern. It
reads lesson cards under `teaching-exercises/<topic>/<NN-slug>/.grade/` below
the working folder, or below the server's root when a server answered.

**With sync off and no server there are no grader passes.** Lesson cards become
exercises with state new and no passes, so mastery, struggles and aim come from
manual progress only; the header then carries a `note: offline` line. With sync on,
the command counts the passes of every synced host without a server too, and work on
any of them is learner data even before the first manual mark. A row without `passes`
or `firstTry` (an older host or sync service) is left out and counted in a note,
never read as zero passes.

`gh-md-editor brief --skills` prints every id on the learner's skill map with its
title, indented by level; without learner data it prints the starter.

`gh-md-editor brief --check <exercise folder>` validates `.grade/lesson.json`:
JSON, fields the cleaner drops, an `entry` that is not a file inside the exercise, and
node ids against the known roadmaps.
`skills.<skill id>` nodes are checked against the learner's skill map, or the
starter when there is no learner data; other nodes only with learner data. The
starter alone, with no marks or links, does not count as learner data.
It also reads the topic folder's optional `topic.json` (one folder up from the
exercise, at most 8 KB, cleaned by `readTopicMeta` in `server/exercise-lesson.mjs`
and served as `topicMeta` on each topic of the exercises list) and fails with
`topic.json: not JSON` when it does not parse.

## Agent prompts

`server/exercise-prompt.mjs` renders the text the page copies for an agent.
One skill, `teach-ide` (`LEARNING_SKILL`), covers planning, practice and looking
back, and every prompt's first line names it. `exercisePrompt(node)` is for
practice: the node, its neighbours, existing exercises and where to write;
`practicePrompt(topic)` is the short form when only a topic name is known, or
none. `coachPrompt(node)` is for planning: "Where do I stand on <title> (<id>),
and what should I do next?"; `coachPrompt(null)` asks "What should I learn next
today?". `reviewPrompt()` is pasted into a session that already did some work and
asks which fundamentals it turned on and where they sit on the roadmaps. `ASKS`
is the `[{ask, label, when}]` list the page shows. Input is the `node`
block of `GET /api/learner/brief?node=<id>&format=json`. `src/lib/roadmap.ts`
re-exports the types.

## The page

`src/lib/roadmap-graph.ts` lays the graph out; nothing about the layout is stored
and boxes cannot be dragged. Milestones form the spine, their children sit left and
right. A prerequisite line that is not on the spine goes through `gutterPath()`,
which keeps it in the gaps between columns so it never crosses a label.

`reveal(id)` in `RoadmapGraph.svelte` pans to a box when it is selected or is the first
search hit (`match`). It centres on the part of the map that is on screen, because the
page around the map scrolls. Both effects run it untracked: following the pan offsets
would pull a drag back to the selected box.

The topic panel (`.side` in `RoadmapsView.svelte`, `.picked` in `SkillMap.svelte`)
sits beside the map when the view is wide enough. Both are size containers, because
the exercise rows inside stack by the panel's width, not the window's. `whyWords()`
in `src/lib/roadmaps.svelte.ts` turns the server's `why` text into the state words
the rest of the page uses.

## Known gaps

- `skills` in the lesson card is not checked against the tree, since the map
  shows skills it does not know under "Unknown skill".
- In cloud mode the streak sees at most 400 days of check-ins (one page).
- The cloud accepts a check-in with `energy` null; the local route requires 1 to 5.

## Who calls the routes

- The [Map](learning-map.md) page of the exercises home tab. Its Roadmaps panel is
  `RoadmapsView.svelte` in `src/components/server/roadmaps/`; one open roadmap is
  `MapRoute.svelte` in `src/components/server/learn/`. The addresses are
  `#view=roadmaps` and `#roadmap=<id>&node=<id>`.
- Home reads `/api/today`. Its main card, drawn by `ExercisesHome.svelte`, is an exercise; without an active
  session or an exercise in progress it is one for the first suggested topic that has an open exercise.
  `TodayPanel.svelte`, in the same folder as `RoadmapsView.svelte`, shows the check-in there. On the Map it
  also lists the suggested topics, and a click opens the topic. An open roadmap shows only its own "Next on
  this roadmap".
- Every successful request that changes something here sends the `map` event, so an open Home or Map shows a
  check-in an agent saved without a reload.
- Agents and the brief CLI call the routes too.

The pages and their addresses are described in [exercises](exercises.md).
