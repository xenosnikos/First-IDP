// Nebula's MCP endpoint (docs/NEBULA.md §N7): Streamable HTTP, stateless (one
// McpServer per request, JSON responses), Bearer = the person's own GitHub
// token. Reached on the VPN at https://nebula.prv.twizz.com/api/mcp through its
// own Ingress that skips the browser SSO gate (gitops apps/nebula/dashboard.yaml);
// auth here is the same allowlist as sign-in, and every tool runs the tRPC
// procedure as that person (server/mcp/tools.ts).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { prisma } from "@twizz-idp/db";
import { appRouter } from "@/server/routers/_app";
import { authenticateMcp, bearerOf } from "@/server/mcp/auth";
import { mcpAuthMode, personForToken, TOKEN_PREFIX } from "@/server/mcp/oauth";
import { MCP_SCOPES, type McpScope } from "@/server/mcp/identity";
import { registerNebulaTools } from "@/server/mcp/tools";
import { sentinelGet } from "@/server/mcp/sentinel";
import { observerDeps } from "@/server/nebula/observer";
import { operatorFor } from "@/server/access";
import type { Context } from "@/server/context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const INSTRUCTIONS = [
  "Nebula: Twizz's internal developer platform. You act as the signed-in GitHub user; Nebula enforces who may do what.",
  "Reads cover EKS-Twizz-NonProd (previews, named envs), EKS-Moly-staging and EKS-Moly-Prod (logs, pods, nodes, monitor) plus twizz-sentinel alerts. Production is READ-ONLY: no tool changes it; writes are previews on NonProd and promotions to staging.",
  "Every write is two-step: the first call returns CONFIRMATION REQUIRED with a summary — show it to the user and only call again with confirm=<nonce> after they say yes. Never invent a nonce.",
  "Diagnosing: cluster_overview / list_pods → log_histogram to find the burst → fetch_logs (errorsOnly, filter) → get_group_samples. Builds: list_envs (build status) → ci_run / ci_job_logs in xenosnikos/First-IDP.",
].join("\n");

// Per-login scratch for Observer drill-down across stateless requests (bounded).
const notesByLogin = new Map<string, Record<string, unknown>>();
function notesFor(login: string): Record<string, unknown> {
  let n = notesByLogin.get(login);
  if (!n) {
    if (notesByLogin.size >= 200) notesByLogin.delete(notesByLogin.keys().next().value!);
    n = {};
    notesByLogin.set(login, n);
  }
  return n;
}

const jsonRpcError = (status: number, message: string) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: status === 401 ? -32001 : -32003, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", ...(status === 401 ? { "www-authenticate": 'Bearer realm="nebula"' } : {}), ...(status === 503 ? { "retry-after": "5" } : {}) },
  });

type McpCallSession = { user: { name: string | null; email: string; image: null }; login: string; uid?: string; accessToken?: string; expires: string; via: "mcp"; google: string; aws: string; scopes: McpScope[] };

/** Who is calling: a Nebula token from the local bridge (Phase 2, docs/NEBULA-SSO-PLAN.md §6),
 *  or the legacy three proofs (§N7.1), per NEBULA_MCP_AUTH (both | oauth | legacy). */
async function callerOf(req: Request): Promise<{ ok: true; session: McpCallSession } | { ok: false; status: 401 | 403 | 503; reason: string }> {
  const bearer = bearerOf(req.headers.get("authorization"));
  const mode = mcpAuthMode();
  if (bearer?.startsWith(TOKEN_PREFIX)) {
    if (mode === "legacy") return { ok: false, status: 401, reason: "Nebula sign-in tokens are not enabled here (NEBULA_MCP_AUTH=legacy)" };
    const r = await personForToken(prisma, bearer).catch(() => ({ ok: false as const, reason: "Nebula could not check the token (database); retry" }));
    if (!r.ok) {
      await prisma.auditLog.create({ data: { actor: "unknown", action: "mcp.signin", allowed: false, detail: { via: "oauth", reason: r.reason } } }).catch(() => {});
      return { ok: false, status: 401, reason: r.reason };
    }
    const p = r.person;
    const email = p.googleEmail ?? "";
    return {
      ok: true,
      session: {
        user: { name: p.name ?? email, email, image: null },
        // the GitHub login still keys env ownership and the legacy checks; GitHub reads use the platform token
        login: p.githubLogin ?? email,
        uid: p.userId,
        expires: p.expiresAt.toISOString(),
        via: "mcp",
        google: email,
        aws: "",
        scopes: p.scopes.filter((x): x is McpScope => (MCP_SCOPES as readonly string[]).includes(x)),
      },
    };
  }
  if (mode === "oauth") return { ok: false, status: 401, reason: "sign in with the Nebula bridge (twizz-nebula extension / plugin)" };
  const legacy = await authenticateMcp({ authorization: req.headers.get("authorization"), google: req.headers.get("x-nebula-google-token"), aws: req.headers.get("x-nebula-aws-sts") }, { prisma });
  return legacy.ok ? { ok: true, session: legacy.session as McpCallSession } : legacy;
}

export async function POST(req: Request): Promise<Response> {
  const auth = await callerOf(req);
  if (!auth.ok) return jsonRpcError(auth.status, auth.reason);
  const { login, google, aws, scopes } = auth.session;
  // authority comes from the IDP, resolved here — never from anything the client sends
  // operator = env:any once NEBULA_SCOPES=enforce; NEBULA_OPERATORS until then (server/access.ts)
  const operator = await operatorFor(prisma, auth.session as unknown as { login?: string });

  const ctx = { session: auth.session, prisma } as unknown as Context;
  const server = new McpServer({ name: "nebula", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  registerNebulaTools(server, {
    caller: appRouter.createCaller(ctx),
    login,
    operator,
    scopes,
    observer: observerDeps(),
    sentinel: sentinelGet(),
    notes: notesFor(login),
    audit: async (tool, args, ok, ms, error, intentId) => {
      await prisma.auditLog
        .create({ data: { actor: login, action: `mcp.tool.${tool}`, allowed: ok, resource: intentId, detail: JSON.parse(JSON.stringify({ google, aws, operator, scopes, args, ms, error, intentId })) } })
        .catch((e) => console.error(`[mcp] outcome audit failed for ${tool} intent=${intentId}:`, e));
    },
    // no .catch: a failure here must stop the write (tools.ts refuses it)
    intent: async (tool, args, intentId) => {
      await prisma.auditLog.create({ data: { actor: login, action: `mcp.intent.${tool}`, allowed: true, resource: intentId, detail: JSON.parse(JSON.stringify({ google, aws, operator, scopes, args, intentId })) } });
    },
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // stateless: the response body is fully built (enableJsonResponse), so close now
    void server.close().catch(() => {});
  }
}

const notAllowed = () => new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless endpoint: POST only)" }, id: null }), { status: 405, headers: { allow: "POST", "content-type": "application/json" } });
export const GET = notAllowed;
export const DELETE = notAllowed;
