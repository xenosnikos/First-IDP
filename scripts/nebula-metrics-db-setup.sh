#!/usr/bin/env bash
# One-time: read-only access for Nebula's business metrics on the production database
# (docs/NEBULA-SSO-PLAN.md, metrics:read; owner-approved 2026-12-05). Run by the owner.
#
# Steps:
#   1. a temporary setup user (dbAdmin + read on `moly`, auto-deleted by Atlas after 20 h)
#   2. four views in `moly` that expose only the fields Nebula's metrics use:
#        nebula_users_v          _id, type, country, createdAt, username
#        nebula_earnings_v       creatorId, sourceType, grossPrice, netPrice, siteCommission,
#                                sponsorshipCommission, isPaid, isValidate, isRefund, createdAt
#        nebula_transactions_v   type, status, totalPrice, paymentGateway, createdAt   (on paymenttransactions)
#        nebula_subscriptions_v  subscriptionType, status, createdAt, expiredAt   (on usersubscriptions)
#   3. the temporary user is deleted
#   4. custom role nebula-metrics-read (find on those four views only) and user nebula-metrics
#      (that role, cluster Moly-Prod only); its URI goes into SM nebula/dashboard as
#      METRICS_MONGO_URI
#   5. checks: nebula-metrics can read a view and is refused on the real `users` collection
#
# Needs: an Atlas API key of yours with Project Owner (or Project Database Access Admin) on the
# prod project, typed at the hidden prompt or given as ATLAS_ADMIN_PUBLIC_KEY / ATLAS_ADMIN_PRIVATE_KEY.
# Nebula's own prod key is deliberately not allowed to manage database users. Delete your key
# after the run. Also: AWS profile twizz (project id + storing the URI), network access to the
# cluster (NetBird prod route or an allow-listed IP), node and twizz-idp's node_modules.
# Run it in a normal terminal (the prompt needs a keyboard).
# No secret is printed. Safe to re-run: existing views, role and user are replaced or updated.
# Usage: scripts/nebula-metrics-db-setup.sh [--apply]   (dry run lists what it would do)
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_PROFILE=${AWS_PROFILE:-twizz} AWS_REGION=${AWS_REGION:-eu-west-1}
DB=moly; CLUSTER=Moly-Prod; HOST=moly-prod.z4c0tnl.mongodb.net
[ "$(aws sts get-caller-identity --query Account --output text)" = 848281935985 ] || { echo "wrong AWS account"; exit 1; }
if [ "${1:-}" != "--apply" ]; then
  echo "dry run: would create temp user nebula-setup-tmp, views nebula_{users,earnings,transactions,subscriptions}_v in $DB,"
  echo "delete the temp user, create role nebula-metrics-read + user nebula-metrics on $CLUSTER, and store METRICS_MONGO_URI."
  echo "re-run with --apply"; exit 0
fi

