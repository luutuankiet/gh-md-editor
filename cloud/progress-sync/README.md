# progress-sync

Small Cloud Run service behind the opt-in fleet progress sync. Hosts push a snapshot of their
exercises; the home tab reads the merged view. Node 22, no framework, Firestore Native storage,
HTTP Basic auth. Not part of the npm package.

## API (JSON, Basic auth on everything except health)

| method and path | purpose |
|---|---|
| `GET /v1/health` | `{ ok, version }`, no auth |
| `PUT /v1/hosts/{host}/snapshot` | full current picture of one host; reply `{ ok, upserted, markedDeleted }` (plus `unchanged: true` when nothing differed) |
| `GET /v1/fleet` | all hosts, exercises and stand-ins (`standIns`, light rows, since v1.6.0); no blueprint text, but `lesson`, `restoredFrom`, `blueprintFiles`, `blueprintBytes`, `blueprintSavedAt` (when the copy was stored, since v1.6.0; absent for a copy stored before that), and `passes` (dates of grader passes) and `firstTry` (both since v1.7.0; absent means unknown, never zero) |
| `GET /v1/exercises/{host}/{id}` | one exercise. With a stored blueprint it adds `files: [{path, text}]`, `skipped: [{path, reason}]`, `blueprintHash`, `blueprintSavedAt` (when this copy was stored, since v1.6.0), `legacy: false`; without one, `legacy` is `true` when only the old inline `blueprint: {readme, task}` exists, else `false` |
| `POST /v1/hosts/{host}/blueprints/status` | `{ items: [{id, hash}] }` → `{ need: [id] }`: ids whose stored blueprint hash differs or is missing |
| `PUT /v1/blueprints/{host}/{id}` | `{ hash, files, skipped }` → `{ ok, bytes, files }`. 404 until the snapshot holding the exercise has been pushed |
| `DELETE /v1/exercises/{host}/{id}` | removes an archived exercise, its blueprint, attempt log and links; 409 unless `localDeleted` is true (a live one would come back with the next snapshot) |
| `DELETE /v1/hosts/{host}` | removes a host, its exercises, blueprints, attempt logs and links; reply `{ ok, deletedExercises, deletedBlueprints, deletedLinks }` |
| `GET /v1/usage` | `{ day, writes, cap, resetsInSeconds }`: document writes counted today (Pacific day) against the daily cap |
| `GET /v1/roadmaps` | `{ roadmaps: [{ id, title, summary, version, updatedAt, source, nodeCount }] }`, no nodes |
| `GET /v1/roadmaps/{rid}` | one roadmap with its nodes; 404 when absent |
| `PUT /v1/roadmaps/{rid}` | body is a roadmap whose `version` is the version you read (0 to create) → `{ ok, id, nodeCount, version, updatedAt }`; 409 `{ error, version }` when stale |
| `DELETE /v1/roadmaps/{rid}` | removes the roadmap (progress stays until `DELETE /v1/progress/{rid}`) |
| `GET /v1/skill-map` | the user's skill map, same shape as a roadmap with id `skills`; 404 until one is saved |
| `PUT /v1/skill-map` | same body, version rule and answer as `PUT /v1/roadmaps/{rid}`; node ids start with `skills.` |
| `GET /v1/progress` | progress of every roadmap |
| `GET /v1/progress/{rid}` | `{ roadmap, nodes: { <nodeId>: { state, at, source } } }` |
| `POST /v1/progress/{rid}` | `{ node, state, source, at?, keepNewer? }` or `{ items: [...] }` (200 max); `state` is `done`, `learning`, `skip` or null to clear; `source` is `exercise`, `manual` or `agent` |
| `DELETE /v1/progress/{rid}` | removes all progress of one roadmap |
| `GET /v1/learner` | `{ docs: [{ name, version, updatedAt }] }` (since v1.5.0) |
| `GET /v1/learner/{name}` | `{ name, version, updatedAt, entries }`; `version` 0 when never saved |
| `PUT /v1/learner/{name}` | `{ version, entries }`, whole document; 409 when `version` is not the stored one |
| `PUT /v1/attempt-logs/{host}/{id}` | `{ hash, rows }` → `{ ok, hash }`: the attempt log of one exercise (since v1.6.0, as are the routes below). 404 until the snapshot holding the exercise has been pushed |
| `POST /v1/attempt-logs/lacks` | `{ host, hashes: {id: hash} }` → `{ lacks: [id] }`: ids whose stored log is missing or has another hash |
| `GET /v1/attempt-logs/{host}/{id}` | `{ hash, rows }`, or 404 |
| `POST /v1/stand-ins` | `{ sid, origin: {host, id}, by, baseHash, base: {path: hash}, parent? }` → `{ sid, version }`; safe to repeat with the same `sid`; 409 when the `sid` names another stand-in |
| `PUT /v1/stand-ins/{sid}` | `{ by, version, files, filesHash, attempts, state, finished }` → `{ version }`; 409 `{ error, version }` when stale, 403 when `by` did not start it |
| `GET /v1/stand-ins/{sid}` | the full record; `files` is null until the first upload |
| `GET /v1/stand-ins?host=` | `{ standIns: [{ sid, origin, by, version, filesHash, state, finished, updatedAt, ack }] }`, those the host owns or works on; all without `host` |
| `POST /v1/stand-ins/{sid}/ack` | `{ host, version, mergedHash, conflicts: [path], note? }` → `{ ok }`; 403 when `host` is not the origin, 409 when `version` is older than the last one acknowledged or was never uploaded |
| `DELETE /v1/stand-ins/{sid}` | `{ by }` → `{ ok }`; 403 when `by` did not start it |
| `GET /v1/links?node=` or `?roadmap=` or `?exercise={host}~{id}` | `{ links, next }`; `limit` (500 default, 1000 max) and `after` page through |
| `POST /v1/links` | `{ nodes, host, exId, result, tries?, at? }`: upserts one link per node (20 max); the exercise is not checked to exist; `result` is `pass`, `fail` or `open` |
| `DELETE /v1/links/{node}~{host}~{exId}` | removes one link |
| `GET /v1/checkins?from&to` | `YYYY-MM-DD` bounds, default the last 90 days, newest first |
| `GET` and `PUT /v1/checkins/{YYYY-MM-DD}` | one day: `{ energy 1-5, minutesPlanned, minutesDone, note, plan: [nodeId], summary }` |

