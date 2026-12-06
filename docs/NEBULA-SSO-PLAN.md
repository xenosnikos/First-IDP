# Nebula MCP: one sign-in (twizz.com Google SSO), system-held keys, per-person scopes

Status: **plan v6, approved to build** (Fable and Neon final pass: GO WITH CHANGES, both folded in) (2026-12-04). Nothing here is built yet. First phase of ADR-004 (`docs/adr/004-nebula-central-access-governance.md`): Nebula as the central identity and access governance plane.

- v3 adds per-person AWS IAM users managed by Nebula (owner's decision).
- v5 adds Neon's v3 review (REJECT on v3; most points were already fixed in v4, the rest are in v5).
- v4 applied Fable's v3 re-review (APPROVE WITH CHANGES) and Neon's v3 review. It also corrects Phase 0: the preview-pod secret exposure was already closed by a live deny.

- v1 was reviewed by Fable (APPROVE WITH CHANGES) and Neon (REJECT). v2 takes their findings in and cuts about half of the mechanism.
- It replaces §N7.1 of `docs/NEBULA.md`, the three-proof MCP auth.

## Goal

- **One entry point.** Connect NetBird with your twizz.com Google account, then sign in to Nebula with the same Google account. There is no `gh`, `gcloud` or AWS key on the laptop.
- **Nebula holds every credential.** People never receive a key.
- **Per-person scopes**, granted in the Nebula UI.
- **Works in Claude Code and Claude Desktop.**
- **The endpoint is usable only from the VPN, by a signed-in person.**

## Phase 0: secret boundaries (verified live 2026-12-04)

**Already in place.** The preview-pods role (`twizz-nonprod-preview-pods`) has an explicit **Deny** (`twizz-preview-pods-deny-platform-secrets`, from `infra/addons/index.ts:251-266`) on:

- `preview/nebula`, `preview/github`, `preview/github-app`, `preview/google-sso`, `preview/admin-gate`;
- (not covered, found 2026-12-04: `preview/vercel-admin-bypass`, and **`preview/netbird`**. The second holds the **reusable** NetBird setup key of the non-prod router, and the policy simulator confirms preview pods can read it.)
- `nebula/*`.

The deny wins over its `preview/*` allow, so preview pods cannot read Nebula's or the SSO secrets today. v1 of this plan wrongly said they could.

**Still exposed through two other paths:**
- the cluster-wide secret store (`aws-secrets-manager`, `bootstrap.ts:213`), whose ESO role reads `preview/*` and can sync it into any namespace;
- the role `twizz-mcp-operator`, which reads and writes `preview/*` and is trusted by the whole account (`iam.ts:566-602`).

`AUTH_SECRET` signs the session cookie that will identify admins and approvers, so it must leave `preview/*`.

**Still to do:**

0. **First, as a hotfix:**
   - Add `preview/netbird` and `preview/vercel-admin-bypass` to the preview-pods deny.
   - Revoke the reusable NetBird setup key and issue a new one, stored at `netbird/nonprod-router`. Only the router's instance role may read it. The router reads the key only at boot, so the existing peer is not affected.
   - Check NetBird's peer list for devices nobody recognises.
1. **Move Nebula's platform secrets.**
   - Move `preview/nebula`, `preview/github` and `preview/github-app` to `nebula/dashboard`, `nebula/github` and `nebula/github-app`.
   - Serve them through a new **namespaced** `SecretStore` `nebula-secrets` in `nebula` (ServiceAccount `nebula-eso`). Its IRSA role `twizz-nebula-eso` (addons stack) reads only `nebula/*` and is denied `nebula-users/*`. **Role and denies applied 2026-12-04.**
   - Explicitly deny `nebula/*` to the ESO role of the shared store and to `twizz-mcp-operator`.
   - **Rotate** the Postgres password and `AUTH_SECRET` (everyone signs in to Nebula again once), the GitHub OAuth client secret and the Atlas production key. Keep the old `preview/` copies disabled for 7 days, then delete them.
2. **Per-person AWS keys** (§5) get their own prefix, `nebula-users/*`, which no ExternalSecret and no SecretStore may read. The dashboard role reads and writes it at runtime through the AWS SDK, and the provisioner role writes it. Add `nebula-users/*` to the preview-pods deny. Anyone who can merge an ExternalSecret therefore still cannot sync a person's key.
3. **Network isolation is a separate rollout.** The cluster does not enforce NetworkPolicy today (gitops `apps/nebula/plo.yaml:101-105`), and turning enforcement on activates 8 dormant policies. When it is done, select the dashboard's allowed peers by label (ingress-nginx and the dashboard itself), not "every `nebula` pod": PLO `prepare` runs repository code.
4. `preview/google-sso` stays where it is: its consumers live in the `auth` and `argocd` namespaces, and the deny above already covers it.

## Design

### 1. Network gate

`/api/mcp` stays on the internal ingress (internal NLB, `*.prv.twizz.com`), reachable only from NetBird peers that have the `nonprod-vpc` route.

- The `dashboard-mcp` Ingress (no browser SSO gate, because these paths authenticate themselves) must cover:
  - `/api/mcp`;
  - `/api/oauth/authorize`, `/api/oauth/token`;
  - `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`.
- `limit-rps: 10` is currently counted per source IP. Every VPN user arrives as the router's IP (`twizz-nonprod-router` masquerades), so this is a global limit. Raise it, and rate-limit per token in the app instead.
- **Claude Desktop connectors cannot reach this.** Anthropic documents that they connect from Anthropic's cloud. Desktop uses a local extension (§6), which runs on the laptop and goes through the VPN. That is intended: the VPN stays a requirement.
- No NetBird peer binding ("whois"). The router masquerades, so the source IP does not identify the peer, and checking it would put a NetBird admin token into Nebula.

### 2. One login: Google, through the existing Auth.js

- **Add the Google provider to the existing Auth.js setup** (`lib/auth.ts`) with `hd=twizz.com`, checking `email_verified` and the `hd` claim.
  - The UI and MCP sign-in both use it.
  - The UI keeps its Auth.js session cookie as today (signed). **Identity is never taken from an `x-auth-request-*` header.**
  - GitHub sign-in stays only as an optional "link your GitHub" step in the UI, to show the person's GitHub login.
- **MCP OAuth** uses standard endpoints, so Claude Code's native OAuth also works as a fallback:
  - `/api/oauth/authorize` (PKCE `S256` and `state` required; one pre-registered public client `nebula-local`; loopback redirect) checks for an Auth.js session. With none, it sends the person through the Google sign-in, then back.
  - `/api/oauth/token` exchanges the code for **one opaque session token**:
    - random, 32 bytes;
    - only its SHA-256 is stored in the DB;
    - lasts 12 h and does not rotate;
    - is not a JWT, so there is no signing key and no refresh-race between processes.
- **Every request, UI or MCP, reads the `User` row** (disabled flag, scopes; cached 30 s). Scopes are never read from cookie or token claims.
  - Sign-in itself requires an existing, enabled row.
  - The Auth.js session `maxAge` is set to 12 h (today it is unset, so the library default applies).
  - Disabling a person therefore stops their UI and MCP access within 30 s. The check sits in server-side session resolution, not in `middleware.ts`, and applies in `log` mode too.
- **Offboarding:**
  - disable the user in the Nebula UI: takes effect within 30 s, and all of their tokens are revoked;
  - remove them from NetBird: takes effect at once, since the endpoint becomes unreachable;
  - suspend the Google account: blocks new sign-ins.
- No Google refresh tokens are stored.

### 3. People and scopes (extend the existing `User` model)

**Changes to `User`** (a safe migration, because the wave-1 migrate job must not fail):
1. Add `googleEmail String? @unique`, `scopes String[] @default([])` and `disabled Boolean @default(false)`.
2. Make `githubLogin` nullable (today it is `NOT NULL`).
3. The seed backfills `googleEmail` for every row.
4. A later migration makes it `NOT NULL`.

The existing GitHub-profile `email` column is left alone.

**Eight scopes:**

| Scope | Allows |
|---|---|
| `read:nonprod` | envs, projects, repos, CI, cluster overview, plus logs, monitor and sentinel for the non-prod cluster |
| `read:staging` | logs, monitor and sentinel for staging |
| `read:production` | logs, monitor and sentinel for production |
| `env:own` | create, rebuild, extend and tear down your own envs |
| `env:any` | the same on anyone's env, plus named envs, clone-staging-db, promote to staging, `recent_changes`, `sentinel_archive_search` and the `lifecycle_*` tools (today's "operator") |
| `capacity:staging` | the existing staging capacity writes |
| `capacity:production` | the existing production capacity writes |
| `admin` | grant and revoke scopes, disable people |

