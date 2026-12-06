// POST /api/oauth/token — the bridge swaps its code (+ PKCE verifier) for a 12 h Nebula token
// (docs/NEBULA-SSO-PLAN.md §6). Served on the dashboard-mcp ingress (VPN-only, no browser SSO
// gate: the bridge has no cookie); the code itself proves the browser sign-in.
import { prisma } from "@twizz-idp/db";
import { exchangeCode } from "@/server/mcp/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" } });

export async function POST(req: Request): Promise<Response> {
  const type = req.headers.get("content-type") ?? "";
  let f: Record<string, string> = {};
  try {
    if (type.includes("application/json")) f = (await req.json()) as Record<string, string>;
    else f = Object.fromEntries(new URLSearchParams(await req.text()));
  } catch {
    return json(400, { error: "invalid_request", error_description: "unreadable body" });
  }
  const r = await exchangeCode(prisma, { grantType: f.grant_type ?? null, code: f.code ?? null, codeVerifier: f.code_verifier ?? null, clientId: f.client_id ?? null, redirectUri: f.redirect_uri ?? null });
  await prisma.auditLog.create({ data: { userId: r.ok ? r.userId : undefined, actor: r.ok ? r.userId : "unknown", action: "mcp.token", allowed: r.ok, detail: r.ok ? { via: "oauth" } : { via: "oauth", error: r.error, reason: r.description } } }).catch(() => {});
  if (!r.ok) return json(r.status, { error: r.error, error_description: r.description });
  return json(200, { access_token: r.token, token_type: "Bearer", expires_in: r.expiresIn });
}
