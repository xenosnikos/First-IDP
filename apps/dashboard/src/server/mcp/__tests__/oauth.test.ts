import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { authorizeProblem, CLIENT_ID, exchangeCode, issueCode, loopbackRedirectOk, mcpAuthMode, personForToken, pkceOk, sha256, TOKEN_PREFIX } from "../oauth";

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const verifier = "v".repeat(20) + "-abcDEF0123456789_~.xyzXYZ";
const challenge = b64url(createHash("sha256").update(verifier).digest());
const REDIRECT = "http://127.0.0.1:53123/callback";

// minimal in-memory stand-in for the Prisma calls oauth.ts makes
function fakeDb(users: Array<{ id: string; disabled?: boolean; googleEmail?: string; githubLogin?: string; scopes?: string[] }>) {
  const codes = new Map<string, any>();
  const tokens = new Map<string, any>();
  const u = (id: string) => users.find((x) => x.id === id);
  return {
    codes,
    tokens,
    oAuthCode: {
      deleteMany: async () => ({ count: 0 }),
      create: async ({ data }: any) => (codes.set(data.codeHash, { ...data, usedAt: null }), data),
      updateMany: async ({ where, data }: any) => {
        const c = codes.get(where.codeHash);
        if (!c || c.usedAt !== null || !(c.expiresAt > where.expiresAt.gt)) return { count: 0 };
        Object.assign(c, data);
        return { count: 1 };
      },
      findUnique: async ({ where }: any) => codes.get(where.codeHash) ?? null,
    },
    user: { findUnique: async ({ where }: any) => (u(where.id) ? { id: where.id, disabled: !!u(where.id)!.disabled } : null) },
    mcpToken: {
      create: async ({ data }: any) => (tokens.set(data.tokenHash, { id: data.tokenHash, ...data, revokedAt: null, lastUsedAt: null }), data),
      findUnique: async ({ where }: any) => {
        const t = tokens.get(where.tokenHash);
        if (!t) return null;
        const x = u(t.userId)!;
        return { ...t, user: { id: x.id, googleEmail: x.googleEmail ?? null, githubLogin: x.githubLogin ?? null, name: null, scopes: x.scopes ?? [], disabled: !!x.disabled } };
      },
      update: async () => ({}),
    },
  } as any;
}

describe("authorize parameters", () => {
  const ok = { responseType: "code", clientId: CLIENT_ID, redirectUri: REDIRECT, codeChallenge: challenge, codeChallengeMethod: "S256", state: "s1" };
  it("accepts the bridge's request", () => expect(authorizeProblem(ok)).toBeNull());
  it("refuses non-loopback or odd redirects", () => {
    for (const r of ["https://evil.example/callback", "http://127.0.0.1/callback", "http://127.0.0.1:1234/other", "http://user:pw@127.0.0.1:1234/callback", "http://10.0.0.1:1234/callback", "javascript:alert(1)"]) {
      expect(loopbackRedirectOk(r)).toBe(false);
    }
    expect(loopbackRedirectOk("http://localhost:4000/callback")).toBe(true);
  });
  it("requires PKCE S256, the known client and a state", () => {
    expect(authorizeProblem({ ...ok, codeChallengeMethod: "plain" })).toMatch(/PKCE/);
    expect(authorizeProblem({ ...ok, clientId: "other" })).toMatch(/client_id/);
    expect(authorizeProblem({ ...ok, state: null })).toMatch(/state/);
    expect(authorizeProblem({ ...ok, responseType: "token" })).toMatch(/response_type/);
  });
  it("PKCE verifies only the matching verifier", () => {
    expect(pkceOk(verifier, challenge)).toBe(true);
    expect(pkceOk(verifier + "x", challenge)).toBe(false);
    expect(pkceOk("short", challenge)).toBe(false);
  });
});

