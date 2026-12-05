// Business metrics and product analytics (server/nebula/metrics.ts). Scope metrics:read for
// every procedure (lib/access/scopes.ts); read-only fixed queries, totals only.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, protectedProcedure } from "../trpc";
import { earningsSummary, metricsDb, periodOf, posthogConfig, productEvents, productOverview, productTrend, subscriptionsSummary, transactionsSummary, usersSummary, EVENT_NAME_RE } from "../nebula/metrics";

const period = z.object({ from: z.string().datetime(), to: z.string().datetime().optional(), bucket: z.enum(["day", "week", "month"]).optional() });
const bad = (e: unknown): never => {
  throw new TRPCError({ code: /configured/.test(String((e as Error).message)) ? "PRECONDITION_FAILED" : "BAD_REQUEST", message: String((e as Error).message ?? e) });
};
const run = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    return bad(e);
  }
};

export const metricsRouter = router({
  users: protectedProcedure.input(period).query(({ input }) => run(async () => usersSummary(await metricsDb(), periodOf(input)))),
  earnings: protectedProcedure.input(period).query(({ input }) => run(async () => earningsSummary(await metricsDb(), periodOf(input)))),
  transactions: protectedProcedure.input(period).query(({ input }) => run(async () => transactionsSummary(await metricsDb(), periodOf(input)))),
  subscriptions: protectedProcedure.input(period).query(({ input }) => run(async () => subscriptionsSummary(await metricsDb(), periodOf(input)))),
  productOverview: protectedProcedure.input(z.object({ days: z.number().int().min(1).max(90).default(30) })).query(({ input }) => run(() => productOverview(posthogConfig(), input.days))),
  productTrend: protectedProcedure
    .input(z.object({ event: z.string().regex(EVENT_NAME_RE), days: z.number().int().min(1).max(180).default(30), interval: z.enum(["day", "week"]).default("day") }))
    .query(({ input }) => run(() => productTrend(posthogConfig(), input.event, input.days, input.interval))),
  productEvents: protectedProcedure.query(() => run(() => productEvents(posthogConfig()))),
});
