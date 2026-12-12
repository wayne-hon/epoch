/**
 * 每日增量日线入库（收盘后由 `jobs` 数据面调用）。
 *
 * 与 `backfill:all` 的区别：
 * - `backfill:all` 是**一次性全窗口**回补（2022 起、可续跑），
 * - 本脚本是**每日增量**：对每只标的只取「库里最新一根之后的窗口」（默认回看 15 天，
 *   覆盖停牌/补录），因此单次请求量小、失败代价低，适合每天定时跑。
 *
 * 口径（docs/design/performance.md、docs/design/jobs.md）：
 * - 覆盖 equity + index：指数日线同样每天更新，否则首页 asOf 与指数卡片会停在旧日期；
 * - 日线默认走必盈（`INGEST_DAILY_ENDPOINT=cn.equity.daily_biying`，前复权），
 *   与回补同一来源，避免复权基准混用；
 * - 写入统一走 `writeBars`（upsert + 物化读模型增量刷新）；
 * - 质量门沿用 `withoutImplausibleBars`，异常 bar 丢弃并计数；
 * - 严格串行 + 间隔（主机治理器本身 500ms 串行），失败逐标的记录、不中断全局；
 * - 结束时打印 JSON 摘要，供 jobs 账本记录。
 *
 * 用法：
 *
 * ```text
 * DATASOURCE_DAILY_BUDGET=12000 pnpm --filter @epoch/db ingest:daily
 * pnpm --filter @epoch/db ingest:daily -- --lookback-days 30 --limit 50 --dry-run
 * ```
 */

import { parseArgs } from "node:util";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { findInstrumentBySymbol } from "../repositories/instruments";
import { candles, type NewCandleRow } from "../schema/candles";
import { instruments } from "../schema/instruments";
import type { Db } from "../types";
import { withoutImplausibleBars } from "./data-quality";
import { diffBars, writeBars } from "./ingest";
import { fetchDailyBarsViaDatasource } from "./ingest-datasource";

process.env.INGEST_DAILY_ENDPOINT ??= "cn.equity.daily_biying";

const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_LOOKBACK_DAYS = 15;

interface Options {
  lookbackDays: number;
  limit: number;
  dryRun: boolean;
  json: boolean;
  timeoutMs: number;
}

interface Summary {
  symbols: number;
  attempted: number;
  updated: number;
  unchanged: number;
  failed: number;
  anomaliesDropped: number;
  insertedBars: number;
  newestDataDate: string | null;
  durationMs: number;
  failures: Array<{ symbol: string; reason: string }>;
}

