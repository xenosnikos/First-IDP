#!/usr/bin/env bash
# Seed or update Nebula people from a JSON file (docs/NEBULA-SSO-PLAN.md §3, ADR-004).
# Upserts each person by GitHub login (else by Google email), sets googleEmail + scopes,
# and writes one AuditLog row per person (action access.seed, actor = $SEED_ACTOR).
# Until Phase 3 this is the only way to change production scopes; it is run by the owner.
# Usage: scripts/nebula-seed-people.sh [scripts/nebula-people.json] [--apply]
#   dry run (default) prints the SQL; --apply runs it in postgres-0 (ns nebula).
# People not in the file are left as they are (disable them on the Access page).
set -euo pipefail
FILE=${1:-$(dirname "$0")/nebula-people.json}; APPLY=${2:-}
[ "$FILE" = "--apply" ] && { FILE=$(dirname "$0")/nebula-people.json; APPLY=--apply; }
KUBE=(kubectl --kubeconfig "${KUBECONFIG_NONPROD:-$HOME/.kube/twizz-nonprod.yaml}" -n nebula)
ACTOR=${SEED_ACTOR:-seed-script}
SCOPES='["read:nonprod","read:staging","read:production","env:own","env:any","capacity:staging","capacity:production","code:read","metrics:read","admin"]'

# Validate strictly: these values are put into SQL, so only plain emails, logins and known scopes pass.
jq -e --argjson known "$SCOPES" '
  .people | type == "array" and length > 0 and all(
    (.googleEmail | type == "string" and test("^[a-z0-9._-]+@twizz\\.com$")) and
    ((.githubLogin == null) or (.githubLogin | type == "string" and test("^[a-z0-9][a-z0-9-]{0,38}$"))) and
    (.scopes | type == "array" and all(. as $s | $known | index($s) != null)))' "$FILE" >/dev/null \
  || { echo "invalid $FILE: lower-case @twizz.com emails, lower-case GitHub logins, known scopes only" >&2; exit 1; }
[[ "$ACTOR" =~ ^[A-Za-z0-9@._-]+$ ]] || ACTOR=seed

SQL=$(jq -r --arg actor "$ACTOR" '
  "BEGIN;",
  (.people[] |
    (.scopes | map("'"'"'" + . + "'"'"'") | join(",")) as $sc |
    (if .githubLogin then "'"'"'" + .githubLogin + "'"'"'" else "NULL" end) as $gl |
    "INSERT INTO \"User\" (id, \"githubLogin\", \"googleEmail\", scopes, disabled, \"createdAt\", \"updatedAt\") VALUES (md5(random()::text || clock_timestamp()::text), \($gl), '"'"'\(.googleEmail)'"'"', ARRAY[\($sc)]::text[], false, now(), now())" +
    (if .githubLogin then " ON CONFLICT (\"githubLogin\") DO UPDATE SET \"googleEmail\" = EXCLUDED.\"googleEmail\", scopes = EXCLUDED.scopes, \"updatedAt\" = now();"
     else " ON CONFLICT (\"googleEmail\") DO UPDATE SET scopes = EXCLUDED.scopes, \"updatedAt\" = now();" end),
    "INSERT INTO \"AuditLog\" (id, \"userId\", actor, action, resource, allowed, detail, \"createdAt\") SELECT md5(random()::text || clock_timestamp()::text), id, '"'"'\($actor)'"'"', '"'"'access.seed'"'"', \"googleEmail\", true, jsonb_build_object('"'"'scopes'"'"', scopes), now() FROM \"User\" WHERE \"googleEmail\" = '"'"'\(.googleEmail)'"'"';"),
  "COMMIT;"' "$FILE")

echo "$SQL"
[ "$APPLY" = "--apply" ] || { echo "-- dry run: add --apply to run it in postgres-0" >&2; exit 0; }
"${KUBE[@]}" exec -i postgres-0 -- sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<<"$SQL"
"${KUBE[@]}" exec postgres-0 -- sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select \"googleEmail\", \"githubLogin\", array_to_string(scopes, chr(32)), disabled from \"User\" where \"googleEmail\" is not null order by 1;"'
