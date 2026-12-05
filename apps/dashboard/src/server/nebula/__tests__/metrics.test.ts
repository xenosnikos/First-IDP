import { describe, expect, it } from "vitest";
import { earningsSummary, periodOf, productTrend, usersSummary, hogql } from "../metrics";
import { requiredScopes } from "@/lib/access/scopes";

// a Db stand-in that returns canned rows per collection and records the pipelines
function fakeDb(rows: Record<string, unknown[][]>) {
  const seen: Array<{ coll: string; pipeline: unknown }> = [];
  const calls: Record<string, number> = {};
  return {
    seen,
    collection: (coll: string) => ({
      aggregate: (pipeline: unknown, opts: { maxTimeMS?: number }) => {
        expect(opts.maxTimeMS).toBeGreaterThan(0);
        seen.push({ coll, pipeline });
        const i = (calls[coll] = (calls[coll] ?? 0) + 1) - 1;
        return { toArray: async () => rows[coll]?.[i] ?? [] };
      },
      countDocuments: async () => 0,
    }),
  } as any;
}

describe("metrics", () => {
  it("periods are bounded and ordered", () => {
    expect(() => periodOf({ from: "2026-12-01T00:00:00Z", to: "2026-11-01T00:00:00Z" })).toThrow(/after/);
    expect(() => periodOf({ from: "2024-01-01T00:00:00Z", to: "2026-01-01T00:00:00Z" })).toThrow(/at most/);
    expect(periodOf({ from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" }).bucket).toBe("day");
  });
  it("users summary shapes counts, never personal fields", async () => {
    const db = fakeDb({ nebula_users_v: [[{ _id: { b: new Date("2026-11-01"), t: "fan" }, n: 5 }], [{ _id: "fan", n: 5 }], [{ _id: "FR", n: 4 }], [{ _id: "creator", n: 100 }, { _id: "fan", n: 900 }]] });
    const r = await usersSummary(db, periodOf({ from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" }));
    expect(r.signupsByType).toEqual({ fan: 5 });
    expect(r.topCountries).toEqual([{ country: "FR", signups: 4 }]);
    expect(r.allTimeTotals).toEqual({ creator: 100, fan: 900 });
    expect(JSON.stringify(db.seen)).not.toMatch(/email|phone|password|firstName|lastName/);
  });
  it("earnings: totals, payout state and top creators by username only", async () => {
    const db = fakeDb({
      nebula_earnings_v: [
        [{ _id: new Date("2026-11-01"), gross: 100.005, net: 80, siteCommission: 20, sponsorship: 0, n: 2 }],
        [{ _id: "subscription", gross: 100, net: 80, n: 2 }],
        [{ _id: { refund: false, validated: true, paid: true }, net: 50, n: 1 }, { _id: { refund: false, validated: false, paid: false }, net: 30, n: 1 }, { _id: { refund: true }, net: 10, n: 1 }],
        [{ _id: "c1", gross: 100, net: 80, n: 2, u: [{ username: "alice" }] }],
      ],
    });
    const r = await earningsSummary(db, periodOf({ from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" }));
    expect(r.totals).toMatchObject({ gross: 100.01, net: 80, count: 2 });
    expect(r.payoutState.paid).toEqual({ net: 50, count: 1 });
    expect(r.payoutState.pendingValidation).toEqual({ net: 30, count: 1 });
    expect(r.payoutState.refunded).toEqual({ net: 10, count: 1 });
    expect(r.topCreators).toEqual([{ username: "alice", gross: 100, net: 80, earnings: 2 }]);
    expect(Object.keys(r.topCreators[0])).not.toContain("_id");
  });
  it("PostHog: values are bound, never pasted into the query; event names are checked", async () => {
    let body: any;
    const f = (async (_u: string, init: any) => ((body = JSON.parse(init.body)), { ok: true, json: async () => ({ columns: ["d", "n", "users"], results: [["2026-12-01T00:00:00Z", 3, 2]] }) })) as any;
    const r = await productTrend({ host: "https://eu.posthog.com", projectId: "1", apiKey: "k" }, "signup completed", 7, "day", f);
    expect(body.query.query).not.toContain("signup completed");
    expect(body.query.values).toEqual({ event: "signup completed", days: 7 });
    expect(r.series).toEqual([{ at: "2026-12-01", count: 3, users: 2 }]);
    await expect(productTrend({ host: "h", projectId: "1", apiKey: "k" }, "x'); DROP", 7, "day", f)).rejects.toThrow(/event name/);
    await expect(hogql({ host: "h", projectId: "1", apiKey: "k" }, "q", {}, (async () => ({ ok: false, status: 403 })) as any)).rejects.toThrow(/403/);
  });
  it("every metrics procedure needs metrics:read", () => {
    for (const p of ["metrics.users", "metrics.earnings", "metrics.transactions", "metrics.subscriptions", "metrics.productOverview", "metrics.productTrend", "metrics.productEvents"]) expect(requiredScopes(p, {})).toEqual(["metrics:read"]);
  });
});
