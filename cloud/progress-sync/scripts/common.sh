#!/usr/bin/env bash
# Shared settings, sourced by deploy.sh and add-user.sh.
#   PROJECT  (required) GCP project id
#   REGION   (default us-central1)
#   GCLOUD   (default "gcloud") command prefix; word-split on purpose, e.g. a wrapper that picks credentials
set -euo pipefail

: "${PROJECT:?set PROJECT to the GCP project id}"
REGION="${REGION:-us-central1}"
GCLOUD="${GCLOUD:-gcloud}"
SERVICE="gmd-progress"
SECRET="gmd-progress-users"
RUNTIME_SA_NAME="gmd-progress-run"
RUNTIME_SA="${RUNTIME_SA_NAME}@${PROJECT}.iam.gserviceaccount.com"

gc() { $GCLOUD "$@" --project "$PROJECT"; }