**One check function, used everywhere.** `requireScope(user, scope, {cluster?, tier?})` is the only place a scope is decided. It is called from three places:
- the tRPC middleware (UI and MCP calls through `appRouter.createCaller`);
- the non-tRPC routes, `/api/observer` and `/api/configurator`, which today check only `auth()` (the observer route takes the cluster from the request body);
- the MCP tools that do not go through tRPC (the log and sentinel tools, `tools.ts:208`).

Every procedure, route and tool **declares its scope**, and a test enumerates all of them and fails if one does not. Routers known to lack checks today:
- `logs`, `clusters.overview` and the `capacity` reads;
- `clusters.archiveSearch` (raw production logs), which needs `read:production` (`env:any` alone is not enough);
- `secret.listKeys`, which takes any secret name and is deleted (key names only, but it is an unrestricted lookup).
- Tools that take a `cluster` or `tier` argument (`fetch_logs`, `log_histogram`, `get_group_samples`, `list_pods`, `node_metrics`, `monitor`, `sentinel_*`) check the read scope for that value on every call.
- `cluster_overview` returns only the clusters the person can read (today it returns all three, `tools.ts:274-277`). Production capacity *reads* need `read:production`.
- `tools/list` hides what the person may not use.

**Replacing the GitHub-login keys.**
- `isOperator(login)` (12 files) becomes `hasScope(user, "env:any")`.
- Env ownership (`manifest.owner`, `ownedEnv()`, `loginOf()`) moves to the Google email.
  - `manifest.owner` ends up in a Kubernetes label (`appset-named-envs.yaml:30`), so it is stored through `toLabelValue(email)` (`named-envs.ts:186-189`).
  - Every place that resolves a person from `login` switches to the email: `lifecycle.ts:83`, the `actions` and `observer` routers, `/api/observer` and `/api/configurator`.
