import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { type Context } from "./context";
import { requiredScopes, scopeMode, type Scope } from "@/lib/access/scopes";
import { isOperator } from "@/lib/nebula/operators";
import { decide, personFor, type AccessDecision, type Person } from "./access";

const t = initTRPC.context<Context>().create({
  transformer: superjson,
});

export const router = t.router;
export const publicProcedure = t.procedure;

/** What the pre-scope checks decided for this procedure (used while NEBULA_SCOPES=log):
 *  reads and own-env writes = any signed-in person; operator writes = NEBULA_OPERATORS.
 *  People management has no legacy equivalent: it is always decided by scopes. */
function legacyAllowed(need: readonly Scope[], login: string | undefined): boolean {
  if (need.some((s) => s === "env:any" || s.startsWith("capacity:"))) return isOperator(login);
  return true;
}

// One audit row per (person, path, reason) per 10 min, so log mode does not flood AuditLog.
const recent = new Map<string, number>();
function shouldAudit(key: string, now = Date.now()): boolean {
  const at = recent.get(key);
  if (at && now - at < 10 * 60_000) return false;
  if (recent.size > 2000) recent.clear();
  recent.set(key, now);
  return true;
}

/** Signed in, enabled, and holding the scopes PROCEDURE_SCOPES lists for this path
 *  (docs/NEBULA-SSO-PLAN.md §3: the one enforcement point for UI and MCP callers). */
export const protectedProcedure = t.procedure.use(async ({ ctx, next, path, getRawInput }) => {
  if (!ctx.session?.user) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
  const login = (ctx.session as { login?: string }).login;
  const mode = scopeMode();
  const person: Person | null = await personFor(ctx.prisma, ctx.session).catch(() => null);
  const need = requiredScopes(path, await getRawInput().catch(() => undefined));

  let decision: AccessDecision;
  if (need === null) {
    decision = { allowed: mode !== "enforce", mode, reason: `no scope declared for ${path}` };
  } else if (need.includes("admin") || need.includes("code:read") || need.includes("metrics:read")) {
    // new capabilities with no legacy equivalent: scopes decide even in log mode
    decision = decide(person, need, false, "enforce");
  } else {
    decision = decide(person, need, legacyAllowed(need, login), mode);
  }

  if (decision.reason && shouldAudit(`${person?.id ?? login}|${path}|${decision.reason}`)) {
    // never let the audit write fail the request (a DB hiccup, or a test double without it)
    await Promise.resolve()
      .then(() => ctx.prisma.auditLog.create({ data: { userId: person?.id, actor: login ?? person?.googleEmail ?? "unknown", action: "scope.check", resource: path, allowed: decision.allowed, detail: { mode, need: need ?? null, reason: decision.reason } } }))
      .catch(() => {});
  }
  if (!decision.allowed) {
    throw new TRPCError({ code: "FORBIDDEN", message: `DENIED: ${decision.reason ?? "not allowed"}` });
  }
  return next({ ctx: { ...ctx, session: ctx.session, person } });
});
