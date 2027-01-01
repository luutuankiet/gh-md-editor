#!/usr/bin/env bash
# Does a deployed progress-sync service hold its API contract (lessons, blueprints, stand-ins, vectors, deletes, roadmaps, progress, links, usage)?
#   SYNC_ENDPOINT=https://... SYNC_USERNAME=... SYNC_PASSWORD=... bash scripts/smoke.sh
# Uses curl and coreutils only. Writes under a throwaway host and roadmap smoke-<random> and deletes both at the
# end, even on failure. Never prints the password. Exit 0 = every check passed.
set -uo pipefail

: "${SYNC_ENDPOINT:?set SYNC_ENDPOINT}" "${SYNC_USERNAME:?set SYNC_USERNAME}" "${SYNC_PASSWORD:?set SYNC_PASSWORD}"
BASE="${SYNC_ENDPOINT%/}"
HOST="smoke-$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
RID="$HOST" # roadmap id; node ids start with "$RID."
A=aaaaaaaaaaaaaaaa # new-client exercise: lesson, blueprint collection
B=bbbbbbbbbbbbbbbb # old-client exercise: inline blueprint, no lesson
SUB="$HOST-sub" # the computer that stands in for $HOST
SID="$HOST"
MARK="smoke principle $HOST"
WORK="$(mktemp -d)"
FAIL=0

# ---------- helpers ----------

cleanup() {
  echo "--- cleanup: DELETE /v1/stand-ins/$SID"
  curl -s -u "$SYNC_USERNAME:$SYNC_PASSWORD" -X DELETE -H 'content-type: application/json' -d "{\"by\":\"$SUB\"}" "$BASE/v1/stand-ins/$SID"
  echo
  echo "--- cleanup: DELETE /v1/hosts/$HOST"
  curl -s -u "$SYNC_USERNAME:$SYNC_PASSWORD" -X DELETE "$BASE/v1/hosts/$HOST"
  echo
  echo "--- cleanup: DELETE /v1/roadmaps/$RID and /v1/progress/$RID"
  curl -s -u "$SYNC_USERNAME:$SYNC_PASSWORD" -X DELETE "$BASE/v1/roadmaps/$RID"
  curl -s -u "$SYNC_USERNAME:$SYNC_PASSWORD" -X DELETE "$BASE/v1/progress/$RID"
  echo
  rm -rf "$WORK"
}
trap cleanup EXIT