- Existing envs owned by a GitHub login map through `githubLogin`.

**Rollout mode `NEBULA_SCOPES=log`.** In `log` mode the legacy checks (`isOperator(login)`, the MCP bindings) still decide. `requireScope` runs alongside and only records where it would have decided differently. `enforce` makes `requireScope` decide. Switching takes one restart.

**Grants happen in the UI only**: an Access page, `admin` scope, audited. Nobody can change their own scopes or grant a scope they do not hold. The page ships in **Phase 1**.
- Until Phase 3's approval rows exist, the page refuses `capacity:production` and `read:production`. Those change only through the seed script, run by the owner and audited.

**Seed.** Today's lists hold GitHub logins only, and `User.email` is today the nullable GitHub profile email, so it cannot be the key.
- The owner supplies a small login → twizz.com email table: `xenosnikos`, `TwizzyNicky`, `algoniko`, `igormoly`, `bright-nik`, `rohitagrohia`. It contains no secrets.
- A one-time seed script creates one row per person with `email` (the Google identity) and `githubLogin` both set. Scopes come from the lists:
  - `ALLOWED_GITHUB_LOGINS`: `read:*`, `env:own`;
  - `NEBULA_OPERATORS`: add `env:any`;
  - the MCP bindings carry over (Igor: `capacity:production`, `capacity:staging`).
- **Two admins** are seeded, the owner plus one other person named by the owner, so that the second-admin rule can work from day one.
- In `log` mode the legacy checks need a GitHub login. A Google session gets it from `User.githubLogin`, so legacy checks keep working for every seeded person.

### 4. Production writes are approved by a human in the browser

The model never confirms a production write by itself.

- `apply_live_capacity` (production) and `set_prod_atlas_tier` create a **pending approval** row on the server: action, plan hash, requester, `approvedAt` / `approvedBy` empty. They return a link to `/approve/<approval id>`. The id is only a pointer: it grants nothing by itself, and the agent never receives the `ActionNonce`.
- The page shows the summary, and it requires a recent Google sign-in (15 min).
  - **Spike first:** whether Google honours `max_age` and returns `auth_time` is not confirmed.
  - If it does not, the page forces a fresh Google sign-in with `prompt=login` (or `select_account`), and Nebula records the time of its own callback.
  - If neither proves a fresh human sign-in, drop the freshness check and rely on the click alone.
