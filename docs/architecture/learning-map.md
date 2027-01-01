---
title: The Map (server mode)
covers: where the Map's data, layout, canvas, side panels, addresses, keys and saved settings live; how the one tree from domain down to exercise is formed from written links, counted links and guesses; the guesses file, how to install it, and what happens to a broken one
verified: 2027-01-01
---

# The Map (server mode)

The Map is a page of the Exercises home tab. It draws everything the learner has as one
tree: domain, area, skill, topic, exercise. Roadmaps are routes over that tree, not
branches of it. It replaced the separate Roadmaps and Skill map pages.

## Files

| file | owns |
|---|---|
| `src/components/server/learn/ExerciseTree.svelte` | the `By map` outline on the Exercises page |
| `src/lib/place-moves.svelte.ts` | the moves between the list, the Map and an exercise |
| `src/lib/learning-graph.ts` | `buildLearningGraph()`: items, links, the one main parent of each item, folding, routes. Pure, nothing stored |
| `src/lib/map-store.svelte.ts` | `map`: loads every source, builds the graph, holds folds and the selection, saves changes |
| `src/lib/map-layout.ts` | where each item sits: `buildMapTree`, `applyPins`, `forcesFor`, `MapSimulation`, `DEFAULT_SETTINGS`. No DOM |
| `src/lib/map-marks.ts` | the one drawing of an item's icon: shape, progress inside, practice band outside, and the `6/9` count |
| `src/lib/map-types.ts` | `Pin`, `MapSettings`, `MapOverrides`, `MapState`, `MapFilter`, `MapLight` |
| `src/lib/map-menu.ts` | what the right-click menu asks of the graph, such as the allowed parents of an item |
| `src/components/server/learn/MapView.svelte` | the page: toolbar, panels, addresses, page-wide keys |
| `src/components/server/learn/MapCanvas.svelte` | drawing, zoom, drag, and the keys of the focused canvas |
| `src/lib/map-actions.ts` | what can be marked, copied or deleted on an item, for the card and the menu |
| `src/components/server/learn/MapCard.svelte`, `MapMenu.svelte`, `MapPath.svelte` | the details card, the right-click menu, the path strip above the canvas |
| `src/components/server/learn/MapRoute.svelte`, `MapForces.svelte` | the panel of one roadmap, the settings panel |
| `src/components/server/learn/MapLegend.svelte` | the legend in the corner of the Map, for every mark |
| `server/map-data.mjs` | `/api/map`, and checking and installing the guesses file |

The Roadmaps and Skills list panels are the older `RoadmapsView.svelte` and
`SkillMap.svelte`, mounted with `embedded`. A step's details are `NodeDrawer.svelte`.

## How the tree is formed

Links are added in this order, and a later kind never replaces an earlier one:

1. **Written** (`by: author`): the learner's skill map, roadmaps, `topic.json` files, and
   the ids in an exercise's lesson.
2. **Counted** (`derived`): a topic trains the skills its own exercises name.
3. **Guessed** (`suggested`): from the guesses file, drawn dashed.

Each item below a domain then gets exactly one main parent. Only main links fold; the
others stay as extra links across the tree. Rules that surprise:

- The owner's own correction wins over everything, written links included.
- A guess can be a main parent only when the file offers it with `main: true`.
- For a topic, a main guess comes before a skill that was only counted, but after a skill
  written on it. A guess never lifts a topic out of the topic it was written into.
- An exercise prefers a topic to a skill, even a guessed topic.
- Confirming a guess (`Right place` on the card) stores the same parent as the owner's
  correction in `overrides.main`. The link then counts as written, and a later guess
  cannot replace it. Only the main place can be confirmed: one parent is stored per item.
- Moving an item away from a guessed main place also stores the removal of that guess.
  One Undo takes back both.
- What has no place hangs from the group `unplaced`, so nothing disappears.
- Copies of one exercise on several hosts are one item; this host's copy speaks first.