Host names match `[a-z0-9-]{1,40}`, exercise ids are 16 hex chars, body cap 5 MB (2 MB on
blueprints, attempt logs and stand-ins). `openUrl` must be a plain http(s) URL with no credentials, query or fragment.
Exercises missing from a snapshot are kept and flagged `localDeleted: true`, blueprint kept.
Errors are `401` with `WWW-Authenticate: Basic`, `400`/`403`/`404`/`409`/`413`/`429` with `{ "error": "..." }`, never a stack.

### Roadmaps

Storage only: the client computes frontier, readiness and suggestions from what these routes
return. Roadmap ids match `[a-z0-9-]{1,40}`; `skills` is reserved for the skill map
(400), which has its own route because older clients add their own `skills` entry to the list. A roadmap is at most 512 KB as JSON (413) and 2000 nodes. Every node id is dotted
lowercase and starts with `{rid}.`; `kind` is `milestone`, `topic` or `skill`; `parent` and
`prereqs` must name nodes of the same roadmap; `aliases` may name ids anywhere (skill-map ids).
`source` is `builtin`, `agent` (default) or `owner`.

### Exercise fields added after v1.0

Both are optional; a client that sends neither (v0.134 and older) is stored exactly as before.

- `lesson`: object or null, at most 8 KB as JSON (else 400). Re-cleaned field by field and a bad
  field is dropped alone: `principle`, `pattern` (up to 280 chars), `origin` {`project` 120,
  `repo` 200, `client` 120, `createdAt` `YYYY-MM-DD`, `story` 500}, `prerequisites` (6 strings of
  120), `difficulty` (`intro`, `core`, `stretch`), `minutes` (integer 1 to 240), `tags` (8 of
  `[a-z0-9-]{1,32}`), `skills` (4 dotted ids), `nodes`, `buildsOn` and
  `introduces` (8 roadmap node ids each, since v1.4.0). `version` and unknown fields are not stored.
  A lesson with no valid field is stored as null.
- `restoredFrom`: null or `"<host>~<16 hex id>"` (else 400), naming the archived exercise this one
  was restored from.
- The old inline `blueprint: {readme, task}` (32 KB per field) is still accepted.

A sent field replaces the stored one whole; a field not sent is kept. One exception: a client older
than 0.136.0, or one that names no version, cannot send `nodes`, `buildsOn` and `introduces`, so
the stored ones stay when its lesson replaces the rest.

Services before v1.4.0 dropped those three fields. The first snapshot a host sends to v1.4.0 or
later puts them back: live exercises from the snapshot, archived ones from `.grade/lesson.json` in
their stored blueprint (only missing fields are added; no blueprint means no repair). The host doc
then carries `linksRepaired: true` and this never runs again for that host.