- **Known limit:** an agent that has a browser tool could click the Approve link itself. The page is served only on the Nebula UI domain with its session cookie, and the agent gets only the link. Enforcing security keys at the Google sign-in (below) is what keeps a person in the loop.
- The person clicks Approve, which sets `approvedBy` / `approvedAt`, but only if the sign-in is recent. Who may approve (owner's decision, 2026-12-04):
  - **production capacity presets and the Atlas tier step:** the requester approves their own request. Incidents need speed.
  - **granting `capacity:production` or `read:production`:** a **second** admin must approve. The requester cannot.
- The agent then re-calls the tool. It runs only if the approval row is approved, unexpired (10 min), unused and for the same plan hash, and it is marked used atomically.
- **The same approval applies to production writes made from the UI, and to granting `capacity:production` or `read:production`.**
- Staging capacity and env writes keep today's two-step confirm.
- **Workspace requirement (admin setting): 2-step verification enforced for twizz.com, with security keys required for anyone holding `capacity:production` or `read:production`.** The owner is enabling this (2026-12-04): enforcement for the domain, and security-key-only for a `prod-access@twizz.com` group.

### 5. Credentials: Nebula holds them

- **AWS: one IAM user per person, managed by Nebula (ADR-004).** The owner decided that access must be assignable and revocable per person *in AWS itself*, even though that duplicates Nebula's scopes.
  - **Users and groups.** Nebula creates `user/nebula/<name>`. Only the AWS-backed scopes get an IAM group, under the path `/nebula/` (matched by path, so the old `nebula-mcp-users` group is never matched):
    - `read-staging`, `read-production` (CloudWatch Logs and cluster reads);
    - `capacity-staging`, `capacity-production`.

    Granting or revoking one of those scopes adds the user to the group or removes them from it.
  - **Keys.** The provisioner issues the user's access key and **writes** it to `nebula-users/<name>`. The dashboard role may only **read** `nebula-users/*`. The dashboard **runs that person's AWS calls with that person's key**, reading it at runtime through the SDK (cached in memory for 5 min). AWS therefore enforces the person's permissions, and CloudTrail names the IAM user. The person never sees the key.
  - **Rotation.** Every 30 days Nebula creates a new key, writes it, waits for the cache to expire, then deletes the old key. AWS allows two keys per user, so rotation first deletes any inactive extra key, and a failed rotation leaves the current key in place. Disabling the person deletes their keys, their group memberships and the secret at once.
  - **The provisioner role `twizz-nebula-iam-provisioner`** is the only role that changes IAM. It may:
    - `iam:CreateUser`, but only with `iam:PermissionsBoundary` set to `nebula-user-boundary`, and only under `/nebula/`;
    - `iam:DeleteUser`, `iam:Create/Delete/UpdateAccessKey`, and `iam:Add/RemoveUserToGroup`, on users and groups under `/nebula/` only;
    - write `nebula-users/*`.

    It is explicitly denied:
    - removing, replacing or editing any permissions boundary;
    - editing any policy, its own included;
    - attaching or putting policies on users;
    - creating login profiles (console passwords);
    - touching groups or users outside `/nebula/`.

    Even a compromised Nebula therefore cannot create an admin or a console login.
  - **EKS access to production: two roles, read and write kept apart.** Today the production reads (`monitor`, capacity reads, production `sentinel_*`) and the scaling writes share one Kubernetes group (`infra/k8s/nebula-capacity-rbac.yaml`, `nebula-sentinel-proxy-rbac.yaml`). They are split:
    - `twizz-nebula-eks-read-prod` maps to a read-only Kubernetes group `nebula-read`; the IAM group `read-production` may assume it.
    - `twizz-nebula-capacity-prod` maps to the scaling group; the IAM group `capacity-production` may assume it, and only after a production approval.
    - Each role has one static EKS access entry (managed by Pulumi). Each trust policy requires the caller to be a `/nebula/` user, `SourceIdentity` to be set, and the session name to equal `${aws:username}`, so CloudTrail and the Kubernetes audit log both name the person.
    - The provisioner never touches EKS access entries.
    - The same split applies to staging (`twizz-nebula-capacity-staging`).
  - **Code change this needs:** the shared AWS clients in `packages/core` (`aws.ts`, `eks-auth.ts`, `archive.ts`, `metrics.ts`) are created once per pod with the dashboard's IRSA credentials. They become per-call clients built from the person's credentials. Caches that hold per-person results, such as the monitor snapshot cache (`monitor.ts:46`), are keyed by person, or keep only data that every reader may see.
  - **Accepted risk.** The dashboard holds every person's key, so a compromised dashboard could act as any person within their AWS groups. That is no worse than today, where the dashboard's own role holds the capacity permissions. The provisioner runs as a separate role and the keys sit in their own prefix, so changing grants needs the provisioner's narrower path. The dashboard role can still *ask* the provisioner to change them, so a compromised dashboard could request grant changes. The provisioner therefore accepts a request only with an approved approval row for production scopes, and logs every change.
  - **What stays on the dashboard role** (`twizz-nebula-dashboard`, IRSA): only what is not per-person, which is the UI's own non-prod reads, *reading* `nebula-users/*`, and calling the provisioner.
  - **Migration.** The existing `/nebula-mcp/` users (e.g. `igor`, no keys yet) are replaced by `/nebula/` users. No laptop ever holds a key.
- **GitHub:** the platform `GITHUB_TOKEN` (already used for writes) does reads too. This means every `read:nonprod` holder can see what that token sees (twizz-app plus the listed personal repos). That is an accepted trade for not needing a personal GitHub token; the AuditLog names the person.
- **Secrets store:** AWS Secrets Manager (the owner decided on 2026-12-04 to stay on AWS, not GCP):
  - platform secrets in `nebula/*`, synced by External Secrets and read at start, so a rotation is followed by a dashboard restart (`reloader` annotation);
  - per-person keys in `nebula-users/*`, read at runtime and never synced.

### 6. Clients: one small local bridge, one sign-in for both apps

`nebula-bridge` is a stdio MCP server, small enough to read in a sitting, that forwards to `https://nebula.prv.twizz.com/api/mcp` with `Authorization: Bearer <session token>`.

- **First login:** it opens the browser at `/api/oauth/authorize` (PKCE, loopback), and the Google SSO page appears only if there is no Nebula session in the browser yet.
- **Token storage:** the token lives in `~/.config/twizz-nebula/token` (mode 0600; on Windows, the user profile ACL). There is no OS keychain, so it also works on WSL.
- **Shared by both apps.** Claude Code (plugin, stdio command) and Claude Desktop (`twizz-nebula.mcpb`, double-click install) run the same bridge and read the same file. **One sign-in every 12 h serves both apps.** The token does not rotate, so concurrent processes cannot revoke each other.
- **Errors in plain words:**
  - off the VPN: "Connect NetBird (Google SSO) and retry";
  - token expired or revoked: it opens the login again.
- **Why one bridge and not Claude Code's native OAuth.** The reviewers split on this: Neon prefers native OAuth in Code and the bridge only in Desktop. The owner wants one sign-in for both apps, which only a shared bridge gives, and with a non-rotating token the reason against sharing is gone.
- **Fallback.** The endpoints are standard, so Claude Code can also use its native HTTP OAuth (`oauth.clientId: nebula-local`) if someone prefers it; that is a separate sign-in.
- **Distribution:**
  - the `.mcpb` goes through the Claude org extension allowlist, or as a file;
  - the Claude Code plugin ships from the `nebula-mcp` marketplace (moving to `twizz-app`).

  `headersHelper` is removed.

### 7. Onboarding (Igor as the example)

1. Admin: Google Workspace account, the NetBird `staff` group, and scopes set on the Nebula Access page.
2. Igor: connect NetBird (Google).
3. Igor: install the Desktop extension and/or the Code plugin.
4. Igor's first tool call opens the browser, he signs in with Google once, and both apps work.

### 8. Removed

- The three-proof headers and `headersHelper`;
- `NEBULA_MCP_IDENTITIES`, `NEBULA_OPERATORS` and `ALLOWED_GITHUB_LOGINS` (moved to `User`);
- the `/nebula-mcp/` IAM users and group (replaced by Nebula-managed `/nebula/` users, see §5);
- the scripts `nebula-mcp-iam.sh`, `nebula-mcp-bind.sh` and `nebula-allow-login.sh`;
- gcloud, gh and the AWS CLI on laptops.

## Build status (2026-12-04, 16:00 UTC)

- **Phase 0, done:**
  - the preview-pod denies (`netbird`, `vercel-admin-bypass`, `nebula-users/*`);
  - role `twizz-nebula-eso`;
  - `nebula/dashboard` behind the SecretStore `nebula-secrets` (twizz-gitops#19);
  - `AUTH_SECRET` and the Postgres password rotated;
  - the Google client added to `nebula/dashboard`.
- **Phase 0, open:**
  - disable `preview/nebula` after 2026-12-11;
  - the owner rotates the NetBird setup key, the Atlas production key and the GitHub OAuth secret.
- **Phase 1, live:**
  - xenosnikos/First-IDP#15 is open; it was deployed from its branch head `6bbd8b8` through twizz-gitops#20;
  - migration `0004` applied;
  - people seeded (nick, igor: admin; rohit.a);
  - `NEBULA_SCOPES` unset (`log` mode).
- **Phase 1, open:**
  - `lifecycle.ts` `trusted` still uses `NEBULA_OPERATORS`;
  - `clusters.overview` still lists all three clusters;
  - after a week of `scope.check` audit rows, set `NEBULA_SCOPES=enforce`.

## Phases and rollback

| Phase | What | Rollback |
|---|---|---|
| 0 | Move Nebula's platform secrets to `nebula/*` behind the `nebula-secrets` store and rotate them; denies for `vercel-admin-bypass`, the shared ESO role and `twizz-mcp-operator`; the `nebula-users/*` prefix | point the ExternalSecret back at the old `preview/` copies (kept disabled for 7 days) |
| 1 | Google provider in Auth.js; `User.email` / `scopes` / `disabled`; session `maxAge` 12 h; seed (login → email table, two admins); Access page; `requireScope` everywhere (tRPC, `/api/observer`, MCP tools); ownership by email | `NEBULA_SCOPES=log` (legacy decides) for a week, then `enforce` |
| 2 | OAuth endpoints, session tokens, Ingress paths, the bridge (Code plugin + Desktop `.mcpb`), `NEBULA_MCP_AUTH=both`; spike on Google `max_age` | flag back to `legacy` |
| 3 | Approve page for prod writes; `NEBULA_MCP_AUTH=oauth`; remove the three-proof path | flag back to `both` |
| 4 | Per-person `/nebula/` IAM users, groups, provisioner role, boundary, rotation; the read and write EKS roles; per-person AWS clients in `packages/core`; then delete the `/nebula-mcp/` users | AWS calls fall back to the dashboard role (flag); users deleted only after 2 weeks |

## Tests (with the code)

- **OAuth:**
  - PKCE and `state` required;
  - `hd` / `email_verified` / unknown, disabled and wrong-client cases denied;
  - token hashed at rest;
  - expiry;
  - revoke on disable;
  - a header-spoofing test: `x-auth-request-email` gives no identity.
- **Scopes:**
  - every procedure and tool declares one (the test fails otherwise);
  - per-argument cluster and tier checks;
  - the UI path is enforced the same way;
  - no self-grant;
  - no granting above one's own scopes.
- **Prod approval:**
  - the tool never returns an echoable nonce;
  - approval requires a fresh sign-in, per the outcome of the Phase 2 spike (`auth_time`/`max_age`, or forced `prompt=login`);
  - the role assumption carries `SourceIdentity`.
- **Policy simulation:**
  - the preview-pods role cannot read `nebula/*`;
  - the provisioner cannot create a user without `nebula-user-boundary`, cannot remove or change a boundary, cannot edit any policy, attach a policy to a user, or create a login profile, and cannot touch users or groups outside `/nebula/`;
  - `twizz-nebula-capacity-prod` cannot be assumed without `SourceIdentity` or with a session name other than the caller's user name;
  - a disabled person has no keys and no groups after one reconcile.