The graph is rebuilt when its data or a correction changes. Pins, folds and the selection
are ids kept beside it, so a rebuild does not touch them.

## Layout

The tree is laid out as rings: a branch is a sector, a level is a ring. That place is the
item's home. It is computed only for the items that are drawn, and again each time that set
changes. Opening a branch gives it a larger sector, so its neighbours can move; the camera
shifts so that the branch you opened or closed stays where it was on the screen. With `hold` at 1 (the default) items rest at home and the four
force settings do nothing. A pin is an offset from the parent's home, so a pinned item
follows its branch. The root's id is empty, so a pin right under it (a domain, the group
`unplaced`) is saved with the parent `root`: servers up to 0.145.0 refuse a whole
`state.json` that holds an empty parent.

## Folding and long branches

The first view shows domains and areas. The rest is drawn when its branch is opened, or when
a search, a roadmap or a link needs it. A branch draws 40 items (`LIMIT` in
`MapCanvas.svelte`), then an "N more" item with the id `more:<parent id>`, which cannot be dragged,
pinned or selected. "Open everything inside" stops near 600 items (`OPEN_AT_ONCE` in
`MapView.svelte`) and says so. Counts come from `rollUp`, which covers folded items too.

Lines, icons and names outside the view are skipped. At rest the Map asks for no frames;
`onframe` tells `MapView` to move the card after a frame.

## Actions on the card and in the menu

`src/lib/map-actions.ts` decides what an item offers; `MapCard.svelte` and `MapMenu.svelte`
only draw it. Add an action there first, so the two never differ.

What the actions do is in `src/lib/item-acts.svelte.ts`, which the Map and the search results
both use (`ResultActions.svelte`), as do the exercise lists (`src/lib/row-menu.ts`) and the side panel. `MapMenu` given `offMap` leaves out the light, branch and
pin entries and adds "Show on Map".

- `markTarget` says where a mark is stored: a roadmap node (the skill map is the roadmap
  `skills`) or an exercise folder on this host. A guessed skill has no target. A grader's
  pass hides the mark buttons.
- `promptsFor` gives the practice and planning texts. They name an exercise by its
  `<folder>/<name>`, taken from the node id, because its title is a readable name.
- `deleteBlocked` gives the reason delete is off. `syncedCopy` matches the fleet's row by
  `clientPath`: a row's `path` is absolute, and the card's path is relative to the served folder.
- `MapView` runs the actions. One taken from the menu opens the card, where the result and
  Undo show. Roadmaps are not drawn on the canvas, so they have a card but no menu.
- `MapCard` takes a snippet `main(node)`, drawn after Open exercise for every kind.
  `MapView` draws the focus buttons in it.
- `src/lib/map-focus.ts` decides the focus entries for the card and the menu: `focusScope`
  sorts what is inside an item into left, queued and left out (skipped or archived), and
  `runFocus` makes the change and returns its undo. All of it goes through the one store
  in `src/lib/focus.svelte.ts`, whose changes never throw: a failed save is in `focus.saveError`.
- `Start focus` is filled only with no active session, and never on an exercise, where
  `Open exercise` is the filled button.

## Icons, progress and the legend

`drawMark()` in `src/lib/map-marks.ts` is the only code that draws an item's icon. The canvas
and `MapLegend.svelte` both call it, so the legend shows what the Map draws. Inside the
outline is progress: a branch fills up by the share of items done, a topic or exercise shows
one of not started, in progress, marked done, passed or skipped. Outside the outline is a
band for recent practice, wider and brighter with more of it. `countOf()` writes the `6/9`
after a branch's name. Both read `rollUp`, and `map-store.svelte.ts` hands the graph the
state of each roadmap item. The legend opens by default on windows 700 px and wider, and the
browser remembers the choice under `gmd-map-legend`. When the Map takes the reader to an item
and the canvas is under 800 px wide, `fold()` closes the legend and leaves the saved choice alone.

