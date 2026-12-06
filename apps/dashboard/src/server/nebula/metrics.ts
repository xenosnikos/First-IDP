// Business metrics for Nebula (owner's request, 2026-12-05): users, earnings, transactions,
// subscriptions from the production MongoDB, and product analytics from PostHog. Scope
// `metrics:read`. Fixed, read-only queries only (no free-form database access), totals and
// counts only: no emails, names, phone numbers or payment details. Top-creator lists show the
// public username only. MongoDB: a read-only user (METRICS_MONGO_URI, SM nebula/dashboard),
// secondaries preferred, every query time-boxed. PostHog: a personal API key with query:read.
import { MongoClient, type Db } from "mongodb";

export type Bucket = "day" | "week" | "month";
export type Period = { from: Date; to: Date; bucket: Bucket };

const MAX_DAYS = 400;
const QUERY_MS = 15_000;

/** Validated period: from < to, at most MAX_DAYS, `to` not in the future. */
export function periodOf(input: { from: string; to?: string; bucket?: Bucket }, now = Date.now()): Period {
  const from = new Date(input.from);
  const to = input.to ? new Date(input.to) : new Date(now);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new Error("from/to must be ISO dates");
  if (!(to > from)) throw new Error("`to` must be after `from`");
  if (to.getTime() - from.getTime() > MAX_DAYS * 86_400_000) throw new Error(`at most ${MAX_DAYS} days`);
  return { from, to: new Date(Math.min(to.getTime(), now)), bucket: input.bucket ?? "day" };
}

const UNIT: Record<Bucket, string> = { day: "day", week: "week", month: "month" };
const bucketExpr = (field: string, bucket: Bucket) => ({ $dateTrunc: { date: `$${field}`, unit: UNIT[bucket], timezone: "UTC", ...(bucket === "week" ? { startOfWeek: "monday" } : {}) } });
const day = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);
const money = (n: unknown) => Math.round(Number(n ?? 0) * 100) / 100;

