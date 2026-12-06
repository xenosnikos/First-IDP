import { z } from "zod";
import { operatorFor } from "../access";
import { TRPCError } from "@trpc/server";
import {
  SERVICES,
  SERVICE_NAMES,
  TTL_HOURS,
  NAME_RE,
  IMAGE_TAG_RE,
  ORG,
  PROMOTABLE,
  PROMOTABLE_NAMES,
  PROMOTABLE_TAG_RE,
  RELEASE_TARGETS,
  listPromotions,
  listReleaseCandidates,
  mergePromotion,
  parsePromotionBranch,
  promoteRelease,
  readTargetState,
  releaseTarget,
  cloneStagingDb,
  createBranch,
  createEnvFromRepo,
  createNamedEnv,
  configPrBody,
  envHost,
  envSecretName,
  extendNamedEnv,
  findEnv,
  hashFiles,
  hashVars,
  isValidBranch,
  isValidRepo,
  listNamedEnvs,
  listReleaseImages,
  nameList,
  openConfigPr,
  parseTwizzYaml,
  rebuildEnv,
  resolveService,
  setEnvVars,
  teardownNamedEnv,
  toLabelValue,
  applyCapacity,
  capViolations,
  fmtAtlas,
  hashSize,
  mergeCapacityPr,
  parseCapacityBranch,
  setAtlasTier,
  LIVE_TARGETS,
  applyLive,
  describeLiveOp,
  planLive,
  PROD_ATLAS,
  planProdAtlas,
  setProdAtlasTier,
  RESERVED_ENV_NAME_MESSAGE,
  isReservedEnvName,
  LIFECYCLE_NO_STAGING_ROUTE,
  LIFECYCLE_PREVIEW_TTL_HOURS,
  LIFECYCLE_RUN_KINDS,
  LIFECYCLE_STG,
  LifecycleRefusal,
  createLifecyclePreview,
  deployLifecycleStg,
  deployPromoteField,
  planDeployStg,
  planPreview,
  planRequestRun,
  planSignoff,
  planSmoke,
  previewEnvsField,
  requestLifecycleRun,
  requestLifecycleSmoke,
  signoffLifecycle,
  smokeTargetsField,
  type GateResult,
  type NamedEnvManifest,
} from "@twizz-idp/actions";
import { AtlasSize, ENV_KEY_RE, EstimateLiveInput, LIFECYCLE_BUNDLE_KEY_RE, LIFECYCLE_SMOKE_SCOPES, SECRET_SHAPE_RE, TierSize } from "@twizz-idp/shared";
import type { PrismaClient } from "@twizz-idp/db";
import { router, protectedProcedure } from "../trpc";
import { argoWord, ttlWord } from "@/lib/nebula/status";
import { gateFor, namedEnvDeps, octokit } from "../nebula/deps";
import { STAGING_LABEL, argoStatusFor, readArgoApplications } from "../nebula/argo";
import { atlasPort, liveTemplateOpts, nodePoolUsedCpu, prodAtlasPort, readAtlas, readLive, pinReviewedCapacity, capacitySourcesFrom, type CapacitySources, targetFor } from "../nebula/capacity";
import { liveClusterPort } from "../nebula/live-cluster";
import { invalidateLifecycleCache } from "../nebula/lifecycle";
import { lifecycleDeps, lifecycleQueue } from "../nebula/lifecycle-actions";
import { resolveSize } from "./capacity";

// The Nebula write path (docs/NEBULA.md §4.2, §4.7, §N3.7). Every mutation here:
//   protectedProcedure (signed-in org member)
//   → who may: operator allowlist (NEBULA_OPERATORS) for the release-image path
//     and clone-staging-db; OWNER-OR-OPERATOR for teardown/extend/env-vars/rebuild;
//     ANY signed-in user for build-on-provision (self-service) — denials audited
//   → @twizz-idp/actions gate: policy.yaml → Prisma nonce (two-step) → action → AuditLog
// The client never fabricates a nonce for different args: the nonce is
// fingerprinted to (tool, fields) server-side and is single-use. Secret VALUES
// never enter fields, summaries, audit rows, results, or git.

function loginOf(session: unknown): string {
  const login = (session as { login?: string } | null)?.login;
  if (!login) throw new TRPCError({ code: "UNAUTHORIZED", message: "no GitHub login on session" });
  return login;
}

async function auditDenial(prisma: PrismaClient, login: string, tool: string, reason: string, resource?: string) {
  await prisma.auditLog.create({ data: { actor: login, action: `nebula.${tool}`, resource, allowed: false, detail: { reason } } }).catch(() => {});
}

const operatorProcedure = protectedProcedure.use(async ({ ctx, next, path }) => {
  const login = loginOf(ctx.session);
  if (!(await operatorFor(ctx.prisma, ctx.session))) {
    await auditDenial(ctx.prisma, login, path.split(".").pop()!, "not a Nebula operator (env:any / NEBULA_OPERATORS)");
    throw new TRPCError({ code: "FORBIDDEN", message: "READ-ONLY: you are not a Nebula operator (scope env:any)" });
  }
  return next({ ctx: { ...ctx, login } });
});

const loginProcedure = protectedProcedure.use(async ({ ctx, next }) => next({ ctx: { ...ctx, login: loginOf(ctx.session) } }));

/** Owner-or-operator: the env's manifest `owner` (a label value of the
 * GitHub login) or an operator. Anyone else is refused BEFORE the gate, and
 * the refusal is audited like every other denial. */
async function ownedEnv(ctx: { prisma: PrismaClient; login: string; session?: unknown }, tool: string, name: string): Promise<{ manifest: NamedEnvManifest; pending: boolean }> {
  const found = await findEnv(namedEnvDeps(), name);
  if (!found) throw new TRPCError({ code: "NOT_FOUND", message: `env "${name}" does not exist` });
  const owner = found.manifest.owner.toLowerCase() === toLabelValue(ctx.login).toLowerCase();
  if (!owner && !(await operatorFor(ctx.prisma, (ctx.session ?? { login: ctx.login }) as { login?: string }))) {
    await auditDenial(ctx.prisma, ctx.login, tool, `not the owner (${found.manifest.owner}) and not a Nebula operator`, name);
    throw new TRPCError({ code: "FORBIDDEN", message: `DENIED: '${name}' belongs to ${found.manifest.owner}; only its owner or a Nebula operator may do this` });
  }
  return { manifest: found.manifest, pending: found.pending };
}

/** `plo-*` env names belong to the Lifecycle bundle preview (§N9): the gates
 * treat the env of that name as the bundle's preview, its smoke target and
 * the source of the image that goes to staging. So nobody — operator or not —
 * creates one by hand; only `lifecycleCreatePreview` does. Refused before the
 * gate, and audited like every other denial. */
async function refuseReservedName(ctx: { prisma: PrismaClient; login: string }, tool: string, name: string): Promise<void> {
  if (!isReservedEnvName(name)) return;
  await auditDenial(ctx.prisma, ctx.login, tool, RESERVED_ENV_NAME_MESSAGE, name);
  throw new TRPCError({ code: "BAD_REQUEST", message: RESERVED_ENV_NAME_MESSAGE });
}