The state words in the side panels, the topic drawer and the lineage view come from `LOOKS`
in `src/lib/roadmaps.svelte.ts`: `Passed` is the grader's word, `Marked done` the learner's
own. In lists the in-progress icon is the `mark-doing` class in `src/app.css`.

### Focus session marks

`src/lib/map-session.ts` turns the active session into a flag per exercise and a
"cleared/total" count per branch above it. Counts follow main parents only, as the branch's
own "6/9" does, so an exercise under two skills counts once. `MapView.svelte` passes null
without a session, and then nothing is worked out or drawn. `sessionMarksOf` in
`MapCanvas.svelte` picks which branches show the count and which only the flag. Selected
branches come first, then lit ones, then the rest by level; the rest give way to any icon,
flag or count they would touch, while a selected or lit one gives way only to a count
placed before it. Items off the screen take part, so panning never changes which counts
show. A mark never moves from the top left of its icon. Fold marks are placed first, as if
there were no session: a count that touches one shrinks to the flag, and a flag that still
touches one is left out. Names that touch a session mark move out, lose their count or go. A
selected, lit or route name with no free place stays: the count under it shrinks to the flag,
which is drawn over the name, and a flag on a route number is left out. Such names keep inside
the screen, so near its edge a pan can move one and change the count beside it.

### Focus switch

The `Focus` button in `MapView.svelte` shows only the active session. It is the light
`{ kind: 'focus', ids, next }` of `src/lib/map-types.ts`: `MapCanvas.svelte` fades what is not in
`ids` or above it, and draws the ring on `next`, which `sessionMarks` takes from `wayBack`. A search's
light wins over it, and it wins over a lit path. `startFocus` keeps the view, folds and filter in
`beforeFocus`, and `endFocus` gives them back. The search keeps its own copy in `kept`, because a
search can start and end while the switch is on. `frameSession` closes an open card, which could
cover the next exercise; `endFocus` reopens it only if its item is still the selected one and no
other card is open. Pressed during a search, the switch leaves the
search's view alone: clearing the search then frames the session, or gives back the first view.
A filter changed while the switch is on is replaced by the earlier one. `showRoute` ends the
switch without moving the canvas, because the route frames itself.

### Show only picked

The eye button in `learn/PickPanel.svelte` (`only`, `ononly`). It is not saved, and it ends when nothing
is picked or the page is left.

- Map: the Focus switch with other ids. `focusOn` is `session`, `picked` or null, and `focusIds` follows it.
  Going from one to the other keeps the first `beforeFocus`, so off leads back to the view from before both.
  `showRoute` ends it.
- List: `startOnlyPicks` in `ExercisesHome.svelte` puts the filter, the day, the session and the linked
  roadmap aside in `parked`, and `endOnlyPicks` gives them back. A pick in the full history on Home or a new link ends it
  without giving them back. `onlyPicked` narrows the outline and stays apart from `treeKeep`, which decides
  what a tick on a parent takes.

## Saved data

Everything is in `<config home>/map/` on the host and shared by all servers there. With
sync on, pins, corrections, guesses and focus sessions also reach the learner's other hosts
(`server/learner-sync.mjs`, sync service 1.5.0 or newer; an older one leaves them on this
host). Settings stay on the host. Why it works entry by entry:
[decision record 0011](../adr/0011-learner-data-syncs-entry-by-entry.md).

| file | holds | written by |
|---|---|---|
| `state.json` | pins, settings, corrections | `PATCH /api/map/state` |
| `guesses.json` | guessed links, proposed skills, principles | `gh-md-editor guesses <file>`, and sync |
| `focus.json` | focus sessions, their notes, the active one | `PATCH /api/focus`, and sync |
| `sync.json` | the ledger: every entry, when it changed or was removed | sync only |
| `pending-marks.json` | state marks the service could not take yet | `POST /api/roadmaps/<id>/progress` |

- `GET /api/map` answers `{guesses, guessesProblem, state, stateProblem}`. A missing file
  is normal. Both routes answer 403 while `exercises.enabled` is off.
