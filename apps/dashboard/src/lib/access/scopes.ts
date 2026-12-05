// Per-person scopes (docs/NEBULA-SSO-PLAN.md §3, ADR-004). Pure: no Prisma, no Next.
// The ONE table of what each tRPC procedure needs lives here (PROCEDURE_SCOPES), so the
// middleware in server/trpc.ts is the single place a scope is decided for the UI and MCP,
// and a test fails when a procedure has no entry.

export const SCOPES = [
  "read:nonprod",
  "read:staging",
  "read:production",
  "env:own",
  "env:any",
  "capacity:staging",
  "capacity:production",
  "code:read",
  "metrics:read",
  "admin",
] as const;
export type Scope = (typeof SCOPES)[number];

/** Granting these needs a second admin's approval (Phase 3); until then the Access page refuses them. */
export const PROD_SCOPES: readonly Scope[] = ["read:production", "capacity:production"];

export function isScope(v: unknown): v is Scope {
  return typeof v === "string" && (SCOPES as readonly string[]).includes(v);
}

/** Unknown strings are dropped, duplicates removed, order follows SCOPES. */
export function parseScopes(v: unknown): Scope[] {
  const arr = Array.isArray(v) ? v : [];
  return SCOPES.filter((s) => arr.includes(s));
}

export function hasAll(held: readonly string[], need: readonly Scope[]): boolean {
  return need.every((s) => held.includes(s));
}

/** `log` (default): the legacy checks decide; scopes are evaluated and differences recorded.
 *  `enforce`: scopes decide. Anything else counts as `log`. */
export type ScopeMode = "log" | "enforce";
export function scopeMode(raw: string | undefined = process.env.NEBULA_SCOPES): ScopeMode {
  return raw?.trim().toLowerCase() === "enforce" ? "enforce" : "log";
}

// ── tiers ────────────────────────────────────────────────────────────────────────────

export type Tier = "nonprod" | "staging" | "production";

const TIER_WORDS: Record<string, Tier> = {
  "eks-twizz-nonprod": "nonprod",
  "eks-moly-staging": "staging",
  "eks-moly-prod": "production",
  production: "production",
  prod: "production",
  staging: "staging",
  stg: "staging",
  nonprod: "nonprod",
  "non-prod": "nonprod",
  preview: "nonprod",
  dev: "nonprod",
};

/** The tier a cluster name or tier word names, or null. */
export function tierOf(value: unknown): Tier | null {
  if (typeof value !== "string") return null;
  return TIER_WORDS[value.trim().toLowerCase()] ?? null;
}

/** The tier a procedure input targets: `cluster`, `clusterName`, `tier` or `env`.
 *  Fails closed: a value that names no tier counts as production. No such field = non-prod. */
export function tierOfInput(raw: unknown): Tier {
  if (!raw || typeof raw !== "object") return "nonprod";
  const r = raw as Record<string, unknown>;
  for (const key of ["cluster", "clusterName", "tier", "env"] as const) {
    if (r[key] === undefined || r[key] === null) continue;
    return tierOf(r[key]) ?? "production";
  }
  return "nonprod";
}

export const readScope = (t: Tier): Scope => `read:${t}` as Scope;

// ── the table ────────────────────────────────────────────────────────────────────────

type Need = readonly Scope[] | ((raw: unknown) => readonly Scope[]);

const READ: Need = ["read:nonprod"];
const READ_TIER: Need = (raw) => [readScope(tierOfInput(raw))];
const OWN: Need = ["env:own"];
const ANY: Need = ["env:any"];

/** Every tRPC procedure path → the scopes it needs (all of them). Ownership checks
 *  (owner or env:any) stay inside the procedures; this is the floor. */