// ── MongoDB ────────────────────────────────────────────────────────────────────────────
let client: MongoClient | null = null;
let clientUri: string | undefined;
export async function metricsDb(uri = process.env.METRICS_MONGO_URI, dbName = process.env.METRICS_MONGO_DB || "moly"): Promise<Db> {
  if (!uri) throw new Error("business metrics are not configured on this Nebula (METRICS_MONGO_URI)");
  // A new URI (password rotated) or a failed connect starts over: a client that failed to log in
  // stays closed ("Topology is closed") and must never be reused.
  if (client && clientUri !== uri) {
    await client.close().catch(() => {});
    client = null;
  }
  if (!client) {
    const c = new MongoClient(uri, { readPreference: "secondaryPreferred", maxPoolSize: 4, serverSelectionTimeoutMS: 10_000, appName: "nebula-metrics" });
    try {
      await c.connect();
    } catch (e) {
      await c.close().catch(() => {});
      throw e;
    }
    c.on("topologyClosed", () => {
      if (client === c) client = null;
    });
    client = c;
    clientUri = uri;
  }
  return client.db(dbName);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
/** Nebula reads read-only views that expose only the fields these queries use (created by
 *  scripts/nebula-metrics-db-setup.sh); the database user can read nothing else. */
export const VIEWS = { users: "nebula_users_v", earnings: "nebula_earnings_v", transactions: "nebula_transactions_v", subscriptions: "nebula_subscriptions_v" } as const;
const agg = (db: Db, coll: string, pipeline: object[]): Promise<Row[]> => db.collection(coll).aggregate<Row>(pipeline, { maxTimeMS: QUERY_MS, allowDiskUse: false }).toArray();

export async function usersSummary(db: Db, p: Period) {
  const range = { createdAt: { $gte: p.from, $lt: p.to } };
  const [series, byType, byCountry, totals] = await Promise.all([
    agg(db, VIEWS.users, [{ $match: range }, { $group: { _id: { b: bucketExpr("createdAt", p.bucket), t: "$type" }, n: { $sum: 1 } } }, { $sort: { "_id.b": 1 } }]),
    agg(db, VIEWS.users, [{ $match: range }, { $group: { _id: "$type", n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
    agg(db, VIEWS.users, [{ $match: range }, { $group: { _id: { $ifNull: ["$country", "unknown"] }, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 15 }]),
    agg(db, VIEWS.users, [{ $match: { type: { $in: ["creator", "fan"] } } }, { $group: { _id: "$type", n: { $sum: 1 } } }]),
  ]);
  return {
    period: { from: day(p.from), to: day(p.to), bucket: p.bucket },
    signupsByType: Object.fromEntries(byType.map((r) => [String(r._id ?? "unknown"), r.n])),
    series: series.map((r) => ({ at: day((r._id as { b: Date }).b), type: String((r._id as { t?: string }).t ?? "unknown"), signups: r.n })),
    topCountries: byCountry.map((r) => ({ country: String(r._id), signups: r.n })),
    allTimeTotals: Object.fromEntries(totals.map((r) => [String(r._id), r.n])),
  };
}

export async function earningsSummary(db: Db, p: Period) {
  const range = { createdAt: { $gte: p.from, $lt: p.to } };
  const sums = { gross: { $sum: "$grossPrice" }, net: { $sum: "$netPrice" }, siteCommission: { $sum: "$siteCommission" }, sponsorship: { $sum: "$sponsorshipCommission" }, n: { $sum: 1 } };
  const [series, bySource, state, topCreators] = await Promise.all([
    agg(db, VIEWS.earnings, [{ $match: { ...range, isRefund: { $ne: true } } }, { $group: { _id: bucketExpr("createdAt", p.bucket), ...sums } }, { $sort: { _id: 1 } }]),
    agg(db, VIEWS.earnings, [{ $match: { ...range, isRefund: { $ne: true } } }, { $group: { _id: "$sourceType", ...sums } }, { $sort: { gross: -1 } }]),
    agg(db, VIEWS.earnings, [{ $match: range }, { $group: { _id: { refund: "$isRefund", validated: "$isValidate", paid: "$isPaid" }, net: { $sum: "$netPrice" }, n: { $sum: 1 } } }]),
    agg(db, VIEWS.earnings, [
      { $match: { ...range, isRefund: { $ne: true } } },
      { $group: { _id: "$creatorId", net: { $sum: "$netPrice" }, gross: { $sum: "$grossPrice" }, n: { $sum: 1 } } },
      { $sort: { gross: -1 } },
      { $limit: 10 },
      { $lookup: { from: VIEWS.users, localField: "_id", foreignField: "_id", as: "u", pipeline: [{ $project: { _id: 0, username: 1 } }] } },
    ]),
  ]);
  const pick = (f: (k: { refund?: boolean; validated?: boolean; paid?: boolean }) => boolean) =>
    state.filter((r) => f(r._id as never)).reduce((a, r) => ({ net: money(a.net + Number(r.net ?? 0)), count: a.count + Number(r.n) }), { net: 0, count: 0 });
  return {
    period: { from: day(p.from), to: day(p.to), bucket: p.bucket },
    totals: series.reduce((a, r) => ({ gross: money(a.gross + Number(r.gross)), net: money(a.net + Number(r.net)), siteCommission: money(a.siteCommission + Number(r.siteCommission)), sponsorship: money(a.sponsorship + Number(r.sponsorship)), count: a.count + Number(r.n) }), { gross: 0, net: 0, siteCommission: 0, sponsorship: 0, count: 0 }),
    series: series.map((r) => ({ at: day(r._id), gross: money(r.gross), net: money(r.net), siteCommission: money(r.siteCommission), count: r.n })),
    bySource: bySource.map((r) => ({ source: String(r._id ?? "unknown"), gross: money(r.gross), net: money(r.net), count: r.n })),
    payoutState: {
      paid: pick((k) => !k.refund && !!k.paid),
      validatedUnpaid: pick((k) => !k.refund && !!k.validated && !k.paid),
      pendingValidation: pick((k) => !k.refund && !k.validated),
      refunded: pick((k) => !!k.refund),
    },
    topCreators: topCreators.map((r) => ({ username: ((r.u as Array<{ username?: string }>)?.[0]?.username) ?? null, gross: money(r.gross), net: money(r.net), earnings: r.n })),
  };
}

export async function transactionsSummary(db: Db, p: Period) {
  const range = { createdAt: { $gte: p.from, $lt: p.to } };
  const [byType, series, byGateway] = await Promise.all([
    agg(db, VIEWS.transactions, [{ $match: range }, { $group: { _id: { type: "$type", status: "$status" }, amount: { $sum: "$totalPrice" }, n: { $sum: 1 } } }, { $sort: { amount: -1 } }]),
    agg(db, VIEWS.transactions, [{ $match: { ...range, status: "success" } }, { $group: { _id: bucketExpr("createdAt", p.bucket), amount: { $sum: "$totalPrice" }, n: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    agg(db, VIEWS.transactions, [{ $match: { ...range, status: "success" } }, { $group: { _id: "$paymentGateway", amount: { $sum: "$totalPrice" }, n: { $sum: 1 } } }, { $sort: { amount: -1 } }]),
  ]);
  const rows = byType.map((r) => ({ type: String((r._id as { type?: string }).type ?? "unknown"), status: String((r._id as { status?: string }).status ?? "unknown"), amount: money(r.amount), count: r.n }));
  const success = rows.filter((r) => r.status === "success");
  return {
    period: { from: day(p.from), to: day(p.to), bucket: p.bucket },
    successTotal: { amount: money(success.reduce((a, r) => a + r.amount, 0)), count: success.reduce((a, r) => a + Number(r.count), 0) },
    byTypeAndStatus: rows,
    successByGateway: byGateway.map((r) => ({ gateway: String(r._id ?? "unknown"), amount: money(r.amount), count: r.n })),
    series: series.map((r) => ({ at: day(r._id), amount: money(r.amount), count: r.n })),
  };
}

export async function subscriptionsSummary(db: Db, p: Period, now = new Date()) {
  const [active, started, ended, byType] = await Promise.all([
    db.collection(VIEWS.subscriptions).countDocuments({ expiredAt: { $gte: now } }, { maxTimeMS: QUERY_MS }),
    agg(db, VIEWS.subscriptions, [{ $match: { createdAt: { $gte: p.from, $lt: p.to } } }, { $group: { _id: bucketExpr("createdAt", p.bucket), n: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    agg(db, VIEWS.subscriptions, [{ $match: { expiredAt: { $gte: p.from, $lt: p.to < now ? p.to : now } } }, { $group: { _id: bucketExpr("expiredAt", p.bucket), n: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    agg(db, VIEWS.subscriptions, [{ $match: { expiredAt: { $gte: now } } }, { $group: { _id: "$subscriptionType", n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
  ]);
  return {
    period: { from: day(p.from), to: day(p.to), bucket: p.bucket },
    activeNow: active,
    activeByPlan: Object.fromEntries(byType.map((r) => [String(r._id ?? "unknown"), r.n])),
    newInPeriod: started.reduce((a, r) => a + Number(r.n), 0),
    expiredInPeriod: ended.reduce((a, r) => a + Number(r.n), 0),
    series: started.map((r) => ({ at: day(r._id), started: r.n, expired: Number(ended.find((e) => day(e._id) === day(r._id))?.n ?? 0) })),
  };
}

// ── PostHog ────────────────────────────────────────────────────────────────────────────
export type PostHogConfig = { host: string; projectId: string; apiKey: string };
export function posthogConfig(env: NodeJS.ProcessEnv = process.env): PostHogConfig {
  const host = (env.POSTHOG_HOST || "https://eu.posthog.com").replace(/\/+$/, "");
  if (!env.POSTHOG_PROJECT_ID || !env.POSTHOG_API_KEY) throw new Error("product analytics are not configured on this Nebula (POSTHOG_PROJECT_ID / POSTHOG_API_KEY)");
  return { host, projectId: env.POSTHOG_PROJECT_ID, apiKey: env.POSTHOG_API_KEY };
}

type Fetch = typeof fetch;

/** One HogQL query with bound values (never string-built from input). Rows capped. */
export async function hogql(cfg: PostHogConfig, query: string, values: Record<string, unknown>, f: Fetch = fetch): Promise<{ columns: string[]; rows: unknown[][] }> {
  const r = await f(`${cfg.host}/api/projects/${encodeURIComponent(cfg.projectId)}/query/`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ query: { kind: "HogQLQuery", query, values }, name: "nebula-metrics" }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`PostHog answered ${r.status}`);
  const body = (await r.json()) as { columns?: string[]; results?: unknown[][] };
  return { columns: body.columns ?? [], rows: (body.results ?? []).slice(0, 500) };
}

export const EVENT_NAME_RE = /^[A-Za-z0-9_$:. \-/]{1,120}$/;

export async function productOverview(cfg: PostHogConfig, days: number, f: Fetch = fetch) {
  const [active, top] = await Promise.all([
    hogql(cfg, "SELECT toStartOfDay(timestamp) AS d, uniq(person_id) AS users, count() AS events FROM events WHERE timestamp > now() - toIntervalDay({days}) GROUP BY d ORDER BY d", { days }, f),
    hogql(cfg, "SELECT event, count() AS n, uniq(person_id) AS users FROM events WHERE timestamp > now() - toIntervalDay({days}) GROUP BY event ORDER BY n DESC LIMIT 25", { days }, f),
  ]);
  return {
    days,
    dailyActive: active.rows.map(([d, users, events]) => ({ at: day(String(d)), users, events })),
    topEvents: top.rows.map(([event, n, users]) => ({ event, count: n, users })),
  };
}

export async function productTrend(cfg: PostHogConfig, event: string, days: number, interval: "day" | "week", f: Fetch = fetch) {
  if (!EVENT_NAME_RE.test(event)) throw new Error("not an event name");
  const trunc = interval === "week" ? "toStartOfWeek(timestamp, 1)" : "toStartOfDay(timestamp)";
  const r = await hogql(cfg, `SELECT ${trunc} AS d, count() AS n, uniq(person_id) AS users FROM events WHERE event = {event} AND timestamp > now() - toIntervalDay({days}) GROUP BY d ORDER BY d`, { event, days }, f);
  return { event, days, interval, series: r.rows.map(([d, n, users]) => ({ at: day(String(d)), count: n, users })) };
}

export async function productEvents(cfg: PostHogConfig, f: Fetch = fetch) {
  const r = await f(`${cfg.host}/api/projects/${encodeURIComponent(cfg.projectId)}/event_definitions/?limit=300&ordering=-volume_30_day`, { headers: { authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`PostHog answered ${r.status}`);
  const body = (await r.json()) as { results?: Array<{ name: string; volume_30_day?: number | null; last_seen_at?: string | null }> };
  return { events: (body.results ?? []).map((e) => ({ name: e.name, volume30d: e.volume_30_day ?? null, lastSeen: e.last_seen_at ?? null })) };
}
