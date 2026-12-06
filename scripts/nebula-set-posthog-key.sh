#!/usr/bin/env bash
# Store a PostHog PERSONAL API key for Nebula's product analytics (metrics:read tools).
# The key must start with phx_ (Account settings > Personal API keys) and have the scopes
# query:read and event_definition:read. It is tested against PostHog before anything is stored,
# typed at a hidden prompt, and written only to SM nebula/dashboard. Run in a normal terminal.
# Usage: scripts/nebula-set-posthog-key.sh [project-id] [host]   (defaults: 125464, https://eu.posthog.com)
set -euo pipefail
export AWS_PROFILE=${AWS_PROFILE:-twizz} AWS_REGION=${AWS_REGION:-eu-west-1}
PROJECT=${1:-125464}; HOST=${2:-https://eu.posthog.com}
read -r -s -p "PostHog personal API key (phx_…, hidden): " KEY; echo
case "$KEY" in
  phx_*) ;;
  phs_*) echo "that is a feature-flag secure key (phs_); create a PERSONAL API key (phx_) instead"; exit 1 ;;
  phc_*) echo "that is the project API key (phc_, public); create a PERSONAL API key (phx_) instead"; exit 1 ;;
  *) echo "not a PostHog personal API key (should start with phx_)"; exit 1 ;;
esac
R=$(curl -sS -m 30 -X POST "$HOST/api/projects/$PROJECT/query/" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"query":{"kind":"HogQLQuery","query":"SELECT count() FROM events WHERE timestamp > now() - toIntervalDay(1)"}}')
N=$(jq -r '.results[0][0] // empty' <<<"$R")
[ -n "$N" ] || { echo "PostHog refused the test query: $(jq -r '.detail // .error // "unknown error"' <<<"$R")"; echo "check: project $PROJECT, host $HOST (EU vs US), scope query:read"; exit 1; }
echo "test query ok: $N events in the last 24 h"
D=$(curl -sS -m 30 "$HOST/api/projects/$PROJECT/event_definitions/?limit=1" -H "authorization: Bearer $KEY" | jq -r 'if .results then "ok" else (.detail // "refused") end')
[ "$D" = ok ] || echo "warning: event definitions refused ($D): add the scope event_definition:read for product_events"
J=$(aws secretsmanager get-secret-value --secret-id nebula/dashboard --query SecretString --output text)
aws secretsmanager put-secret-value --secret-id nebula/dashboard --secret-string "$(jq --arg k "$KEY" --arg p "$PROJECT" --arg h "$HOST" '. + {POSTHOG_API_KEY:$k, POSTHOG_PROJECT_ID:$p, POSTHOG_HOST:$h}' <<<"$J")" >/dev/null
unset KEY J R
echo "stored in nebula/dashboard. Tell Claude: it syncs the secret and restarts Nebula."