# call METHOD PATH [BODY_FILE] -> sets CODE and BODY
call() {
  local args=(-s -o "$WORK/out" -w '%{http_code}' -u "$SYNC_USERNAME:$SYNC_PASSWORD" -X "$1")
  [ $# -ge 3 ] && args+=(-H 'content-type: application/json' --data-binary "@$3")
  CODE="$(curl "${args[@]}" "$BASE$2")"
  BODY="$(cat "$WORK/out")"
}

check_code() { # name expected
  if [ "$CODE" = "$2" ]; then echo "PASS $1 ($CODE)"; else echo "FAIL $1: expected $2, got $CODE: ${BODY:0:300}"; FAIL=1; fi
}

check_has() { # name needle
  if [[ "$BODY" == *"$2"* ]]; then echo "PASS $1"; else echo "FAIL $1: missing $2 in ${BODY:0:300}"; FAIL=1; fi
}

check_lacks() { # name needle
  if [[ "$BODY" != *"$2"* ]]; then echo "PASS $1"; else echo "FAIL $1: unexpected $2 in ${BODY:0:300}"; FAIL=1; fi
}

body() { printf '%s' "$1" > "$WORK/body.json"; echo "$WORK/body.json"; }

exercise_a() { # tags_json
  printf '{"id":"%s","path":"/x/demo/01-a","topic":"demo","name":"01-a","summary":"s","state":"attempted","createdAt":"2026-12-22T10:00:00Z","updatedAt":null,"lastOpenedAt":null,"finishedDates":[],"attempts":1,"restoredFrom":null,"lesson":{"version":1,"principle":"%s","difficulty":"core","minutes":10,%s"skills":["de.pipelines.idempotent-loads"],"origin":{"project":"smoke","createdAt":"2026-12-22"}}}' \
    "$A" "$MARK" "$1"
}
exercise_b() {
  printf '{"id":"%s","path":"/x/demo/02-b","topic":"demo","name":"02-b","summary":"s","state":"new","createdAt":"2026-12-22T10:00:00Z","updatedAt":null,"lastOpenedAt":null,"finishedDates":[],"attempts":0,"blueprint":{"readme":"# old readme","task":"# old task"}}' "$B"
}
snapshot() { # exercises_json
  printf '{"host":"%s","openUrl":"http://%s:3457","serverVersion":"0.0.0-smoke","sentAt":"2026-12-22T10:00:00Z","exercises":[%s]}' "$HOST" "$HOST" "$1"
}

# sha1 over files sorted by path, each as path\0text\0 (callers pass paths already sorted)
bp_hash() { # path text [path text ...]
  while [ $# -gt 0 ]; do printf '%s\0%s\0' "$1" "$2"; shift 2; done | sha1sum | cut -d' ' -f1
}

echo "host: $HOST  endpoint: $BASE"

# ---------- health ----------

CODE="$(curl -s -o "$WORK/out" -w '%{http_code}' "$BASE/v1/health")"; BODY="$(cat "$WORK/out")"
check_code health 200
echo "    $BODY"

# ---------- snapshot with a lesson, and an old-client exercise beside it ----------

call PUT "/v1/hosts/$HOST/snapshot" "$(body "$(snapshot "$(exercise_a '"tags":["gcs","smoke"],'),$(exercise_b)")")"
check_code snapshot-with-lesson 200

call GET "/v1/exercises/$HOST/$A"
check_has lesson-stored "\"principle\":\"$MARK\""
check_has lesson-tags-stored '"gcs"'
check_lacks lesson-version-dropped '"version"'

call GET "/v1/fleet"
check_has fleet-carries-lesson "$MARK"
check_lacks fleet-omits-inline-blueprint 'old readme'

# lesson without tags must replace the stored lesson whole, not merge into it
call PUT "/v1/hosts/$HOST/snapshot" "$(body "$(snapshot "$(exercise_a ''),$(exercise_b)")")"
check_code snapshot-lesson-changed 200
call GET "/v1/exercises/$HOST/$A"
check_lacks lesson-replaced-not-merged '"gcs"'

call GET "/v1/exercises/$HOST/$B"
check_has old-client-legacy '"legacy":true'
check_has old-client-inline-blueprint 'old readme'

call PUT "/v1/hosts/$HOST/snapshot" "$(body "$(snapshot '{"id":"cccccccccccccccc","path":"/x","name":"c","state":"new","restoredFrom":"bad"}')")"
check_code restoredFrom-invalid-400 400

# ---------- roadmap links on a lesson ----------

links_snapshot() { # client_version lesson_json
  printf '{"host":"%s","openUrl":"http://%s:3457","serverVersion":"%s","exercises":[{"id":"%s","path":"/x/demo/01-a","name":"01-a","state":"attempted","lesson":%s},%s]}' \
    "$HOST" "$HOST" "$1" "$A" "$2" "$(exercise_b)"
}
call PUT "/v1/hosts/$HOST/snapshot" "$(body "$(links_snapshot 0.136.0 '{"principle":"links","nodes":["smoke.a"],"buildsOn":["smoke.b"],"introduces":["smoke.c","Bad Id"]}')")"
check_code snapshot-with-links 200
call GET "/v1/fleet"
check_has links-nodes-stored '"nodes":["smoke.a"]'
check_has links-builds-on-stored '"buildsOn":["smoke.b"]'
check_has links-introduces-cleaned '"introduces":["smoke.c"]'

call PUT "/v1/hosts/$HOST/snapshot" "$(body "$(links_snapshot 0.135.0 '{"principle":"old client"}')")"
call GET "/v1/exercises/$HOST/$A"
check_has links-old-client-edit-stored '"principle":"old client"'
check_has links-kept-for-old-client '"nodes":["smoke.a"]'

call PUT "/v1/hosts/$HOST/snapshot" "$(body "$(links_snapshot 0.136.0 '{"principle":"new client"}')")"
call GET "/v1/exercises/$HOST/$A"
check_lacks links-removed-by-new-client '"smoke.a"'

# ---------- grader passes, which other computers count as evidence ----------

passes_snapshot() { # passes_json
  printf '{"host":"%s","openUrl":"http://%s:3457","serverVersion":"0.212.0","exercises":[{"id":"%s","path":"/x/demo/01-a","name":"01-a","state":"attempted","passes":%s,"firstTry":true},%s]}' \
    "$HOST" "$HOST" "$A" "$1" "$(exercise_b)"
}
call PUT "/v1/hosts/$HOST/snapshot" "$(body "$(passes_snapshot '["2026-12-22T10:05:00Z"]')")"
check_code snapshot-with-passes 200
call GET "/v1/fleet"
check_has fleet-carries-passes '"passes":["2026-12-22T10:05:00Z"]'
check_has fleet-carries-first-try '"firstTry":true'
call GET "/v1/exercises/$HOST/$B"
check_lacks passes-unknown-for-old-client '"passes"'
call PUT "/v1/hosts/$HOST/snapshot" "$(body "$(passes_snapshot '3')")"
check_code passes-invalid-400 400

# ---------- blueprint status, upload, read ----------

README='# Demo
Entrypoint: ex.py'
TASK='# 01-a: demo task'
HASH="$(bp_hash .grade/task.md "$TASK" README.md "$README")"
printf '{"hash":"%s","files":[{"path":"README.md","text":"# Demo\\nEntrypoint: ex.py"},{"path":".grade/task.md","text":"%s"}],"skipped":[{"path":".grade/attempts.jsonl","reason":"excluded"}]}' \
  "$HASH" "$TASK" > "$WORK/bp.json"

call POST "/v1/hosts/$HOST/blueprints/status" "$(body "{\"items\":[{\"id\":\"$A\",\"hash\":\"$HASH\"}]}")"
check_code status-before 200
check_has status-needs-it "\"need\":[\"$A\"]"

call PUT "/v1/blueprints/$HOST/$A" "$WORK/bp.json"
check_code blueprint-put 200
check_has blueprint-put-files '"files":2'

# a blueprint on B too, so the host delete at the end must cascade to it
call PUT "/v1/blueprints/$HOST/$B" "$WORK/bp.json"
check_code blueprint-put-b 200

call POST "/v1/hosts/$HOST/blueprints/status" "$(body "{\"items\":[{\"id\":\"$A\",\"hash\":\"$HASH\"}]}")"
check_has status-nothing-needed '"need":[]'

call GET "/v1/exercises/$HOST/$A"
check_has get-returns-files '"path":"README.md"'
check_has get-returns-grade-file '"path":".grade/task.md"'
check_has get-returns-skipped '"reason":"excluded"'
check_has get-returns-copy-time "\"blueprintSavedAt\":\"20"
check_has get-returns-hash "\"blueprintHash\":\"$HASH\""
check_has get-not-legacy '"legacy":false'

call GET "/v1/fleet"
check_has fleet-blueprint-files '"blueprintFiles":2'
check_has fleet-copy-time '"blueprintSavedAt":"20'
check_lacks fleet-omits-file-text 'Entrypoint: ex.py'

# ---------- blueprint validation ----------

DOTDOT_HASH="$(bp_hash ../x y)"
call PUT "/v1/blueprints/$HOST/$A" "$(body "{\"hash\":\"$DOTDOT_HASH\",\"files\":[{\"path\":\"../x\",\"text\":\"y\"}]}")"
check_code path-dotdot-400 400

call PUT "/v1/blueprints/$HOST/$A" "$(body "{\"hash\":\"$(bp_hash a b)\",\"files\":[{\"path\":\"a\",\"text\":\"c\"}]}")"
check_code hash-mismatch-400 400

call PUT "/v1/blueprints/$HOST/dddddddddddddddd" "$WORK/bp.json"
check_code blueprint-without-exercise-404 404

# 5 files of 60 KB = 300 KB, over the 256 KB total cap
CHUNK="$(head -c 61440 /dev/zero | tr '\0' a)"
{
  printf '{"hash":"%s","files":[' "$(bp_hash f1 "$CHUNK" f2 "$CHUNK" f3 "$CHUNK" f4 "$CHUNK" f5 "$CHUNK")"
  for n in 1 2 3 4 5; do [ "$n" = 1 ] || printf ','; printf '{"path":"f%s","text":"%s"}' "$n" "$CHUNK"; done
  printf ']}'
} > "$WORK/big.json"
call PUT "/v1/blueprints/$HOST/$A" "$WORK/big.json"
if [ "$CODE" = 400 ] || [ "$CODE" = 413 ]; then echo "PASS oversize-refused ($CODE)"; else echo "FAIL oversize-refused: got $CODE"; FAIL=1; fi

# ---------- roadmaps, progress, links, check-ins, usage ----------

roadmap() { # version title
  printf '{"id":"%s","title":"%s","summary":"smoke","version":%s,"source":"agent","nodes":[{"id":"%s.m","title":"Milestone","kind":"milestone","order":1},{"id":"%s.m.a","title":"Topic A","kind":"topic","parent":"%s.m","order":1},{"id":"%s.m.b","title":"Topic B","kind":"topic","parent":"%s.m","order":2,"prereqs":["%s.m.a"]}]}' \
    "$RID" "$2" "$1" "$RID" "$RID" "$RID" "$RID" "$RID" "$RID"
}

call PUT "/v1/roadmaps/$RID" "$(body "$(roadmap 0 'Smoke roadmap')")"
check_code roadmap-create 200
check_has roadmap-create-version '"version":1'
check_has roadmap-node-count '"nodeCount":3'

call GET "/v1/roadmaps/$RID"
check_has roadmap-round-trip "\"id\":\"$RID.m.b\""

call PUT "/v1/roadmaps/$RID" "$(body "$(roadmap 0 'stale')")"
check_code roadmap-stale-409 409

call PUT "/v1/roadmaps/$RID" "$(body "{\"id\":\"$RID\",\"title\":\"t\",\"version\":1,\"nodes\":[{\"id\":\"$RID.x\",\"title\":\"x\",\"kind\":\"topic\",\"order\":1,\"prereqs\":[\"$RID.nope\"]}]}")"
check_code roadmap-unknown-prereq-400 400

call GET "/v1/roadmaps"
check_has roadmap-listed "\"id\":\"$RID\""

# The skill map is one per user, so these checks never change it.
call GET "/v1/skill-map"
if [ "$CODE" = 200 ] || [[ "$CODE" = 404 && "$BODY" == *"no skill map saved yet"* ]]; then echo "PASS skill-map-get ($CODE)"; else echo "FAIL skill-map-get: got $CODE: ${BODY:0:300}"; FAIL=1; fi
call PUT "/v1/skill-map" "$(body '{"title":"t","version":0,"nodes":[{"id":"other.x","title":"x","kind":"topic","order":1}]}')"
check_code skill-map-foreign-node-400 400
call PUT "/v1/skill-map" "$(body '{"title":"t","version":999999,"nodes":[{"id":"skills.x","title":"x","kind":"milestone","order":1}]}')"
check_code skill-map-stale-409 409

call POST "/v1/progress/$RID" "$(body "{\"node\":\"$RID.m.a\",\"state\":\"done\",\"source\":\"manual\"}")"
check_code progress-set 200
call GET "/v1/progress/$RID"
check_has progress-stored "\"$RID.m.a\""

# the link points at B, which lives until the host delete, so that delete must cascade it
call POST "/v1/links" "$(body "{\"nodes\":[\"$RID.m.a\"],\"host\":\"$HOST\",\"exId\":\"$B\",\"result\":\"pass\"}")"
check_code link-post 200
call GET "/v1/links?roadmap=$RID"
check_has link-by-roadmap "\"exId\":\"$B\""

call GET "/v1/checkins"
check_code checkins-list 200

call GET "/v1/usage"
check_code usage 200
check_has usage-shape '"resetsInSeconds"'

# ---------- delete one exercise ----------

call DELETE "/v1/exercises/$HOST/$A"
check_code delete-live-409 409

call PUT "/v1/hosts/$HOST/snapshot" "$(body "$(snapshot "$(exercise_b)")")"
check_code snapshot-without-it 200
check_has marked-deleted '"markedDeleted":1'

call GET "/v1/exercises/$HOST/$A"
check_has archived-flag '"localDeleted":true'
check_has archived-keeps-files '"path":"README.md"'

call DELETE "/v1/exercises/$HOST/$A"
check_code delete-archived-200 200

call GET "/v1/exercises/$HOST/$A"
check_code gone-after-delete 404

call POST "/v1/hosts/$HOST/blueprints/status" "$(body "{\"items\":[{\"id\":\"$A\",\"hash\":\"$HASH\"}]}")"
check_has blueprint-deleted-too "\"need\":[\"$A\"]"

# ---------- attempt log, and a stand-in that blocks the deletes until it is acknowledged ----------

call PUT "/v1/attempt-logs/$HOST/$B" "$(body '{"hash":"log1","rows":[{"eid":"e1","event":"graded","verdict":"fail","session_id":"smoke-chat"}]}')"
check_code attempt-log-put 200
call GET "/v1/attempt-logs/$HOST/$B"
check_has attempt-log-round-trip '"eid":"e1"'
check_lacks attempt-log-drops-chat-id 'smoke-chat'
call POST "/v1/attempt-logs/lacks" "$(body "{\"host\":\"$HOST\",\"hashes\":{\"$B\":\"log1\"}}")"
check_has attempt-log-lacks-nothing '"lacks":[]'

standin_upload() { # version
  printf '{"by":"%s","version":%s,"filesHash":"%s","files":[{"path":"ex.py","text":"x = 1"}],"attempts":[],"state":{"state":"attempted","tries":1,"finishedAt":null,"lastActivity":null},"finished":false}' \
    "$SUB" "$1" "$(bp_hash ex.py 'x = 1')"
}
standin_ack() { # host
  printf '{"host":"%s","version":2,"mergedHash":"%s","conflicts":[]}' "$1" "$(bp_hash ex.py 'x = 1')"
}
printf '{"sid":"%s","origin":{"host":"%s","id":"%s"},"by":"%s","baseHash":"b1","base":{"ex.py":"h1"}}' "$SID" "$HOST" "$B" "$SUB" > "$WORK/standin.json"
call POST "/v1/stand-ins" "$WORK/standin.json"
check_has standin-register '"version":1'
call POST "/v1/stand-ins" "$WORK/standin.json"
check_has standin-register-twice '"version":1'
call PUT "/v1/stand-ins/$SID" "$(body "$(standin_upload 1)")"
check_has standin-upload '"version":2'
call PUT "/v1/stand-ins/$SID" "$(body "$(standin_upload 1)")"
check_code standin-stale-409 409
call GET "/v1/stand-ins/$SID"
check_has standin-round-trip '"text":"x = 1"'
call GET "/v1/stand-ins?host=$HOST"
check_has standin-listed "\"sid\":\"$SID\""
check_lacks standin-list-omits-files 'x = 1'
call GET "/v1/fleet"
check_has fleet-lists-standin "\"sid\":\"$SID\""
call DELETE "/v1/hosts/$HOST"
check_code standin-blocks-host-delete-409 409
check_has standin-blocks-with-code '"code":"stand-in-active"'
call POST "/v1/stand-ins/$SID/ack" "$(body "$(standin_ack "$SUB")")"
check_code standin-ack-wrong-host-403 403
call POST "/v1/stand-ins/$SID/ack" "$(body "$(standin_ack "$HOST")")"
check_code standin-ack 200

# ---------- vectors (since v1.8.0) ----------

vectors() { # base64 of the 3 numbers, extra_field
  printf '{"model":"smoke-model","size":3,"format":"plain","items":[{"id":"%s","hash":"%s%s","v":"%s"%s}]}' "$A" "$A" "$A" "$1" "${2:-}"
}
call PUT "/v1/vectors/$HOST" "$(body "$(vectors fwGB)")"
check_code vectors-put 200
call PUT "/v1/vectors/$HOST" "$(body "$(vectors fwGB)")"
check_has vectors-same-again-writes-nothing '"unchanged":true'
call GET "/v1/vectors"
check_has vectors-list "\"host\":\"$HOST\""
call GET "/v1/vectors/$HOST"
check_has vectors-read-back '"v":"fwGB"'
call PUT "/v1/vectors/$HOST" "$(body "$(vectors fwE=)")"
check_code vectors-wrong-size-400 400
call PUT "/v1/vectors/$HOST" "$(body "$(vectors fwGB ',"text":"x"')")"
check_code vectors-with-text-400 400
call PUT "/v1/vectors/$HOST-gone" "$(body "$(vectors fwGB)")"
check_code vectors-unknown-host-409 409
call DELETE "/v1/vectors/$HOST"
check_has vectors-delete '"deletedVectors":1'
call GET "/v1/vectors/$HOST"
check_code vectors-gone-404 404
call PUT "/v1/vectors/$HOST" "$(body "$(vectors fwGB)")"
check_code vectors-put-before-host-delete 200

# ---------- delete the host: exercises and blueprints go with it ----------

call DELETE "/v1/hosts/$HOST"
check_code delete-host 200
check_has host-delete-cascades-blueprints '"deletedBlueprints":1'
check_has host-delete-cascades-links '"deletedLinks":1'
call GET "/v1/vectors/$HOST"
check_code host-delete-cascades-vectors 404

call DELETE "/v1/roadmaps/$RID"
check_code roadmap-delete 200
call GET "/v1/roadmaps/$RID"
check_code roadmap-gone 404

# ---------- verdict (cleanup runs on exit) ----------

[ "$FAIL" = 0 ] && echo "VERDICT: ALL PASS" || echo "VERDICT: FAILURES"
exit "$FAIL"
