---
title: Focus timer
covers: which file owns the timer's rules, storage, sync and pages; how often a host asks the sync service and why; how hosts tell each other to look; how recorded hours travel; where logged time, the tab title and the end of a timer show
verified: 2026-12-25
---

# Focus timer

One timer shared by every host on the same sync account. In the code it is called `pomodoro`.
It is off while `exercises.enabled` is off.

| part | file |
|---|---|
| rules: events, joining, which timer is current | `server/pomodoro.mjs` |
| files in `<config>/map/`, one folder per sync account | `server/pomodoro-store.mjs` |
| talking to the sync service | `server/pomodoro-sync.mjs` |
| calling the other hosts | `server/host-nudge.mjs` |
| hours per exercise | `server/pomodoro-totals.mjs` |
| HTTP routes and news to pages | `server/pomodoro-server.mjs` |
| page state | `src/lib/pomodoro.svelte.ts`, `src/lib/timer-page.svelte.ts` |
| when the pop-up and the nudge show | `src/lib/timer-ping.ts` |
| title bar, full form, start line | `TimerBar`, `TimerCompact`, `TimerFull`, `TimerStart` in `src/components/server/learn/` |

## How often a host asks

| state of the timer | one ask every |
|---|---|
| running, paused, or ended less than 10 minutes ago | 20 s |
| anything else | 60 s |

An open page changes nothing, except that a page asks once when it opens or becomes visible.
The reason is cost. The service must stay inside a free tier, and six hosts asking every 20 s
all day would pass it together with normal use. The constants are at the top of
`server/pomodoro-sync.mjs`; each ask is one request.

Speed does not come from asking. After an action a host sends an empty
`POST <Open URL>/api/pomodoro/look` to the others, and they ask at once. Asking by the clock
only covers hosts that cannot be reached.

## When the list of hosts is read

One read costs the service a read per host and per stored exercise. So `host-nudge.mjs` trusts
a list that names another host for 24 hours, and reads sooner only when the timer names a host
it lacks. A host that is alone waits 10 minutes, then 1 hour, then 24 hours between reads.
Any list the app fetches for another reason refreshes this one for free.

## How hours travel

A block moves from `pomodoro-timer` to `pomodoro-<year>` 10 minutes after its end and leaves a
mark behind. A host that sees a new mark reads that year in the same pass. Marks are forgotten
after 30 days; older hours are found by the full pass, at start and every 15 minutes.

## Where the hours, the title and the end show

`src/lib/logged-time.svelte.ts` holds the logged time for every page that lists exercises. It makes
one `GET /api/pomodoro/hours` for all rows, to the page's own server, and again only after recorded
time changed. That request never reaches the sync service. The full history on Home adds the `days` of the
same answer to its heatmap, except with a focus session picked, because hours are not split by session.

The tab title and the end follow the reader, not the clock. `FinishNudge.svelte` keeps its frame, and
the title keeps `Done:`, until `readerActed` in `src/lib/timer-ping.ts` sees a pointer or a key in that
tab. A `pointermove` without movement does not count: browsers send one when the page moves under a
resting mouse. The title shows whole minutes because browsers slow a hidden tab to about one update a minute.
