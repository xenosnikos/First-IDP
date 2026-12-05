import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MCP_CAPACITY_WRITES, MCP_CLUSTERS, MCP_OPERATOR_READS, MCP_OPERATOR_WRITES, MCP_READ_TOOLS, MCP_SELF_SERVICE_WRITES, MCP_TOOL_NAMES, MCP_WRITE_TOOLS, toolsFor, gateText, registerNebulaTools, scopeOf, type AppCaller, type NebulaMcpDeps } from "../tools";
import { isAllowedSentinelPath, sentinelEndpoint } from "../sentinel";

// A caller that records every procedure call: tools must only reach the
// procedures they wrap, with the arguments the agent cannot widen.
function fakeCaller(results: Record<string, unknown> = {}) {
  const calls: Array<{ proc: string; input: unknown }> = [];
  const caller = new Proxy({}, {
    get: (_t, router: string) =>
      new Proxy({}, {
        get: (_u, proc: string) => async (input: unknown) => {
          const key = `${router}.${proc}`;
          calls.push({ proc: key, input });
          return results[key] ?? { confirmationRequired: true, summary: `summary of ${key}`, instruction: "", confirm: "nonce-1234567" };
        },
      }),
  }) as unknown as AppCaller;
  return { caller, calls };
}

async function connect(deps: Partial<NebulaMcpDeps> & { caller: AppCaller }) {
  const server = new McpServer({ name: "nebula", version: "test" });
  registerNebulaTools(server, {
    login: "nick",
    operator: true,
    scopes: ["capacity:production", "capacity:staging", "code:read", "metrics:read"],
    notes: {},
    observer: {
      getPodLogs: vi.fn(async () => ({ status: "complete" as const, lines: [] })),
      getLogHistogram: vi.fn(async () => ({ status: "complete" as const, binMinutes: 15, bins: [] })),
      getLivePods: vi.fn(async () => []),
    },
    sentinel: vi.fn(async () => ({ ok: true })),
    intent: vi.fn(async () => {}),
    ...deps,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

describe("nebula MCP surface", () => {
  it("an operator with both capacity scopes and code:read gets exactly the pinned tool list", async () => {
    const client = await connect({ caller: fakeCaller().caller });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });

  it("tools a person may not use are not even listed", async () => {
    const names = async (operator: boolean, scopes: string[]) => (await (await connect({ caller: fakeCaller().caller, operator, scopes: scopes as never })).listTools()).tools.map((t) => t.name).sort();
    const everyone = [...MCP_READ_TOOLS, ...MCP_SELF_SERVICE_WRITES].sort();
    expect(await names(false, [])).toEqual(everyone);
    expect(await names(false, ["capacity:production"])).toEqual(everyone); // a scope without operator grants nothing
    expect(await names(true, [])).toEqual([...everyone, ...MCP_OPERATOR_READS, ...MCP_OPERATOR_WRITES].sort()); // operator without a scope: no capacity writes
    expect(toolsFor({ operator: true, scopes: ["capacity:staging"] })).toContain("apply_live_capacity");
    expect(toolsFor({ operator: true, scopes: ["capacity:staging"] })).not.toContain("set_prod_atlas_tier");
    // code tools only with code:read, operator or not
    expect(toolsFor({ operator: true, scopes: [] })).not.toContain("code_read");
    expect(toolsFor({ operator: false, scopes: ["code:read"] })).toEqual(expect.arrayContaining(["code_tree", "code_read", "code_search", "deployed_commit"]));
  });

  it("live capacity: only the tiers the person is scoped for, only NAMED templates (no custom size)", async () => {
    const client = await connect({ caller: fakeCaller().caller, scopes: ["capacity:staging"] as never });
    const t = (await client.listTools()).tools.find((x) => x.name === "apply_live_capacity")!;
    const props = (t.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties;
    expect(props.tier.enum).toEqual(["staging"]);
    expect(Object.keys(props)).not.toContain("custom");
    const r = await client.callTool({ name: "apply_live_capacity", arguments: { tier: "production", preset: "max", planHash: "a".repeat(64) } });
    expect(r.isError).toBe(true);
  });

  it("live capacity forwards the preset + planHash to the gated procedure, never a custom size", async () => {
    const { caller, calls } = fakeCaller();
    const client = await connect({ caller });
    await client.callTool({ name: "apply_live_capacity", arguments: { tier: "production", preset: "campaign", planHash: "b".repeat(64) } });
    const call = calls.find((c) => c.proc === "actions.applyLiveCapacity")!;
    expect(call.input).toEqual({ tier: "production", preset: "campaign", planHash: "b".repeat(64), confirm: undefined });
  });

  it("never wraps the capacity-PR / NonProd Atlas procedures, and capacity writes appear only behind needScope", () => {
    const src = readFileSync(path.join(__dirname, "../tools.ts"), "utf8");
    for (const forbidden of ["setAtlasTier", "applyCapacityPreset", "mergeCapacityPr"]) expect(src).not.toContain(`.${forbidden}(`);
    for (const proc of ["applyLiveCapacity", "setProdAtlasTier"]) {
      const at = src.indexOf(`c.actions.${proc}(`);
      expect(at).toBeGreaterThan(0);
      expect(src.lastIndexOf("needScope(", at)).toBeGreaterThan(src.lastIndexOf("reg(", at));
    }
  });

  it("no non-capacity write tool takes a cluster, tier or target argument", async () => {
    const client = await connect({ caller: fakeCaller().caller });
    const { tools } = await client.listTools();
    for (const t of tools.filter((x) => (MCP_WRITE_TOOLS as readonly string[]).includes(x.name) && !(MCP_CAPACITY_WRITES as readonly string[]).includes(x.name))) {
      const props = Object.keys((t.inputSchema as { properties?: object }).properties ?? {});
      expect(props, t.name).not.toContain("cluster");
      expect(props, t.name).not.toContain("tier");
      expect(props, t.name).not.toContain("target");
    }
  });

  it("reads production logs (read-only) and refuses unknown clusters", async () => {
    const getPodLogs = vi.fn(async () => ({ status: "complete" as const, lines: [] }));
    const client = await connect({ caller: fakeCaller().caller, observer: { getPodLogs, getLogHistogram: vi.fn(), getLivePods: vi.fn(async () => []) } as never });
    expect(MCP_CLUSTERS).toContain("EKS-Moly-Prod");
    const ok = await client.callTool({ name: "fetch_logs", arguments: { cluster: "EKS-Moly-Prod", namespace: "default" } });
    expect(ok.isError).toBeFalsy();
    expect(((getPodLogs.mock.calls[0] as unknown[])[0] as { clusterName: string }).clusterName).toBe("EKS-Moly-Prod");
    const bad = await client.callTool({ name: "fetch_logs", arguments: { cluster: "some-other-cluster", namespace: "default" } });
    expect(bad.isError).toBe(true);
  });

  it("sentinel tools default to staging and pass an explicit production tier through", async () => {
    const sentinel = vi.fn(async () => ({ ok: true }));
    const client = await connect({ caller: fakeCaller().caller, sentinel });
    await client.callTool({ name: "sentinel_alerts", arguments: { severity: "critical" } });
    await client.callTool({ name: "sentinel_alerts", arguments: { tier: "production", severity: "critical" } });
    expect(sentinel.mock.calls[0]).toEqual(["staging", "alerts", { severity: "critical", limit: 25 }, "nick"]);
    expect(sentinel.mock.calls[1]).toEqual(["production", "alerts", { severity: "critical", limit: 25 }, "nick"]);
  });

  it("production sentinel: no key = not configured; key only = the prod API server's service proxy", () => {
    expect(sentinelEndpoint("production", {} as NodeJS.ProcessEnv)).toMatchObject({ missing: expect.stringContaining("not configured") });
    expect(sentinelEndpoint("production", { SENTINEL_PROD_API_KEY: "k" } as never)).toEqual({ base: "/api/v1/namespaces/sentinel/services/twizz-sentinel:http/proxy", key: "k", via: "kube-proxy" });
    expect(sentinelEndpoint("production", { NEBULA_SENTINEL_PROD_URL: "https://x/", SENTINEL_PROD_API_KEY: "k" } as never)).toEqual({ base: "https://x", key: "k" });
    expect(sentinelEndpoint("staging", { SENTINEL_STAGING_API_KEY: "k" } as never)).toEqual({ base: "https://sentinel-stg.prv.twizz.com", key: "k" });
  });

  it("scopes Observer reads to the given cluster/namespace and window", async () => {
    const getPodLogs = vi.fn(async () => ({ status: "complete" as const, lines: [] }));
    const client = await connect({ caller: fakeCaller().caller, observer: { getPodLogs, getLogHistogram: vi.fn(), getLivePods: vi.fn(async () => []) } as never });
    await client.callTool({ name: "fetch_logs", arguments: { cluster: "EKS-Moly-staging", namespace: "default", minutesBack: 30, errorsOnly: true } });
    const arg = (getPodLogs.mock.calls[0] as unknown[])[0] as { clusterName: string; namespace: string; startTime: number; endTime: number };
    expect(arg.clusterName).toBe("EKS-Moly-staging");
    expect(arg.namespace).toBe("default");
    expect(arg.endTime - arg.startTime).toBe(30 * 60);
  });

  it("caps the window at 24 h", () => {
    const s = scopeOf({ cluster: "EKS-Twizz-NonProd", namespace: "x", from: "2026-01-01T00:00:00Z", to: "2026-01-05T00:00:00Z" }, Date.parse("2026-02-01T00:00:00Z"));
    expect(Date.parse(s.to) - Date.parse(s.from)).toBe(24 * 3600_000);
  });

  it("promotions always target staging", async () => {
    const { caller, calls } = fakeCaller();
    const client = await connect({ caller });
    await client.callTool({ name: "promote_release", arguments: { service: "twizz-sentinel", imageTag: "main-0123456789abcdef0123456789abcdef01234567" } });
    expect(calls.find((c) => c.proc === "actions.promoteRelease")?.input).toMatchObject({ target: "staging" });
  });

  it("create_env_from_repo never forwards secret values: confirm sends declared names blank", async () => {
    const { caller, calls } = fakeCaller();
    const client = await connect({ caller });
    const args = { name: "feat-x", repo: "twizz-app/frontend", ref: "feat", sha: "a".repeat(40), twizzYaml: "version: 2\nkind: backend\nport: 3000\nhealthPath: /health\nsecrets: [STRIPE_KEY]\n", secretNames: ["OTHER_KEY"] };
    await client.callTool({ name: "create_env_from_repo", arguments: args });
    expect((calls[0].input as { secretValues?: unknown }).secretValues).toBeUndefined();
    await client.callTool({ name: "create_env_from_repo", arguments: { ...args, confirm: "nonce-1234567" } });
    expect((calls[1].input as { secretValues?: unknown }).secretValues).toEqual({ STRIPE_KEY: "", OTHER_KEY: "" });
  });

  it("set_env_vars refuses credential-shaped values before reaching Nebula", async () => {
    const { caller, calls } = fakeCaller();
    const client = await connect({ caller });
    const r = await client.callTool({ name: "set_env_vars", arguments: { name: "feat-x", vars: { AWS_KEY: "AKIAABCDEFGHIJKLMNOP" } } });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("phrases the gate's two-step confirm for the agent", () => {
    const t = textOf(gateText({ confirmationRequired: true, summary: "Create named env 'x'", instruction: "", confirm: "abc12345" }));
    expect(t).toContain("CONFIRMATION REQUIRED");
    expect(t).toContain('confirm="abc12345"');
    expect(gateText({ denied: true, reason: "nope" }).isError).toBe(true);
  });

  it("surfaces tRPC errors (e.g. FORBIDDEN for non-operators) as tool errors", async () => {
    const { TRPCError } = await import("@trpc/server");
    const caller = new Proxy({}, { get: () => new Proxy({}, { get: () => async () => { throw new TRPCError({ code: "FORBIDDEN", message: "READ-ONLY: your GitHub login is not in NEBULA_OPERATORS" }); } }) }) as unknown as AppCaller;
    const client = await connect({ caller });
    const r = await client.callTool({ name: "clone_staging_db", arguments: { name: "feat-x" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("FORBIDDEN");
  });

  it("CI reads are limited to Twizz repos and the Nebula builder", async () => {
    const client = await connect({ caller: fakeCaller().caller });
    expect((await client.callTool({ name: "ci_run", arguments: { owner: "someone", repo: "x", runId: 1 } })).isError).toBe(true);
    expect((await client.callTool({ name: "ci_run", arguments: { owner: "xenosnikos", repo: "First-IDP", runId: 1 } })).isError).toBeFalsy();
  });

  it("sentinel paths are an allowlist of GETs", () => {
    expect(isAllowedSentinelPath("alerts")).toBe(true);
    expect(isAllowedSentinelPath("alerts/0123456789abcdef01234567/similar")).toBe(true);
    expect(isAllowedSentinelPath("alerts/0123456789abcdef01234567/triage")).toBe(false);
    expect(isAllowedSentinelPath("ip-blocklist")).toBe(false);
    expect(isAllowedSentinelPath("alerts/../replay/event")).toBe(false);
  });
});

describe("durable intent before a confirmed write (Codex review 2026-11-05)", () => {
  it("refuses the write and never calls Nebula if the intent row can't be stored", async () => {
    const { caller, calls } = fakeCaller();
    const client = await connect({ caller, intent: async () => { throw new Error("db down"); } });
    const r = await client.callTool({ name: "teardown_env", arguments: { name: "feat-x", confirm: "nonce-1234567" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("REFUSED");
    expect(calls).toHaveLength(0);
  });

  it("the first (unconfirmed) call needs no intent; the confirmed call writes intent first, then the outcome with the same id", async () => {
    const order: string[] = [];
    const client = await connect({
      caller: fakeCaller().caller,
      intent: async (_t, _a, i) => { order.push(`intent:${i}`); },
      audit: async (_t, _a, _ok, _ms, _e, i) => { order.push(`outcome:${i ?? "-"}`); },
    });
    await client.callTool({ name: "teardown_env", arguments: { name: "feat-x" } });
    await client.callTool({ name: "teardown_env", arguments: { name: "feat-x", confirm: "nonce-1234567" } });
    expect(order[0]).toBe("outcome:-");
    const id = order[1].slice("intent:".length);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(order[2]).toBe(`outcome:${id}`);
  });
});

describe("traffic-driven capacity (§N5.4)", () => {
  it("an estimate apply forwards only numbers — the size is computed server-side", async () => {
    const { caller, calls } = fakeCaller();
    const client = await connect({ caller });
    await client.callTool({ name: "apply_live_capacity", arguments: { tier: "production", estimateRps: 2500, planHash: "c".repeat(64) } });
    const call = calls.find((c) => c.proc === "actions.applyLiveCapacity")!;
    expect(call.input).toEqual({ tier: "production", estimate: { rps: 2500, peakFactor: 1, headroom: 1.2 }, planHash: "c".repeat(64), confirm: undefined });
  });

  it("exactly one of preset or estimateRps", async () => {
    const { caller, calls } = fakeCaller();
    const client = await connect({ caller });
    for (const args of [{ tier: "production", planHash: "c".repeat(64) }, { tier: "production", preset: "max", estimateRps: 2500, planHash: "c".repeat(64) }]) {
      const r = await client.callTool({ name: "apply_live_capacity", arguments: args });
      expect(r.isError).toBe(true);
    }
    expect(calls.filter((c) => c.proc === "actions.applyLiveCapacity")).toHaveLength(0);
  });

  it("estimates, peaks, windows and cases are reads every bound person gets; applying stays scoped", async () => {
    const names = (await (await connect({ caller: fakeCaller().caller, operator: false, scopes: [] })).listTools()).tools.map((t) => t.name);
    for (const n of ["capacity_estimate", "traffic_peaks", "traffic_window", "capacity_cases"]) expect(names).toContain(n);
    expect(names).not.toContain("apply_live_capacity");
  });

  it("capacity_estimate defaults to the peak as given with 1.2 headroom", async () => {
    const { caller, calls } = fakeCaller({ "capacity.estimateLive": { ok: true } });
    const client = await connect({ caller });
    await client.callTool({ name: "capacity_estimate", arguments: { tier: "production", rps: 2500 } });
    expect(calls.find((c) => c.proc === "capacity.estimateLive")?.input).toEqual({ tier: "production", rps: 2500, peakFactor: 1, headroom: 1.2 });
  });

  it("offers the plan_capacity_for_traffic prompt, which starts from past cases", async () => {
    const client = await connect({ caller: fakeCaller().caller });
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toContain("plan_capacity_for_traffic");
    const p = await client.getPrompt({ name: "plan_capacity_for_traffic", arguments: { expectedPeakRps: "2500", when: "tonight 00:00 EET" } });
    const text = (p.messages[0].content as { text: string }).text;
    expect(text).toMatch(/capacity_cases/);
    expect(text.indexOf("capacity_cases")).toBeLessThan(text.indexOf("capacity_estimate"));
    expect(text).toContain("2500");
  });
});

describe("traffic estimate hardening (Codex review 2026-11-06)", () => {
  it("a profile may only name allowlisted workloads and node groups", async () => {
    const { checkProfileTargets } = await import("../../routers/capacity");
    expect(() => checkProfileTargets("production", { workloads: { "moly-backend-deployment": {} }, nodegroups: { "eks-prod-node-group-m5-2x-extra": {} } })).not.toThrow();
    expect(() => checkProfileTargets("production", { workloads: { "kube-proxy": {} }, nodegroups: {} })).toThrow(/allowlist/);
    expect(() => checkProfileTargets("production", { workloads: {}, nodegroups: { "some-other-group": {} } })).toThrow(/allowlist/);
  });

  it("Logs Insights bin timestamps parse as UTC; zoned values are accepted; junk is dropped", async () => {
    const { insightsTime } = await import("../../nebula/traffic");
    expect(insightsTime("2026-11-05 22:18:00.000")).toBe(Date.parse("2026-11-05T22:18:00.000Z"));
    expect(insightsTime("2026-11-05T22:18:00.000Z")).toBe(Date.parse("2026-11-05T22:18:00.000Z"));
    expect(insightsTime("2026-11-06T00:18:00+02:00")).toBe(Date.parse("2026-11-05T22:18:00.000Z"));
    expect(insightsTime("not a time")).toBeNull();
  });
});

describe("events + incidents (verify / watch / changes / prompts)", () => {
  it("are reads every bound person gets", async () => {
    const names = (await (await connect({ caller: fakeCaller().caller, operator: false, scopes: [] })).listTools()).tools.map((t) => t.name);
    for (const n of ["capacity_verify", "event_watch"]) expect(names).toContain(n);
    expect(names).not.toContain("recent_changes"); // other people's activity: operators only
    expect(names).not.toContain("sentinel_archive_search"); // raw prod lines: operators only
  });

  it("sentinel_archive_search forwards to the operator-only archive query with a default limit", async () => {
    const { caller, calls } = fakeCaller({ "clusters.archiveSearch": { status: "complete", rows: [] } });
    const client = await connect({ caller });
    await client.callTool({ name: "sentinel_archive_search", arguments: { env: "prod", from: "2026-11-05T22:00:00Z", to: "2026-11-05T23:00:00Z", contains: "timeout" } });
    expect(calls).toContainEqual({ proc: "clusters.archiveSearch", input: { env: "prod", from: "2026-11-05T22:00:00Z", to: "2026-11-05T23:00:00Z", contains: "timeout", limit: 200 } });
  });

  it("capacity_verify takes exactly one target and forwards it", async () => {
    const { caller, calls } = fakeCaller({ "capacity.verify": { check: { verdict: "READY" } } });
    const client = await connect({ caller });
    expect((await client.callTool({ name: "capacity_verify", arguments: { tier: "production" } })).isError).toBe(true);
    await client.callTool({ name: "capacity_verify", arguments: { tier: "production", preset: "campaign" } });
    await client.callTool({ name: "capacity_verify", arguments: { tier: "production", estimateRps: 2500 } });
    expect(calls.filter((c) => c.proc === "capacity.verify").map((c) => c.input)).toEqual([
      { tier: "production", preset: "campaign" },
      { tier: "production", estimate: { rps: 2500, peakFactor: 1, headroom: 1.2 } },
    ]);
  });

  it("event_watch returns the verdict and only the last 10 minutes of detail", async () => {
    const minutes = Array.from({ length: 30 }, (_, i) => ({ t: String(i), rps: i }));
    const client = await connect({ caller: fakeCaller({ "capacity.watch": { status: "WATCH", minutes } }).caller });
    const out = JSON.parse(textOf(await client.callTool({ name: "event_watch", arguments: { tier: "production" } })));
    expect(out.status).toBe("WATCH");
    expect(out.lastMinutes).toHaveLength(10);
    expect(out.minutes).toBeUndefined();
  });

  it("prompts: prepare_marketing_event (verify before the event) and diagnose_outage (changes before conclusions; no prod restarts)", async () => {
    const client = await connect({ caller: fakeCaller().caller });
    const names = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(["plan_capacity_for_traffic", "prepare_marketing_event", "diagnose_outage"]));
    const prep = (( await client.getPrompt({ name: "prepare_marketing_event", arguments: { expectedPeakRps: "2500" } })).messages[0].content as { text: string }).text;
    expect(prep.indexOf("capacity_verify")).toBeGreaterThan(prep.indexOf("apply_live_capacity"));
    expect(prep).toMatch(/explicit yes/);
    const diag = ((await client.getPrompt({ name: "diagnose_outage", arguments: { symptom: "slow at midnight" } })).messages[0].content as { text: string }).text;
    expect(diag.indexOf("recent_changes")).toBeLessThan(diag.indexOf("Conclude"));
    expect(diag).toMatch(/NOT Nebula actions/);
  });
});

describe("capacity file provenance: blob-level proof at a pinned head (Codex reviews)", () => {
  const P = "capacity/presets.yaml";
  // a tiny git: commits with parents and the presets blob at each commit
  type Commit = { parents: string[]; blob: string | null };
  type PR = { number: number; merge: string; commits: string[]; mergedBy?: string; baseRepo?: string };
  function fakeGh(o: { commits: Record<string, Commit>; head: string; prs: PR[]; lastTouch: string; throws?: boolean }) {
    const ancestors = (sha: string, seen = new Set<string>()): Set<string> => {
      if (seen.has(sha)) return seen;
      seen.add(sha);
      for (const p of o.commits[sha]?.parents ?? []) ancestors(p, seen);
      return seen;
    };
    return {
      git: {
        getRef: async () => ({ data: { object: { sha: o.head } } }),
        getCommit: async ({ commit_sha }: { commit_sha: string }) => ({ data: { parents: (o.commits[commit_sha]?.parents ?? []).map((sha) => ({ sha })) } }),
      },
      repos: {
        listCommits: async () => {
          if (o.throws) throw new Error("GitHub down");
          return { data: [{ sha: o.lastTouch }] };
        },
        listPullRequestsAssociatedWithCommit: async ({ commit_sha }: { commit_sha: string }) => ({
          data: o.prs.filter((p) => p.merge === commit_sha || p.commits.includes(commit_sha)).map((p) => ({ number: p.number, merged_at: "2026-11-06T08:00:00Z", base: { ref: "main", repo: { full_name: p.baseRepo ?? "TwizzyNicky/twizz-gitops" } } })),
        }),
        compareCommitsWithBasehead: async ({ basehead }: { basehead: string }) => {
          const [base, head] = basehead.split("...");
          return { data: { status: base === head ? "identical" : ancestors(head).has(base) ? "ahead" : "diverged" } };
        },
        getContent: async ({ ref }: { ref: string }) => {
          const blob = o.commits[ref]?.blob;
          if (!blob) throw Object.assign(new Error("Not Found"), { status: 404 });
          return { data: { type: "file", sha: blob, content: Buffer.from(`presets: [] # ${blob}`).toString("base64") } };
        },
      },
      pulls: {
        get: async ({ pull_number }: { pull_number: number }) => {
          const p = o.prs.find((x) => x.number === pull_number)!;
          return { data: { merged_by: { login: p.mergedBy ?? "TwizzyNicky" }, merge_commit_sha: p.merge } };
        },
      },
    } as never;
  }
  let n = 0;
  const head = () => `h${++n}`.padEnd(40, "0"); // fresh cache key per scenario

  it("accepts a squash merge by an owner that introduced the bytes at head", async () => {
    const { capacityFileProvenance } = await import("../../nebula/capacity");
    process.env.NEBULA_CAPACITY_OWNERS = "twizzynicky";
    const H = head();
    const gh = fakeGh({ head: H, lastTouch: H, prs: [{ number: 7, merge: H, commits: ["f"] }], commits: { p0: { parents: [], blob: "A" }, [H]: { parents: ["p0"], blob: "B" } } });
    expect(await capacityFileProvenance(P, H, gh)).toMatchObject({ ok: true, pr: 7, mergedBy: "twizzynicky" });
  });

  it("accepts a merge-commit PR (last touch is the PR's own commit; the merge brought it to main)", async () => {
    const { capacityFileProvenance } = await import("../../nebula/capacity");
    const H = head();
    const gh = fakeGh({ head: H, lastTouch: "f1", prs: [{ number: 8, merge: H, commits: ["f1"] }], commits: { p0: { parents: [], blob: "A" }, f1: { parents: ["p0"], blob: "B" }, [H]: { parents: ["p0", "f1"], blob: "B" } } });
    expect(await capacityFileProvenance(P, H, gh)).toMatchObject({ ok: true, pr: 8 });
  });

  it("REFUSES a direct push laundered through a stacked owner-merged PR that merely contains it", async () => {
    const { capacityFileProvenance } = await import("../../nebula/capacity");
    const H = head();
    // x = direct push to main changing presets (A→B); PR 9 (owner-merged later) lists x among its commits but its merge changes nothing in presets
    const gh = fakeGh({ head: H, lastTouch: "x", prs: [{ number: 9, merge: H, commits: ["x", "y"] }], commits: { p0: { parents: [], blob: "A" }, x: { parents: ["p0"], blob: "B" }, y: { parents: ["x"], blob: "B" }, [H]: { parents: ["x", "y"], blob: "B" } } });
    expect(await capacityFileProvenance(P, H, gh)).toMatchObject({ ok: false, reason: expect.stringMatching(/not introduced by a PR/) });
  });

  it("refuses: a direct push after an approved merge, a non-owner merger, a PR into another repo", async () => {
    const { capacityFileProvenance } = await import("../../nebula/capacity");
    let H = head();
    expect(await capacityFileProvenance(P, H, fakeGh({ head: H, lastTouch: H, prs: [{ number: 7, merge: "m", commits: [] }], commits: { p0: { parents: [], blob: "A" }, m: { parents: ["p0"], blob: "B" }, [H]: { parents: ["m"], blob: "C" } } }))).toMatchObject({ ok: false, reason: expect.stringMatching(/pushed directly/) });
    H = head();
    expect(await capacityFileProvenance(P, H, fakeGh({ head: H, lastTouch: H, prs: [{ number: 10, merge: H, commits: [], mergedBy: "mallory" }], commits: { p0: { parents: [], blob: "A" }, [H]: { parents: ["p0"], blob: "B" } } }))).toMatchObject({ ok: false });
    H = head();
    expect(await capacityFileProvenance(P, H, fakeGh({ head: H, lastTouch: H, prs: [{ number: 11, merge: H, commits: [], baseRepo: "evil/twizz-gitops" }], commits: { p0: { parents: [], blob: "A" }, [H]: { parents: ["p0"], blob: "B" } } }))).toMatchObject({ ok: false, reason: expect.stringMatching(/pushed directly/) });
  });

  it("errors fail closed and are not cached", async () => {
    const { capacityFileProvenance } = await import("../../nebula/capacity");
    const H = head();
    const good = { head: H, lastTouch: H, prs: [{ number: 7, merge: H, commits: [] }], commits: { p0: { parents: [], blob: "A" }, [H]: { parents: ["p0"], blob: "B" } } };
    expect(await capacityFileProvenance(P, H, fakeGh({ ...good, throws: true }))).toMatchObject({ ok: false, reason: expect.stringMatching(/could not verify/) });
    expect(await capacityFileProvenance(P, H, fakeGh(good))).toMatchObject({ ok: true });
  });

  it("pinReviewedCapacity sizes from the bytes at the pinned head and refuses if any file is unproven", async () => {
    const { pinReviewedCapacity } = await import("../../nebula/capacity");
    const H = head();
    const pin = await pinReviewedCapacity([P], fakeGh({ head: H, lastTouch: H, prs: [{ number: 7, merge: H, commits: [] }], commits: { p0: { parents: [], blob: "A" }, [H]: { parents: ["p0"], blob: "B" } } }));
    expect(pin.head).toBe(H);
    expect(pin.files[P]).toMatchObject({ blob: "B", content: "presets: [] # B" });
    const H2 = head();
    await expect(pinReviewedCapacity([P], fakeGh({ head: H2, lastTouch: "x", prs: [], commits: { [H2]: { parents: [], blob: "B" } } }))).rejects.toThrow(/not owner-reviewed/);
  });
});

describe("watchVerdict (Codex review)", () => {
  const ok = { verdict: "OK" as const, rps: 0, workloads: [], nodegroups: [], notes: [] };
  const sat = { ...ok, verdict: "SATURATED" as const };
  const base = { peakRps: 200, requests: 12_000, err5xx: 0, p95MsLast: 280, nodes: { cpuAvgPct: 20, cpuMaxPct: 30 }, maxPodMcpu: 90, atPeak: ok, atPeakPlus30: ok, signals: [] as Array<{ label: string; word: string }>, edgeData: true, podData: "complete" as const };
  it("OK when everything is calm", async () => {
    const { watchVerdict } = await import("../../nebula/watch-model");
    expect(watchVerdict(base)).toMatchObject({ status: "OK", reasons: [] });
  });
  it("high 5xx alone is ACT — but NOT capacity evidence", async () => {
    const { watchVerdict } = await import("../../nebula/watch-model");
    expect(watchVerdict({ ...base, err5xx: 600 })).toMatchObject({ status: "ACT", capacityEvidence: false, capacityShort: false });
  });
  it("saturation is ACT with capacity evidence", async () => {
    const { watchVerdict } = await import("../../nebula/watch-model");
    expect(watchVerdict({ ...base, atPeak: sat, nodes: { cpuAvgPct: 91, cpuMaxPct: 99 } })).toMatchObject({ status: "ACT", capacityEvidence: true });
  });
  it("a HOT monitor signal is ACT; missing data is UNKNOWN or WATCH with the gap named", async () => {
    const { watchVerdict } = await import("../../nebula/watch-model");
    expect(watchVerdict({ ...base, signals: [{ label: "Atlas connections", word: "HOT" }] }).status).toBe("ACT");
    expect(watchVerdict({ ...base, edgeData: false })).toMatchObject({ status: "UNKNOWN" });
    expect(watchVerdict({ ...base, podData: "timeout" })).toMatchObject({ status: "WATCH", reasons: [expect.stringMatching(/data gap: pod\/node metrics timeout/)] });
  });
});

describe("prod sentinel through the kube service proxy", () => {
  it("sends the read key + actor to the proxy path and unwraps data", async () => {
    const prev = { ...process.env };
    process.env.SENTINEL_PROD_API_KEY = "k";
    delete process.env.NEBULA_SENTINEL_PROD_URL;
    try {
      const { sentinelGet } = await import("../sentinel");
      const kube = vi.fn(async () => ({ status: 200, text: JSON.stringify({ data: [{ id: 1 }] }) }));
      const fetchSpy = vi.fn();
      const out = await sentinelGet(fetchSpy as never, kube)("production", "alerts", { limit: 5 }, "nick");
      expect(out).toEqual([{ id: 1 }]);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(kube).toHaveBeenCalledWith("/api/v1/namespaces/sentinel/services/twizz-sentinel:http/proxy/api/v1/alerts?limit=5", expect.objectContaining({ "x-api-key": "k", "x-actor": "nebula-mcp:nick" }));
      kube.mockResolvedValueOnce({ status: 403, text: "forbidden" });
      await expect(sentinelGet(fetchSpy as never, kube)("production", "status", {}, "nick")).rejects.toThrow(/production sentinel 403/);
    } finally {
      process.env = prev;
    }
  });
});

describe("audit rows never carry a search term", () => {
  it("contains → length + fingerprint", async () => {
    const { auditArgs } = await import("../tools");
    const out = auditArgs({ contains: "ghp_SECRETSECRETSECRETSECRET", env: "prod" });
    expect(String(out.contains)).toMatch(/^\(28 chars, sha256:[0-9a-f]{12}\)$/);
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });
});

describe("lifecycle (docs/NEBULA.md §N9): two reads, no writes", () => {
  const adv = (id: string, over: Record<string, unknown> = {}) => ({ id, aliases: [], severity: "moderate", kev: false, isNew: false, summary: `${id} summary`, affected: [{ componentId: `twizz-sentinel:npm:${id}`, name: "lodash", environments: ["staging"] }], ...over });
  const advisories = {
    at: "2026-11-25T12:00:00.000Z",
    data: {
      ok: {
        total: 4,
        kev: 1,
        counts: { critical: 1, high: 1, moderate: 1, low: 1, unknown: 0 },
        advisories: [
          adv("GHSA-aaaa-bbbb-cccc", { aliases: ["CVE-2026-1111"], severity: "critical", kev: true, isNew: true, affected: [{ componentId: "eks:control-plane", name: "kubernetes", environments: ["prod", "staging"] }] }),
          adv("GHSA-dddd-eeee-ffff", { severity: "high", affected: [{ componentId: "twizz-sentinel:npm:express", name: "express", environments: ["staging"] }] }),
          adv("GHSA-gggg-hhhh-iiii"),
          adv("GHSA-jjjj-kkkk-llll", { severity: "low", isNew: true }),
        ],
      },
    },
  };

  it("the pinned list gains exactly lifecycle_overview and lifecycle_advisories, as reads for every bound person", async () => {
    const lifecycle = MCP_TOOL_NAMES.filter((n) => n.startsWith("lifecycle_"));
    expect(lifecycle).toEqual(["lifecycle_overview", "lifecycle_advisories"]);
    for (const n of lifecycle) {
      expect(MCP_READ_TOOLS as readonly string[]).toContain(n);
      expect(MCP_WRITE_TOOLS as readonly string[]).not.toContain(n);
      expect(toolsFor({ operator: false, scopes: [] })).toContain(n);
    }
    const client = await connect({ caller: fakeCaller().caller, operator: false, scopes: [] });
    const tools = (await client.listTools()).tools.filter((t) => t.name.startsWith("lifecycle_"));
    expect(tools.map((t) => t.name).sort()).toEqual(["lifecycle_advisories", "lifecycle_overview"]);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
      expect(Object.keys((t.inputSchema as { properties?: object }).properties ?? {}), t.name).not.toContain("confirm");
    }
  });

  it("no Lifecycle write is reachable over MCP: the gated procedures are never wrapped", () => {
    const src = readFileSync(path.join(__dirname, "../tools.ts"), "utf8");
    for (const proc of ["lifecycleRequestRun", "lifecycleCreatePreview", "lifecycleRequestSmoke", "lifecycleDeployStg", "lifecycleSignoff"]) expect(src, proc).not.toContain(proc);
    expect(src.match(/c\.lifecycle\.(\w+)\(/g)?.sort()).toEqual(["c.lifecycle.advisories(", "c.lifecycle.overview("]);
  });

  it("lifecycle_overview asks for counts only, and for one tier's rows on request (capped)", async () => {
    const tier = (name: string, n: number) => ({ tier: name, label: name, total: n, components: Array.from({ length: n }, (_, i) => ({ id: `${name}-${i}` })) });
    const { caller, calls } = fakeCaller({ "lifecycle.overview": { at: "t", data: { ok: { header: { outdated: 3 }, tiers: [tier("helm", 80), tier("nodes", 2)] } }, bundle: { ok: { state: "bundle-ready" } } } });
    const client = await connect({ caller });
    await client.callTool({ name: "lifecycle_overview", arguments: {} });
    expect(calls[0]).toEqual({ proc: "lifecycle.overview", input: { components: false } });
    const out = JSON.parse(textOf(await client.callTool({ name: "lifecycle_overview", arguments: { tier: "helm", limit: 5 } })));
    expect(calls[1]).toEqual({ proc: "lifecycle.overview", input: { components: true } });
    expect(out.data.ok.header).toEqual({ outdated: 3 });
    expect(out.bundle).toEqual({ ok: { state: "bundle-ready" } });
    expect(out.data.ok.tiers[0]).toMatchObject({ tier: "helm", total: 80, componentsShown: 5, componentsTotal: 80 });
    expect(out.data.ok.tiers[0].components).toHaveLength(5);
    expect(out.data.ok.tiers[1].components).toEqual([]);
    const bad = await client.callTool({ name: "lifecycle_overview", arguments: { tier: "production" } });
    expect(bad.isError).toBe(true);
  });

  it("lifecycle_overview carries the per-environment summary untouched, with or without a tier, and says so", async () => {
    const environments = {
      ok: {
        observed: 2,
        fixed: 3,
        notes: [],
        environments: [
          { name: "nonprod", kind: "fixed", word: "OK", observation: { state: "observed", reasons: [], lastObserved: { at: "t", job: "plan", runId: "p1" } } },
          { name: "staging", kind: "fixed", word: "PENDING", observation: { state: "observed", reasons: [], lastObserved: { at: "t", job: "plan", runId: "p1" } } },
          { name: "prod", kind: "fixed", word: "UNKNOWN", observation: { state: "not-observed", reasons: ["EKS-Moly-Prod was not read"], lastObserved: null } },
        ],
      },
    };
    const { caller } = fakeCaller({ "lifecycle.overview": { at: "t", data: { ok: { header: {}, tiers: [{ tier: "helm", label: "Helm", total: 1, components: [{ id: "a" }] }] } }, bundle: { ok: { state: "no-bundle" } }, environments } });
    const client = await connect({ caller });
    const plain = JSON.parse(textOf(await client.callTool({ name: "lifecycle_overview", arguments: {} })));
    expect(plain.environments).toEqual(environments);
    const withTier = JSON.parse(textOf(await client.callTool({ name: "lifecycle_overview", arguments: { tier: "helm" } })));
    expect(withTier.environments).toEqual(environments);
    // an unread environment reaches the agent as UNKNOWN with its reason — never dropped, never defaulted
    expect(withTier.environments.ok.environments.find((e: { name: string }) => e.name === "prod")).toMatchObject({ word: "UNKNOWN", observation: { state: "not-observed" } });
    const tool = (await client.listTools()).tools.find((t) => t.name === "lifecycle_overview")!;
    expect(tool.description).toMatch(/for EACH environment/);
    expect(tool.description).toMatch(/not observed is UNKNOWN, never OK/);
  });

  it("lifecycle_advisories is a CVE lookup: by id, alias or package, by severity, KEV, new, environment — totals stay whole-scan", async () => {
    const { caller, calls } = fakeCaller({ "lifecycle.advisories": advisories });
    const client = await connect({ caller });
    const ask = async (args: Record<string, unknown>) => JSON.parse(textOf(await client.callTool({ name: "lifecycle_advisories", arguments: args }))).data.ok as { total: number; kev: number; matched: number; shown: number; advisories: Array<{ id: string }> };
    const ids = async (args: Record<string, unknown>) => (await ask(args)).advisories.map((a) => a.id);
    expect(await ask({})).toMatchObject({ total: 4, kev: 1, matched: 4, shown: 4 });
    expect(calls[0]).toEqual({ proc: "lifecycle.advisories", input: undefined });
    expect(await ids({ q: "cve-2026-1111" })).toEqual(["GHSA-aaaa-bbbb-cccc"]);
    expect(await ids({ q: "GHSA-dddd" })).toEqual(["GHSA-dddd-eeee-ffff"]);
    expect(await ids({ q: "express" })).toEqual(["GHSA-dddd-eeee-ffff"]);
    expect(await ids({ q: "kubernetes" })).toEqual(["GHSA-aaaa-bbbb-cccc"]);
    expect(await ids({ q: "no-such-package" })).toEqual([]);
    expect(await ids({ minSeverity: "high" })).toEqual(["GHSA-aaaa-bbbb-cccc", "GHSA-dddd-eeee-ffff"]);
    expect(await ids({ minSeverity: "critical" })).toEqual(["GHSA-aaaa-bbbb-cccc"]);
    expect(await ids({ minSeverity: "unknown" })).toHaveLength(4);
    expect(await ids({ kevOnly: true })).toEqual(["GHSA-aaaa-bbbb-cccc"]);
    expect(await ids({ newOnly: true })).toEqual(["GHSA-aaaa-bbbb-cccc", "GHSA-jjjj-kkkk-llll"]);
    expect(await ids({ environment: "prod" })).toEqual(["GHSA-aaaa-bbbb-cccc"]);
    expect(await ask({ limit: 2 })).toMatchObject({ total: 4, matched: 4, shown: 2 });
    expect((await client.callTool({ name: "lifecycle_advisories", arguments: { minSeverity: "urgent" } })).isError).toBe(true);
  });

  it("a read failure comes back as the data it is, not as an invented empty scan", async () => {
    const { caller } = fakeCaller({ "lifecycle.advisories": { at: "t", data: { error: "db down" } }, "lifecycle.overview": { at: "t", data: { error: "db down" }, bundle: { error: "db down" } } });
    const client = await connect({ caller });
    expect(JSON.parse(textOf(await client.callTool({ name: "lifecycle_advisories", arguments: { q: "lodash" } })))).toEqual({ at: "t", data: { error: "db down" } });
    expect(JSON.parse(textOf(await client.callTool({ name: "lifecycle_overview", arguments: { tier: "helm" } })))).toEqual({ at: "t", data: { error: "db down" }, bundle: { error: "db down" } });
  });
});
