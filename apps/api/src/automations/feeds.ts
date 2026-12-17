import { createHash } from "node:crypto";
import {
  type BiyingFeed,
  biyingFeeds,
  DatasourceError,
  endpointCacheKey,
  endpointRegistry,
  getVendor,
  publicationTime,
  requestTimeout,
} from "@epoch/datasource";
import type { Db } from "@epoch/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { marketData } from "../datasource/client";
import { plans } from "../jobs/plans";

const dayOf = (at: number) => new Date(at + 28800000).toISOString().slice(0, 10);
const byDoc = new Map<number, BiyingFeed>(biyingFeeds.map((f) => [f.doc, f]));
const input = z.strictObject({
  doc: z.number().int(),
  params: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
});
const sample = (feed: BiyingFeed) =>
  feed.doc === 247
    ? { symbol: "600519.SH", limit: 120 }
    : feed.doc === 290
      ? { level: "detail", sector: "TFG板块趋势" }
      : feed.doc === 293
        ? { symbol: "920547.BJ", limit: 5 }
        : endpointRegistry.require(feed.id).sampleParams;
function validated(feed: BiyingFeed, params: Record<string, unknown>) {
  if (!feed.at || JSON.stringify(params).length > 2048) return null;
  const parsed = endpointRegistry.require(feed.id).params.safeParse(params);
  if (!parsed.success) return null;
  const p = parsed.data as Record<string, unknown>;
  if (Object.keys(params).some((k) => !Object.hasOwn(p, k))) return null;
  if (
    (feed.doc === 293 && !String(p.symbol).toUpperCase().endsWith(".BJ")) ||
    (feed.doc === 247 && String(p.symbol).toUpperCase().endsWith(".BJ"))
  )
    return null;
  if ((feed.doc === 290 && p.level !== "detail") || (feed.doc === 289 && p.level !== "primary"))
    return null;
  return p;
}
export async function saveFeed(db: Db, body: unknown, now = Date.now()) {
  const parsed = input.safeParse(body);
  if (!parsed.success) return null;
  const { doc, params, enabled } = parsed.data;
  const feed = byDoc.get(doc);
  if (!feed) return null;
  const values = validated(feed, params);
  if (!values) return null;
  const id = createHash("sha256")
    .update(endpointCacheKey(String(doc), values))
    .digest("hex");
  await db.run(
    sql`INSERT INTO feed_subscriptions(id,doc,params,enabled,updated) VALUES(${id},${doc},${JSON.stringify(values)},${+enabled},${now}) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,updated=excluded.updated WHERE enabled!=excluded.enabled`,
  );
  return id;
}
export async function feedCalendar(db: Db, date: string, canEdit: boolean) {
  const subscriptions = await db.all<[string, number, string, number]>(
    sql`SELECT id,doc,params,enabled FROM feed_subscriptions ORDER BY updated DESC`,
  );
  const feeds = biyingFeeds.map((f) => ({
    ...f,
    provider: "biying",
    due: publicationTime(f, date),
    ttl: endpointRegistry.require(f.id).cacheTtlSec,
    timeout: requestTimeout(f.id),
    sample: canEdit && f.at ? sample(f) : undefined,
    bindings: subscriptions
      .filter((s) => s[1] === f.doc)
      .map(([id, , params, enabled]) => ({
        id,
        enabled: !!enabled,
        params: canEdit ? JSON.parse(params) : undefined,
      })),
  }));
  const other = endpointRegistry
    .ids()
    .map((id) => endpointRegistry.require(id))
    .filter((e) => e.provider !== "biying")
    .map((e) => ({
      id: e.id,
      title: e.title,
      market: e.category,
      provider: e.provider,
      ttl: e.cacheTtlSec,
      timeout: requestTimeout(e.id),
      rule: "demand",
      bindings: [],
    }));
  return {
    canEdit,
    enabled:
      process.env.JOBS_ENABLED !== "0" && (await plans(db)).get("feeds.clock")?.enabled !== false,
    configured: getVendor("biying")?.status === "configured",
    feeds: [...feeds, ...other],
  };
}