- When `state.json` or `focus.json` is missing at a save, the server first writes it again from
  `sync.json` (`restoreMissing`), offline and with sync off too. Without that, a new file with one
  entry would read as the removal of all others, on every host. When it cannot be put back, the PATCH
  answers 503 and nothing is saved. So deleting a file does not empty it; remove the entries instead.
  Map settings are not in `sync.json`, so they start again from the defaults.
- Every 3 seconds the server compares the time of each file, without reading it. A change made by
  another program or server is sent to open pages as a `focus` or `map` event (`tellPages`).
  A server's own saves do not count as such a change (`markOwn`). A write that keeps the old file
  time is not noticed.
- A state mark made while the service is away is kept in `pending-marks.json`, shown once
  roadmaps load again, and sent within 30 seconds of the service being back, unless the
  node was changed later elsewhere (`server/pending-marks.mjs`).
- A waiting mark that the service refuses (400, 404 or 413) stays in `pending-marks.json`
  and is logged. The others are still sent. It is tried again after a restart.
- The first sync with an account copies each file to `<name>.before-sync-<time>.json`
  beside it. A changed account also leaves `sync.before-<name>-<time>.json`, the old ledger.
- Putting a backup back: stop every server of that config folder, move `sync.json` away,
  copy the files with `cp -p`, then start. What the copy lacks comes back from the service,
  and newer values of other hosts win. A copy without its old file time, put back beside
  the ledger, counts as removing everything it lacks, on every host.
- Edits made while no server runs share one time, the last save of their file. That time
  decides against edits on other hosts.
- `PATCH /api/focus` answers 409 for the id of a removed session.
- A focus session may also say what it was planned for: `purpose`, `concepts`, `by`, `query` and
  `partOf`. All are optional, `planProblem` in `server/learner-sync.mjs` holds their limits, and null in a
  change removes one. They sync inside the session's own entry, so with two edits the later one wins for
  all of it except the notes. A concept without an exercise goes in `concepts`, never in `items`: an
  older host hides a session that has an item not starting with `ex:`.
- `expect: {<id>: <updatedAt>}` in that PATCH saves only if each named session still has the
  `updatedAt` the sender read. Otherwise it answers 409 and the file stays as it was. A change of the
  notes alone does not count, because it leaves `updatedAt` alone. Versions up to 0.190.0 answer 400 to `expect`.
- The pages send `expect` too, for every session they change or delete, but not for notes. A title or
  purpose is checked against the version from when its box was opened (`beginTyping` in
  `src/lib/focus.svelte.ts`). After a refusal the page shows the current version, and typed text is
  kept in `focus.unsavedText`, to use again.
- `GET /api/focus?was=<id>` adds `was`: `removed` when the ledger holds the removal of that session, here
  or on another host, else `unknown`. It means something only for an id that is not in `sessions`.
  A PATCH that removes a session first notes it in the ledger, so this also works with sync off.
- The page behind `#focus=<id>` is `SessionPage.svelte`. For a session with a purpose or concepts it adds
  the purpose, a Next mark and `SessionGaps.svelte`, the list of concepts and what is done for each. Any
  other session looks as it did before. Items are `ex:<set>/<name>`, without a path, so a session keeps
  its exercises when they move into the exercise home.
- A PATCH carries single entries, with `null` to remove one, never the whole state. Two
  windows that save at once keep each other's pins.
- A broken `state.json` is never written over: the PATCH answers 409 until it is repaired
  or moved.
- Several server processes share the folder, so a save takes `state.json.lock`. The lock
  goes stale by age, not by pid, because a pid means nothing across containers.
- Folds and the selection live in memory only.

`gh-md-editor guesses <file>` checks the whole file first and changes nothing when an
entry is wrong. With `--dry-run` it writes nothing and prints what the file would place,
move, add or leave out, next to the installed one. An install keeps the valid file that was there as `guesses.previous.json`, and a
broken one as `guesses.broken-<time>.json`. An open Map shows new guesses within a few seconds.