export const PROCEDURE_SCOPES: Record<string, Need> = {
  // reads: catalogue, envs, pipelines
  "project.list": READ,
  "project.get": READ,
  "project.listGithubRepos": READ,
  "project.listBranches": READ,
  "project.getBranchHead": READ,
  "project.detectType": READ,
  "project.repoConfig": READ,
  "project.twizzConfigs": READ,
  "project.create": OWN,
  "environment.list": READ,
  "environment.get": READ,
  "pipeline.list": READ,
  "pipeline.listAll": READ,
  "pipeline.listGithubRuns": READ,
  "pipeline.getGithubRun": READ,
  "pipeline.getGithubJobLogs": READ,
  "nebula.listEnvironments": READ,
  "nebula.listProjects": READ,
  "secret.list": ANY,
  "observer.status": READ,
  "observer.configuratorStatus": READ,
  "lifecycle.overview": READ,
  "lifecycle.history": READ,
  "lifecycle.advisories": READ,
  "lifecycle.preview": READ,
  "actions.me": READ,
  "actions.listEnvs": READ,
  "actions.listReleaseTrain": READ,
  "actions.listReleaseImages": READ,

  // reads that name a cluster or tier
  "clusters.overview": READ,
  "clusters.logs": READ_TIER,
  "clusters.logHistogram": READ_TIER,
  "clusters.archiveSearch": (raw) => [readScope(tierOfInput(raw)), "env:any"],
  "logs.getPodLogs": READ_TIER,
  "monitor.snapshot": READ_TIER,
  "capacity.overview": READ,
  "capacity.cases": READ_TIER,
  "capacity.tier": READ_TIER,
  "capacity.plan": READ_TIER,
  "capacity.estimate": READ_TIER,
  "capacity.estimateLive": READ_TIER,
  "capacity.verify": READ_TIER,
  "capacity.watch": READ_TIER,
  "capacity.trafficWindow": READ_TIER,
  "capacity.trafficPeaks": READ_TIER,
  "capacity.prodAtlasPlan": ["read:production"],
  "capacity.recentChanges": ANY,

  // writes on your own envs (ownership re-checked inside: owner or env:any)
  "actions.createEnvFromRepo": OWN,
  "actions.extendNamedEnv": OWN,
  "actions.rebuildFromRef": OWN,
  "actions.setEnvVars": OWN,
  "actions.teardownNamedEnv": OWN,

  // today's "operator" writes
  "actions.createNamedEnv": ANY,
  "actions.cloneStagingDb": ANY,
  "actions.promoteRelease": ANY,
  "actions.mergePromotion": ANY,
  "actions.applyCapacityPreset": ANY,
  "actions.mergeCapacityPr": ANY,
  "actions.setAtlasTier": ANY,
  "actions.lifecycleCreatePreview": ANY,
  "actions.lifecycleDeployStg": ANY,
  "actions.lifecycleRequestRun": ANY,
  "actions.lifecycleRequestSmoke": ANY,
  "actions.lifecycleSignoff": ANY,

  // live capacity: the tier's capacity scope (and still an operator today)
  "actions.applyLiveCapacity": (raw) => {
    const t = tierOfInput(raw);
    return t === "production" ? ["env:any", "capacity:production"] : t === "staging" ? ["env:any", "capacity:staging"] : ["env:any"];
  },
  "actions.setProdAtlasTier": ["env:any", "capacity:production"],

  // code read access for diagnosis (always decided by scopes: no legacy equivalent)
  "code.tree": ["code:read"],
  "code.read": ["code:read"],
  "code.search": ["code:read"],
  "code.deployedCommit": ["code:read"],

  // business metrics (MongoDB) and product analytics (PostHog), totals only
  "metrics.users": ["metrics:read"],
  "metrics.earnings": ["metrics:read"],
  "metrics.transactions": ["metrics:read"],
  "metrics.subscriptions": ["metrics:read"],
  "metrics.productOverview": ["metrics:read"],
  "metrics.productTrend": ["metrics:read"],
  "metrics.productEvents": ["metrics:read"],

  // people and scopes
  "access.list": ["admin"],
  "access.upsertPerson": ["admin"],
  "access.setScopes": ["admin"],
  "access.setDisabled": ["admin"],
};

/** The scopes a call needs, or null when the path has no entry (fails closed in enforce). */
export function requiredScopes(path: string, rawInput: unknown): Scope[] | null {
  const need = PROCEDURE_SCOPES[path];
  if (!need) return null;
  return [...(typeof need === "function" ? need(rawInput) : need)];
}

// ── grant rules (Access page) ────────────────────────────────────────────────────────

export type GrantCheck = { ok: true } | { ok: false; reason: string };

/** Rules for an admin changing someone's scopes (plan §3): never your own row; only scopes
 *  you hold yourself; production scopes not through the page until Phase 3's second-admin approval. */
export function checkGrant(actor: { id: string; scopes: readonly string[] }, target: { id: string; scopes: readonly string[] }, next: readonly Scope[]): GrantCheck {
  if (!actor.scopes.includes("admin")) return { ok: false, reason: "only an admin may change scopes" };
  if (actor.id === target.id) return { ok: false, reason: "nobody may change their own scopes" };
  const added = next.filter((s) => !target.scopes.includes(s));
  const removed = target.scopes.filter((s) => !next.includes(s as Scope));
  for (const s of [...added, ...removed]) {
    if (PROD_SCOPES.includes(s as Scope)) return { ok: false, reason: `${s} changes need a second admin's approval (Phase 3); use the seed script until then` };
    if (!actor.scopes.includes(s)) return { ok: false, reason: `you cannot grant or remove ${s}: you do not hold it` };
  }
  return { ok: true };
}