PID=$(aws secretsmanager get-secret-value --secret-id nebula/dashboard --query SecretString --output text | jq -r .ATLAS_PROD_PROJECT_ID)
# Either a service account (client ID mdb_sa_id_… + secret: OAuth client credentials) or a
# legacy API key (public + private key: HTTP digest). Same prompt for both.
PUB=${ATLAS_ADMIN_PUBLIC_KEY:-}; PRIV=${ATLAS_ADMIN_PRIVATE_KEY:-}
[ -n "$PUB" ] || read -r -p "Atlas service account client ID (or legacy public key): " PUB
[ -n "$PRIV" ] || { read -r -s -p "Atlas client secret (or legacy private key), hidden: " PRIV; echo; }
[ -n "$PUB" ] && [ -n "$PRIV" ] || { echo "need an Atlas admin credential"; exit 1; }
BEARER=""
if [[ "$PUB" == mdb_sa_id_* ]]; then
  BEARER=$(curl -sS -u "$PUB:$PRIV" -H 'Accept: application/json' -H 'Content-Type: application/x-www-form-urlencoded' \
    -X POST https://cloud.mongodb.com/api/oauth/token -d 'grant_type=client_credentials' | jq -r '.access_token // empty')
  [ -n "$BEARER" ] || { echo "Atlas refused the service account credentials (check the secret, and the account's IP access list)"; exit 1; }
  echo "signed in with the service account (token valid 1 h)"
fi
A="https://cloud.mongodb.com/api/atlas/v2/groups/$PID"
atlas() {
  if [ -n "$BEARER" ]; then curl -sS -H "Authorization: Bearer $BEARER" -H 'Accept: application/vnd.atlas.2023-01-01+json' -H 'Content-Type: application/json' "$@"
  else curl -sS --digest -u "$PUB:$PRIV" -H 'Accept: application/vnd.atlas.2023-01-01+json' -H 'Content-Type: application/json' "$@"; fi
}
wait_applied() { for _ in $(seq 1 60); do [ "$(atlas "$A/clusters/$CLUSTER/status" | jq -r .changeStatus)" = APPLIED ] && return 0; sleep 5; done; echo "Atlas did not apply in 5 min"; exit 1; }
cleanup() { atlas -X DELETE "$A/databaseUsers/admin/nebula-setup-tmp" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "1. temporary setup user"
TMP_PW=$(openssl rand -hex 24)
atlas -X DELETE "$A/databaseUsers/admin/nebula-setup-tmp" >/dev/null 2>&1 || true
atlas -X POST "$A/databaseUsers" -d "$(jq -n --arg pw "$TMP_PW" --arg del "$(date -u -d '+20 hours' +%FT%TZ)" --arg db "$DB" --arg c "$CLUSTER" \
  '{databaseName:"admin", username:"nebula-setup-tmp", password:$pw, deleteAfterDate:$del, roles:[{roleName:"dbAdmin",databaseName:$db},{roleName:"read",databaseName:$db}], scopes:[{name:$c,type:"CLUSTER"}], description:"temporary: create Nebula metrics views"}')" \
  | jq -e -r '.username // error(.detail // "unknown Atlas error")' | sed 's/^/   created /' || { echo "   stopped: Atlas refused (is the key Project Owner on the prod project?)"; exit 1; }
wait_applied

echo "2. views"
TMP_PW="$TMP_PW" HOST="$HOST" DB="$DB" node -e '
const { MongoClient } = require("./apps/dashboard/node_modules/mongodb");
// source collection: the first that exists (Mongoose names collections from the model: PaymentTransaction
// -> paymenttransactions (purchaseditems is an empty legacy collection), UserSubscription -> usersubscriptions)
const views = {
  nebula_users_v: [["users"], { _id: 1, type: 1, country: 1, createdAt: 1, username: 1 }],
  nebula_earnings_v: [["earnings"], { _id: 0, creatorId: 1, sourceType: 1, grossPrice: 1, netPrice: 1, siteCommission: 1, sponsorshipCommission: 1, isPaid: 1, isValidate: 1, isRefund: 1, createdAt: 1 }],
  nebula_transactions_v: [["paymenttransactions"], { _id: 0, type: 1, status: 1, totalPrice: 1, paymentGateway: 1, createdAt: 1 }],
  nebula_subscriptions_v: [["usersubscriptions", "subscriptions"], { _id: 0, subscriptionType: 1, status: 1, createdAt: 1, expiredAt: 1 }],
};
(async () => {
  const c = new MongoClient(`mongodb+srv://nebula-setup-tmp:${encodeURIComponent(process.env.TMP_PW)}@${process.env.HOST}/?authSource=admin`, { serverSelectionTimeoutMS: 20000 });
  await c.connect();
  const db = c.db(process.env.DB);
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((x) => x.name));
  for (const [name, [candidates, project]] of Object.entries(views)) {
    const src = candidates.find((c) => existing.has(c));
    if (!src) throw new Error(`none of ${candidates.join(", ")} exists in ${process.env.DB}`);
    if (existing.has(name)) await db.collection(name).drop();
    await db.createCollection(name, { viewOn: src, pipeline: [{ $project: project }] });
    console.log(`   ${name} on ${src}`);
  }
  await c.close();
})().catch((e) => { console.error("   FAILED:", e.message); process.exit(1); });'
unset TMP_PW

echo "3. delete the temporary user"
cleanup; trap - EXIT

echo "4. role and user"
ROLE=$(jq -n --arg db "$DB" '{roleName:"nebula-metrics-read", actions:[{action:"FIND", resources:[{db:$db,collection:"nebula_users_v"},{db:$db,collection:"nebula_earnings_v"},{db:$db,collection:"nebula_transactions_v"},{db:$db,collection:"nebula_subscriptions_v"}]}]}')
if atlas "$A/customDBRoles/roles/nebula-metrics-read" | jq -e .roleName >/dev/null 2>&1; then
  atlas -X PATCH "$A/customDBRoles/roles/nebula-metrics-read" -d "$(jq '{actions}' <<<"$ROLE")" | jq -r '"   role updated: \(.roleName // .detail)"'
else
  atlas -X POST "$A/customDBRoles/roles" -d "$ROLE" | jq -r '"   role created: \(.roleName // .detail)"'
fi
PW=$(openssl rand -hex 24)
USER=$(jq -n --arg pw "$PW" --arg c "$CLUSTER" '{databaseName:"admin", username:"nebula-metrics", password:$pw, roles:[{roleName:"nebula-metrics-read",databaseName:"admin"}], scopes:[{name:$c,type:"CLUSTER"}], description:"Nebula business metrics: read the four nebula_*_v views only"}')
if atlas "$A/databaseUsers/admin/nebula-metrics" | jq -e .username >/dev/null 2>&1; then
  atlas -X PATCH "$A/databaseUsers/admin/nebula-metrics" -d "$USER" | jq -r '"   user updated: \(.username // .detail)"'
else
  atlas -X POST "$A/databaseUsers" -d "$USER" | jq -r '"   user created: \(.username // .detail)"'
fi
wait_applied
URI="mongodb+srv://nebula-metrics:${PW}@${HOST}/${DB}?authSource=admin&readPreference=secondaryPreferred&appName=nebula-metrics"
J=$(aws secretsmanager get-secret-value --secret-id nebula/dashboard --query SecretString --output text)
aws secretsmanager put-secret-value --secret-id nebula/dashboard --secret-string "$(jq --arg u "$URI" --arg d "$DB" '. + {METRICS_MONGO_URI:$u, METRICS_MONGO_DB:$d}' <<<"$J")" >/dev/null
unset J; echo "   METRICS_MONGO_URI stored in nebula/dashboard"

echo "5. checks as nebula-metrics"
URI="$URI" DB="$DB" node -e '
const { MongoClient } = require("./apps/dashboard/node_modules/mongodb");
(async () => {
  const c = new MongoClient(process.env.URI, { serverSelectionTimeoutMS: 20000 });
  await c.connect();
  const db = c.db(process.env.DB);
  const doc = await db.collection("nebula_users_v").findOne({}, { projection: { _id: 0 } });
  console.log("   view readable, fields:", Object.keys(doc ?? {}).sort().join(", "));
  try { await db.collection("users").findOne({}); console.log("   PROBLEM: the raw users collection is readable"); process.exitCode = 1; }
  catch (e) { console.log("   raw users collection refused (as intended)"); }
  await c.close();
})().catch((e) => { console.error("   FAILED:", e.message); process.exit(1); });'
unset URI PW PUB PRIV BEARER
echo "done"
