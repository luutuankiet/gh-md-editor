# progress-sync

Small Cloud Run service behind the opt-in fleet progress sync. Hosts push a snapshot of their
exercises; the home tab reads the merged view. Node 22, no framework, Firestore Native storage,
HTTP Basic auth. Not part of the npm package.

## API (JSON, Basic auth on everything except health)

| method and path | purpose |
|---|---|
| `GET /v1/health` | `{ ok, version }`, no auth |
| `PUT /v1/hosts/{host}/snapshot` | full current picture of one host; reply `{ ok, upserted, markedDeleted }` (plus `unchanged: true` when nothing differed) |
| `GET /v1/fleet` | all hosts and exercises, blueprints omitted |
| `GET /v1/exercises/{host}/{id}` | one exercise including its blueprint |
| `DELETE /v1/hosts/{host}` | admin cleanup: removes a host and all its exercises (used by the smoke test) |

Host names match `[a-z0-9-]{1,40}`, exercise ids are 16 hex chars, body cap 5 MB, blueprint
text cap 32 KB per field. `openUrl` must be a plain http(s) URL with no credentials, query or fragment.
Exercises missing from a snapshot are kept and flagged `localDeleted: true` (blueprint kept).
Errors are `401` with `WWW-Authenticate: Basic`, `400`/`404` with `{ "error": "..." }`, never a stack.

Data layout: `users/{user}/hosts/{host}` and `users/{user}/exercises/{host}~{exerciseId}`.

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