### Learner documents and late marks (since v1.5.0)

A learner document holds Map pins and corrections, guesses or focus sessions as
`entries: { <key>: { t, v } | { t, gone: true } }`. The service only stores it; the hosts merge.
It is kept gzipped in `users/{user}/learner/{name}`, at most 1,000,000 bytes.

Exercises carry `byHand`: `true` when marked done by hand, `false` when not, `null` when unknown.

With `keepNewer: true` a progress item is dropped when the node was set or cleared after its `at`.
Hosts use it for marks made while they could not reach the service.

### Stand-ins (since v1.6.0)

A stand-in is an exercise done on another computer (`by`, the substitute) while its own host
(`origin.host`) is down. Only the substitute uploads to it and only the original acknowledges it.
All hosts share one login, so the service checks the host a request names; it cannot prove it.

- `sid` matches `[A-Za-z0-9_-]{8,64}` and is made by the substitute. Registering gives version 1,
  each upload adds one, and an upload carries the version it read.
- `files` and `filesHash` follow the rules and caps of `files` and `hash` under "Blueprints".
- `state` is `{ state, tries, finishedAt, lastActivity }`, so a page can show the up-to-date row.
- Attempt rows are stored as sent, grader messages included, except `session_id`, which is
  dropped. Each needs an `eid`. The log's `hash` is made by the host; the service only compares it.
  A log is at most 256 KB compressed (413).
- `ack` is null or `{ version, mergedHash, conflicts, note, at }`. `mergedHash` is the `filesHash`
  of the upload that was merged. A second ack for the same version replaces the first.
- An upload counts as acknowledged when the ack names the newest version and `conflicts` is empty.
  Until then `DELETE /v1/exercises/...` and `DELETE /v1/hosts/...` for the origin answer 409 with
  `code: "stand-in-active"`. A stand-in with no upload blocks nothing.
- A record goes 30 days after it was both finished and acknowledged, when a list or the fleet is
  next read. An unacknowledged one is never removed by the service.
- A 404 for an unknown stand-in or log says so in `error`; an older service answers `not found`.
  To tell whether a service has these routes, look for `standIns` in the fleet reply.

No composite index is needed: every query filters on one field.

### Blueprints

A full text copy of an exercise folder, stored apart from the exercise row so the fleet list
stays small. Rules the upload is checked against:

- Paths: relative, `/`-separated, 1 to 300 chars, no leading `/`, no `\` or NUL, no empty, `.`
  or `..` segment, at most 6 levels. No duplicates.
- Caps, in bytes of UTF-8 text: 64 KB per file, 256 KB in total, 200 files. Over a cap is a 400;
  the client is expected to leave such files out and list them in `skipped`.
- `skipped`: `[{path, reason}]`, reason one of `too-large`, `binary`, `over-cap`, `excluded`;
  informational, cut to the first 1000.
- `hash`: lowercase hex sha1 over the files sorted by path (plain string order), each fed as
  `path + "\0" + text + "\0"` in UTF-8. The service recomputes it and refuses a mismatch.

Kept until the exercise is removed with `DELETE /v1/exercises/...` or its host is deleted.

Data layout: `users/{user}/hosts/{host}`, `users/{user}/exercises/{host}~{exerciseId}` and
`users/{user}/blueprints/{host}~{exerciseId}` = `{ host, id, hash, files, skipped, bytes, savedAt }`.
A stored blueprint also sets `blueprintHash`, `blueprintBytes`, `blueprintFiles`, `blueprintSavedAt` on its exercise row.
Roadmap data: `users/{user}/roadmaps/{rid}` (nodes inline), `users/{user}/maps/skills` (the skill map), `users/{user}/progress/{rid}`,
`users/{user}/links/{nodeId}~{host}~{exerciseId}`, `users/{user}/checkins/{YYYY-MM-DD}` and the
write counter `users/{user}/usage/{YYYY-MM-DD}`. Stand-in data, gzipped: `users/{user}/attemptLogs/{host}~{exerciseId}`
and `users/{user}/standIns/{sid}`.

### Vectors (since v1.8.0)

For search by meaning across hosts. Each host uploads the embedding vectors of its own exercises;
their text is never sent here, and an upload with any other field is refused with a 400.

| route | what it does |
|---|---|
| `GET /v1/vectors` | `{hosts: [{host, rev, model, size, format, count}]}`, no vectors |
| `GET /v1/vectors/:host` | `{host, rev, model, size, format, items: [{id, hash, v}]}`; 404 when it has none |
| `PUT /v1/vectors/:host` | `{model, size, format, items}` replaces all of the host's vectors. The same content again answers `unchanged: true` and writes nothing. 409 when the host has not pushed a snapshot |
| `DELETE /v1/vectors/:host` | `{ok, deletedVectors}`, also when there were none |

- `v` is base64 of `size` signed bytes: the vector scaled so its largest number is 127 or -127. Bring
  it back to length 1 before comparing.
- `hash` is 32 hex chars, made by the client from the text it embedded. The service only stores it.
- `rev` changes when anything in the host's upload changes, so a client downloads only what is new.
- Caps per host: 2000 exercises, 1.8 MB of numbers (2000 exercises at 768 numbers fit), else 413.
- Deleting an exercise or a host deletes its vectors too.
- Anyone who can read a vector and use the same model can test whether a guessed text produced it.
  Treat vectors as private, like the lessons.

## Cost controls

- Each exercise doc and each host snapshot carries a content hash. An unchanged snapshot (the
  15 minute heartbeat) costs one read and one write; only changed exercises are rewritten.
  The host doc is written last, and only when every exercise write succeeded; otherwise the reply
  is a 500 and the next push tries again.
  Consequence: an exercise's `seenAt` moves only when its content changes. Use the host's
  `lastSeenAt` for freshness.
- `GET /v1/fleet` is cached in memory per user (5 minutes, cleared on every write). The service
  is capped at one instance, so the cache cannot go stale behind another instance.
- Vectors are grouped, up to 900 KB in one document: 300 exercises at 768 numbers are one document,
  so one write per upload and one read per download. The list is cached like the fleet. Vectors are
  not cached, and only one host's are read or written at a time, to stay inside 256 MiB.
- Daily write cap: each user may make `GMD_WRITE_CAP` document writes per Pacific day (default
  5000, well inside the Firestore free tier of 20,000). Once reached, every non-GET request gets
  `429` with `retry-after` (seconds to Pacific midnight); reads keep working. The counter lives
  in memory and is flushed to `users/{user}/usage/{day}` every 25 writes, every 60 s and on
  shutdown, so a restart can lose up to 24 counted writes. `GET /v1/usage` shows where you are.
- A billing budget with alerts at 50, 90 and 100% on the project is the backstop; create it once
  with `gcloud billing budgets create ... --filter-projects projects/<project number>`.

## Deploy

Needs `gcloud` (or a wrapper that picks credentials) and Node for the hash helper.

```bash
export PROJECT=<gcp-project-id>
export REGION=us-central1                 # optional
# export GCLOUD="my-wrapper gcloud"       # optional command prefix
bash scripts/deploy.sh
```

The script is rerunnable. It enables the APIs, creates the `(default)` Firestore Native database
if missing, a runtime service account (`roles/datastore.user` on the project, secret accessor on
the one secret), the `gmd-progress-users` secret (empty on first run), and deploys the Cloud Run
service from source: min 0 / max 1 instances, 256Mi, CPU throttled, unauthenticated at IAM level
(the app authenticates itself). It prints the endpoint URL.

## Add or replace a user

Users live in the secret `gmd-progress-users` as JSON `{ "<user>": "<scrypt hash>" }`, mounted into
the service as `GMD_USERS`. The script hashes a password, adds a new secret version and rolls a new
revision:

```bash
PROJECT=<gcp-project-id> OUT_FILE=./creds.env bash scripts/add-user.sh <username>
```

With no `PASSWORD` set it generates 32 random characters and writes `SYNC_ENDPOINT`,
`SYNC_USERNAME`, `SYNC_PASSWORD` to `OUT_FILE` (mode 600). To choose your own, set `PASSWORD`
(16 characters or more). Re-running for an existing username replaces its password.

## Smoke test

```bash
SYNC_ENDPOINT=... SYNC_USERNAME=... SYNC_PASSWORD=... bash scripts/smoke.sh
```

curl and coreutils only. It writes under a throwaway host `smoke-<random>`, checks lessons,
blueprints, stand-ins, validation and both deletes, removes what it wrote on exit and exits 0 when every check
passed. To test a release before live hosts see it, deploy with `--no-traffic --tag <name>`, run
the smoke test against the tagged URL, then `gcloud run services update-traffic --to-latest`.

## Admin cleanup

```bash
curl -u "$SYNC_USERNAME:$SYNC_PASSWORD" -X DELETE "$SYNC_ENDPOINT/v1/hosts/<host>"
```

## Local run

```bash
npm install
GMD_USERS='{"me":"'"$(PASSWORD=0123456789abcdef node scripts/hash-password.mjs)"'"}' npm start
```

(needs Application Default Credentials or the Firestore emulator.)