`gh-md-editor unplaced [--json]` lists what the Map shows under "Not placed yet". A folder
named `unplaced` is served instead, unless `--json` or `--help` is given.

`gh-md-editor demo` opens the practice space (`server/demo-space.mjs`): a second server whose config
home and folder are both under `demo/` in the cache home. Unlike the two commands around it, it wins over
a folder of that name. The marker file `.gmd-demo` keeps its exercises out of an ordinary server's
list, and `--remove` deletes nothing without it. `IS_DEMO` switches off sync, search by meaning,
the version check and the schema catalogue, so a new outside request needs the same guard.

The guide in the practice space is `src/components/server/learn/GuideStrip.svelte`. Its steps, words and
facts are in `src/lib/walkthrough.svelte.ts`: a step is done when the app's own state shows it, and
`GUIDE_FACTS` in `server/demo-space.mjs` must list every fact, or it is dropped without an error. Progress is
`walkthrough.json` in the practice config home, behind `/api/walkthrough`, which answers null on an ordinary
server. The strip follows the `guide` topic of the event socket, checked on the server every 1.5 s, so a pass
written to the exercise's log shows by itself. The strip names buttons by their visible text, so renaming one there means changing `find` and the words
too. `Start over` ends unfinished sessions and saves the open exercise before the server rewrites it.

`gh-md-editor focus suggest '<name or expression>'...` proposes exercises for the concepts a task needs, one
group per concept. The code is `server/focus-suggest.mjs`. It only reads, and never uses meaning search.

- A name matches exactly, else when all words of one name are in the other. That second kind is marked
  `close match`. When two roadmaps use one name, the one with exercises is taken and the other is named.
- Reach follows the "do first" links: `known`, `ready`, `one step` (what is missing is proposed before it),
  `too far` (not proposed, the chain is named), `no exercise`, `not on the map`.
- One pass makes a topic known. An item with parts needs every part known.
- The learner's level and struggles are `aim` and `recentStruggles` in `GET /api/roadmaps/:id`. A server
  from before those fields gives an answer with `complete: false` and a line that says so.
- `--json` holds a `draft`, the input of `focus create`, which refuses it until `purpose` is filled in.

`gh-md-editor focus [--json]` shows the active focus session: progress, notes, the next item and
the state of every item, with the session's link. `focus list` shows all sessions and
`focus '<id or link>'` shows one. A folder named `focus` is served instead, by the same rule, unless
a word follows `focus`. That code is `server/focus-cli.mjs`, and it only reads. `focus create`, `focus change`
and `focus remove` are in `server/focus-write.mjs`: they save through a running server (`PATCH /api/focus`),
refuse when none runs, and never make a session active. For the commands that read:

- `idOf` takes only the id from a link. The link's address is never contacted, and no message repeats
  any part of a link except a valid id, because a link can hold a sign-in token.
- A printed link is the address `list-servers` shows, without the token. With no running server it is
  only `#focus=<id>`.
- It asks the first running server that has `/api/focus`. Without one it reads `map/focus.json` in
  the config folder itself, because the route would also start a sync.
- `missing` names what did not load. With sync on and no server it always has a `sync` entry, since
  newer changes from other hosts may not have arrived; `complete` is then false.
- An item without a copy is `not-found` only when all data loaded, else `unknown`. With sync off,
  other hosts are not looked at, so an exercise that exists only there is `not-found`.
- Exit 0 with or without an active session, 1 when the sessions did not load or none has the given id,
  2 for a bad argument or a link to something else, 3 when exercises are off.

