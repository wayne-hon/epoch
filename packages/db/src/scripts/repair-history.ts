import { parseArgs } from "node:util";
import { cnMarket, isMarketTradingDay } from "@epoch/core";
import {
  createDatasourceClient,
  DatasourceError,
  getVendor,
  registerBuiltinEndpoints,
  stopFeed,
} from "@epoch/datasource";
import { sql } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { refreshDailyReadModel } from "../repositories/daily-read-model";
import { candles } from "../schema/candles";
import { mapHourlyBars } from "./ingest-hourly";

// Only append holes. Repricing an existing window requires a separate reconciliation.
const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    through: { type: "string" },
    apply: { type: "boolean" },
    hourly: { type: "boolean" },
    limit: { type: "string" },
  },
});
const through = values.through;
if (
  !through ||
  !/^\d{4}-\d\d-\d\d$/.test(through) ||
  new Date(through).toISOString().slice(0, 10) !== through
)
  throw Error("Expected ISO day");
const limit = Number(values.limit ?? 600);
if (!Number.isInteger(limit) || limit < 1 || limit > 6000) throw Error("Invalid limit");
if (
  through >= new Date(Date.now() + 28800000).toISOString().slice(0, 10) ||
  !isMarketTradingDay(new Date(through), cnMarket.definition)
)
  throw Error("Expected a prior trading session");
loadRootEnv();
registerBuiltinEndpoints();
const client = createDatasourceClient();
if (values.apply && getVendor("biying")?.status !== "configured") throw Error("BY unavailable");
const h = await createDatabase({ traceFeeds: !!values.apply });
try {
  const end = Date.parse(through);
  const interval: "1h" | "1d" = values.hourly ? "1h" : "1d";
  const planned = await h.db.all<[string, string, number | null, number | null]>(
    sql`SELECT i.id,i.symbol,max(c.ts),(select close from candles b where b.instrument_id=i.id and b.interval=${interval} order by ts desc limit 1) FROM instruments i LEFT JOIN candles c ON c.instrument_id=i.id AND c.interval=${interval} WHERE i.market='cn' AND i.asset_class='equity' GROUP BY i.id HAVING (max(c.ts) IS NULL AND ${interval}='1d') OR max(c.ts)<${end} ORDER BY i.symbol LIMIT ${limit}`,
  );
  const summary = {
    through,
    interval,
    planned: planned.length,
    attempted: 0,
    updated: 0,
    inserted: 0,
    missing: 0,
    failed: 0,
    quarantined: 0,
  };
  console.log(JSON.stringify(summary));
  if (values.apply)
    for (const [id, symbol, last, prior] of planned) {
      summary.attempted++;
      const from = last
        ? new Date(Math.max(last - 86400000, Date.parse("2022-01-01"))).toISOString().slice(0, 10)
        : new Date(end - 365 * 86400000).toISOString().slice(0, 10);
      try {
        const endpoint = values.hourly ? "cn.equity.minute_bars_biying" : "cn.equity.daily_biying";
        const run = await client.run(
          endpoint,
          {
            symbol,
            from,
            to: through,
            limit: values.hourly ? 1000 : 500,
            ...(values.hourly ? { interval: "60m" } : { adjust: "forward" }),
          },
          { cache: false, timeoutMs: 30000 },
        );
        const payload = run.data as {
          symbol?: string;
          bars: Array<{
            date: string;
            open: number;
            high: number;
            low: number;
            close: number;
            volume: number;
          }>;
        };
        if (!payload.bars?.length) {
          summary.missing++;
          continue;
        }
        if (run.usedId !== endpoint || payload.symbol !== symbol) {
          summary.quarantined++;
          console.log("identity", symbol);
          continue;
        }
        const bars = values.hourly
          ? mapHourlyBars(payload)
          : payload.bars.map((b) => ({ ...b, time: `${b.date}T00:00:00Z` }));
        const fresh = bars.filter(
          (b) =>
            Date.parse(b.time) > (last ?? 0) &&
            b.time.slice(0, 10) <= through &&
            b.time.slice(0, 10) >= from,
        );
        if (!fresh.length) {
          summary.missing++;
          console.log("empty", symbol);
          continue;
        }
        if (
          fresh.some(
            (b, i) =>
              !isMarketTradingDay(new Date(b.time), cnMarket.definition) ||
              b.low > Math.min(b.open, b.close) ||
              b.high < Math.max(b.open, b.close) ||
              b.volume < 0 ||
              !Number.isFinite(Date.parse(b.time)) ||
              !(b.low > 0) ||
              (!values.hourly &&
                Math.abs(b.close / (fresh[i - 1]?.close ?? prior ?? b.close) - 1) > 0.5),
          )
        ) {
          summary.quarantined++;
          console.log("quarantine", symbol);
          continue;
        }
        const inserted = await h.db
          .insert(candles)
          .values(
            fresh.map(({ time, open, high, low, close, volume }) => ({
              instrumentId: id,
              interval,
              ts: new Date(time),
              open,
              high,
              low,
              close,
              volume,
              ingestedAt: new Date(),
            })),
          )
          .onConflictDoNothing()
          .returning({ ts: candles.ts });
        if (inserted.length && interval === "1d") await refreshDailyReadModel(h.db, [id]);
        summary.updated += Number(inserted.length > 0);
        summary.inserted += inserted.length;
      } catch (e) {
        summary.failed++;
        const code = e instanceof DatasourceError ? e.code : "local_error";
        console.log("failed", symbol, code);
        if (stopFeed(e) || code === "local_error") break;
      }
      if (summary.attempted % 50 === 0) console.log(JSON.stringify(summary));
    }
  console.log(JSON.stringify(summary));
  if (summary.failed || summary.quarantined || summary.missing) process.exitCode = 1;
} finally {
  await h.close();
}
