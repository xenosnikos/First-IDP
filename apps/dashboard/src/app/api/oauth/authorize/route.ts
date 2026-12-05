// GET /api/oauth/authorize — the browser half of the bridge sign-in (docs/NEBULA-SSO-PLAN.md §6).
// Served on the normal ingress, so the browser has already passed the twizz.com Google SSO gate;
// Nebula then needs its own signed-in, enabled person. Without a Nebula session the person is
// sent to sign in with Google and comes back here. Issues a single-use code to a loopback URL.
import { auth } from "@/lib/auth";
import { prisma } from "@twizz-idp/db";
import { personFor } from "@/server/access";
import { authorizeProblem, issueCode } from "@/server/mcp/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const text = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const q = url.searchParams;
  const p = { responseType: q.get("response_type"), clientId: q.get("client_id"), redirectUri: q.get("redirect_uri"), codeChallenge: q.get("code_challenge"), codeChallengeMethod: q.get("code_challenge_method"), state: q.get("state") };
  const problem = authorizeProblem(p);
  if (problem) return text(400, `Nebula sign-in refused: ${problem}`);

  const session = await auth();
  if (!session?.user) {
    // back here after the Google sign-in (the sign-in page only follows /api/oauth/authorize)
    const base = process.env.AUTH_URL || url.origin;
    const back = `/api/oauth/authorize?${q.toString()}`;
    return Response.redirect(`${base}/?next=${encodeURIComponent(back)}`, 302);
  }
  const person = await personFor(prisma, session).catch(() => null);
  if (!person || person.disabled) {
    await prisma.auditLog.create({ data: { actor: (session as { login?: string }).login ?? session.user.email ?? "unknown", action: "mcp.signin", allowed: false, detail: { via: "oauth", reason: person ? "person is disabled" : "no Nebula person" } } }).catch(() => {});
    return text(403, "Nebula: your account is not enabled for Nebula. Ask a Nebula admin.");
  }
  const code = await issueCode(prisma, person.id, { redirectUri: p.redirectUri!, codeChallenge: p.codeChallenge! });
  const to = new URL(p.redirectUri!);
  to.searchParams.set("code", code);
  to.searchParams.set("state", p.state!);
  return Response.redirect(to.toString(), 302);
}
