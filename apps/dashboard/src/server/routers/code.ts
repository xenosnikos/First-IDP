// Code read access for diagnosis (owner's request, 2026-12-04): read the code that is actually
// running next to its logs. Scope `code:read` (lib/access/scopes.ts). twizz-app repos only
// (orgRepo), read with the person's GitHub grant when the session has one, else Nebula's platform
// token (bridge sessions): people need no GitHub access of their own. Secret-shaped paths are
// refused even if committed by mistake; every read is audited by the MCP layer (mcp.tool.*).
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { ECRClient, DescribeImagesCommand } from "@aws-sdk/client-ecr";
import { CodeBuildClient, BatchGetBuildsCommand } from "@aws-sdk/client-codebuild";
import { router, protectedProcedure } from "../trpc";
import { githubFor, orgRepo } from "./project";

const REGION = process.env.AWS_REGION || "eu-west-1";

/** Paths never served, whatever the repo holds (keys, env files, credentials). */
const SECRET_PATH_RE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|jks|keystore|kdbx)|id_(rsa|ed25519|ecdsa)(\.pub)?|\.npmrc|\.pypirc|\.netrc|credentials(\.json)?|.*secrets?\.(json|ya?ml|env|txt)|.*\.tfstate(\.backup)?)$/i;
export function secretPath(path: string): boolean {
  return SECRET_PATH_RE.test(path.trim());
}

const pathSchema = z
  .string()
  .max(400)
  .regex(/^(?!\/)(?!.*\.\.)[A-Za-z0-9._\-/@+ ]*$/, "a repo-relative path");
const refSchema = z.string().min(1).max(120).regex(/^[A-Za-z0-9._\-/]+$/, "a branch, tag or commit");

export const MAX_LINES = 400;

/** Lines `from`..`to` (1-based, inclusive) with numbers, at most MAX_LINES. */
export function sliceLines(text: string, from = 1, to?: number): { text: string; from: number; to: number; total: number } {
  const lines = text.split("\n");
  const total = lines.length;
  const start = Math.min(Math.max(from, 1), total);
  const end = Math.min(to ?? start + MAX_LINES - 1, start + MAX_LINES - 1, total);
  const width = String(end).length;
  return { text: lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(width)}  ${l}`).join("\n"), from: start, to: end, total };
}

/** Services whose deployed commit Nebula can trace: ECR repo + tag per tier → CodeBuild build. */
export const DEPLOYED_SERVICES = {
  "moly-backend": { repo: "Moly-backend", ecr: "molybackend", codebuild: "Moly-backend", tags: { production: "prod", staging: "latest" } },
} as const;
export type DeployedService = keyof typeof DEPLOYED_SERVICES;

export const codeRouter = router({
  tree: protectedProcedure.input(z.object({ repo: z.string().max(140), ref: refSchema, path: pathSchema.optional() })).query(async ({ ctx, input }) => {
    const { owner, repo, slug } = orgRepo(input.repo);
    const prefix = (input.path ?? "").replace(/\/+$/, "");
    const { entries, truncated } = await githubFor(ctx)((gh) => gh.listTree(owner, repo, input.ref, { maxEntries: 5000 }));
    const inDir = entries.filter((e) => !secretPath(e.path) && (!prefix || e.path === prefix || e.path.startsWith(`${prefix}/`)));
    return { repo: slug, ref: input.ref, path: prefix || "/", entries: inDir.slice(0, 500), truncated: truncated || inDir.length > 500 };
  }),

  read: protectedProcedure
    .input(z.object({ repo: z.string().max(140), ref: refSchema, path: pathSchema.min(1), fromLine: z.number().int().min(1).optional(), toLine: z.number().int().min(1).optional() }))
    .query(async ({ ctx, input }) => {
      const { owner, repo, slug } = orgRepo(input.repo);
      if (secretPath(input.path)) throw new TRPCError({ code: "FORBIDDEN", message: `DENIED: ${input.path} looks like a secret or credentials file; Nebula never serves those` });
      const content = await githubFor(ctx)((gh) => gh.getFileContent(owner, repo, input.path, input.ref));
      if (content === null) throw new TRPCError({ code: "NOT_FOUND", message: `${input.path} not found at ${input.ref} (or not a text file under 256 KB)` });
      return { repo: slug, ref: input.ref, path: input.path, ...sliceLines(content, input.fromLine, input.toLine) };
    }),

  search: protectedProcedure.input(z.object({ repo: z.string().max(140), query: z.string().min(2).max(200), limit: z.number().int().min(1).max(50).optional() })).query(async ({ ctx, input }) => {
    const { owner, repo, slug } = orgRepo(input.repo);
    const hits = await githubFor(ctx)((gh) => gh.searchCode(owner, repo, input.query, input.limit ?? 20));
    return { repo: slug, note: "GitHub searches the default branch only; read the deployed commit with code_read", hits: hits.filter((h) => !secretPath(h.path)) };
  }),

  /** The commit running in a tier: the image's build-<id> tag → its CodeBuild build → resolved commit. */
  deployedCommit: protectedProcedure.input(z.object({ service: z.enum(Object.keys(DEPLOYED_SERVICES) as [DeployedService, ...DeployedService[]]), tier: z.enum(["production", "staging"]) })).query(async ({ input }) => {
    const svc = DEPLOYED_SERVICES[input.service];
    const tag = svc.tags[input.tier];
    const ecr = new ECRClient({ region: REGION });
    const img = (await ecr.send(new DescribeImagesCommand({ repositoryName: svc.ecr, imageIds: [{ imageTag: tag }] }))).imageDetails?.[0];
    if (!img) throw new TRPCError({ code: "NOT_FOUND", message: `no ${svc.ecr}:${tag} image` });
    const buildTag = img.imageTags?.find((t) => t.startsWith("build-"));
    const base = { service: input.service, tier: input.tier, repo: `twizz-app/${svc.repo}`, image: `${svc.ecr}:${tag}`, digest: img.imageDigest, pushedAt: img.imagePushedAt?.toISOString() ?? null };
    if (!buildTag) return { ...base, commit: null, note: "the image carries no build-<id> tag, so its commit cannot be traced" };
    const cb = new CodeBuildClient({ region: REGION });
    const build = (await cb.send(new BatchGetBuildsCommand({ ids: [`${svc.codebuild}:${buildTag.slice("build-".length)}`] }))).builds?.[0];
    return { ...base, build: buildTag, commit: build?.resolvedSourceVersion ?? null, branch: build?.sourceVersion ?? null, builtAt: build?.endTime?.toISOString() ?? null };
  }),
});
