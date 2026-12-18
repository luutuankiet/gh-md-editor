#!/usr/bin/env bash
# Provision (idempotent) and deploy the progress-sync service.
#   PROJECT=my-project bash scripts/deploy.sh
# The first run creates the secret as an empty user map: add a user with add-user.sh.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/common.sh"
APP_DIR="$(dirname "$HERE")"

echo "== APIs"
gc services enable firestore.googleapis.com run.googleapis.com cloudbuild.googleapis.com \
  secretmanager.googleapis.com artifactregistry.googleapis.com iam.googleapis.com

echo "== Firestore (default) database"
if ! gc firestore databases list --format="value(name)" | grep -q '/databases/(default)$'; then
  gc firestore databases create --database='(default)' --location="$REGION" --type=firestore-native
else
  echo "exists; mode: $(gc firestore databases describe --database='(default)' --format='value(type)')"
fi

echo "== Runtime service account"
if ! gc iam service-accounts describe "$RUNTIME_SA" >/dev/null 2>&1; then
  gc iam service-accounts create "$RUNTIME_SA_NAME" --display-name="gmd-progress runtime"
fi
# Firestore read/write only; the secret role is granted on the secret itself below.
gc projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$RUNTIME_SA" \
  --role=roles/datastore.user --condition=None >/dev/null

echo "== Secret"
if ! gc secrets describe "$SECRET" >/dev/null 2>&1; then
  gc secrets create "$SECRET" --replication-policy=automatic
  printf '{}' | gc secrets versions add "$SECRET" --data-file=-
fi
gc secrets add-iam-policy-binding "$SECRET" --member="serviceAccount:$RUNTIME_SA" \
  --role=roles/secretmanager.secretAccessor >/dev/null

echo "== Cloud Run"
gc run deploy "$SERVICE" --source "$APP_DIR" --region "$REGION" \
  --service-account "$RUNTIME_SA" \
  --allow-unauthenticated \
  --min-instances 0 --max-instances 1 \
  --memory 256Mi --cpu 1 --cpu-throttling \
  --concurrency 20 --timeout 60 \
  --set-secrets "GMD_USERS=${SECRET}:latest"

echo "== Endpoint"
gc run services describe "$SERVICE" --region "$REGION" --format='value(status.url)'
