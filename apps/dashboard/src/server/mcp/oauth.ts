// Nebula MCP sign-in for the local bridge (docs/NEBULA-SSO-PLAN.md §2 and §6, Phase 2).
// Authorization code + PKCE (S256), one public client (`nebula-local`), loopback redirect
// only. The browser part (/api/oauth/authorize) runs behind the normal Google SSO gate and
// Nebula's own Google sign-in; the bridge swaps the code at /api/oauth/token for an opaque
// 12 h token. Only SHA-256 hashes of codes and tokens are stored. Pure helpers are exported
// for tests; the Prisma parts take the client as an argument.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@twizz-idp/db";

export const CLIENT_ID = "nebula-local";
export const TOKEN_PREFIX = "nbl_";
export const CODE_TTL_MS = 2 * 60_000;
export const TOKEN_TTL_MS = 12 * 60 * 60_000;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function newSecret(prefix = ""): string {
  return prefix + b64url(randomBytes(32));
}

/** Only `http://127.0.0.1:<port>/callback` or `http://localhost:<port>/callback`. */
export function loopbackRedirectOk(raw: string | null | undefined): boolean {
  if (!raw) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost") && !!u.port && u.pathname === "/callback" && !u.username && !u.password && !u.hash;
}

/** The loopback redirect in one spelling: Next.js rewrites `127.0.0.1` to `localhost` anywhere in
 *  a request URL (query included), so the same bridge address can arrive both ways. */
export function canonicalRedirect(raw: string): string {
  const u = new URL(raw);
  if (u.hostname === "127.0.0.1") u.hostname = "localhost";
  return u.toString();
}

/** PKCE S256: BASE64URL(SHA256(verifier)) == challenge; verifier 43–128 chars per RFC 7636. */
export function pkceOk(verifier: string | null | undefined, challenge: string): boolean {
  if (!verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const got = Buffer.from(b64url(createHash("sha256").update(verifier).digest()));
  const want = Buffer.from(challenge);
  return got.length === want.length && timingSafeEqual(got, want);
}

export type AuthorizeParams = { responseType: string | null; clientId: string | null; redirectUri: string | null; codeChallenge: string | null; codeChallengeMethod: string | null; state: string | null };

/** The reason an /authorize request is refused, or null. */
export function authorizeProblem(p: AuthorizeParams): string | null {
  if (p.responseType !== "code") return "response_type must be code";
  if (p.clientId !== CLIENT_ID) return "unknown client_id";
  if (!loopbackRedirectOk(p.redirectUri)) return "redirect_uri must be http://127.0.0.1:<port>/callback";
  if (p.codeChallengeMethod !== "S256" || !p.codeChallenge || !/^[A-Za-z0-9_-]{43}$/.test(p.codeChallenge)) return "PKCE S256 code_challenge required";
  if (!p.state || p.state.length > 200) return "state required";
  return null;
}

export async function issueCode(prisma: PrismaClient, userId: string, p: { redirectUri: string; codeChallenge: string }, now = Date.now()): Promise<string> {
  const code = newSecret();
  await prisma.oAuthCode.deleteMany({ where: { expiresAt: { lt: new Date(now) } } }).catch(() => {});
  await prisma.oAuthCode.create({ data: { codeHash: sha256(code), userId, clientId: CLIENT_ID, redirectUri: canonicalRedirect(p.redirectUri), codeChallenge: p.codeChallenge, expiresAt: new Date(now + CODE_TTL_MS) } });
  return code;
}

export type TokenResult = { ok: true; token: string; expiresIn: number; userId: string } | { ok: false; status: 400 | 401; error: string; description: string };

/** Code → token. Single use (marked atomically), PKCE, same client and redirect_uri, person enabled. */
export async function exchangeCode(prisma: PrismaClient, p: { grantType: string | null; code: string | null; codeVerifier: string | null; clientId: string | null; redirectUri: string | null }, now = Date.now()): Promise<TokenResult> {
  const bad = (description: string, error = "invalid_grant"): TokenResult => ({ ok: false, status: 400, error, description });
  if (p.grantType !== "authorization_code") return bad("grant_type must be authorization_code", "unsupported_grant_type");
  if (p.clientId !== CLIENT_ID) return { ok: false, status: 401, error: "invalid_client", description: "unknown client_id" };
  if (!p.code || !p.redirectUri) return bad("code and redirect_uri required", "invalid_request");
  const hash = sha256(p.code);
  // single use: only the first exchange flips usedAt
  const claimed = await prisma.oAuthCode.updateMany({ where: { codeHash: hash, usedAt: null, expiresAt: { gt: new Date(now) } }, data: { usedAt: new Date(now) } });
  if (claimed.count !== 1) return bad("code unknown, expired or already used");
  const row = await prisma.oAuthCode.findUnique({ where: { codeHash: hash } });
  if (!loopbackRedirectOk(p.redirectUri)) return bad("redirect_uri must be a loopback callback", "invalid_request");
  if (!row || row.clientId !== p.clientId || canonicalRedirect(row.redirectUri) !== canonicalRedirect(p.redirectUri)) return bad("code was issued for another client or redirect_uri");
  if (!pkceOk(p.codeVerifier, row.codeChallenge)) return bad("PKCE verification failed");
  const user = await prisma.user.findUnique({ where: { id: row.userId }, select: { id: true, disabled: true } });
  if (!user || user.disabled) return bad("person is disabled or gone");
  const token = newSecret(TOKEN_PREFIX);
  await prisma.mcpToken.create({ data: { tokenHash: sha256(token), userId: user.id, clientId: CLIENT_ID, expiresAt: new Date(now + TOKEN_TTL_MS) } });
  return { ok: true, token, expiresIn: Math.floor(TOKEN_TTL_MS / 1000), userId: user.id };
}

export type TokenPerson = { userId: string; googleEmail: string | null; githubLogin: string | null; name: string | null; scopes: string[]; expiresAt: Date };

/** A bearer token → its person, or the reason it is refused. Disabled people and revoked or
 *  expired tokens are refused; lastUsedAt is updated at most once a minute. */
export async function personForToken(prisma: PrismaClient, token: string, now = Date.now()): Promise<{ ok: true; person: TokenPerson } | { ok: false; reason: string }> {
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return { ok: false, reason: "not a Nebula token" };
  const row = await prisma.mcpToken.findUnique({ where: { tokenHash: sha256(token) }, include: { user: { select: { id: true, googleEmail: true, githubLogin: true, name: true, scopes: true, disabled: true } } } });
  if (!row) return { ok: false, reason: "unknown token: sign in again" };
  if (row.revokedAt) return { ok: false, reason: "token revoked: sign in again" };
  if (row.expiresAt.getTime() <= now) return { ok: false, reason: "token expired: sign in again" };
  if (row.user.disabled) return { ok: false, reason: "person is disabled" };
  if (!row.lastUsedAt || now - row.lastUsedAt.getTime() > 60_000) {
    await prisma.mcpToken.update({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } }).catch(() => {});
  }
  const u = row.user;
  return { ok: true, person: { userId: u.id, googleEmail: u.googleEmail, githubLogin: u.githubLogin, name: u.name, scopes: u.scopes, expiresAt: row.expiresAt } };
}

/** `NEBULA_MCP_AUTH`: `both` (default during the switch), `oauth` (tokens only) or `legacy` (three proofs only). */
export function mcpAuthMode(raw: string | undefined = process.env.NEBULA_MCP_AUTH): "both" | "oauth" | "legacy" {
  const v = raw?.trim().toLowerCase();
  return v === "oauth" || v === "legacy" ? v : "both";
}