`gh-md-editor focus select '<expression>' [--all] [--json]` lists the exercises an expression names,
for example `+git,state:new --exclude merge`. It creates no session and writes nothing. Each exercise
is the row `search` prints ([exercise rows](exercises.md#the-row-and-the-link-agents-get)), ending in its
`ex:` id. The JSON rows carry the same fields, and `linkNote` says when a link may not open.
`focus select --help` lists the whole syntax:

- `server/select-syntax.mjs` parses and evaluates. It has no imports and uses no browser or node APIs, so
  the page can share it. `selectIndex` in `src/lib/select-index.ts` turns the Map's graph into what it
  reads, and reaches the command through `server/dist/map-placement.mjs`.
- The graph comes from `loadMap` in `server/map-cli.mjs`, with the installed guesses. Focus sessions
  are read only when the expression has `session:`; if they do not load, `missing` says so and the rest answers.
- `picked` is what the expression names. `left` holds the finished, archived and skipped exercises among
  them that nobody asked for by name or state. A `guessed` note names what only a guessed link brought in.
- `difficulty:intro`, `core` or `stretch` reads `lesson.difficulty`, which `buildLearningGraph` copies to the
  exercise's node. When copies on several hosts disagree, the hardest counts. An exercise whose lesson
  names none matches no `difficulty:`.
- A mistake throws `SelectError` with `at`, the place in the text, and `fix`. The expression is parsed before
  any data is loaded. An unknown name behind `--exclude` is also refused, after loading: it would leave nothing out.
- `didYouMean` in the JSON is the nearest name (`title`, and `write` to type it) when a name matches nothing, else `null`.
- Exit 0 also when nothing matches, 1 when the data did not load, 2 for a bad argument or expression or an
  unknown name behind `--exclude`, 3 when exercises are off.

- Both commands are in `server/map-cli.mjs` and place items with the Map's own code:
  `src/lib/map-placement.ts`, bundled to `server/dist/map-placement.mjs` by
  `npm run build:server`. A source checkout needs that build first.
- They ask a running server, else read the same data in their own process.
- When other hosts' exercises, corrections or topic details do not load, the text starts
  with `INCOMPLETE` and the JSON has `complete: false` with the reasons in `missing`.

The smallest useful file (`kind` is `in`, `trains`, `shows`, `needs` or `route`):

```json
{ "version": 1,
  "links": [{ "from": "ex:<folder>/<name>", "to": "<roadmap item id>", "kind": "in",
              "main": true, "confidence": "medium", "reason": "why" }] }
```

## Search and practice colours

The home has one search box. On the Map, `typeInMap()` in `src/lib/learner-search.svelte.ts`
answers it in place, and `MapView.svelte` lights the matches the canvas can draw. Matches
that a filter hides, and roadmaps, are counted as "not shown on the Map". The view and the
folds from before the search are kept and given back when it ends. "Show as a list" leaves
the words in the history entry, so Back lights the same search again.

Practice colours are on by default; a saved `false` keeps them off. `src/lib/map-practice.ts`
adds up tries and passes of the last 12 weeks for every domain, area, skill, topic and
roadmap, counting each exercise once per item, and compares items of the same kind. The
group for unplaced items has numbers on its card but no colour. Roadmaps show theirs in the
roadmap list. `/api/activity` reads the attempts of this host only, so practice on another
host is not in the colours. `MapLegend.svelte` explains the scale.

## The current item

`src/lib/learn-place.svelte.ts` holds one item per browser window, in
`sessionStorage`: a graph id or an exercise folder. The left panel, the Exercises page
and the Map all draw it with `PlaceBar.svelte` (the switch and the path).

- Opening an exercise in any way sets it (`App-server.svelte`), and so does selecting
  an item on the Map. Folding, filtering and hovering do not.
- "Where am I", `h` and "You are here" use `last`, the exercise opened last in this window,
  so selecting something else on the Map leaves a way back. A window with none falls back
  to the newest `lastOpenedAt` on this host. Do not use `lastActivity` for this: it also counts
  checks and changed files, so it can name an exercise nobody opened.
- An exercise coming to the front adds one history entry. A `?exercise=` link acts once
  and is then removed from the address, so a reload keeps the place.

### Working on and Looking at

"Working on" (`WorkingOn.svelte`) is the active focus session and its current exercise;
"Looking at" is the current item above. Only the first survives browsing.

- They show in one place at a time, decided by `homeShown` and `placeInCrumbs` in
  `App-server.svelte`: the Exercises tab if any editor group shows it, else the left panel,
  else a compact `PlaceBar` beside the breadcrumbs of the group in use.
- `place.work` keeps the session exercise opened last. An exercise outside the session
  does not move it, and neither does adding to the session.
- "Back to" goes where `wayBack` in `src/lib/focus.svelte.ts` says: that exercise while it
  is left, then the one left after it, the same as "Next" in the panel. With none opened
  yet, the first one left.
- Starting a session over an active one keeps the old one. The message in the card
  (`runFocus` in `src/lib/map-focus.ts`) offers "Go back to" it, and Undo. The title is cut
  in the button by CSS, with all of it in the tooltip.
- Opening an exercise or starting a session switches the left panel to Exercises but never
  opens a panel the reader closed.

## The By map outline

`ExerciseTree.svelte` draws the Exercises page, grouped `By map`, from the same
`LearningGraph` as the Map. Only open branches become rows, and a branch lists 50 rows until
`Show all`. Its folding is its own; the Map's is not touched.

- **Arriving** is a new `landing.n` or a new current item: the branches above it open, a
  filter that hides it is cleared, and its row is scrolled to the middle and marked.
- **Returning** is not arriving. An entry the outline has shown carries `gmdLanded` in
  `history.state`, so Back to it keeps the scroll place. A pasted address has no mark, so it
  always scrolls to its row.
- The row is found by `[data-node]`. The path above the list also has an
  `aria-current=location`, so a check that takes the first match measures the path.
- An exercise's id is `ex:<topic>/<name>`. For a row from another host the name is the one
  that host sent.
- One page load reads the exercises once. The page sends the same new `load` id with the list and
  with each roadmap (`currentLoad`), and the server shares that read (`keepLoad` in
  `server/exercises.mjs`, `loadItems` in `server/progress-sync.mjs`). No id, or an unknown one,
  reads again. A folder open outside the served one adds rows to the list, never to a roadmap.
- `src/lib/place-moves.svelte.ts` holds the three moves (list, Map, exercise) that the bar's
  buttons and the keys `Alt+L`, `Alt+M` and `Alt+O` share. The keys are in
  `keybindings.svelte.ts`; on macOS `textFieldFocus` leaves them to a text field or an editor.

### Picking exercises in the list

`src/lib/pick.svelte.ts` holds the picks: one map of `ex:` ids for every grouping, each with who
brought it in (`src/lib/pick-set.ts`: by hand, or a rule). They are saved in `localStorage` under
`gmd.learn.picks`, 200 ms after a change and on `pagehide`; the `storage` event brings another
tab's change in and drops this tab's undo steps. `pickGestures` is one set of capturing listeners around the list. It reads
`data-pick` (an exercise) and `data-pick-parent` (a key that `leavesOf` in
`ExercisesHome.svelte` turns into exercises, honouring the filter), and stops the row's own
click only when it picked. A new row type needs only one of these attributes and a
`learn/PickBox.svelte`. Picking a parent or a range leaves out finished, skipped and archived
exercises; `picks.left` keeps them for `Include`. `learn/PickPanel.svelte` groups
the picks by topic, or by exercise set when there is no topic, so picking something loads the
graph. It makes the session in the order of the list as it is grouped, leaves out exercises no
host has any more, and shares `undoStart` (`focus.svelte.ts`) and
`backTo` (`map-focus.ts`) with the Map card. On macOS the key is Cmd, because Ctrl click is
the right click there. `Esc` only turns `Select` off; it never clears the picks.

The reader can put the picks in an order of their own. `move` in `PickPanel.svelte` does every move,
by drag or by `Alt+Up` and `Alt+Down`: a row inside its group, a group among the groups. The first move
stores the order shown (`orderPicks`), as the order of the map of ids plus `ordered`; from then on the
panel and the session follow it instead of the list, and a new pick goes last in its group. `resetOrder`
drops it. `rules`, saved beside it, holds the rules in the order they were added, so a move never
reorders the chips.

### Picking on the Map

The Map uses the same picks and the same `learn/PickPanel.svelte` (`onMap`). In `learn/MapCanvas.svelte`,
`pickItem` does every pick of one item: modifier click, `x`, and the entries of the card and the
right-click menu, whose words come from `pickOffer`. A parent takes only what the filter shows.
`mapBox` (`src/lib/map-box.ts`) says what a drawn box takes, and `pickMarks` (`src/lib/map-picks.ts`)
which icons get a tick or a dash. An arrow key moves the keyboard into the card, so `learn/MapView.svelte`
handles `x` there. The card reads the panel's size (`keepOff`) and moves out of its way.
With `Select` on, a drag draws a box and Space makes it pan; without it, Shift, Ctrl or Cmd
starts the box. Alt at the end takes out instead. Escape turns `Select` off after the card, the
side panel and the search are closed, and never clears the picks.

### Hide done

One setting for the Map and the exercise list, in `src/lib/hide-setting.svelte.ts`. It keeps two
choices under `gmd.learn.hideDone`: one for `Select` mode, where it starts on, and one for
outside it, where it starts off. `liftHideDone` puts it off for now when a link, a search or
`next` asks for a hidden item. That is not saved, and it ends when `Select` or the button is pressed.

- `hiddenWhenDone` (`src/lib/hide-done.ts`) says what hides: what is done, skipped or archived,
  and every parent with nothing left. A pick never hides, nor does anything it sits in, and with
  the Focus switch on neither do the session's exercises.
- On the Map hidden items keep their room in the layout, so nothing moves. They cannot be
  clicked, picked or reached with the arrow keys.
- `leftTexts` writes `5 left` in place of a parent's usual count. It is the number that picking
  the parent takes.
- The bar says `2 topics and 5 skills have no exercises yet.` with `Show` and `Hide` for both
  kinds. A skill that holds only empty topics counts too. What is marked done or skipped does
  not count, and an empty area is not named.
- `MapCard.svelte` lists what is left inside an item. `restText` words the line below it
  (`45 done, 2 skipped`), and its `Show` adds those after the rest.

## Addresses

`pageOfHash` in `src/lib/exercises-home.svelte.ts` sends all of these to the Map;
`readHash` in `MapView.svelte` does the rest.

| address | opens |
|---|---|
| `#view=map` | the Map, on the current item if this window has one, else at domains and areas |
| `#view=map&at=<id>` | that item, with the branches above it unfolded and its card open; an exercise is selected without a card |
| `#view=map&roadmap=<id>`, and `&at=<step id>` | that roadmap lit as a route with its card, or one step of it |
| `#view=map&set=<name>` | the topic that holds that exercise set; the set stays in the address |
| `#view=tree` with the same keys | not the Map: the Exercises page. `at` lands on the row in `By map`, `roadmap` keeps only the exercises of its steps, `set` opens the list by set |
| `#item=<id>`, `#skill=<id>`, `#roadmap=<id>&node=<id>` | the older forms, still read, never written |
| `#view=roadmaps`, `#view=skills` | the Roadmaps or Skills list panel; addresses of the old pages |

The Map replaces the current history entry as the selection moves; it adds none. An
address naming something that is gone shows a message. `src/lib/learn-link.ts` builds and reads
every form, without the query, so a copied link never holds the sign-in token. The Map ignores
`#view=tree` addresses while it is still mounted; reading one would write its own over it.

## Keys

`h`, `z` and Escape are handled on the window by `MapView.svelte`, except in a text field.
The rest are in `keys()` in `MapCanvas.svelte` and need the canvas focused. They are fixed,
not entries of the keybindings table; `KeybindingsTab.svelte` lists them by hand under the
table, so change both.
