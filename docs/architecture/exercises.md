---
title: Exercises, grading and chat (server mode)
covers: which files find teaching-exercises folders, remember what was open, delete an exercise safely, grade a solution, and draw the Exercises sidebar, the Exercises home tab (its page menu and page addresses, lesson cards, skills list, archived copies with restore) and the Chat view of the right panel; the settings that turn them on; how folders are ignored and this host's cloud rows removed; how an exercise is done on another computer while its own is down, and how that work is merged back; and the rules a change must not break
verified: 2027-01-01
---

# Exercises, grading and chat (server mode)

An exercise is a folder `<anywhere>/teaching-exercises/<topic>/<exercise>/`. The
editor lists these folders, opens them, runs an AI grader on request, and lets the
user continue the grader's conversation as a chat. Everything is **opt-in** and
there is no database: the truth is the exercise folder itself, plus one small
record per exercise for what was open.

| in the exercise folder | who writes it | what it is for |
|---|---|---|
| `README.md` | the author | optional: without it the instructions are the top comment of the entry file, see [the entry file](#the-entry-file) |
| `.grade/task.md` | the author | the challenge; a heading `# <exercise>: <summary>` gives the summary on the home tab, and the first plain line the concept under it |
| `.grade/prompt.md` | the author, optional | the grading prompt for this exercise only |
| `.grade/attempts.jsonl` | the server, append only | one line per event: `graded`, `manual-complete`, `reopened`, `chat-deleted` (its conversation is gone, so it is no longer offered) |

The state is computed from the attempts on every read and never stored: no lines
is `new`, any `pass` or `manual-complete` is `done`, anything else is `attempted`.
`reopened` takes back every `manual-complete` before it; a passed check stays.

## Where it lives

| file | symbol | what it is |
|---|---|---|
| `server/exercise-scan.mjs` | `createScanner`, `EX_SKIP`, `LIMITS` | the bounded folder walk and its cache |
| `server/exercise-records.mjs` | `createRecords` | last opened time and open files, one JSON file per exercise |
| `server/exercise-chats.mjs` | `ownedChatFile`, `deleteOwnedChat` | proves a Claude Code conversation belongs to an exercise, and deletes it |
| `server/exercise-delete.mjs` | `checkDeletable`, `takeAway`, `measure` | the one gate to deletion, the token, the rename |
| `server/exercises.mjs` | `createExercises`, `routes`, `listAll`, `describe`, `deleteOne` | joins the four files above and answers the routes; endpoint list at the top of the file |
| `server/index.mjs` | `SETTINGS_DEFAULTS`, `effectiveSettings`, `offReason` | the settings and the reason a feature is off |
| `server/index.mjs` | `apiExerciseGrade`, `apiExerciseComplete`, `graderArgv`, `parseVerdict` | grading and "mark complete" |
| `server/tmux-chats.mjs` | `createTmuxChats`, `describe`, `create`, `attach`, `scroll` | chats as tmux sessions: listing, starting, viewing, stopping |
| `server/index.mjs` | `apiChatCreate`, `apiChatList`, `apiChatStop`, `chatInfo`, `tmuxChatEnv` | the chat side of `/api/terminals` with `ns=chat` |
| `server/index.mjs` | `broadcastEvent` | the `/api/events` socket |
| `server/live-watch.mjs`, `const live` in `server/index.mjs` | `createLiveWatch` | what pages show (open file, folders, git, chats, language servers, guide, dbt), checked once for all pages and only while a visible page follows it |
| `src/lib/live.ts` | `follow`, `read` | the page's side: looks again when the server says so, asks on a timer only while the socket is down |
| `src/lib/teach.svelte.ts` | `teach`, `startEvents`, `exerciseDirOf`, `arrangeExercise` | settings in the page, server events turned into window events, what an exercise's file list shows |
| `src/lib/exercises-home.svelte.ts` | `home`, `loadHome`, `groupOf`, `topicsOf`, `winLine`, `exerciseUrl` | the home tab's state and its calls to the server; the line shown beside the confetti |
| `src/lib/exercises-home.svelte.ts` | `goPage`, `pageOfHash`, `HomePage`, `HomeGroup` | the home tab's pages: moving between them, and which page an address names |
| `server/progress-sync.mjs` | `createProgressSync`, `snapshotItems`, `route` | fleet sync: pushes this host's snapshot to the sync service and proxies the fleet list to the page |
| `server/exercise-ignore.mjs` | `ignoredFolders`, `isIgnored` | reads `exercises.ignoredFolders` and matches paths against it |
| `server/exercise-host-data.mjs` | `createHostData`, `suggestFolders`, `removeHost` | the `/api/host-data` routes: ignoring folders, and removing this host's cloud rows |
| `src/lib/exercises-home.svelte.ts` | `fleet`, `loadFleet`, `freshenFleet`, `remoteWins`, `remoteUrl` | the home tab's view of other hosts |
| `src/lib/exercise-progress.ts` | `progressOf` | streak, day grid and badges, worked out from the dates exercises were finished on |
| `src/lib/lineage.ts` | `buildLineage`, `itemOfNode` | what an exercise, topic, skill or roadmap item is related to; no framework |
| `src/lib/leads-to.svelte.ts` | `lineageOf`, `stepOf`, `holdersOf`, `exerciseItem`, `countOf`, `needAllMaps`, `refreshMaps` | the loaded maps, and the names, states and counts the lineage shows |
| `src/lib/reveal-item.svelte.ts` | `revealItem`, `reveal` | goes to any exercise, topic, skill or roadmap item |
| `src/components/server/learn/Lineage.svelte` | | draws where an item sits; each step goes there |
| `src/components/server/ExerciseProgress.svelte` | | draws them in Home's full history |
| `server/prompt-copy.mjs` | `copyPrompt` | reads what is typed in a chat's prompt |
| `src/lib/clip-card.ts` | `offerCopy`, `note` | the card in the bottom-right corner |
| `src/components/server/ExercisesPanel.svelte` | `openExercise` | the sidebar view, opening and resuming, reporting open files |
| `src/components/server/ExerciseSetPanel.svelte` | | the sidebar without a session: the set of the open exercise, all sets |
| `src/components/server/FocusSessionPanel.svelte` | | the sidebar in a focus session: the queue, `Next`, rename |
| `src/components/server/learn/FocusPage.svelte` | `make`, `focusRow`, `remove` | the page of all focus sessions: find, make, rename, finish, delete |
| `src/components/server/learn/SessionPage.svelte` | `start`, `place`, `take` | the page of one focus session: its menu, and the order of its exercises |
| `src/components/server/learn/SessionToday.svelte` | `go` | the main card on Home while a session is active, with `Continue` |
| `src/components/server/learn/HomeOthers.svelte` | | at most two other exercises on Home, each with a reason |
| `src/components/server/learn/HomeProgress.svelte` | | this week in one line on Home, and the full history folded under it |
| `src/components/server/learn/SessionLine.svelte` | | one session as its name, `5 of 12 done` and a bar, on Home |
| `src/lib/learn-link.ts` | `focusLink`, `focusOfHash`, `copyFocusLink` | the address of a focus session: building, reading and copying it |
| `src/components/server/learn/LinkField.svelte` | | the link, selected, when the browser refuses to copy |
| `src/components/server/FocusNotes.svelte` | `save`, `choose` | the notes of a session: drafts, saving, the three choices |
| `src/lib/focus.svelte.ts` | `startFocus`, `saveNotes` | the browser's copy of the sessions and every change to them |
| `src/components/server/ExercisesHome.svelte` | | the home tab: the menu and its pages |
| `src/components/server/SyncSettings.svelte` | | the Sync page: the cloud sync form, its status and last push |
| `src/components/server/roadmaps/TodayPanel.svelte` | | the check-in on Home; on the Map also the suggested topics |
| `src/components/server/ExerciseRowMenu.svelte`, `DeleteExercisesDialog.svelte` | | a row's menu; the preview and confirmation of a delete |
| `src/components/server/GradeDialog.svelte` | `run`, `trouble`, `openNextRow`, `startChat` | the Check solution dialog: Passed, Not yet or No result, with one main button. After a pass that button is the next exercise of the active session (`nextAfter` in `src/lib/focus.svelte.ts`), `Finish session`, or `See what is next`. No result is never recorded as a try |
| `src/components/server/ChatPanel.svelte` | | the Chat view: the list of live chats above, the one on screen below. The list follows the `chats` topic; what a chat prints has a socket of its own |
| `src/components/server/TerminalPanel.svelte` | `ns="chat"`, `gone` | the running chats; the same component as the Terminal tab |
| `src/components/App-server.svelte` | `rightView`, `showChat`, `openExercisesHome`, `closeTabsUnder` | which panel shows what, the home tab, closing tabs of deleted files |
| `src/components/App-server.svelte` | `EXERCISE_COMMANDS` | the palette commands: open the home, one per page, copy link, reveal the current exercise; the same list is registered for key bindings |

`server/exercises.mjs` never imports `server/index.mjs`; it is handed what it needs
as `deps`. Every `server/*.mjs` file must also be listed under `files` in
`server/package.json`, or the published package does not start.

## Settings that gate it

| key | default | effect |
|---|---|---|
| `exercises.enabled` | `false` | the sidebar view, the home tab, Check solution, and the Sessions list |
| `chat.enabled` | `false` | the Chat view and starting a chat terminal |
| `exercises.graderCommand`, `exercises.model`, `exercises.graderPrompt` | Claude Code, see `SETTINGS_DEFAULTS` | what grades, and the prompt when the exercise has none |
| `exercises.ignoredFolders` | `[]` | folders left out of the lists and of sync, see [Ignored folders](#ignored-folders) |
| `chat.command`, `chat.resumeCommand` | `claude`, `claude --resume {sessionId}` | what a new and a resumed chat run |
| `chat.pairProgramming` | `false` | a chat about an exercise gets `PAIR_PROGRAMMING_WATCH`, see [Pair programming](#pair-programming) |

They are read **only from the user's** `settings.json`, never from a workspace:
several of them are commands, and opening a repository must not choose a command to
run. The file is watched, and a change sends `{t:'settings'}` to every page. When it
does not parse, every key falls back to its default, and the refusal quotes the
parse error.

The server checks the gate per route: in the `routes` table, and in
`readExerciseBody` for `POST /api/exercises/grade` and `/complete`. The Sessions
list (`/api/chats`) needs both keys; a plain new chat needs only `chat.enabled`.
Every POST also insists on a JSON content type, so another web page cannot start a
grading with a plain form.

## Finding exercises

`createScanner().find(start, fresh)` walks down from a folder, level by level. It
stops at 10 levels, 20,000 folder reads or 2 seconds, and says `partial: true` when
the read or time limit cut it short. It skips `EX_SKIP` and hidden folders and never
follows a symlink. Inside a `tmp/` only `tmp/YYYYMMDD/teaching-exercises` counts,
because `tmp/` is full of scratch copies.

A start folder already inside a tree (a topic, an exercise, or deeper) takes no
walk: `treeScope` in `server/exercise-scan.mjs` reads the tree root from the path,
and `only` limits the sidebar and `listAll` to that topic or exercise.

The result is cached for 60 seconds per start folder. **Only the places are cached,
never what is in them**, so a verdict or a new exercise in a known place is never
stale. A warm call also looks again at the start folder, its `tmp/`, and every
`tmp/` the walk saw. What a warm cache can miss is a brand-new place elsewhere; the
Refresh buttons send `fresh=1` for that, and `/api/exercises/item` reads one
exercise with no scan.

The sidebar lists one folder. The home tab and the Sessions list use `listAll`: the
served folder, the open workspace, and every exercise with a record, wherever it is.

Every "Copy link" (home tab row, sidebar row, explorer, and the palette command
`gmd.exercises.copyLink`) builds the same `?folder=&exercise=` address through
`src/lib/exercise-link.ts`, which the sidebar opens on load. An exercise under a
dated `tmp/` folder is named by its full path, since another day may reuse the name.

### The row and the link agents get

`brief`, `search` and `focus select` print an exercise as one row, so the name an agent
repeats in a chat is the one on the card:

`[One per class](<url>) | Read the types | not started | intro | read-the-types/03-one-per-class`

| file | what it owns |
|---|---|
| `server/exercise-rows.mjs` | the row and its JSON fields: `title`, `setTitle`, `ref`, `state`, `difficulty`, `host`, `path`, `url`, and `urlMissing` with the reason when `url` is null |
| `server/exercise-address.mjs` | the address rule, `exerciseQuery` and `remoteHref`. No imports, so `src/lib/exercise-link.ts` uses the same code |

- The address starts with `sync.openUrl`, else with the running server's own address. With
  neither, the row says `no link:` and why. An exercise whose folder was deleted has no link either.
- An exercise of another host links to that host's `sync.openUrl`. Without one it has no link.
- `focus select` ends its row with `ex:<set>/<name>`, because `focus create` takes ids. Search
  accepts that id too.

### Hide done in the list

`Hide done` is one setting for the list and the Map ([how it decides](learning-map.md#hide-done)).
In the list `doneHides` tests each exercise row, and `By map` (`learn/ExerciseTree.svelte`) also
drops parents with nothing left and writes `5 left` on the others. A picked exercise always
stays. The archived copies at the bottom go too. When everything is hidden the list says so and
offers `Show them`; when a link asks for a hidden row the button goes off for now, with a line
that says it.

`Show empty`, in `By map`, lists areas, skills and topics without exercises. With `Hide done` on
it brings back empty topics and skills with what they sit in, but not an area that holds neither.

### Ignored folders

`exercises.ignoredFolders` is a list of folders whose exercises this host leaves
out, for a served folder that also holds other machines' files (a mirror, a
container's home). An entry is absolute or starts with `~/`; a relative path and `/`
are refused, and a bad entry in `settings.json` is skipped. Whole folder names only:
`/a/dev` leaves `/a/dev-two` alone. Each entry also counts as its real path, because
exercises are compared by real path.

The filter sits in `listAll`, so it covers the home tab, the Sessions list, the sync
snapshot, and what reads that snapshot (skill map, activity, learner search). It runs
before anything is read: records are kept, and an exercise comes back unchanged when
its folder is no longer ignored. The sidebar's topic list (`apiTopics`) is **not**
filtered, because it lists a folder the user opened.

## Records and resume

A record is `~/.config/gh-md-editor/exercises/<hash of the real path>.json` (or
under `$GH_MD_EDITOR_HOME/config/`) with
`lastOpenedAt` and `openFiles` (at most 20, relative to the exercise). Each file is
replaced whole by a rename, so two servers cannot tear one; the last writer wins. A
record with a higher `version` is never overwritten.

`src/components/server/ExercisesPanel.svelte` does the reporting. One second after
the open files of the active exercise change it sends the list; opening an exercise
opens the stored files first and the entrypoint last, so the entrypoint is active.
It sends nothing while tabs are being restored or an exercise is opening, because a
half-opened list would replace the good one.

When the exercise folder is gone but its project is still there, `listAll` drops the
record. When the project is gone too, the row stays as "Not available" with a Forget
action, because a disk may only be unmounted.

## Focus sessions and their notes

A focus session is a queue of exercises with a title and notes. The server keeps it in
`focus.json` (see [learning-map.md](learning-map.md)); `src/lib/focus.svelte.ts` is the only
browser code that writes it, through `PATCH /api/focus`. `node server/index.mjs focus` prints
the active session with its notes.

- **Queue changes and notes are saved apart.** A failed queue change waits in the store behind
  `Retry`. Failed notes stay with their text box. A queue change to a session that was changed
  elsewhere in the meantime is refused and dropped, not retried: the page shows the current version.
- **Typed text is in browser storage from the first key** (`gmd:focus-notes:<id>`), and is
  removed only when the server has confirmed that same text. A page closed before the save sends
  it at the next open.
- Notes are saved one second after typing stops, when the box loses the focus, when the tab is
  hidden, and when the block is removed (Leave, Finish, a switch).
- `saveNotes` reads the server first. If the notes there are newer than the ones this edit began
  from, nothing is written and the reader picks `Keep both`, `Use mine` or `Use theirs`.
- **An answer can arrive late.** A rename answered before a notes save can land after it and
  carry the older notes. `FocusNotes` ignores an answer older than its last save; without that
  the next save would overwrite the newer text without asking.
- The open row stays in the queue after a pass, and moves under `done` when another exercise
  is opened.
- **A delete is sent 10 seconds after the click** (`deleteFocus`, `UNDO_MS`). The server and the
  other hosts refuse a deleted id for good, so Undo can only work before that. The wait is in
  the page's memory: a tab closed or reloaded in that time keeps the session.
- `reopenFocus` makes the session active; `reopenForLater`, used by the list, does not.
  `saveForLater` makes a session and leaves the active one alone; `startFocus` does not.
- Active and finished are read from `active` and `endedAt`; no status is stored. Of the rest, paused is a
  session with an exercise opened or cleared after `createdAt` (`workedSince`), and planned is every other.
  That a session was active once is not stored, so one started and left with nothing opened reads planned.
- The list sorts by `updatedAt`, so a rename moves its row. `focusRow` finds the row again by id
  to keep the keyboard focus.
- `GET /api/exercises` says `opened` for an exercise with saved open files. The set view shows it
  as `In progress`, as a session does.

### Focus sessions on Home

`ExercisesHome.svelte` picks what Home shows; the rules are in `src/lib/focus.svelte.ts`.

- One main card. With an active session it is `SessionToday.svelte`. Without one it is the exercise in progress
  worked on last, else one for today's first suggested topic that has an open exercise, and the card also offers the
  paused session as `Resume`. `HomeOthers.svelte` adds at most two other exercises, each with one reason.
  During a session, one that is not in it says "Outside your focus".
- `Continue` on the session card is `todayNext`: the left panel's own `panelNext`, or the exercise the panel is
  on when that is the only one left. The panel and the card must use the same rule, or they offer different
  exercises.
- `Resume` offers `pausedLast`: the session with the newest `pausedAt`. The server writes that time when an
  unfinished session stops being active, also when another one replaces it, and leaves `updatedAt` alone.
  Sessions paused before the server kept it have none: then it is the one changed or worked on last, if it was
  worked on since it was made. A session that was never active is not offered.
- The progress strip (`HomeProgress.svelte`) is always there; `Show full history` adds the rest under it. The
  history lists every unfinished session and those finished in the last 14 days.
- Home asks for today's plan again on the `map` event, which every saved roadmap, check-in or focus change
  sends, on the `exercises` event after a grade, and when its browser tab comes back into view.
- `doneSince` counts exercises first finished after `createdAt`. It returns null when a date is missing, or is
  only the bare day the session was made on, and the page then leaves the count out.
- `Show` in the history narrows the activity squares, topics and tags to one session (`onlySession`). A click there opens
  Exercises for that session (`listSession`), with `Clear`. Neither is stored. Study minutes belong to a day,
  not to an exercise, so one session's squares have none.
- `rowsOfAll` reads the exercise lists once for many sessions. `pausedLast` goes through every unfinished
  session, so read each date once there and not inside the sort.

## Progress

Streak, totals and badges are computed in the page on every load, because a day is
the reader's own calendar day. The only stored part is
`exercise-wins.jsonl` in the settings folder: deleting a finished exercise deletes
its attempts, so `keepWin` in `server/exercises.mjs` first copies its date there and
a streak survives tidying up. Today not being done yet does not break a streak.

## Fleet sync

Opt-in, off by default. The user-only `sync.*` settings (`enabled`, `endpoint`,
`username`, `password`, `host`, `openUrl`) turn it on; a workspace cannot set them.
The node server pushes this host's whole snapshot (`PUT /v1/hosts/<host>/snapshot`)
5 s after start, 10 s after any `POST /api/exercises/*`, and every 15 min. An agent
writes an exercise straight to disk, so `look()` also compares the list of exercise folders
once a minute: one that appeared or went away sends a snapshot 10 s later. A new folder is
watched for 10 minutes, and a file added or changed in it or its `.grade/` sends again. The
look reads only known places, so a brand-new place elsewhere waits for the next scan. The
service keeps exercises a snapshot no longer lists and marks them `localDeleted`;
the home tab shows those as archived, and their finish dates still count.

The page never talks to the service. It calls `/api/sync/fleet` (cached 30 s on the
server), `/api/sync/settings` and `/api/sync/test`. The password is never sent to the
page: the settings reply carries `passwordSet` instead, and an empty password on
save keeps the saved one. Only opening `settings.json` itself shows it, see
[settings secrets](server-http-surface.md#secrets-in-settingsjson).

A remote row links to `<openUrl>/?folder=<project>&exercise=<path>` in a new tab. No
token is ever uploaded. On a host started with `--auth`, the link works at once when
the browser signed in to that host in the last 90 days: the `gmd_token_<port>` cookie
is `SameSite=Lax` so a top-level link from another host carries it. Otherwise the host
shows its [sign-in page](server-http-surface.md#signing-in-with---auth) first.

With sync off, `/api/sync/fleet` answers `{enabled:false}`: By host and the archived
copies are not shown, and the Sync page still offers the form.

## Ignoring folders and removing this host's cloud data

`server/exercise-host-data.mjs` answers these, behind `exercises.enabled`;
`server/progress-sync.mjs` hands it the few service calls it may make.

| route | why it exists |
|---|---|
| `GET /api/host-data` | the ignored folders with counts, suggestions, what the service holds under this host's name, and an unfinished removal; it works with sync off while the login is saved |
| `POST /api/host-data/ignore/preview` | shows what ignoring a folder takes away, before anything changes |
| `POST /api/host-data/ignore` | adds the folder and records its cloud rows for cleanup |
| `POST /api/host-data/unignore` | removes the folder, and drops cleanup entries no other ignored folder covers |
| `POST /api/host-data/remove` | turns sync off and deletes this host's cloud rows; the body names the host the user confirmed, and a rename since then answers 409 |

`exercise-host-data.json` in the settings folder holds what must survive a restart:

| key | why |
|---|---|
| `cleanup` | the rows (`id`, `path`) to delete because their folder was ignored |
| `removal` | a removal that has not finished, with its error, so the page can offer it again |
| `epoch` | changes when a removal ends, so every server process of this user forgets which copies it thought the service held |

**Suggestions.** `suggestFolders` offers a folder when at least 3 exercises, and 80%
of those under it, are copies of another host's: the same path from
`tmp/<date>/teaching-exercises/` down. The copy with the deeper path is taken as the
mirror, so the original host is not told to ignore its own work.

**Cleanup of ignored rows.** The next snapshot no longer lists the exercises, so the
service marks them `localDeleted`; `cleanUp` then deletes the recorded rows still
marked so. Rows that were already archived are recorded only when another host has
the same exercise: the last copy is kept. Only the ignore route records rows, so a
folder added by hand in `settings.json` is ignored but its rows show as Archived.
The rows go with a later push, not with the click; the server then sends the
`exercises` event, and an open page reads its row count again.

**Removal order** (`removeHost`):

1. write `removal` to the file;
2. set `sync.enabled` to false, so a later failure uploads nothing again;
3. wait for the running push of this process; other processes check the setting
   before each upload;
4. send `DELETE /v1/hosts/<host>` until a repeat finds no exercises or copies, at most
   4 times. The repeat catches what another process was still writing;
5. clear `removal`. On an error it stays with the reason, and the user runs the
   removal again; nothing retries by itself. Turning sync on drops it.

The service needs no change for this: version 1.3.0 already has both DELETE routes.
Exercise folders and records on disk are never touched.

The page side is `src/components/server/HostDataSettings.svelte`, shown in the
Settings tab and on the home's Sync page, with entries in the palette and the home
menu.

## The entry file

`server/exercise-entry.mjs` decides which file an exercise opens on, in order:

1. `entry` in `.grade/lesson.json`, a path relative to the exercise folder. One that is
   missing, or that leaves the folder (also through a link), is ignored.
2. the line `Entrypoint: <path>` in `README.md`
3. `ex.*`
4. the first visible file

Without a README, the comment at the top of that file is the instructions, in the
comment style of the file. It counts only when it has one of the headings `Story`,
`Goal`, `Read first` or `In your codebase` alone on a line; any other top comment
(`# imports`) is ordinary code. Lines that start with `│` inside it are a code block.

## Lesson cards and the skills list

An exercise may carry `.grade/lesson.json`: principle, pattern, origin (project,
repo, client, date, story), prerequisites, difficulty (`intro`, `core`, `stretch`),
minutes, tags and up to 4 skill ids. `cleanLesson` in `server/exercise-lesson.mjs`
reads it (8 KB cap) and keeps only the fields that pass; a file with none comes
out as `lesson: null`. The page runs the result through `asLesson` in
`src/lib/lesson.ts` again, so a row from an older server or another host is safe.
`LessonCard.svelte` draws the card under the exercise name on the home tab, in the
topic, state and host views. The search also looks in the principle, pattern,
project and tags (`lessonText`).

The snapshot carries each row's lesson, and the cloud service cleans it with the
same rules (`cloud/progress-sync/index.mjs`, no shared code). The service does not
store the lesson `version`; a lesson it cannot read is stored as null. It keeps only the
fields it lists, so a new lesson field needs a service release too, or other hosts never see it.

The **Skills list** panel of the [Map](learning-map.md) (`SkillMap.svelte`) is a tree, domain then
area then skill, that belongs to the learner: the roadmap `skills`, a starter copy
until they change it ([roadmaps](roadmaps.md)). `fillSkillMap` in
`src/lib/skill-map.svelte.ts` fills it on every render from the skill ids the exercises
name, local and remote, archived ones included; the fill is never stored. An id the tree
does not know is listed under its own name. Ids are permanent: rename a title
freely, never rename or reuse an id.

## The home tab's learning views

The home tab is a menu of pages. The menu stays at the top while the page scrolls.

| page | address | what it shows |
|---|---|---|
| Search | `#view=search&q=<words>` | results for the box in the menu; it has no menu button |
| Home | `#view=home`, `#view=today`, `#view=progress` | one main card with the next exercise, at most two others, the check-in, this week's progress, "Ask your agent". The full history is folded: totals, badges, focus sessions, the activity squares, and the topics and tags practised most in the last 14 days. `#view=progress` opens it with the history open |
| Exercises | `#view=exercises` | search and filters, then the exercises by map, topic, state, host, created or updated date; archived copies at the bottom, except by host |
| Map | `#view=map`, `#item=<id>`, `#skill=<id>`, `#roadmap=<id>&node=<id>` | the whole tree, with the roadmaps and the skills list as side panels ([the Map](learning-map.md)); `#view=roadmaps` and `#view=skills` open those panels |
| Focus | `#view=focus` | all sessions: active, paused, planned, finished; the left panel's `Switch session` opens it |
| One focus session | `#focus=<id>` | its progress, notes and exercises; the menu marks Focus |
| Sync | `#view=sync` | the cloud sync form; Test is disabled until changes are saved |

Opening `#focus=<id>` only shows the session. The active session is one value shared by
every synced host, so it changes on `Start` or `Continue`, never on load and not on a page's `Reopen`:
otherwise a reload or a restored tab would switch it everywhere. The address holds the
id, so a rename keeps it working, and `focusLink` leaves the query out, so a copied
link never carries a token. An unknown id says so and never shows another session.
`Reopen` on the session page and the Focus page clears `endedAt` and leaves `active`
alone. `ReopenedLine.svelte` then offers `Undo` (puts the first `endedAt` back) and `Continue`.
The left panel's own `Reopen` still makes the session active.
The left panel follows `focus.active` through an effect in `ExercisesPanel.svelte`; only a
session that was just finished stays without being active.
`WorkingOn.svelte` names the host of an exercise that is elsewhere. It opens the tab without
`noopener`, because with it `window.open` always returns null and a blocked tab looks the same.
`canBeNext` skips an exercise on a host without an address, so `WorkingOn` falls back to it
itself, to offer `Copy path`.
The page reads the other hosts' exercises when it opens; `Refresh` reads them again. With sync
on, `freshenFleet` also asks on opening Exercises or Search, when the browser tab becomes
visible, and each minute while one of those two pages is on screen, at most once in 30 s. Until a
host has uploaded its list, about 5 seconds after it starts, its exercises can show as
`Not found on any host`.

`home.page` holds the page and `home.group` the grouping of the Exercises list
(`tree`, `topic`, `state`, `host`, `created` or `updated`). Change them with `goPage(page, group?)` in
`src/lib/exercises-home.svelte.ts`: it adds a history entry, so Back and Forward walk
the pages, and does nothing when nothing changes. A grouping has its own address,
`#view=topic|state|host|created|updated`; links saved before the menu existed used the same ones and
still work. The menu's Exercises button writes `#view=exercises` and keeps the last
grouping until a reload, which shows that address by topic. By host needs cloud sync; with sync off it shows the list by topic.
The two date groupings (`dateGroups`) use calendar days on the reader's clock: `createdAt` is when the
exercise folder was made, `lastActivity` the latest of opened, checked and code file changed. Topics,
skills and roadmap steps carry no dates, so only exercises are listed.

By set (`topic`), by state and by date list the other synced hosts' exercises too, drawn with the
row of By host. By set puts them after this host's sets, one folded section per host and set; the
others mix them in by the chosen order. The filter and its tags cover them; `This workspace only`
and a picked day leave them out. In `ExercisesHome.svelte` they are `awayAll`, `awayPassing` (after
the filter) and `away` (after `Hide done` and the picks), never part of `passing` or `shown`: so a
set's progress, Next and `Delete all` see this host's exercises only. The number in a state or
date heading and the filter's match count include them. A pick is stored as `ex:<topic>/<name>`
(`pickId`), without a host, so the same exercise name in the same set on two hosts is one pick.

Opening an exercise from the home (`openFromHome`) adds a history entry too, with the
address unchanged. The entry's state (`gmdHome`, `gmdExercise`) tells `followHistory`
what Back and Forward show. Back restores the search and grouping, and puts the opened
row back at its old place on screen. A filter does not change whether a topic counts as
finished.

`pageOfHash` turns an address into a page. `MapView.svelte` reads the
item, skill or roadmap in it itself, and rewrites the address as the reader moves on the Map. The tab opens on Home, and coming back to it in the same window
keeps the last page. On a page load, a `#view=` address brings the home to the front only
when no home tab was restored. `#skill=` and `#roadmap=` do so on a fresh link even with
one restored, but not on a reload. So a reload with the home open never pulls the reader
away from a file. Closing the home removes its address, or a reload would open it again.

The menu's height is the CSS variable `--menu-h` on `.home`. Anything sticky inside
a page must add it to its `top`, or it ends up under the menu; `scroll-padding-top` on
`.home` covers what is scrolled to. Each page keeps its own scroll place until a reload, so
Back after a jump returns to the same row. The Map fills the
window and does not scroll.

The Exercises filter (`home.filter`) stays on when the reader visits another page. The
search and filters are hidden for 8 exercises or fewer with sync off, but always shown
while a filter is on, and once shown they stay until the reader leaves the page.

The Sync form stays mounted and hidden on the other pages, so half-typed settings survive a
page change. They are lost when another editor tab is shown, which unmounts the home.

`ExerciseRow.svelte` (`src/components/server/learn/`) draws every exercise row. Its
`primary` prop fills the button: at most one row per screen, the suggested one.
State words are the same in rows, filters, the skills list and the roadmaps: Not
started, In progress, Done.

Opening an exercise opens its code file only, in the current editor group, after the
other files left open in it last time (`openExercise`). `.grade/task.md` is skipped when
restoring, because older versions opened it themselves; it opens only when the exercise
has no code file, or by hand from the file tree. `MarkdownTab` gets `reading` for that
file: the rendered page alone, with a button for the source.
The markdown renderer links bare text only when it starts with a scheme or `www.`,
so a file name such as `main.py` is not a link.

Every group of the exercise list closes, in all six views. `src/lib/group-folds.svelte.ts` keeps
what is open per view in `localStorage` under `gmd.learn.folds`. While a filter is on, groups start
open and closing one is not saved. The open group's header is sticky under the page menu: the
offset is `--menu-h` plus `--said-h`, so a row's `scroll-margin-top` must include both.

In these lists `ExerciseRow.svelte` gets `fold`. `compact` is a row of at most two lines, with the
rest behind its arrow; `full` shows the rest too, held to a set height by `Bounded.svelte`. Without
`fold` (the skill map, the roadmap drawer) the row keeps its older, taller markup.
A reveal (`revealItem`) lands in By map if that view is on, else in By set, or in By host for a row
of another host; the other views are never a target.

`Lineage.svelte` (prop `item`) shows where an item sits, in the order exercise, topic, skill,
roadmap. It marks the item itself, and a click on any other step goes there. The step's hover
text has its full path and, for a skill or roadmap item, the description, the state and
"n of m exercises done". An item with no skill or roadmap says "Not linked to a skill or
roadmap yet". `ExerciseRow` draws it, so every list has it except on rows whose folder is
gone. Topic headers, search results, the skill panel and the roadmap item drawer draw
it too.

`src/lib/lineage.ts` works out the links from plain data. A link is `explicit` when somebody
wrote it, and `guess` when it follows from two written ones. Guesses are dashed and say
"guess"; those between a skill and a roadmap item stay behind "Show N guessed links".
`skills.<id>` in a lesson's `nodes` and `<id>` in its `skills` are the same link.
`src/lib/leads-to.svelte.ts` feeds it. It loads every roadmap once (`needAllMaps`), and again
after a grader run or when the list comes back into view (`refreshMaps`).

| item | id |
|---|---|
| exercise on this host | its path |
| exercise on another host | `<host>~<id>` |
| topic on this host | its folder path |
| topic on another host | `host:<host>/<topic>` |

To go to an item from code, call `revealItem(kind, id)` in `src/lib/reveal-item.svelte.ts`
and nothing else. A skill or roadmap item opens on its own map. For an exercise or topic it
sets `reveal.waiting` and shows the Exercises list; `land()` in `ExercisesHome.svelte` waits
for the list, clears the filters, scrolls to the row or topic and marks it (`reveal.at`). The
effect that calls `land()` must stay declared after the one that restores the scroll place,
or the restored scroll wins. A search result and "Do this next" still open their target
themselves. The palette command `gmd.exercises.reveal` does this for the exercise of the
active tab only, and shows a message when that tab is not part of one.

Picking a topic or a tag in Home's full history clears the other filters, sets that one (a topic
becomes the search text) and opens Exercises by topic. When no listed exercise matches, the
reader stays on Home and a line says so. Picking a day in the activity squares opens Exercises with only the
exercises tried that day, and a Clear button; By host ignores the day. The match is on the real folder: `path`
in `/api/activity` equals `dir` in the exercises list (`path` in that list is the form
the page opens files with, which is not always the full path). When no listed exercise matches the day, the reader stays on
Home and a line says why: nothing practised on this host that day, or the exercises are
no longer in the list.

### The search page

The box in the menu searches exercises, roadmap topics and skills from every page of the
home. `/` focuses it, also on an open roadmap, unless the reader is in a field, an editor or
a dialog. In the box itself `/` is the shortcut while the box is empty or its words are
not being edited, and a character otherwise. State and requests are in `src/lib/learner-search.svelte.ts`, the rows in
`src/components/server/learn/SearchResults.svelte`, the start list in `SearchStart.svelte`
beside it, and the box and its keys in `ExercisesHome.svelte`.

A row says "In focus" when its exercise is in the active focus session, and "In another focus"
when it is only in another one that is not ended; topics and skills show how many of
their exercises are, once the Map has loaded. The rows of the Exercises list say it too
(`src/lib/focus-flag.svelte.ts`, `FocusFlag.svelte`). A right click on a result opens the
Map's menu and card over the page (`ResultActions.svelte`). The result links carry
`data-link-menu`: without it `App-server.svelte` leaves every link to the browser's own
menu, and Shift with a right click still does.

The boxes inside Exercises and the Map's roadmap and skills panels (`learn/FilterBar.svelte`)
only narrow that page by words. They are named "Filter ..." and are smaller than the search
box on purpose. With words typed, "Search everything for ..." passes them to the search page.

- Typing replaces the address and adds no history entry, so one Back leaves the search. The
  answer stays in memory: Back from a result shows the same rows, unfolded groups, scroll and
  focus, and only refreshes the states and prerequisites on the rows.
- Every question takes a number. An answer to an older one is dropped.
- Keyword rows (`/api/learner-search`) never wait for the meaning rows
  (`/api/learner-search/meaning`), which arrive later in their own group, normally below.
  While the server builds its index the page asks every 3 s.
- Exercises on other hosts are found too, marked `on host <name>`, and open there in a new tab;
  one whose host gave no address opens By host. Every row, local or on another host, has the exercise menu on right-click.
- Rows from a saved copy stay put when its refresh ends. A line below them then offers the
  newer matches (`Show them`), or says the copy may be out of date when the refresh failed.
  The fields behind this are in [the saved copies](learner-search.md#the-saved-copies).
- The state of the meaning search is one line of fixed height above all rows, always there, so
  its text can change without moving a row.
- On a weak match (`exactMatch: false`) the meaning group goes above the keyword rows, but
  only within 1.5 s of them (`LEAD_WITHIN`) and if the reader has not begun. `askMeaning` decides this once, when the answer arrives.
  A key, a click, the wheel, a pointer movement, the focus in the results or an opened row
  counts as begun; a pointer that only rests on the rows does not. Otherwise the group goes
  below and nothing on screen moves. The lower of the two leaves out what the upper shows.
- The first keyword row stands alone as the best match. The rest follow in groups, in the
  server's `groupOrder`, three rows each until "Show all". Rows marked `weaker` are in no
  group: they wait behind one "Show weaker matches (N)" button at the end of the keyword rows.
- "Next: <title> (<state>)" under the best match is the server's `next`. It is hidden when the
  best match on screen is not the server's first row, which can happen when meaning rows lead.
- When the server cut the list (`total` is over the rows it sent), the status read to screen
  readers says "Showing the closest N", N being the keyword rows sent. It is not visible text.
- A 403 means `exercises.enabled` is off: the page says "Search is switched off." with the
  server's reason, has no Try again, and does not ask for meaning rows. With the setting off,
  opening `?view=exercises` gives the plain editor and no reason, because the home never opens.
  Switching it off while the home is open empties the tab at once: it stays, blank, with no
  search box and no reason. So the 403 text shows only when an answer beats that settings event.
- Search again and Try again keep unfolded groups. A space after the words asks nothing.
- A click in the empty box, or `/`, opens a list with "Do this next" and up to three recent
  exercises. It lies over the page and closes when typing starts or the focus leaves. The page
  focusing the box on load does not open it. Escape closes it before it does anything else.
- A row starts with its state, drawn from `STATE_LOOK` like the rest of the home. The home's
  own list wins over the state in the answer, so an exercise whose folder is gone says
  "Missing". An exercise row shows the readable title (the folder name is its tooltip) and its
  summary; other kinds show their title.
- The last line, "Do first", names up to three open prerequisites with their states, and
  "Ready: prerequisites done" says none is left. A skipped one counts as done. A row that is
  itself done or skipped, or has no prerequisites, has no such line.
- Rows are links, not a listbox. Arrows move the focus, Enter in the box opens the first row,
  Escape clears the words and a second Escape returns to the page before. If typing made
  the entry (`history.state.gmdSearch` names the page before) that is a Back, not a new entry.
- Item text is only ever drawn as text; matches are marked by splitting the string.

## Work done while a computer is down

Any synced host can do another host's exercise. The folder made for that is a
*stand-in*: it counts as the original everywhere, its work goes to the service, and
the original's host merges it. The page offers `Do it here` on every row of another
host with a saved copy, and makes it the main button when that host does not answer.

| part | file | what it does |
|---|---|---|
| the computer you use meanwhile | `server/stand-ins.mjs` | start, upload, finish, keep, move the folder away; also decides which host is down |
| the original's host | `server/stand-in-return.mjs` | fetch, back up, merge, add attempts, acknowledge, settle conflicts |
| the decision per file | `server/stand-in-merge.mjs` | `decideFile`, `mergeFiles`: pure functions, no disk |
| the service, from 1.6.0 | `cloud/progress-sync/stand-ins.mjs` | the `/v1/stand-ins` and `/v1/attempt-logs` routes, see its [README](../../cloud/progress-sync/README.md) |
| the page | `src/lib/stand-in.svelte.ts`, `src/components/server/learn/StandInActs.svelte` | when to offer it, the words, the buttons |
| two versions of a file | `src/lib/two-versions.svelte.ts`, `src/components/server/learn/TwoVersionsDialog.svelte` | the comparison and the choice |

**Identity.** `.grade/stand-in.json` marks the folder, and counts only while
`<config home>/stand-ins/<sid>/local.json` knows it. A copy of the folder is an
ordinary exercise. A stand-in is left out of its host's own snapshot.

**Down** means that the host's `openUrl` gives no answer in 2 s, or a 5xx (a proxy in
front of a dead host answers 502). The server asks, not the browser. A host with no
address to ask counts as down when it was not seen for 20 minutes.

**How the merge decides.** Each file is compared by hash with the version both sides
started from:

| changed on | result |
|---|---|
| the stand-in only | taken, after a backup |
| the original only | kept |
| both, to different texts | the original's text stays in place, the other is kept beside it until the learner chooses |
| deleted on the stand-in | kept, and listed in the acknowledgement; a merge never deletes a file |

Attempts are added by `eid`, so a repeated merge adds nothing twice. An added row has
`doneOn` with the host it was done on. The log is appended to, so rows can be out of
time order in the file: read them through `byTime`.

A merge does not wait for `Finish`: every upload is brought home at the next push of
the original's host, 5 s after its start and every 15 min. It runs before the snapshot,
so the same push carries the result.

**What holds a merge back:** a running check, a running chat in the exercise, unsaved
text in an open page, an exercise that is being deleted or is not on the host, and an
earlier stand-in of the same exercise that still waits. It is tried again every 60 s.
A page reports unsaved files to `POST /api/sync/unsaved` and repeats that; a report
ends after 90 s, so a closed laptop cannot block a merge for ever.

**Backups** are on the original's host in `<config home>/stand-ins/<sid>/`:
`backup/<hash>/<path>` has each file as it was before it was replaced, and the attempts
log before rows were added. `theirs/` has the other version of each conflict, `base/` the
text both sides started from when it could be had, and `refused.json` files that may
not be written. Nothing removes these.

**The stand-in's folder** moves to `<config home>/stand-ins/<sid>/done/` only when it was
finished, the original acknowledged exactly this content with no open conflict, and
nothing here is in use or unsaved. It is removed 30 days later, but never while it holds
files that did not travel: hidden and build folders, `.env`, links, binary or large
files. Those are named in `leftOut` (finish reply and `GET /api/sync/stand-ins`), and
deleting such an exercise by hand is refused until they are moved or deleted.

**An older service** is recognised by a fleet reply without `standIns`, never by a 404:
the new routes also answer 404 for an unknown exercise. The feature is then off, and
attempts logs are not uploaded. It is asked again on every push, so an update of the
service needs no restart here.

## Archived copies, restore and forget

After each snapshot the server uploads a full text copy (a *blueprint*) of every
exercise whose copy changed. `collectBlueprint` in `server/exercise-blueprint.mjs`
walks the folder, `.grade/` included, and leaves out `.grade/attempts.jsonl`,
symlinks, hidden and build folders, hidden files, files named like secrets (`.env`, keys,
`gcp-credentials.json`; by name only, so a password typed into `ex.py` is uploaded), binary files and files over 64 KB, within 256 KB,
200 files and 6 levels; each left-out path is listed in `skipped` with a reason.
The hash is sha1 over the files sorted by path, each fed as `path + "\0" + text +
"\0"`; the service computes the same and refuses a body whose hash does not match,
a path with an empty, `.` or `..` segment, and a body over 2 MB (413).

The server asks `POST /v1/hosts/<host>/blueprints/status` once which copies the
service lacks, then `PUT /v1/blueprints/<host>/<id>` for those. A service without
the blueprint routes answers 404 to the status call; the server logs it once and
uploads no copies until restart, and snapshots go on as before.

`ArchivedExercises.svelte` lists the archived rows under the topic and state views,
and the host view shows its Read and Restore buttons on each archived row. Read
opens `BlueprintDialog.svelte`, through `GET /api/sync/blueprint`. The service's
`GET /v1/exercises/<host>/<id>` always has `legacy`; `files` and `skipped` are
absent when no copy was ever uploaded, and the server then rebuilds `README.md` and
`.grade/task.md` from the old inline copy, marked partial. A copy is also partial when
anything but the attempts file was left out (`isPartial`).

Restore (`POST /api/sync/restore`) re-creates the copy under the served folder at
`tmp/<today>/teaching-exercises/<topic>/<name>/`, never at its old path.
`restoreBlueprint` checks every path first, refuses a target that resolves outside
the served folder (a symlinked `tmp/` included), creates files with `wx` so nothing
is overwritten, and writes `.grade/restored.json`. A row that some exercise was
restored from is hidden from the archive and not counted twice in the skills list.
Forget (`POST /api/sync/forget`) deletes an archived row and its copy from the
service; the service answers 409 for a row still live on its host.

Restore takes a `mode`. `last`, the default, writes the folder as the learner left
it, answer included. `fresh` first puts each `.grade/starter/<path>` over `<path>`
(`freshFiles`), so the exercise is unsolved again; files the learner added under
other names stay. The starting files are written by whoever builds the exercise,
never by the server, and travel in the ordinary copy, so the service knows nothing
about them. `GET /api/sync/blueprint` answers `canStartFresh`: false when there are
no starting files, or when one was left out of the copy while the learner's version
was kept, because that would hand back the old answer as new. `fresh` is then
refused with 400. The list does not say which copies can start fresh, so the Restore
button reads the copy first and then offers `Start fresh` and `As I left it`, or only
the second with "Your old answer is still in it".

### Reading a copy from the command line

`gh-md-editor exercises show HOST~ID|SET/NAME [--file PATH]` prints one exercise of any
synced host (`server/exercise-show.mjs`). It reads this host's exercises from their
folders and the others from the stored copy, so the other host may be off.

- **What it prints:** `README.md` and `.grade/task.md`, then the names of the other files.
  Without a README it prints the comment at the top of the entry file. A solution is
  marked in the list; its text is printed only with `--file`.
- **Exit codes:** 0 shown, 1 not there or two exercises have that name, 2 bad usage,
  3 cannot tell.
- **Saved copies:** each copy read from the service is kept in
  `<config folder>/shown-exercises/`, one file per exercise and login, and is used when
  the service does not answer. The output then says how old it is. Only the 50 most
  recent stay. A saved copy holds every stored file, **solution files included**, so the
  folder is mode 700 and the files 600.
- **Time:** all requests together get 3.2 s. That is just over the 3 s after which the
  list of hosts falls back to its own saved copy (`server/fleet-evidence.mjs`).

A list of hosts that is cut off half way counts as no answer. Read as an empty list, it
would make `exercises free` call a taken name free, drop the other hosts from `brief`,
and replace the saved list.

## Grading

The grader reads the disk, so the dialog first calls `saveExercise(dir)` in
`App-server.svelte`, which saves every open edit under the exercise folder. If one
cannot be saved, nothing is graded and the dialog names the file.

`gmd:grade` opens the dialog, which posts to `/api/exercises/grade` and reads a
stream of JSON lines. The server runs the grader in the exercise folder, with the
prompt from `.grade/prompt.md`, else the setting, else `DEFAULT_GRADER_PROMPT`. The
command is a setting, so any harness works as long as the last JSON line of its
answer has `verdict` set to `pass` or `retry`. An array runs without a shell; a string
runs through the login shell, with the prompt passed in `GMD_GRADER_PROMPT` so that
quoting cannot break it.

A verdict appends a `graded` line with the grader's session id and sends confetti or
a shake to **every** open page, with the `exercise` it is about so the page can show
the streak and topic count beside it. "Mark done" does the same. No verdict line means nothing is recorded. Closing
the dialog ends the request, and that stops the grader.

## Chat

Chat is a view of the **right panel**, beside Source Control. It is not in the bottom
panel; a saved layout from when it was is moved over on load. `showChat` widens a
narrow panel to about 480 px once only, so a width the user picks later is kept.

- **The list holds live chats only.** `From grading` and `Other chats` differ by who
  started them. Each is a tmux session on the user's default tmux socket, so it
  outlives this server and other tools on the host can open it. See the next section.
  `/api/chats` (session ids in the attempts files) only adds the verdict to a row.
- **Stop leaves no row.** For a chat from a grading it also deletes the conversation:
  the page adds `conversation=delete`, and `stopGradingChat` in `server/exercises.mjs`
  stops the chat, waits for it to be gone, deletes what `ownedChatFile` proves, and appends
  `chat-deleted`. A conversation begun by `/clear` in that chat goes too; one picked with
  `/resume` is older than the chat and stays. Every other chat keeps its conversation, and
  `claude --resume` finds it. A chat that ends by itself, or is stopped in another tool,
  deletes nothing.
- **Opening one.** `gmd:new-chat` carries `terminalId`, `resume`, `cwd` and `label`.
  `src/components/server/TerminalPanel.svelte` asks the server what is running
  first and shows that terminal instead of resuming the conversation twice.
- **The folder matters.** Claude Code only finds a conversation from the folder it
  began in, so a resume runs in the exercise folder. With no `cwd` the server looks up
  the owner with `folderOfSession`.

### Recording a verdict from a chat

`gh-md-editor verdict pass|retry --message "..."` (`server/verdict-cli.mjs`) records a check done in a
chat. It posts to `/api/exercises/verdict` on the nearest running server, which appends a `graded` row
with `via: chat` and sends the same effect as Check solution. It never writes the file itself. The same
verdict and message again from the same session within 60 seconds adds nothing.

How a chat learns the command (`server/exercise-verdict-note.mjs`):

- At start, and before each grading or exercise chat, the server writes `bin/gh-md-editor` and
  `chat-note.md` in its cache folder. The first is one fixed path that runs the version started last.
- A grading gets the text at the end of its prompt, so a chat that continues it already knows.
- A chat started in an exercise folder gets the text through `--append-system-prompt-file`.
  Claude reuses the system prompt a session began with, so an older session also needs
  `--system-prompt-snapshot off`; without it the file is ignored and nothing says so.
- Only a `chat.command` that starts with `claude` is changed, and only with flags that `claude --help`
  lists, because an unknown flag stops it. Another program finds the text at `$GMD_CHAT_NOTE`.
- `--allowedTools` lets this one command run unasked. Claude still asks when anything is chained to it,
  even an `echo`, so the text says to run it alone. The check itself still asks: it runs code.

Why a grading does not record twice: it runs with `GMD_GRADING=1`, and there the command only says that
the final JSON line is what counts. The server removes that variable from its own environment, or a
server started from inside a grading would hand it to every chat. A hook that posts `win` or `retry`
after a chat verdict shows no second effect: `apiEffect` drops one matching post within 60 seconds.

### Where a chat runs

The server keeps no list of chats. `GET /api/terminals?ns=chat` reads tmux each time:
the session options `@gmd_origin`, `@gmd_claude` and `@gmd_exercise` say what this
editor started, and Claude Code's registry (`~/.claude/sessions/<pid>.json`, matched by
terminal) says which conversation a pane runs. A session started elsewhere is listed
too when a pane runs the chat program. The id is `tmux:<session name>`.

| `state` | what it means |
|---|---|
| `running` | a pane runs the chat |
| `idle` | the chat has exited, another pane of the session is still alive |
| `ended` | the command failed; `ended` has its last lines and its exit status, `null` when tmux did not report one, and Stop removes the row |

- **Closing a view ends nothing.** Each open view is one attached tmux client. Only
  `DELETE /api/terminals?id=&created=` stops a chat; `created` guards a reused name.
  `&conversation=delete` is refused with 400 unless `origin` is `grading`.
- **One conversation, one chat.** A resume of a conversation that already runs returns
  that chat with `attached: true`. If it runs outside tmux, the answer is 409.
- **Errors the form can place.** 400 with `field` for a missing folder or a bad name;
  409 with `code: 'name_taken'` and `id` for a taken name. `hidden` counts the sessions
  another tool marked as hidden, which are not listed.
- **The environment is cleaned.** The first call may start the tmux server, whose
  environment every later session inherits. With `--auth` the chat gets
  `GMD_TOKEN_FILE`, never the token. `PATH` goes through `/usr/bin/env`, because tmux
  replaces a `PATH` given with `-e` by the caller's.
- **Without tmux 3.2 or newer** the chat has `mode: 'direct'`: a child of this server
  that ends with it.
- **Tests** set `GMD_TMUX_SOCKET`, so they never touch the user's own sessions.

### Working in a chat from the browser

| button or event | what happens |
|---|---|
| text selected in Claude Code | it sends the text as an OSC 52 sequence; the page copies it, or shows a card to tap when the browser wants a click first. Only the visible chat, never replayed output |
| Zoom in, the percentage, Zoom out (top of the same column) | write `gh-md-editor.chat.fontSize` (8 to 24 px) to the user settings file, so the chat alone gets a smaller or bigger font and refits to more or fewer columns at the same panel width; the pty is told the new size. Clicking the percentage removes the key, and the chat follows `terminal.integrated.fontSize` again. A hand edit of the key applies the same way |
| Scroll up, Scroll down, Jump to newest (the column left of the prompt) | the socket takes `{t:'scroll', to:'up'\|'down'\|'end'}`; in tmux the server sends a full-screen program PageUp, PageDown and Ctrl+End, and moves tmux's own history for any other |
| Show screen text | `ScreenTextDialog.svelte` shows the screen as plain text to select by hand |
| Copy my prompt | `copyPrompt` opens the prompt in Claude Code's external editor, reads the file, closes the editor and leaves the draft as it was |
| `POST /api/effect` from a hook | the chat gets `CC_WEB_URL`, so a hook can send `win` (confetti) or `retry` (shake) to every open page |

### Pair programming

With `chat.pairProgramming` on (and `exercises.enabled`), a chat about an exercise
starts in the exercise folder with `PAIR_PROGRAMMING_WATCH=<absolute real path of the
exercise>`. That variable is the whole contract: the command line is unchanged, and
the chat tool, or a hook in it, must read the variable and follow the folder.

| how the chat is opened | with the setting on |
|---|---|
| Start a chat, after a grading | gets the variable |
| a row in the Sessions list that is not running | gets the variable |
| a row that is already running | shown as it is; a running process cannot be given a variable, so stop the chat and open it again |
| New Chat while the active file is in an exercise, or the workspace is one | gets the variable; the chat starts in the exercise, not in the workspace |
| any other New Chat | an ordinary chat |

The Exercises sidebar and the home tab have no chat action of their own.
`exerciseForChat` in `server/exercises.mjs` decides: the client sends only a folder,
and the server resolves symlinks and insists on an existing exercise inside the served
folder. An exercise elsewhere on the machine still opens a chat, without the variable.
The setting is read for each new chat, so a change needs no restart.

## Deleting

The page asks for a preview, shows what goes and what stays, then sends back each
path with the token from the preview. For each exercise `deleteOne`:

1. runs `checkDeletable` again and compares the token;
2. renames the folder to `.deleting-<uuid>` beside it, and checks it is still the
   folder that was previewed; a swapped one is put back;
3. stops the chats running in it, and waits up to 3 seconds for them to end; if one
   survives, the folder is put back and the delete is refused with the chat's name;
4. deletes the conversations it can prove are its own, then the folder and the record;
5. removes the topic, `teaching-exercises` and dated folders, only if empty.

A crash after step 2 leaves a `.deleting-*` folder. The next delete in that topic
removes it once it is 10 minutes old. Deletes run one at a time. Afterwards every
page gets `{t:'exercises', deleted}` and closes the tabs of those files. Unsaved tabs
stay open, except in the window where the user confirmed.

## Rules a change must not break

| rule | why |
|---|---|
| Every delete goes through `checkDeletable`. It refuses anything that is not a verified exercise: wrong depth, no `.grade/` with a known file in it, a path with `..` or a symlink, a folder with its own `.git`, or one that holds the served or home folder | this is a recursive delete of a path that came from a browser; a folder that only has the right name may be real work |
| Delete needs the preview's token, which names the real path and the identity of the folder and its `.grade/` | the user agreed to delete what they saw, not whatever is at that path now |
| The rename comes before anything is removed, chats included | until it has proven to hold the right folder, every step can still be undone |
| A refused item does not stop the others, and is reported with its reason | a batch must say exactly what stayed |
| "Delete all done" sends `onlyDone`, and the server checks the state again | an exercise can change between the list and the click |
| A conversation is deleted only when `ownedChatFile` proves it: a UUID, a regular file in the folder Claude Code uses for this exercise, and a first recorded `cwd` equal to the exercise | `.grade/attempts.jsonl` is plain text; a pasted id must never delete a real work session |
| Running chats are stopped before their file is deleted | a live one writes the file again on its way out |
| Grading and deleting exclude each other, through `beginGrade` and the `deleting` set | the grader works in that folder |
| `append` may create `.grade/` and nothing above it, and a record is saved only if the folder still exists | a late verdict or a second browser must not bring back a deleted exercise |
| Attempts are appended, never rewritten | two writers cannot lose each other's line, and the history of verdicts stays |
| `server/index.mjs` deletes `PAIR_PROGRAMMING_WATCH` from its own environment before it starts anything, and only a chat about an exercise sets it again | every child copies the server's environment, and an upgrade hands the old one on; a grader or a terminal that inherits it would start pair programming |
| The scan stays bounded, on demand, and without a watcher or timer | the served folder can be a whole home directory |
| `.grade/` stays hidden in the exercise's file list, through `arrangeExercise` | it can hold the reference solution |
| The client's `exerciseDirOf` and the server's must agree | one decides what the page offers, the other what the server accepts |

## Exercise context hides on project files

`activeExerciseDir` in `App-server.svelte` decides: it is null for a project file, a diff, and no open tab.
The line beside the breadcrumbs (`placeInCrumbs`) needs it. The idle `Start timer` chip needs it or the
Exercises tab; a running, paused or just finished timer always shows. `TimerBar.svelte` stays mounted and
hides the idle chip with `visibility`, because it also runs the clock, the pop-up and the finish nudge, and
removing the chip moves the command box. With no chip to take the focus, closing the popover from inside it
calls `focusEditor`.

## Known limits

- Only Claude Code conversations can be deleted. A chat from another harness can be
  listed and resumed through the settings, and is counted as kept.
- A folder with a visible file but no `.grade/` is listed as `new`, and cannot be
  deleted from the editor.
- A removed or ignored row can come back. Another machine, or a server with a different
  settings folder, that syncs under the same `sync.host` does not see this host's
  settings and uploads its own list; a version without `exercises.ignoredFolders`
  uploads the ignored exercises too. Stopping that needs a change in the sync service.