/** A unique (subscription, vendor slot) is a durable claim. Never replay a past slot on opt-in. */
export async function tickFeeds(
  db: Db,
  clock = Date.now,
  refresh = marketData.refreshFeed.bind(marketData),
) {
  const now = clock();
  const date = dayOf(now);
  await db.run(
    sql`UPDATE feed_deliveries SET status='failed', reason='interrupted',finished=${now} WHERE status='running' AND started<${now - 15 * 60000}`,
  );
  const active = await db.all<[string, number, string, number]>(
    sql`SELECT id,doc,params,updated FROM feed_subscriptions WHERE enabled=1 ORDER BY updated`,
  );
  for (const [id, doc, raw, updated] of active) {
    const feed = byDoc.get(doc);
    if (!feed) continue;
    const due = publicationTime(feed, date);
    if (due === null || updated > due || now < due || now - due > 7200000) continue;
    const started = clock();
    if (started - due > 7200000) continue;
    const claim = await db.all(
      sql`INSERT OR IGNORE INTO feed_deliveries(subscription,due,started,status) SELECT id,${due},${started},'running' FROM feed_subscriptions WHERE id=${id} AND enabled=1 AND updated=${updated} RETURNING subscription`,
    );
    if (!claim.length) continue;
    let status = "failed",
      reason: string | null = null,
      records = 0;
    try {
      const params = validated(feed, JSON.parse(raw));
      if (!params) throw new DatasourceError("invalid_params", "Invalid feed parameters");
      const result = await refresh(feed.id, params);
      records = result.rows;
      status = !records ? "empty" : result.truncated ? "partial" : "ok";
    } catch (e) {
      reason = e instanceof DatasourceError ? e.code : "failed";
    }
    await db.run(
      sql`UPDATE feed_deliveries SET finished=${clock()},status=${status},records=${records},reason=${reason} WHERE subscription=${id} AND due=${due} AND status='running' AND started=${started}`,
    );
    if (reason === "rate_limited" || reason === "host_blocked" || reason === "upstream_blocked")
      break;
  }
}
export function startFeedScheduler(
  db: Db,
  warn: () => void,
  observe: (work: () => Promise<void>) => Promise<void>,
) {
  if (process.env.JOBS_ENABLED === "0") return () => {};
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    void observe(() => tickFeeds(db))
      .catch(warn)
      .finally(() => {
        busy = false;
      });
  };
  const timer = setInterval(tick, 5000);
  timer.unref();
  tick();
  return () => clearInterval(timer);
}

export async function feedEvents(db: Db, start: number, end: number) {
  const rows = await db.all<
    [number, string, string, string, string, string, number, number, number, number, number]
  >(
    sql`SELECT bucket,endpoint,provider,trigger,run_id,outcome,http,calls,duration,last_at,records FROM feed_trace WHERE bucket>=${start} AND bucket<${end}`,
  );
  const attempts = rows.map(
    ([bucket, id, provider, trigger, job, outcome, http, count, total, at, records]) => {
      const [endpoint, doc] = id.split("#");
      const feed = byDoc.get(Number(doc));
      const key = [bucket, id, trigger, job, outcome, http].join(":");
      return {
        id: key,
        at,
        runId: job || key,
        title: feed?.title ?? endpointRegistry.get(id)?.title ?? id,
        endpoint: endpoint ?? id,
        doc: feed?.doc,
        kind: provider === "system" ? "loop" : "feed",
        provider,
        trigger: job ? "batch" : trigger,
        status: ["ok", "skipped", "empty", "aborted", "partial"].includes(outcome)
          ? outcome
          : "failed",
        reason: outcome,
        http,
        count,
        duration: Math.round(total / count),
        records,
        dataDate: null,
      };
    },
  );
  const runs = await db.all<
    [string, number, number, number | null, string, number, string | null, number]
  >(
    sql`SELECT d.subscription,d.due,d.started,d.finished,d.status,d.records,d.reason,s.doc FROM feed_deliveries d JOIN feed_subscriptions s ON s.id=d.subscription WHERE (started>=${start} AND started<${end}) OR (finished>=${start} AND finished<${end})`,
  );
  const deliveries = runs.flatMap(([id, due, started, finished, status, records, reason, doc]) => {
    const f = byDoc.get(doc);
    const runId = `${id}:${due}`;
    return [started, finished].flatMap((at, i) =>
      at === null || at < start || at >= end
        ? []
        : [
            {
              at,
              id: `${runId}:${i}`,
              runId,
              kind: "subscription",
              title: f?.title ?? String(doc),
              endpoint: f?.id,
              doc,
              trigger: "subscription",
              status: i ? status : "running",
              records: i ? records : 0,
              reason: i ? reason : null,
              duration: i ? at - started : null,
              dataDate: dayOf(due),
            },
          ],
    );
  });
  return [...attempts, ...deliveries];
}
