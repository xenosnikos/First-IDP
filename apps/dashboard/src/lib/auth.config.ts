import type { NextAuthConfig } from "next-auth";
import GitHub from "next-auth/providers/github";
import Google from "next-auth/providers/google";

// Edge-safe config: imported by middleware. No Prisma / Node-only imports here.
export const authConfig = {
  providers: [
    GitHub({
      clientId: process.env.GITHUB_CLIENT_ID!,
      clientSecret: process.env.GITHUB_CLIENT_SECRET!,
      // Sign-in is a GitHub App (twizz-nebula, Iv23li…), and GitHub App callbacks
      // carry `iss=https://github.com/login/oauth`. Without this, @auth/core 0.37
      // compares that against its placeholder issuer and rejects the callback
      // ("unexpected iss response parameter value").
      issuer: "https://github.com/login/oauth",
      authorization: { params: { scope: "read:org repo read:user" } },
    }),
    // twizz.com Google sign-in (docs/NEBULA-SSO-PLAN.md §2). Only when configured, so a
    // Nebula without GOOGLE_CLIENT_ID keeps working on GitHub alone. `hd` is a hint to
    // Google's account picker; the domain is enforced in lib/auth.ts (googleIdentityOk).
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? [
          Google({
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
            authorization: { params: { hd: process.env.NEBULA_GOOGLE_DOMAIN || "twizz.com", prompt: "select_account" } },
          }),
        ]
      : []),
  ],
  // 12 h sessions (the library default is 30 days). Scopes and the disabled flag are
  // read from the User row on every request (server/access.ts), never from this cookie.
  session: { strategy: "jwt", maxAge: 12 * 60 * 60 },
  // In-cluster the app sits behind ingress-nginx (nebula.prv.twizz.com), so the
  // Host header is the ingress's; NEXTAUTH_URL is the public origin.
  trustHost: true,
  pages: {
    signIn: "/",
  },
  callbacks: {
    authorized({ auth }) {
      return !!auth?.user;
    },
  },
} satisfies NextAuthConfig;
