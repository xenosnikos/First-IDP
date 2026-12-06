import NextAuth from "next-auth";
import { prisma } from "@twizz-idp/db";
import { authConfig } from "./auth.config";
import { needsRefresh, refreshGithubToken, type GithubTokenState } from "./github-token";

import { isAllowedGithubUser } from "./github-access";
import { googleIdentityOk } from "./access/google";

// Who may sign in: ALLOWED_GITHUB_LOGINS, or active members of
// ALLOWED_GITHUB_ORGS (lib/github-access.ts, shared with the MCP endpoint).

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  callbacks: {
    ...authConfig.callbacks,
    async signIn({ user, account, profile }) {
      if (account?.provider === "google") {
        // Google: the person must already exist (seeded or added on the Access page) and be enabled.
        const email = googleIdentityOk(profile as Record<string, unknown> | undefined);
        const row = email ? await prisma.user.findUnique({ where: { googleEmail: email } }).catch(() => null) : null;
        const allowed = !!row && !row.disabled;
        if (allowed) await prisma.user.update({ where: { id: row!.id }, data: { lastLoginAt: new Date() } }).catch(() => {});
        await prisma.auditLog
          .create({ data: { userId: row?.id, actor: email ?? "google:unverified", action: "signin", allowed, detail: { provider: "google", reason: allowed ? undefined : !email ? "not a verified twizz.com account" : !row ? "no Nebula person for this email" : "person is disabled" } } })
          .catch(() => {});
        return allowed;
      }
      const login = (profile?.login as string | undefined)?.toLowerCase();
      const accessToken = account?.access_token;
      if (!login || !accessToken) return false;

      const existing = await prisma.user.findUnique({ where: { githubLogin: login }, select: { disabled: true } }).catch(() => null);
      const allowed = !existing?.disabled && (await isAllowedGithubUser(login, accessToken));

      const dbUser = await prisma.user
        .upsert({
          where: { githubLogin: login },
          create: {
            githubLogin: login,
            githubId: profile?.id != null ? String(profile.id) : null,
            name: user.name ?? null,
            email: user.email ?? null,
            avatarUrl: user.image ?? null,
            lastLoginAt: allowed ? new Date() : null,
          },
          update: allowed ? { lastLoginAt: new Date() } : {},
        })
        .catch(() => null); // DB down must not turn into an auth bypass or hard 500

      await prisma.auditLog
        .create({
          data: {
            userId: dbUser?.id,
            actor: login,
            action: "signin",
            allowed,
          },
        })
        .catch(() => {});

      return allowed;
    },
    async jwt({ token, account, profile }) {
      if (account) {
        // Sign-in: keep the whole grant. GitHub App user tokens expire in 8 h
        // and come with a refresh token; classic OAuth tokens have neither.
        token.accessToken = account.access_token;
        token.refreshToken = account.refresh_token;
        token.expiresAt = account.expires_at;
        delete token.tokenError;
      }
      if (profile?.login) {
        token.login = (profile.login as string).toLowerCase();
      }
      if (account) {
        // Sign-in: remember the person's row (server/access.ts reads it on every request).
        // A Google session takes its GitHub login from the row, for env ownership and the
        // legacy checks; GitHub API calls then use the platform token.
        const email = account.provider === "google" ? googleIdentityOk(profile as Record<string, unknown> | undefined) : null;
        const row = email
          ? await prisma.user.findUnique({ where: { googleEmail: email }, select: { id: true, githubLogin: true } }).catch(() => null)
          : token.login
            ? await prisma.user.findUnique({ where: { githubLogin: token.login as string }, select: { id: true, githubLogin: true } }).catch(() => null)
            : null;
        if (row) token.uid = row.id;
        if (account.provider === "google") {
          token.login = row?.githubLogin ?? undefined;
          token.email = email ?? token.email;
          delete token.accessToken;
          delete token.refreshToken;
          delete token.expiresAt;
        }
      }
      const state = token as GithubTokenState;
      if (needsRefresh(state)) {
        // Refresh in place. On failure the access token is dropped (never
        // kept dead) so readers fall back to the platform token honestly.
        const next = await refreshGithubToken(state, { clientId: process.env.GITHUB_CLIENT_ID ?? "", clientSecret: process.env.GITHUB_CLIENT_SECRET ?? "" });
        token.accessToken = next.accessToken;
        token.refreshToken = next.refreshToken;
        token.expiresAt = next.expiresAt;
        if (next.tokenError) token.tokenError = next.tokenError;
        else delete token.tokenError;
      }
      return token;
    },
    async session({ session, token }) {
      (session as any).accessToken = token.accessToken;
      (session as any).tokenError = token.tokenError;
      (session as any).login = token.login;
      (session as any).uid = token.uid;
      return session;
    },
  },
});
