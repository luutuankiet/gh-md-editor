#!/usr/bin/env bash
# Add or replace a user. Prints nothing secret; writes the password to the file given in
# OUT_FILE (mode 600) when it generates one.
#   PROJECT=my-project OUT_FILE=creds.env bash scripts/add-user.sh <username>
#   PASSWORD='at-least-16-chars' PROJECT=... bash scripts/add-user.sh <username>
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/common.sh"

USERNAME="${1:?usage: add-user.sh <username>}"
GENERATED=0
if [ -z "${PASSWORD:-}" ]; then
  PASSWORD="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 || true)"
  GENERATED=1
fi
export PASSWORD

EXISTING="$(gc secrets versions access latest --secret="$SECRET" 2>/dev/null || echo '{}')"
export EXISTING
MERGED="$(node "$HERE/merge-user.mjs" "$USERNAME")"
printf '%s' "$MERGED" | gc secrets versions add "$SECRET" --data-file=- >/dev/null
echo "secret $SECRET updated for user $USERNAME"

# The secret is read when an instance starts; a new revision makes sure no old instance lingers.
if gc run services describe "$SERVICE" --region "$REGION" >/dev/null 2>&1; then
  gc run services update "$SERVICE" --region "$REGION" \
    --update-env-vars "USERS_REV=$(date +%s)" >/dev/null
  echo "service $SERVICE restarted on a new revision"
fi

if [ "$GENERATED" = 1 ] && [ -n "${OUT_FILE:-}" ]; then
  URL="$(gc run services describe "$SERVICE" --region "$REGION" --format='value(status.url)' 2>/dev/null || true)"
  umask 077
  printf 'SYNC_ENDPOINT=%s\nSYNC_USERNAME=%s\nSYNC_PASSWORD=%s\n' "$URL" "$USERNAME" "$PASSWORD" > "$OUT_FILE"
  chmod 600 "$OUT_FILE"
  echo "credentials written to $OUT_FILE"
elif [ "$GENERATED" = 1 ]; then
  echo "A password was generated but OUT_FILE is not set, so it is lost. Re-run with OUT_FILE=<path>." >&2
fi
