// Who is calling, and may they? (docs/NEBULA-SSO-PLAN.md §2–3). The person is always read
// from the User row, never from cookie claims, so disabling someone or changing their scopes
// takes effect within CACHE_MS. Used by the tRPC middleware (server/trpc.ts), the non-tRPC
// routes (/api/observer, /api/configurator) and the pages' read-only/operator badge.
import type { PrismaClient } from "@twizz-idp/db";
import { isOperator } from "@/lib/nebula/operators";
import { hasAll, parseScopes, scopeMode, type Scope, type ScopeMode } from "@/lib/access/scopes";

export type Person = { id: string; googleEmail: string | null; githubLogin: string | null; scopes: Scope[]; disabled: boolean };

const CACHE_MS = 30_000;
const cache = new Map<string, { at: number; person: Person | null }>();

export function _resetAccessCache() {
  cache.clear();
}

type SessionLike = { user?: unknown; uid?: string; login?: string } | null | undefined;

/** The session's person: by the User id put in the token at sign-in, else (sessions issued
 *  before Phase 1) by GitHub login. null when there is no row. */
export async function personFor(prisma: PrismaClient, session: SessionLike, now = Date.now()): Promise<Person | null> {
  const s = session as { uid?: string; login?: string } | null | undefined;
  const key = s?.uid ? `id:${s.uid}` : s?.login ? `login:${s.login.toLowerCase()}` : null;
  if (!key) return null;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.person;
  const row = await prisma.user.findUnique({
    where: s?.uid ? { id: s.uid } : { githubLogin: s!.login!.toLowerCase() },
    select: { id: true, googleEmail: true, githubLogin: true, scopes: true, disabled: true },
  });
  const person = row ? { ...row, scopes: parseScopes(row.scopes) } : null;
  if (cache.size > 500) cache.clear();
  cache.set(key, { at: now, person });
  return person;
}

export type AccessDecision = { allowed: boolean; mode: ScopeMode; reason?: string };

/** The scoped decision for `need`, combined with the legacy decision per NEBULA_SCOPES:
 *  - disabled person: denied in both modes;
 *  - enforce: the person's scopes decide (no row = denied);
 *  - log: the legacy decision stands; a disagreement is returned in `reason` for the audit. */
export function decide(person: Person | null, need: readonly Scope[], legacyAllowed: boolean, mode: ScopeMode = scopeMode()): AccessDecision {
  if (person?.disabled) return { allowed: false, mode, reason: "person is disabled" };
  const scoped = !!person && hasAll(person.scopes, need);
  if (mode === "enforce") return scoped ? { allowed: true, mode } : { allowed: false, mode, reason: person ? `missing scope: ${need.filter((s) => !person.scopes.includes(s)).join(", ")}` : "no Nebula person for this sign-in" };
  if (scoped === legacyAllowed) return { allowed: legacyAllowed, mode };
  return { allowed: legacyAllowed, mode, reason: scoped ? "scopes would allow; legacy denies" : person ? `scopes would deny (missing ${need.filter((s) => !person.scopes.includes(s)).join(", ")})` : "scopes would deny (no Nebula person)" };
}

/** For routes outside tRPC (/api/observer, /api/configurator): the same decision the tRPC
 *  middleware makes, legacy = allowed (both were open to every signed-in person). */
export async function routeAccess(prisma: PrismaClient, session: SessionLike, need: readonly Scope[]): Promise<AccessDecision> {
  const person = await personFor(prisma, session).catch(() => null);
  return decide(person, need, true);
}

/** Operator rights (today's NEBULA_OPERATORS): `env:any` once scopes are enforced. */
export async function operatorFor(prisma: PrismaClient, session: SessionLike): Promise<boolean> {
  const login = (session as { login?: string } | null | undefined)?.login;
  const person = await personFor(prisma, session).catch(() => null);
  return decide(person, ["env:any"], isOperator(login)).allowed;
}
