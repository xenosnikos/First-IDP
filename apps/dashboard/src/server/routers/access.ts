// People and scopes (docs/NEBULA-SSO-PLAN.md §3, ADR-004). Every procedure here needs the
// `admin` scope (PROCEDURE_SCOPES; decided by scopes even while NEBULA_SCOPES=log). Grant
// rules are lib/access/scopes.ts checkGrant: never your own row, only scopes you hold, and
// production scopes not through this router until Phase 3's second-admin approval.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, protectedProcedure } from "../trpc";
import { checkGrant, parseScopes, SCOPES } from "@/lib/access/scopes";
import { _resetAccessCache } from "../access";

const email = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .refine((e) => e.endsWith(`@${(process.env.NEBULA_GOOGLE_DOMAIN || "twizz.com").toLowerCase()}`), "a twizz.com Google account");
const login = z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{0,38})$/, "a GitHub login");

const actorOf = (ctx: { person?: { id: string; scopes: string[]; googleEmail: string | null } | null; session: unknown }) => {
  const p = ctx.person;
  if (!p) throw new TRPCError({ code: "FORBIDDEN", message: "no Nebula person for this sign-in" });
  return { id: p.id, scopes: p.scopes as string[], name: p.googleEmail ?? (ctx.session as { login?: string }).login ?? p.id };
};

export const accessRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    const people = await ctx.prisma.user.findMany({
      orderBy: [{ disabled: "asc" }, { googleEmail: "asc" }],
      select: { id: true, googleEmail: true, githubLogin: true, name: true, scopes: true, disabled: true, lastLoginAt: true },
    });
    return { scopes: SCOPES, people: people.map((p) => ({ ...p, scopes: parseScopes(p.scopes) })) };
  }),

  /** Add a person (no scopes) or link a GitHub login to an existing one. */
  upsertPerson: protectedProcedure.input(z.object({ googleEmail: email, githubLogin: login.optional() })).mutation(async ({ ctx, input }) => {
    const actor = actorOf(ctx);
    const existing = await ctx.prisma.user.findUnique({ where: { googleEmail: input.googleEmail } });
    if (existing && existing.id === actor.id) throw new TRPCError({ code: "FORBIDDEN", message: "nobody may change their own row" });
    const row = existing
      ? await ctx.prisma.user.update({ where: { id: existing.id }, data: input.githubLogin ? { githubLogin: input.githubLogin } : {} })
      : await ctx.prisma.user.create({ data: { googleEmail: input.googleEmail, githubLogin: input.githubLogin ?? null, scopes: [] } });
    await ctx.prisma.auditLog.create({ data: { userId: actor.id, actor: actor.name, action: "access.upsert_person", resource: input.googleEmail, allowed: true, detail: { githubLogin: input.githubLogin ?? null, created: !existing } } });
    _resetAccessCache();
    return { id: row.id };
  }),

  setScopes: protectedProcedure.input(z.object({ id: z.string().min(1), scopes: z.array(z.enum(SCOPES)).max(SCOPES.length) })).mutation(async ({ ctx, input }) => {
    const actor = actorOf(ctx);
    const target = await ctx.prisma.user.findUnique({ where: { id: input.id } });
    if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "no such person" });
    const next = parseScopes(input.scopes);
    const check = checkGrant(actor, { id: target.id, scopes: parseScopes(target.scopes) }, next);
    await ctx.prisma.auditLog.create({ data: { userId: actor.id, actor: actor.name, action: "access.set_scopes", resource: target.googleEmail ?? target.githubLogin ?? target.id, allowed: check.ok, detail: { from: parseScopes(target.scopes), to: next, reason: check.ok ? undefined : check.reason } } });
    if (!check.ok) throw new TRPCError({ code: "FORBIDDEN", message: `DENIED: ${check.reason}` });
    await ctx.prisma.user.update({ where: { id: target.id }, data: { scopes: next } });
    _resetAccessCache();
    return { scopes: next };
  }),

  setDisabled: protectedProcedure.input(z.object({ id: z.string().min(1), disabled: z.boolean() })).mutation(async ({ ctx, input }) => {
    const actor = actorOf(ctx);
    if (actor.id === input.id) throw new TRPCError({ code: "FORBIDDEN", message: "nobody may disable or enable themselves" });
    const target = await ctx.prisma.user.findUnique({ where: { id: input.id } });
    if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "no such person" });
    await ctx.prisma.user.update({ where: { id: target.id }, data: { disabled: input.disabled } });
    await ctx.prisma.auditLog.create({ data: { userId: actor.id, actor: actor.name, action: input.disabled ? "access.disable" : "access.enable", resource: target.googleEmail ?? target.githubLogin ?? target.id, allowed: true } });
    _resetAccessCache();
    return { disabled: input.disabled };
  }),
});