/** Every Lifecycle read caches GitHub + Argo for ~20 s. A write that changes
 * what those reads would say drops the cache when it ends (whatever the
 * outcome), so the page that reloads right after shows the state AFTER the
 * write — never a button for a step that was just taken. */
async function thenRefreshLifecycle<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } finally {
    invalidateLifecycleCache();
  }
}

// one fixed key (enqueueLifecycleRequest holds 7_239_041): serialises every path that CREATES a named env
const NAMED_ENV_LOCK = 7_239_042;

/** Creating a named env is "count the live envs, then commit one more". Two
 * creates at once (a bundle preview and somebody's own env, or two replicas)
 * would both read the same count and together pass NEBULA_MAX_NAMED_ENVS. So
 * every creating action runs under one Postgres advisory lock, held for the
 * whole create: the second one counts only after the first has committed. The
 * lock lives in a transaction that writes nothing; it is released when the
 * action ends (or its connection dies). */
async function withNamedEnvLock<T>(prisma: PrismaClient, run: () => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${NAMED_ENV_LOCK}::bigint)`;
      return run();
    },
    { maxWait: 60_000, timeout: 300_000 },
  );
}

const confirmSchema = z.string().min(8).max(64).optional();
const envName = z.string().regex(NAME_RE, "DNS label: ^[a-z][a-z0-9-]{2,23}$");
const serviceSchema = z.enum(SERVICE_NAMES as [string, ...string[]]);
const ttlSchema = z.number().int().min(TTL_HOURS.min).max(TTL_HOURS.max);
const branchSchema = z.string().max(120).refine(isValidBranch, "invalid git branch name");
const shaSchema = z.string().regex(/^[0-9a-f]{40}$/, "40-hex commit sha");
const envKey = z.string().regex(ENV_KEY_RE, "UPPER_SNAKE_CASE");
const varsSchema = z.record(envKey, z.string().max(8000));
const attachSchema = z.union([z.object({ env: envName }), z.object({ url: z.string().url().max(300) })]).optional();

/** The gate result goes to the client as-is (nonce travels as `confirm`). */
function shape(r: GateResult): GateResult {
  return r;
}

const CONFIG_FILE = "twizz.yaml";
const FILE_CAP = 64 * 1024;

// ── Release train (docs/NEBULA.md §N4) ────────────────────────────────
const promotableSchema = z.enum(PROMOTABLE_NAMES as [string, ...string[]]);
const targetSchema = z.enum(RELEASE_TARGETS);
const promotableTag = z.string().regex(PROMOTABLE_TAG_RE, "immutable ECR tag (build-*/nb-*/main-<sha>/pr-<n>-<sha>); aliases are never promoted");

// ── Lifecycle (docs/NEBULA.md §N9) ────────────────────────────────────
const bundleKeySchema = z.string().regex(LIFECYCLE_BUNDLE_KEY_RE, "sha256 hex bundle key");
const key12 = (k: string) => k.slice(0, 12);

/** Plan a Lifecycle write BEFORE the gate (both calls), so the human reviews
 * a summary of what would really happen and the nonce binds it. A precondition
 * that does not hold is a refusal: audited like every denial, then thrown.
 * The action re-plans inside the gate — this is not the only check. */
async function lifecyclePlan<T>(ctx: { prisma: PrismaClient; login: string }, tool: string, resource: string, plan: () => Promise<T>): Promise<T> {
  try {
    return await plan();
  } catch (e) {
    if (!(e instanceof LifecycleRefusal)) throw e;
    await auditDenial(ctx.prisma, ctx.login, tool, e.message, resource);
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: e.message });
  }
}

export const actionsRouter = router({
  /** Who am I to Nebula: read-only or operator. */
  me: protectedProcedure.query(async ({ ctx }) => {
    const login = loginOf(ctx.session);
    return { login, operator: await operatorFor(ctx.prisma, ctx.session), scopes: ctx.person?.scopes ?? [], ownerLabel: toLabelValue(login), stagingApiUrl: process.env.NEBULA_STAGING_API_URL || null };
  }),

  /** The Environments grid: every named-env manifest in twizz-gitops,
   * enriched with live Argo Application health read in-cluster. */
  listEnvs: protectedProcedure.query(async () => {
    const now = new Date();
    const [list, argo] = await Promise.all([listNamedEnvs(namedEnvDeps()), readArgoApplications()]);
    return {
      argo: { reachable: argo.reachable, reason: argo.reason },
      pending: list.pending,
      broken: list.broken,
      envs: list.envs.map((m) => {
        const appName = `env-${m.name}`;
        const status = argoStatusFor(argo, appName);
        return {
          ...m,
          url: `https://${m.name}.prv.twizz.com`,
          argoApp: appName,
          namespace: appName,
          dbName: `nebula_${m.name}`,
          secret: envSecretName(m.service, m.name),
          argo: { ...status, ...argoWord(status) },
          ttl: ttlWord(m.expiresAt, now),
        };
      }),
    };
  }),

  /** Existing release images (immutable ECR build-* tags) with their aliases. */
  listReleaseImages: protectedProcedure
    .input(z.object({ service: serviceSchema.default("moly-backend"), limit: z.number().int().min(1).max(50).default(20) }))
    .query(async ({ input }) => {
      const images = await listReleaseImages({ images: namedEnvDeps().images }, input.service, input.limit);
      return { service: input.service, images };
    }),

  // ── Release-image path (moly-backend; operators) ───────────────────────

  createNamedEnv: operatorProcedure
    .input(
      z.object({
        name: envName,
        service: serviceSchema,
        imageTag: z.string().regex(IMAGE_TAG_RE, "immutable ECR build-* tag (never latest/prod/dev)"),
        db: z.enum(["isolated", "clone"]),
        ttlHours: ttlSchema.default(TTL_HOURS.default),
        frontendOrigins: z.array(z.string().url()).max(10).optional(),
        confirm: confirmSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { name, service, imageTag, db, ttlHours, frontendOrigins, confirm } = input;
      await refuseReservedName(ctx, "create_named_env", name);
      const fields = { name, service, imageTag, db, ttlHours: String(ttlHours), frontendOrigins: (frontendOrigins ?? []).join(" ") };
      const summary = `Create named env '${name}' (${service}:${imageTag}, db=${db}, ttl=${ttlHours}h) -> https://${name}.prv.twizz.com; writes secret ${envSecretName(service, name)} + named-envs/${name}.yaml`;
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(
        await gate("create_named_env", fields, confirm, summary, () =>
          thenRefreshLifecycle(() => withNamedEnvLock(ctx.prisma, () => createNamedEnv(namedEnvDeps(), { name, service, imageTag, db, ttlHours, frontendOrigins, actor: ctx.login }))),
        ),
      );
    }),

  cloneStagingDb: operatorProcedure
    .input(z.object({ name: envName, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { name, confirm } = input;
      // `source` is derived server-side and policy-pinned; never an input.
      const fields = { name, source: SERVICES["moly-backend"].sourceSecret };
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(
        await gate("clone_staging_db", fields, confirm, `Re-clone staging db (${fields.source}) into nebula_${name} (bumps db.generation)`, () =>
          cloneStagingDb(namedEnvDeps(), { name, actor: ctx.login }),
        ),
      );
    }),

  // ── Owner-or-operator ─────────────────────────────────────────────────

  teardownNamedEnv: loginProcedure
    .input(z.object({ name: envName, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { name, confirm } = input;
      const { manifest, pending } = await ownedEnv(ctx, "teardown_named_env", name);
      const gate = gateFor(ctx.prisma, ctx.login);
      const what = pending ? "pending manifest + values + secret; the build result is discarded" : "manifest + values + secret; app pruned, db dropped";
      return shape(
        await gate("teardown_named_env", { name }, confirm, `Tear down named env '${name}' (${manifest.service}, owner ${manifest.owner}): ${what}`, () =>
          thenRefreshLifecycle(() => teardownNamedEnv(namedEnvDeps(), { name, actor: ctx.login })),
        ),
      );
    }),

  extendNamedEnv: loginProcedure
    .input(z.object({ name: envName, ttlHours: ttlSchema.default(TTL_HOURS.default), confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { name, ttlHours, confirm } = input;
      await ownedEnv(ctx, "extend_named_env", name);
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(
        await gate("extend_named_env", { name, ttlHours: String(ttlHours) }, confirm, `Extend named env '${name}' by ${ttlHours}h from now`, () =>
          thenRefreshLifecycle(() => extendNamedEnv(namedEnvDeps(), { name, ttlHours, actor: ctx.login })),
        ),
      );
    }),

  /** Edit the env's runtime env vars (SM blob) — values ride only in the
   * request body; the gate sees names + a hash, the audit row the same. */
  setEnvVars: loginProcedure
    .input(z.object({ name: envName, vars: varsSchema.refine((v) => Object.keys(v).length > 0 && Object.keys(v).length <= 50, "1..50 vars"), confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { name, vars, confirm } = input;
      const { manifest } = await ownedEnv(ctx, "set_env_vars", name);
      const names = Object.keys(vars);
      const deleted = names.filter((k) => vars[k] === "");
      const fields = { name, varNames: nameList(names), varsHash: hashVars(vars) };
      const summary = [
        `Set ${names.length} env var${names.length === 1 ? "" : "s"} on '${name}' (${manifest.service}): ${nameList(names.filter((k) => vars[k] !== ""))}${deleted.length ? `; delete ${nameList(deleted)}` : ""}`,
        `- write secret ${envSecretName(manifest.service, name)} (values are not shown or logged)`,
        `- bump config.rev in the manifest so the pods roll (ExternalSecret refresh 1 min + Argo sync)`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("set_env_vars", fields, confirm, summary, () => thenRefreshLifecycle(() => setEnvVars(namedEnvDeps(), { name, vars, actor: ctx.login }))));
    }),

  /** Re-dispatch the builder at the CURRENT head of the env's source branch.
   * The head sha is resolved on both calls and bound by the nonce, so a push
   * between review and confirm is refused rather than built silently. */
  rebuildFromRef: loginProcedure
    .input(z.object({ name: envName, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { name, confirm } = input;
      const { manifest } = await ownedEnv(ctx, "rebuild_env", name);
      if (!manifest.source) throw new TRPCError({ code: "BAD_REQUEST", message: `'${name}' was not built by Nebula (no source); use the release-image path` });
      const [owner, repo] = manifest.source.repo.split("/");
      const head = await octokit().git.getRef({ owner, repo, ref: `heads/${manifest.source.ref}` }).then((r) => r.data.object.sha);
      const fields = { name, sha: head };
      const same = head === manifest.source.sha;
      const summary = [
        `Rebuild '${name}' from ${manifest.source.repo}@${manifest.source.ref} at ${head.slice(0, 7)}${same ? " (same commit as now: the builder will skip if the image exists)" : ` (currently ${manifest.source.sha.slice(0, 7)})`}`,
        `- write named-envs/pending/${name}.yaml with build PENDING (the running env keeps its image until the new build is promoted)`,
        `- dispatch nebula-build.yml (tag nb-${name}-${head.slice(0, 12)})`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("rebuild_env", fields, confirm, summary, () => thenRefreshLifecycle(() => rebuildEnv(namedEnvDeps(), { name, sha: head, actor: ctx.login }))));
    }),

  // ── Release train: previews → staging by gitops PR (§N4) ──────────────

  /** Everything the Release train page shows: per promotable service the
   * immutable candidates in ECR, what gitops says staging is on, the live
   * Argo status of the staging Application, and the open promotion PRs. */
  listReleaseTrain: protectedProcedure.query(async () => {
    const deps = namedEnvDeps();
    const [argo, promotions] = await Promise.all([
      readArgoApplications(STAGING_LABEL),
      listPromotions(deps).catch((e) => ({ error: String((e as Error).message ?? e) })),
    ]);
    const services = await Promise.all(
      PROMOTABLE.map(async (entry) => {
        const t = releaseTarget(entry.name, "staging")!;
        const [candidates, state] = await Promise.all([
          listReleaseCandidates(deps, entry.name, 15).catch((e) => ({ error: String((e as Error).message ?? e) })),
          readTargetState(deps, entry.name, "staging").catch((e) => ({ error: String((e as Error).message ?? e) })),
        ]);
        const status = argoStatusFor(argo, t.argoApp);
        return {
          service: entry.name,
          kind: entry.kind,
          repo: entry.repo,
          ecrRepo: entry.ecrRepo,
          target: "staging" as const,
          cluster: t.cluster,
          namespace: t.namespace,
          argoApp: t.argoApp,
          host: t.host,
          url: `https://${t.host}`,
          valuesFile: t.valuesFile,
          candidates: "error" in candidates ? [] : candidates,
          candidatesError: "error" in candidates ? candidates.error : undefined,
          current: "error" in state ? null : state.imageTag,
          bootstrapped: "error" in state ? false : state.present,
          stateError: "error" in state ? state.error : undefined,
          argo: { ...status, ...argoWord(status) },
        };
      }),
    );
    return {
      argo: { reachable: argo.reachable, reason: argo.reason },
      promotions: "error" in promotions ? [] : promotions,
      promotionsError: "error" in promotions ? promotions.error : undefined,
      services,
    };
  }),

  /** Gate 1: open the promotion PR. Operators only; fields = what the PR
   * will do, so the nonce is bound to (service, target, tag). */
  promoteRelease: operatorProcedure
    .input(z.object({ service: promotableSchema, target: targetSchema, imageTag: promotableTag, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { service, target, imageTag, confirm } = input;
      const t = releaseTarget(service, target);
      if (!t) throw new TRPCError({ code: "BAD_REQUEST", message: `${service} has no ${target} target` });
      const fields = { service, target, imageTag };
      const current = await readTargetState(namedEnvDeps(), service, target).catch(() => null);
      const summary = [
        `Promote ${service} to ${target}: ${t.service.ecrRepo}:${imageTag}${current?.imageTag ? ` (replacing ${current.imageTag})` : ""}`,
        `- open a PR on twizz-gitops bumping ${t.valuesFile} image.tag (branch promote/${service}/${target}/…)`,
        `- nothing deploys until that PR is merged (gate 2); then Argo app ${t.argoApp} on ${t.cluster} rolls it out to https://${t.host}`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("promote_release", fields, confirm, summary, () => thenRefreshLifecycle(() => promoteRelease(namedEnvDeps(), { service, target, imageTag, actor: ctx.login }))));
    }),

  /** Gate 2: merge the promotion PR. The PR is re-read on both calls; the
   * nonce binds (pr, service, target, tag) and the merge is pinned to the
   * head sha, so a PR changed underneath is refused, never merged blind. */
  mergePromotion: operatorProcedure
    .input(z.object({ prNumber: z.number().int().positive(), service: promotableSchema, target: targetSchema, imageTag: promotableTag, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { prNumber, service, target, imageTag, confirm } = input;
      const t = releaseTarget(service, target);
      if (!t) throw new TRPCError({ code: "BAD_REQUEST", message: `${service} has no ${target} target` });
      const deps = namedEnvDeps();
      const pr = await deps.promotions.getPr(prNumber);
      if (!pr) throw new TRPCError({ code: "NOT_FOUND", message: `twizz-gitops PR #${prNumber} does not exist` });
      const parsed = parsePromotionBranch(pr.branch);
      if (!parsed || parsed.service !== service || parsed.target !== target || parsed.tag !== imageTag) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `PR #${prNumber} (${pr.branch}) is not the promotion ${service} ${target} → ${imageTag}` });
      }
      const fields = { pr: String(prNumber), service, target, imageTag };
      const summary = [
        `Merge twizz-gitops PR #${prNumber} "${pr.title}" (head ${pr.headSha.slice(0, 7)}, by ${pr.author})`,
        `- squash-merge into main; refused by GitHub if the branch moves first`,
        `- Argo app ${t.argoApp} on ${t.cluster} then rolls ${service} to ${imageTag} at https://${t.host} (~3 min)`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("merge_promotion", fields, confirm, summary, () => thenRefreshLifecycle(() => mergePromotion(deps, { prNumber, service, target, imageTag, actor: ctx.login }))));
    }),

  // ── Capacity (docs/NEBULA.md §N5): operators, writable tiers only ──────
  // `production` is not even in the input enum (and policy's *prod* deny
  // would refuse it anyway): prod is a plan/export pane.

  /** Gate 1: open ONE gitops PR resizing a tier. A named preset is re-read
   * from gitops server-side; the nonce binds (tier, label, sizeHash). */
  applyCapacityPreset: operatorProcedure
    .input(z.object({ tier: z.enum(["preview", "staging"]), preset: z.string().max(24).optional(), custom: TierSize.optional(), confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { tier, confirm } = input;
      const { label, size } = await resolveSize(tier, input);
      const t = targetFor(tier);
      const violations = capViolations(t, size);
      if (violations.length) throw new TRPCError({ code: "BAD_REQUEST", message: `over the ${tier} caps:\n${violations.join("\n")}` });
      const sizeHash = hashSize(size);
      const fields = { tier, preset: label, sizeHash };
      const rows = Object.entries(size.services)
        .filter(([name]) => t.services.some((x) => x.name === name && x.valuesFile))
        .map(([name, s]) => `- ${name}: ${s.autoscaling?.enabled ? `HPA ${s.autoscaling.minReplicas}–${s.autoscaling.maxReplicas}` : `${s.replicas} replica(s)`}, ${s.requests.cpu}/${s.requests.memory} (limit ${s.limits.cpu}/${s.limits.memory})`);
      const summary = [
        `Apply capacity "${label}" to ${tier} (${t.cluster}) — sizes ${sizeHash.slice(0, 8)}`,
        ...rows,
        ...(size.nodes && t.nodes ? [`- nodes: NodePool ceiling ${size.nodes.maxCpu} vCPU/${size.nodes.maxMemoryGi}Gi, warm ${size.nodes.warmCpu} vCPU`] : []),
        `- opens ONE PR on twizz-gitops; nothing changes until it is merged (gate 2), then Argo CD syncs`,
        ...(size.atlas ? [`- the Atlas tier is NOT part of this PR (apply it separately)`] : []),
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(
        await gate("apply_capacity_preset", fields, confirm, summary, async () =>
          applyCapacity(namedEnvDeps(), { tier, label, size, actor: ctx.login, nodePoolUsedCpu: tier === "preview" ? await nodePoolUsedCpu() : undefined }),
        ),
      );
    }),

  /** Gate 2: merge a capacity PR, pinned to the head sha. */
  mergeCapacityPr: operatorProcedure
    .input(z.object({ prNumber: z.number().int().positive(), tier: z.enum(["preview", "staging"]), label: z.string().max(24), headSha: shaSchema, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { prNumber, tier, label, headSha, confirm } = input;
      const deps = namedEnvDeps();
      const pr = await deps.promotions.getPr(prNumber);
      if (!pr) throw new TRPCError({ code: "NOT_FOUND", message: `twizz-gitops PR #${prNumber} does not exist` });
      const parsed = parseCapacityBranch(pr.branch);
      if (!parsed || parsed.tier !== tier || parsed.label !== label) throw new TRPCError({ code: "BAD_REQUEST", message: `PR #${prNumber} (${pr.branch}) is not the capacity PR ${label} → ${tier}` });
      if (pr.headSha !== headSha) throw new TRPCError({ code: "CONFLICT", message: `PR #${prNumber} moved to ${pr.headSha.slice(0, 7)} — reload and review it again` });
      // the nonce binds the exact head the human saw; mergeCapacityPr re-checks it
      const fields = { pr: String(prNumber), tier, preset: label, headSha };
      const summary = [
        `Merge twizz-gitops PR #${prNumber} "${pr.title}" (head ${pr.headSha.slice(0, 7)}, by ${pr.author})`,
        `- refused if it touches files outside the ${tier} capacity set, or if main changed those files since it was opened`,
        `- squash-merge into main; refused by GitHub if the branch moves first`,
        `- Argo CD then resizes ${tier} (${targetFor(tier).cluster}) within ~3 min`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("merge_capacity_pr", fields, confirm, summary, () => mergeCapacityPr(deps, { prNumber, tier, label, headSha, actor: ctx.login })));
    }),

  /** Resize the NonProd Atlas cluster (the only Atlas cluster Nebula writes). */
  setAtlasTier: operatorProcedure
    .input(z.object({ tier: z.literal("preview"), size: AtlasSize, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { tier, size, confirm } = input;
      const t = targetFor(tier);
      const current = await readAtlas(t);
      const fields = { tier, instanceSize: size.instanceSize, autoScaling: size.autoScaling ? `${size.autoScaling.min}-${size.autoScaling.max}` : "off" };
      const summary = [
        `Resize Atlas cluster ${t.atlas.cluster}: ${current.size ? fmtAtlas(current.size) : "?"} → ${fmtAtlas(size)}`,
        `- Atlas rolls the change node by node (no downtime on a replica set; expect a few minutes of UPDATING)`,
        `- shared by every preview and named env on NonProd`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("set_atlas_tier", fields, confirm, summary, () => setAtlasTier({ atlas: atlasPort() }, { tier, size, actor: ctx.login })));
    }),

  /** Resize ONE prod Atlas cluster (§N5.3; platform-owner decision 2026-10-16).
   * Operators only. Both calls re-read the cluster and re-plan; the nonce binds
   * `from` (the tier the human reviewed) and setProdAtlasTier re-checks it. */
  setProdAtlasTier: operatorProcedure
    .input(z.object({ cluster: z.enum(PROD_ATLAS.clusters), size: AtlasSize, from: z.string().max(40), confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { cluster, size, from, confirm } = input;
      const port = prodAtlasPort();
      if (!port) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "prod Atlas key not configured" });
      // a refused PROD resize leaves an audit row too, not just the ones that pass the gate
      const refuse = async (code: "NOT_FOUND" | "CONFLICT" | "BAD_REQUEST", message: string) => {
        await auditDenial(ctx.prisma, ctx.login, "set_prod_atlas_tier", message, cluster);
        return new TRPCError({ code, message });
      };
      const before = await port.getTier(cluster);
      if (!before) throw await refuse("NOT_FOUND", `Atlas cluster ${cluster} not found`);
      if (fmtAtlas(before) !== from) throw await refuse("CONFLICT", `${cluster} is now ${fmtAtlas(before)} (you reviewed ${from}) — reload it`);
      const plan = planProdAtlas(cluster, before, size);
      if (plan.violations.length) throw await refuse("BAD_REQUEST", plan.violations.join("\n"));
      const fields = { tier: "production", cluster, instanceSize: size.instanceSize, autoScaling: size.autoScaling ? `${size.autoScaling.min}-${size.autoScaling.max}` : "off", from };
      const summary = [
        `Resize PRODUCTION Atlas cluster ${cluster}: ${plan.from} → ${plan.to}`,
        ...plan.changes.map((c) => `- ${c}`),
        `- ≈ $${plan.cost.before.toLocaleString("en-US")} → $${plan.cost.after.toLocaleString("en-US")} /month (list price)`,
        ...plan.warnings.map((w) => `! ${w}`),
        `- Atlas Admin API, applied now; refused if the cluster changes before you confirm`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("set_prod_atlas_tier", fields, confirm, summary, () => setProdAtlasTier({ atlas: port }, { cluster, size, from, actor: ctx.login })));
    }),

  /** Live capacity (§N5.2): resize workloads + node groups ON EKS-Moly-staging
   * (ns default/jobs) or EKS-Moly-Prod. Operators only. Both calls re-read the
   * cluster and re-plan; the nonce binds `planHash` (the ops + the live values
   * they came from), and applyLive re-checks it, so a cluster that moved after
   * review is refused, never resized blind. */
  applyLiveCapacity: operatorProcedure
    .input(z.object({ tier: z.enum(["staging", "production"]), preset: z.string().max(24).optional(), custom: TierSize.optional(), estimate: EstimateLiveInput.optional(), planHash: z.string().regex(/^[0-9a-f]{64}$/), confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { tier, planHash, confirm } = input;
      if ([input.preset, input.custom, input.estimate].filter((x) => x !== undefined).length !== 1) throw new TRPCError({ code: "BAD_REQUEST", message: "size by exactly one of: preset, custom, estimate" });
      // PRODUCTION from gitops files: pin main, PROVE each file owner-reviewed at that commit, and
      // size from exactly those bytes (Nebula-enforced; the repo can't). Fails closed, audited.
      let pinned: CapacitySources | undefined;
      let blobs: Record<string, string> = {};
      if (tier === "production" && !input.custom) {
        const files = ["capacity/presets.yaml", ...(input.estimate ? ["capacity/profiles.yaml"] : [])];
        try {
          const pin = await pinReviewedCapacity(files);
          pinned = capacitySourcesFrom(pin);
          blobs = Object.fromEntries(Object.entries(pin.files).map(([p, f]) => [p.replace("capacity/", "").replace(".yaml", "Blob"), f.blob]));
        } catch (e) {
          await auditDenial(ctx.prisma, ctx.login, "apply_live_capacity", String((e as Error).message), files.join(" "));
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: String((e as Error).message) });
        }
      }
      const { label, size } = await resolveSize(tier, input, pinned);
      if (!size.live) throw new TRPCError({ code: "BAD_REQUEST", message: `"${label}" has no live sizing for ${tier}` });
      const t = LIVE_TARGETS[tier];
      const [r, opts] = await Promise.all([readLive(tier), liveTemplateOpts(tier, input, pinned?.presets)]);
      if ("error" in r) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `${t.cluster} not readable: ${r.error}` });
      const plan = planLive(t, r.state, size.live, opts);
      if (plan.planHash !== planHash) throw new TRPCError({ code: "CONFLICT", message: `${t.cluster} changed since you reviewed the plan — reload it` });
      if (plan.violations.length) throw new TRPCError({ code: "BAD_REQUEST", message: plan.violations.join("\n") });
      if (!plan.ops.length) throw new TRPCError({ code: "BAD_REQUEST", message: `${t.cluster} already matches "${label}"` });
      // an estimate binds its inputs too: a different req/s is a different confirmation
      // …and the exact capacity files it was sized from: a change between review and confirm is refused
      const fields = { tier, preset: label, planHash, ...blobs, ...(input.estimate ? { estimateRps: String(input.estimate.rps), peakFactor: String(input.estimate.peakFactor), headroom: String(input.estimate.headroom) } : {}) };
      const summary = [
        `Resize ${t.cluster}${tier === "production" ? " (PRODUCTION)" : ""} to "${label}"${input.estimate ? ` (traffic estimate: ${input.estimate.rps} req/s × ${input.estimate.peakFactor} × ${input.estimate.headroom} headroom)` : ""} — ${plan.ops.length} change(s), in this order:`,
        ...plan.ops.map((o) => `- ${describeLiveOp(o)}`),
        ...plan.warnings.map((w) => `! ${w}`),
        `- applied live on the cluster (no PR); refused if anything moves before you confirm; stops at the first failure`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("apply_live_capacity", fields, confirm, summary, () => applyLive(liveClusterPort(t), t, size.live!, planHash, opts)));
    }),

  // ── Build-on-provision: any twizz-app repo/branch, self-service ───────

  createEnvFromRepo: loginProcedure
    .input(
      z.object({
        name: envName,
        repo: z.string().max(200).refine(isValidRepo, `repo must be ${ORG}/<name>`),
        /** The chosen branch (existing, or the one to create). */
        ref: branchSchema,
        /** Head of `ref` (or of `newBranch.from`) pinned when the human picked it. */
        sha: shaSchema,
        newBranch: z.object({ from: branchSchema }).optional(),
        /** The repo's default branch; used for prTarget "chosen+default". */
        defaultBranch: branchSchema.optional(),
        db: z.enum(["isolated", "clone", "none"]).default("none"),
        ttlHours: ttlSchema.default(TTL_HOURS.default),
        attach: attachSchema,
        /** twizz.yaml (+ optional Dockerfile) to commit; empty = the branch already has them. */
        files: z.array(z.object({ path: z.string().min(1).max(200).regex(/^[A-Za-z0-9_./-]+$/).refine((p) => !p.includes("..") && !p.startsWith("/"), "relative path"), content: z.string().max(FILE_CAP) })).max(2),
        /** The exact twizz.yaml text the env is created from (validated server-side). */
        twizzYaml: z.string().min(1).max(FILE_CAP),
        secretNames: z.array(envKey).max(50).default([]),
        /** Confirm call only. */
        secretValues: z.record(envKey, z.string().max(8000)).optional(),
        envOverrides: varsSchema.default({}),
        prTarget: z.enum(["chosen", "chosen+default"]).default("chosen"),
        confirm: confirmSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { name, repo, ref, sha, newBranch, defaultBranch, ttlHours, attach, files, twizzYaml, envOverrides, prTarget, confirm } = input;
      const bad = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });
      await refuseReservedName(ctx, "create_env_from_repo", name);

      // 1. the config is parsed from the exact bytes on BOTH calls; invalid → refused before the gate
      const parsed = parseTwizzYaml(twizzYaml);
      if (!parsed.ok) throw bad(`twizz.yaml: ${parsed.issues.slice(0, 5).join("; ")}`);
      const config = parsed.config;
      const svc = resolveService(repo);
      const secretNames = [...new Set([...config.secrets, ...input.secretNames])].sort();
      const configFile = files.find((f) => f.path === CONFIG_FILE);
      if (configFile && configFile.content !== twizzYaml) throw bad("files[twizz.yaml] must be the same bytes as twizzYaml");
      if (files.length > 0 && !configFile) throw bad("when files are committed, twizz.yaml must be one of them");
      const dockerfilePath = `${config.context === "." ? "" : config.context.replace(/\/$/, "") + "/"}${config.dockerfile}`;
      for (const f of files) if (f.path !== CONFIG_FILE && f.path !== dockerfilePath) throw bad(`unexpected file ${f.path}; only twizz.yaml and ${dockerfilePath} may be committed`);
      for (const [k, v] of Object.entries(envOverrides)) {
        if (SECRET_SHAPE_RE.test(v)) throw bad(`env override ${k} looks like a credential; declare it under secrets instead`);
        if (secretNames.includes(k)) throw bad(`${k} is both a secret name and an env override`);
      }
      if (newBranch && (ref === newBranch.from || ref === "main" || ref === "master")) throw bad("a new branch needs a new name (not main/master, not its base)");
      if (prTarget === "chosen+default" && !defaultBranch) throw bad("prTarget chosen+default needs defaultBranch");
      if (config.kind === "frontend" && !attach) throw bad("frontend envs must attach to a backend (a NAMED env or an API URL)");
      if (input.db === "clone" && !svc.legacyBoot) throw bad("db=clone is only available for moly-backend");
      const db = input.db === "none" && (config.needs.mongo || svc.legacyBoot) ? "isolated" : input.db;
      let attachTo: string | undefined;
      let attachUrl: string | undefined;
      if (attach && "env" in attach) {
        // attaching adds this preview's origin to the backend env's CORS list: a
        // change to THAT env, so it needs that env's owner or an operator (Codex review)
        await ownedEnv(ctx, "create_env_from_repo.attach", attach.env);
        attachTo = attach.env;
        attachUrl = `https://${envHost(attach.env)}`;
      } else if (attach) {
        const u = new URL(attach.url);
        if (u.protocol !== "https:" || !u.hostname.endsWith(".twizz.com") || (u.pathname !== "/" && u.pathname !== "") || u.search) throw bad("attach.url must be an https://<host>.twizz.com origin");
        attachUrl = `https://${u.host}`;
      }

      // 2. secret values: refused on the request call, required (names must match) on the confirm call
      if (!confirm && input.secretValues !== undefined) throw bad("do not send secret values on the request call; they are accepted only with the confirm nonce");
      let secretValues: Record<string, string> = {};
      if (confirm) {
        secretValues = input.secretValues ?? {};
        const given = Object.keys(secretValues).sort();
        if (given.join(" ") !== secretNames.join(" ")) throw bad(`secretValues keys must be exactly the declared secret names (${secretNames.join(", ") || "none"}); blank = set later`);
      }

      // 3. fields: everything that shapes the effect, secrets as NAMES, files/env as hashes
      const prBranch = `nebula/${name}`;
      const fields = {
        name,
        repo,
        ref,
        sha,
        newBranch: newBranch ? ref : "",
        newBranchFrom: newBranch?.from ?? "",
        kind: config.kind,
        service: svc.service,
        db,
        ttlHours: String(ttlHours),
        attach: attachTo ?? attachUrl ?? "",
        files: files.map((f) => f.path).sort().join(" "),
        filesHash: hashFiles(files),
        // the exact config bytes and the second PR target shape the effect too:
        // bind them, so nothing can change between review and confirm (Codex review)
        configHash: hashFiles([{ path: CONFIG_FILE, content: twizzYaml }]),
        defaultBranch: prTarget === "chosen+default" ? (defaultBranch ?? "") : "",
        secretNames: secretNames.join(" "),
        envHash: hashVars(envOverrides),
        prTarget: files.length ? prTarget : "none",
      };
      const url = `https://${envHost(name)}`;
      const lines = [
        `Create preview env '${name}' (${config.kind} ${svc.service}) from ${repo}@${ref}${newBranch ? ` (NEW branch off ${newBranch.from}@${sha.slice(0, 7)})` : `@${sha.slice(0, 7)}`} -> ${url}`,
        ...(newBranch ? [`- create branch ${ref} in ${repo} from ${newBranch.from}@${sha.slice(0, 7)}`] : []),
        ...(files.length
          ? [
              `- commit ${files.map((f) => f.path).join(" + ")} on ${prBranch} (off ${ref}) and open a PR -> ${ref}${prTarget === "chosen+default" && defaultBranch && defaultBranch !== ref ? ` and a second PR -> ${defaultBranch}` : ""}`,
              `- build from ${prBranch}'s head (the preview does not wait for the merge)`,
            ]
          : [`- no config PR: ${ref} already carries twizz.yaml + Dockerfile; build ${sha.slice(0, 7)} as is`]),
        `- write secret ${envSecretName(svc.service, name)} with ${secretNames.length} declared secret${secretNames.length === 1 ? "" : "s"}${secretNames.length ? ` (${secretNames.join(", ")})` : ""}${Object.keys(envOverrides).length ? ` + ${Object.keys(envOverrides).length} env override${Object.keys(envOverrides).length === 1 ? "" : "s"}` : ""} — values are never shown or logged`,
        `- commit named-envs/pending/${name}.yaml (build PENDING) + apps/${svc.service}/envs/${name}.yaml${attachTo ? ` + add ${url} to ${attachTo}'s CORS origins` : ""}`,
        `- dispatch nebula-build.yml in xenosnikos/First-IDP; the build-watcher promotes the env when the image lands (db=${db}, ttl=${ttlHours}h)`,
      ];
      const gate = gateFor(ctx.prisma, ctx.login);

      return shape(
        await gate("create_env_from_repo", fields, confirm, lines.join("\n"), () => thenRefreshLifecycle(async () => {
          const gh = octokit();
          const [owner, repoName] = repo.split("/");
          const headOf = async (branch: string) => (await gh.git.getRef({ owner, repo: repoName, ref: `heads/${branch}` })).data.object.sha;

          // the pinned sha must still be the head, otherwise the human reviewed a different tree
          const pinnedBranch = newBranch?.from ?? ref;
          const liveHead = await headOf(pinnedBranch);
          if (liveHead !== sha) throw new Error(`${pinnedBranch} moved since you pinned it (${sha.slice(0, 7)} -> ${liveHead.slice(0, 7)}); reload and review again`);
          let branchCreated = false;
          if (newBranch) {
            await createBranch(gh, { repo, from: newBranch.from, name: ref });
            branchCreated = true;
          }

          let source = { ref, sha };
          let pr: { number: number; url: string } | undefined;
          let prDefault: { number: number; url: string } | undefined;
          if (files.length > 0) {
            const title = `nebula: configure preview ${name} (${config.kind})`;
            const body = configPrBody({ env: name, url, repo, ref, files: files.map((f) => f.path), actor: ctx.login });
            const opened = await openConfigPr(gh, { repo, base: ref, branch: prBranch, files: Object.fromEntries(files.map((f) => [f.path, f.content])), title, body });
            pr = { number: opened.prNumber, url: opened.prUrl };
            source = { ref: prBranch, sha: opened.headSha };
            if (prTarget === "chosen+default" && defaultBranch && defaultBranch !== ref) {
              const { data } = await gh.pulls.create({ owner, repo: repoName, title, head: prBranch, base: defaultBranch, body });
              prDefault = { number: data.number, url: data.html_url };
            }
          }

          const envVars: Record<string, string> = { ...envOverrides };
          for (const [k, v] of Object.entries(secretValues)) if (v !== "") envVars[k] = v;
          // count-then-create under the named-env lock: a concurrent create cannot slip past the cap
          const created = await withNamedEnvLock(ctx.prisma, () =>
            createEnvFromRepo(namedEnvDeps(), {
              name,
              repo,
              ref: source.ref,
              sha: source.sha,
              kind: config.kind,
              db,
              ttlHours,
              config,
              envVars,
              attachTo,
              attachUrl,
              prNumber: pr?.number,
              prUrl: pr?.url,
              actor: ctx.login,
            }),
          );
          const unset = secretNames.filter((k) => !secretValues[k]);
          return { name, url, service: svc.service, kind: config.kind, expectedTag: created.expectedTag, secret: created.secret, displayTitle: created.displayTitle, source, pr, prDefault, branchCreated, unsetSecrets: unset };
        })),
      );
    }),

  // ── Lifecycle (docs/NEBULA.md §N9): PLO's bundle → preview → smoke → staging → sign-off ──
  // Operators only. Each procedure plans before the gate (fields + summary come
  // from what would really happen) and the action re-plans inside it, so every
  // precondition is enforced server-side at the moment of the write. Fields bind
  // the bundle key, the exact (repository, commit) set and the concrete effect
  // (env names, smoke targets, image tags, evidence). Nothing here takes a URL,
  // an env name or an image tag from the caller, and nothing merges a PR.

  /** Queue an on-demand `plan` or `cve` run for plo-dispatch (a database row;
   * the dashboard never writes to the cluster). Refused while one is in flight. */
  lifecycleRequestRun: operatorProcedure
    .input(z.object({ kind: z.enum(LIFECYCLE_RUN_KINDS), confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { kind, confirm } = input;
      // the queue only: requesting a run needs neither GitHub nor AWS
      const deps = { queue: lifecycleQueue(ctx.prisma) };
      const fields = { kind };
      await lifecyclePlan(ctx, "lifecycle_request_run", JSON.stringify(fields), () => planRequestRun(deps, { kind }));
      const summary = [
        `Request an on-demand ${kind === "plan" ? "plan run (every stage: what is outdated or end-of-life)" : "CVE scan (OSV, Node.js releases, CISA KEV, EPSS)"}`,
        `- queue one ${kind} request; the plo-dispatch CronJob claims it within ~5 minutes and publishes a new snapshot`,
        `- read-only: an in-cluster ${kind} run changes nothing on any cluster or repository`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("lifecycle_request_run", fields, confirm, summary, () => thenRefreshLifecycle(() => requestLifecycleRun(deps, { kind, actor: ctx.login }))));
    }),

  /** Create the bundle's preview: one named env per bundled registry service,
   * each through the existing createEnvFromRepo path, pinned to the bundle
   * head. All or nothing against the env cap; refused when a bundle branch
   * moved since the snapshot. The nonce binds the envs it would create. */
  lifecycleCreatePreview: operatorProcedure
    .input(z.object({ bundleKey: bundleKeySchema, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { bundleKey, confirm } = input;
      const deps = lifecycleDeps(ctx.prisma);
      const plan = await lifecyclePlan(ctx, "lifecycle_create_preview", JSON.stringify({ bundleKey }), () => planPreview(deps, { bundleKey }));
      const fields = { bundleKey, setHash: plan.setHash, envs: previewEnvsField(plan), ttlHours: String(LIFECYCLE_PREVIEW_TTL_HOURS) };
      const summary = [
        `Create the preview for bundle ${key12(bundleKey)}: ${plan.create.length} named env${plan.create.length === 1 ? "" : "s"} (${plan.cap.live} of ${plan.cap.max} in use now), ttl ${LIFECYCLE_PREVIEW_TTL_HOURS}h`,
        ...plan.create.map((c) => {
          const built = c.attachUrl ? `, built against ${c.attachUrl}` : "";
          const unset = c.secretNames.length ? `; ${c.secretNames.length} declared secret${c.secretNames.length === 1 ? "" : "s"} left unset (${c.secretNames.join(", ")})` : "";
          return `- ${c.envName} (${c.kind} ${c.service}) from ${c.repo}@${c.branch}@${c.sha.slice(0, 7)} -> ${c.url}${built}; db=${c.db}${unset}`;
        }),
        ...plan.existing.map((e) => `- ${e.envName} (${e.service}) already exists for this bundle: kept`),
        ...plan.skipped.map((s) => `- ${s.github}: skipped — ${s.reason}`),
        `- per env: write secret preview/<service>/<env>, commit named-envs/pending/<env>.yaml + values, dispatch nebula-build.yml; the build-watcher promotes it when the image lands`,
        `- all or nothing: if any env cannot be created, the ones this call made are torn down again`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("lifecycle_create_preview", fields, confirm, summary, () =>
          // the whole batch under the named-env lock: its all-or-nothing cap check cannot be raced by another create
          thenRefreshLifecycle(() => withNamedEnvLock(ctx.prisma, () => createLifecyclePreview(deps, { bundleKey, setHash: fields.setHash, envs: fields.envs, actor: ctx.login }))),
        ),
      );
    }),

  /** Queue a smoke run against the bundle's preview envs or, for `stg`, the
   * fixed staging hosts of the release-train services. The targets are built
   * server-side and bound by the nonce; the caller names only the scope. */
  lifecycleRequestSmoke: operatorProcedure
    .input(z.object({ scope: z.enum(LIFECYCLE_SMOKE_SCOPES), bundleKey: bundleKeySchema, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { scope, bundleKey, confirm } = input;
      const deps = lifecycleDeps(ctx.prisma);
      const plan = await lifecyclePlan(ctx, "lifecycle_request_smoke", JSON.stringify({ scope, bundleKey }), () => planSmoke(deps, { scope, bundleKey }));
      const fields = { scope, bundleKey, setHash: plan.setHash, targets: smokeTargetsField(plan.targets) };
      const summary = [
        `Run the ${scope === LIFECYCLE_STG ? "staging" : "preview"} smoke for bundle ${key12(bundleKey)}: ${plan.targets.length} target${plan.targets.length === 1 ? "" : "s"}`,
        ...plan.targets.map((t) => `- ${t.name} at ${t.baseUrl}`),
        `- queue one smoke request; plo-dispatch claims it within ~5 minutes and runs the HTTP checks configured for each service in the PLO inventory (GET only, no credentials, no redirects)`,
        `- a new run replaces the verdict of an earlier one for this bundle`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("lifecycle_request_smoke", fields, confirm, summary, () => thenRefreshLifecycle(() => requestLifecycleSmoke(deps, { scope, bundleKey, setHash: fields.setHash, targets: fields.targets, actor: ctx.login }))));
    }),

  /** Take the bundle to staging: open the release-train promotion PR(s) with
   * each preview env's built image, through promoteRelease. Refused unless the
   * latest preview smoke for exactly this bundle passed, covered every service
   * and is newer than the preview envs. Merging stays `mergePromotion`. */
  lifecycleDeployStg: operatorProcedure
    .input(z.object({ bundleKey: bundleKeySchema, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { bundleKey, confirm } = input;
      const deps = lifecycleDeps(ctx.prisma);
      const plan = await lifecyclePlan(ctx, "lifecycle_deploy_stg", JSON.stringify({ scope: LIFECYCLE_STG, bundleKey }), () => planDeployStg(deps, { bundleKey }));
      const fields = { scope: LIFECYCLE_STG, bundleKey, setHash: plan.setHash, promote: deployPromoteField(plan) };
      const summary = [
        `Deploy bundle ${key12(bundleKey)} to staging: open ${plan.promote.length} promotion PR${plan.promote.length === 1 ? "" : "s"} on twizz-gitops`,
        ...plan.promote.map((p) => `- ${p.service}: ${p.imageTag} (the image preview env ${p.envName} runs)${p.from ? `, replacing ${p.from}` : ""} -> ${p.valuesFile}, https://${p.host}`),
        ...plan.already.map((a) => `- ${a.service}: ${a.reason}`),
        ...plan.noRoute.map((n) => `- ${n.github}: ${LIFECYCLE_NO_STAGING_ROUTE}`),
        `- evidence: the preview smoke passed (${plan.smoke.checks} check${plan.smoke.checks === 1 ? "" : "s"}${plan.smoke.runId ? `, run ${plan.smoke.runId}` : ""})`,
        `- nothing deploys until each PR is merged on /releases (the existing merge gate); then Argo CD rolls it out`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("lifecycle_deploy_stg", fields, confirm, summary, () => thenRefreshLifecycle(() => deployLifecycleStg(deps, { bundleKey, setHash: fields.setHash, promote: fields.promote, actor: ctx.login }))));
    }),

  /** The human gate. Refused unless the latest staging smoke for exactly this
   * bundle passed on what staging runs now (or, when nothing bundled is on the
   * release train, the preview smoke). The sign-off is the AuditLog row the
   * gate writes; each bundled PR gets a comment. It merges NOTHING. */
  lifecycleSignoff: operatorProcedure
    .input(z.object({ bundleKey: bundleKeySchema, confirm: confirmSchema }))
    .mutation(async ({ ctx, input }) => {
      const { bundleKey, confirm } = input;
      const deps = lifecycleDeps(ctx.prisma);
      const plan = await lifecyclePlan(ctx, "lifecycle_signoff", JSON.stringify({ bundleKey }), () => planSignoff(deps, { bundleKey }));
      // the sign-off counts only under the field name `bundleKey` (lifecycle-model parseSignoffAudit)
      const fields = { bundleKey, setHash: plan.setHash, scope: plan.scope, evidenceHash: plan.evidenceHash, prs: String(plan.prs.length) };
      const ev = (label: string, e: typeof plan.evidence.preview) => (e ? [`- ${label} smoke: PASS, ${e.checks} check${e.checks === 1 ? "" : "s"}${e.runId ? `, run ${e.runId}` : ""}${e.finishedAt ? `, finished ${e.finishedAt}` : ""}`] : []);
      const summary = [
        `Sign off bundle ${key12(bundleKey)} as ${ctx.login}: ${plan.commits.length} repositor${plan.commits.length === 1 ? "y" : "ies"}, evidence = the ${plan.scope === LIFECYCLE_STG ? "staging" : "preview"} smoke`,
        ...plan.commits.map((c) => `- ${c.github}@${c.headSha.slice(0, 7)} (${c.branch})`),
        ...ev("preview", plan.evidence.preview),
        ...ev("staging", plan.evidence.stg),
        ...(plan.scope === LIFECYCLE_STG ? [] : [`- nothing in this bundle has a staging route in Nebula: the sign-off rests on the preview smoke`]),
        `- record the sign-off in the audit log and comment on ${plan.prs.length} pull request${plan.prs.length === 1 ? "" : "s"}${plan.prs.length ? `: ${plan.prs.map((p) => `${p.repo}#${p.number}`).join(", ")}` : ""}`,
        ...plan.skippedPrs.map((p) => `- no comment on ${p.repo}#${p.number}: ${p.reason}`),
        `- nothing is merged: merging each pull request stays a human action in GitHub`,
      ].join("\n");
      const gate = gateFor(ctx.prisma, ctx.login);
      return shape(await gate("lifecycle_signoff", fields, confirm, summary, () => thenRefreshLifecycle(() => signoffLifecycle(deps, { bundleKey, setHash: fields.setHash, scope: fields.scope, evidenceHash: fields.evidenceHash, actor: ctx.login }))));
    }),
});