function parseCli(argv: readonly string[]): Options {
  const { values } = parseArgs({
    args: argv.filter((entry) => entry !== "--"),
    options: {
      "lookback-days": { type: "string" },
      limit: { type: "string" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
      timeout: { type: "string" },
    },
    allowPositionals: false,
  });
  return {
    lookbackDays:
      values["lookback-days"] === undefined
        ? DEFAULT_LOOKBACK_DAYS
        : Number(values["lookback-days"]),
    limit: values.limit === undefined ? 0 : Number(values.limit),
    dryRun: values["dry-run"] === true,
    json: values.json === true,
    timeoutMs: values.timeout === undefined ? 30_000 : Number(values.timeout),
  };
}

/** Newest stored daily bar per instrument, as a symbol → epoch-ms map. */
async function newestBarsBySymbol(db: Db): Promise<Map<string, number>> {
  const rows = await db.all<unknown[]>(sql`
    SELECT i.symbol, MAX(c.ts) AS newest
    FROM ${instruments} i
    JOIN ${candles} c ON c.instrument_id = i.id AND c.interval = '1d'
    WHERE i.market = 'cn' AND i.asset_class IN ('equity', 'index')
    GROUP BY i.symbol
  `);
  const map = new Map<string, number>();
  for (const row of rows) {
    const symbol = String(row[0] ?? "");
    const newest = Number(row[1]);
    if (symbol.length > 0 && Number.isFinite(newest)) map.set(symbol, newest);
  }
  return map;
}

async function cnSymbols(db: Db): Promise<string[]> {
  const rows = await db
    .select({ symbol: instruments.symbol })
    .from(instruments)
    .where(and(eq(instruments.market, "cn"), inArray(instruments.assetClass, ["equity", "index"])))
    .orderBy(instruments.symbol);
  return rows.map((row) => row.symbol);
}

async function main(): Promise<void> {
  loadRootEnv();
  const options = parseCli(process.argv.slice(2));
  const startedAt = Date.now();
  const handle = await createDatabase({ url: "sqlite://.data/epoch.sqlite", migrate: false });

  const summary: Summary = {
    symbols: 0,
    attempted: 0,
    updated: 0,
    unchanged: 0,
    failed: 0,
    anomaliesDropped: 0,
    insertedBars: 0,
    newestDataDate: null,
    durationMs: 0,
    failures: [],
  };

  try {
    let symbols = await cnSymbols(handle.db);
    if (options.limit > 0) symbols = symbols.slice(0, options.limit);
    summary.symbols = symbols.length;
    const newest = await newestBarsBySymbol(handle.db);
    const to = new Date();
    const now = Date.now();

    for (const [index, symbol] of symbols.entries()) {
      const newestTs = newest.get(symbol);
      const from =
        newestTs === undefined
          ? new Date(now - 400 * DAY_MS)
          : new Date(Math.max(0, newestTs - options.lookbackDays * DAY_MS));
      summary.attempted += 1;
      try {
        const fetch = await fetchDailyBarsViaDatasource(symbol, from, to, {
          timeoutMs: options.timeoutMs,
          log: () => {},
        });
        const quality = withoutImplausibleBars(fetch.bars);
        summary.anomaliesDropped += quality.dropped.length;
        const instrument = await findInstrumentBySymbol(handle.db, symbol);
        if (instrument === null) throw new Error("instrument row missing");

        const stored = await handle.db
          .select()
          .from(candles)
          .where(and(eq(candles.instrumentId, instrument.id), eq(candles.interval, "1d")));
        const diff = diffBars(stored, quality.kept, instrument.id, "1d");
        summary.insertedBars += diff.inserted;
        if (diff.pending.length === 0) {
          summary.unchanged += 1;
        } else {
          if (!options.dryRun) {
            await writeBars(handle.db, diff.pending as NewCandleRow[], () => {});
          }
          summary.updated += 1;
        }
        const latest = quality.kept.at(-1)?.time.slice(0, 10) ?? null;
        if (
          latest !== null &&
          (summary.newestDataDate === null || latest > summary.newestDataDate)
        ) {
          summary.newestDataDate = latest;
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        summary.failed += 1;
        summary.failures.push({ symbol, reason });
        if (summary.failures.length <= 20)
          console.error(`[ingest:daily] FAIL ${symbol}: ${reason}`);
      }
      if ((index + 1) % 200 === 0) {
        console.log(
          `[ingest:daily] ${index + 1}/${symbols.length} updated=${summary.updated} ` +
            `unchanged=${summary.unchanged} failed=${summary.failed}`,
        );
      }
    }

    summary.durationMs = Date.now() - startedAt;
    console.log(
      `[ingest:daily] done symbols=${summary.symbols} attempted=${summary.attempted} ` +
        `updated=${summary.updated} unchanged=${summary.unchanged} failed=${summary.failed} ` +
        `bars=${summary.insertedBars} anomalies=${summary.anomaliesDropped} ` +
        `dataDate=${summary.newestDataDate ?? "-"} ${Math.round(summary.durationMs / 1000)}s` +
        (options.dryRun ? " (dry-run)" : ""),
    );
    if (options.json) console.log(JSON.stringify(summary));
    if (summary.failed > 0 && summary.updated === 0) process.exitCode = 1;
  } finally {
    await handle.close();
  }
}

await main();