describe("code → token → person", () => {
  const ex = (db: any, code: string, over: Record<string, unknown> = {}) =>
    exchangeCode(db, { grantType: "authorization_code", code, codeVerifier: verifier, clientId: CLIENT_ID, redirectUri: REDIRECT, ...over } as any);

  it("issues a token once, stores only hashes, and resolves the person", async () => {
    const db = fakeDb([{ id: "u1", googleEmail: "igor@twizz.com", githubLogin: "igormoly", scopes: ["admin"] }]);
    const code = await issueCode(db, "u1", { redirectUri: REDIRECT, codeChallenge: challenge });
    expect([...db.codes.keys()]).toEqual([sha256(code)]);
    const r = await ex(db, code);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.token.startsWith(TOKEN_PREFIX)).toBe(true);
    expect([...db.tokens.keys()]).toEqual([sha256(r.token)]);
    const p = await personForToken(db, r.token);
    expect(p).toMatchObject({ ok: true, person: { userId: "u1", googleEmail: "igor@twizz.com", githubLogin: "igormoly" } });
    // second use of the same code fails
    expect((await ex(db, code)).ok).toBe(false);
  });
  it("refuses a wrong verifier, another redirect_uri, another client, an expired code", async () => {
    const db = fakeDb([{ id: "u1" }]);
    expect((await ex(db, await issueCode(db, "u1", { redirectUri: REDIRECT, codeChallenge: challenge }), { codeVerifier: verifier + "x" })).ok).toBe(false);
    expect((await ex(db, await issueCode(db, "u1", { redirectUri: REDIRECT, codeChallenge: challenge }), { redirectUri: "http://127.0.0.1:9/callback" })).ok).toBe(false);
    expect((await ex(db, await issueCode(db, "u1", { redirectUri: REDIRECT, codeChallenge: challenge }), { clientId: "x" })).ok).toBe(false);
    const old = await issueCode(db, "u1", { redirectUri: REDIRECT, codeChallenge: challenge }, Date.now() - 10 * 60_000);
    expect((await ex(db, old)).ok).toBe(false);
  });
  it("treats 127.0.0.1 and localhost as the same loopback redirect (Next.js rewrites one to the other)", async () => {
    const db = fakeDb([{ id: "u1" }]);
    const code = await issueCode(db, "u1", { redirectUri: "http://localhost:53123/callback", codeChallenge: challenge });
    expect((await ex(db, code, { redirectUri: "http://127.0.0.1:53123/callback" })).ok).toBe(true);
    const code2 = await issueCode(db, "u1", { redirectUri: "http://localhost:53123/callback", codeChallenge: challenge });
    expect((await ex(db, code2, { redirectUri: "http://127.0.0.1:53124/callback" })).ok).toBe(false);
  });
  it("refuses a disabled person at exchange and on every later call", async () => {
    const users = [{ id: "u1", disabled: false }];
    const db = fakeDb(users);
    const r = await ex(db, await issueCode(db, "u1", { redirectUri: REDIRECT, codeChallenge: challenge }));
    expect(r.ok).toBe(true);
    users[0].disabled = true;
    expect((await personForToken(db, (r as any).token)).ok).toBe(false);
    expect((await ex(db, await issueCode(db, "u1", { redirectUri: REDIRECT, codeChallenge: challenge }))).ok).toBe(false);
  });
  it("refuses unknown, expired and revoked tokens", async () => {
    const db = fakeDb([{ id: "u1" }]);
    expect((await personForToken(db, TOKEN_PREFIX + "nope")).ok).toBe(false);
    expect((await personForToken(db, "ghp_notours")).ok).toBe(false);
    const r = (await ex(db, await issueCode(db, "u1", { redirectUri: REDIRECT, codeChallenge: challenge }))) as any;
    db.tokens.get(sha256(r.token)).expiresAt = new Date(Date.now() - 1);
    expect((await personForToken(db, r.token)).ok).toBe(false);
    const r2 = (await ex(db, await issueCode(db, "u1", { redirectUri: REDIRECT, codeChallenge: challenge }))) as any;
    db.tokens.get(sha256(r2.token)).revokedAt = new Date();
    expect((await personForToken(db, r2.token)).ok).toBe(false);
  });
  it("auth mode defaults to both", () => {
    expect(mcpAuthMode(undefined)).toBe("both");
    expect(mcpAuthMode("oauth")).toBe("oauth");
    expect(mcpAuthMode("legacy")).toBe("legacy");
    expect(mcpAuthMode("x")).toBe("both");
  });
});
