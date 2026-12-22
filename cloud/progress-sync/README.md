# progress-sync

Small Cloud Run service behind the opt-in fleet progress sync. Hosts push a snapshot of their
exercises; the home tab reads the merged view. Node 22, no framework, Firestore Native storage,
HTTP Basic auth. Not part of the npm package.

## API (JSON, Basic auth on everything except health)

| method and path | purpose |
|---|---|
| `GET /v1/health` | `{ ok, version }`, no auth |
| `PUT /v1/hosts/{host}/snapshot` | full current picture of one host; reply `{ ok, upserted, markedDeleted }` (plus `unchanged: true` when nothing differed) |
| `GET /v1/fleet` | all hosts and exercises; no blueprint text, but `lesson`, `restoredFrom`, `blueprintFiles`, `blueprintBytes` |
| `GET /v1/exercises/{host}/{id}` | one exercise. With a stored blueprint it adds `files: [{path, text}]`, `skipped: [{path, reason}]`, `blueprintHash`, `legacy: false`; without one, `legacy` is `true` when only the old inline `blueprint: {readme, task}` exists, else `false` |
| `POST /v1/hosts/{host}/blueprints/status` | `{ items: [{id, hash}] }` → `{ need: [id] }`: ids whose stored blueprint hash differs or is missing |
| `PUT /v1/blueprints/{host}/{id}` | `{ hash, files, skipped }` → `{ ok, bytes, files }`. 404 until the snapshot holding the exercise has been pushed |
| `DELETE /v1/exercises/{host}/{id}` | removes an archived exercise and its blueprint; 409 unless `localDeleted` is true (a live one would come back with the next snapshot) |
| `DELETE /v1/hosts/{host}` | removes a host, its exercises and its blueprints; reply `{ ok, deletedExercises, deletedBlueprints }` |

Host names match `[a-z0-9-]{1,40}`, exercise ids are 16 hex chars, body cap 5 MB (2 MB on the
blueprint upload). `openUrl` must be a plain http(s) URL with no credentials, query or fragment.
Exercises missing from a snapshot are kept and flagged `localDeleted: true`, blueprint kept.
Errors are `401` with `WWW-Authenticate: Basic`, `400`/`404`/`409`/`413` with `{ "error": "..." }`, never a stack.

### Exercise fields added after v1.0

Both are optional; a client that sends neither (v0.134 and older) is stored exactly as before.

- `lesson`: object or null, at most 8 KB as JSON (else 400). Re-cleaned field by field and a bad
  field is dropped alone: `principle`, `pattern` (up to 280 chars), `origin` {`project` 120,
  `repo` 200, `client` 120, `createdAt` `YYYY-MM-DD`, `story` 500}, `prerequisites` (6 strings of
  120), `difficulty` (`intro`, `core`, `stretch`), `minutes` (integer 1 to 240), `tags` (8 of
  `[a-z0-9-]{1,32}`), `skills` (4 dotted ids). `version` and unknown fields are not stored. A
  lesson with no valid field is stored as null.
- `restoredFrom`: null or `"<host>~<16 hex id>"` (else 400), naming the archived exercise this one
  was restored from.
- The old inline `blueprint: {readme, task}` (32 KB per field) is still accepted.

A sent field replaces the stored one whole; a field not sent is kept.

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
A stored blueprint also sets `blueprintHash`, `blueprintBytes`, `blueprintFiles` on its exercise row.

## Cost controls

- Each exercise doc and each host snapshot carries a content hash. An unchanged snapshot (the
  15 minute heartbeat) costs one read and one write; only changed exercises are rewritten.
  Consequence: an exercise's `seenAt` moves only when its content changes. Use the host's
  `lastSeenAt` for freshness.
- `GET /v1/fleet` is cached in memory per user (5 minutes, cleared on every write). The service
  is capped at one instance, so the cache cannot go stale behind another instance.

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
blueprints, validation and both deletes, removes the host on exit and exits 0 when every check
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
