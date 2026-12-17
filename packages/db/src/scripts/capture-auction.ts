/**
 * 集合竞价留痕采集（`auction_prints`）。
 *
 * 默认使用最新逐笔。--date 只允许历史闭市日，按真实采集时刻补缺，不覆盖已留痕的场次。抽出两个撮合时点
 * （09:25 开盘竞价、15:00 收盘竞价）的价与量，幂等 upsert 入库。
 *
 * **只采集股票（asset_class = equity）**：
 * - 指数没有单一竞价逐笔（指数开盘价是成分股撮合的结果）；
 * - 逐笔路径只接受裸 6 位码，`000001.SH`（上证指数）与 `000001.SZ`（平安银行）
 *   裸码相同，厂商会按前缀解析成 SZ 股票——把股票竞价写进指数是错误数据。
 *   2026-12-10 全市场采集中实测到 `000001.SH` / `000688.SH` 被写入股票竞价，
 *   已删除并在此收窄范围。
 *
 * 数据口径（与 `cn.equity.ticks_biying` 的解析器一致）：
 * - 开盘：09:25 的撮合记录，绝不用此前的指示量替代；
 * - 收盘：`15:00:00–15:00:59` 的撮合行（15:05+ 的盘后固定价格不算）；
 * - 金额不落库：厂商没有竞价成交额，`price × volume` 是估算，不进数据库。
 *
 * 用法：
 *
 * ```text
 * DATASOURCE_DAILY_BUDGET=12000 pnpm --filter @epoch/db capture:auction
 * pnpm --filter @epoch/db capture:auction -- --limit 50 --json
 * pnpm --filter @epoch/db capture:auction -- --symbols 601857.SH,600519.SH
 * ```
 */

import { parseArgs } from "node:util";
import { cnMarket, isMarketTradingDay } from "@epoch/core";
import {
  BIYING_TICKS_ARCHIVE_START,
  BROKER_BOOK_ID,
  BROKER_BOOK_LIMIT,
  createDatasourceClient,
  type DatasourceClient,
  DatasourceError,
  registerBuiltinEndpoints,
  stopFeed,
} from "@epoch/datasource";
import { and, eq, sql } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { storeBrokerOpening, upsertAuctionPrints } from "../repositories/auction";
import { getFeaturedWatchlist } from "../repositories/watchlists";
import { auctionPrints } from "../schema/auction";
import { instruments } from "../schema/instruments";
import type { Db } from "../types";

const ENDPOINT = "cn.equity.ticks_biying";
const DEFAULT_LIMIT = 0;
const HEARTBEAT_EVERY = 200;

interface Options {
  symbols: string[];
  limit: number;
  dryRun: boolean;
  json: boolean;
  timeoutMs: number;
  /** Use the featured watchlist instead of the full market (intraday runs). */
  featured: boolean;
  date?: string;
}

interface AuctionPayload {
  date: string;
  auction: {
    open?: { time: string; price: number; volume: number };
    close?: { time: string; price: number; volume: number };
    /** 09:15–09:25 指示性序列（ts=0 行；volume 是累计可成交量）。 */
    openCurve?: Array<{ time: string; price: number; volume: number }>;
  };
}

interface Summary {
  symbols: number;
  attempted: number;
  capturedOpen: number;
  capturedClose: number;
  missing: number;
  /** Vendor has no tick tape for this instrument (e.g. SZSE indices answer with an object). */
  unsupported: number;
  failed: number;
  dates: Record<string, number>;
  durationMs: number;
  failures: Array<{ symbol: string; reason: string }>;
}

function parseCli(argv: readonly string[]): Options {
  const { values } = parseArgs({
    args: argv.filter((entry) => entry !== "--"),
    options: {
      symbols: { type: "string" },
      date: { type: "string" },
      limit: { type: "string" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
      featured: { type: "boolean" },
      timeout: { type: "string" },
    },
    allowPositionals: false,
  });
  const symbols =
    values.symbols === undefined
      ? []
      : values.symbols
          .split(",")
          .map((symbol) => symbol.trim().toUpperCase())
          .filter((symbol) => symbol.length > 0);
  return {
    symbols,
    limit: values.limit === undefined ? DEFAULT_LIMIT : Number(values.limit),
    dryRun: values["dry-run"] === true,
    json: values.json === true,
    featured: values.featured === true,
    date: values.date,
    timeoutMs: values.timeout === undefined ? 30_000 : Number(values.timeout),
  };
}

async function cnUniverse(db: Db, options: Options): Promise<string[]> {
  if (options.symbols.length > 0) return options.symbols;
  if (options.featured) {
    const featured = await getFeaturedWatchlist(db, "cn");
    const symbols = featured?.symbols ?? [];
    return options.limit > 0 ? symbols.slice(0, options.limit) : symbols;
  }
  const rows = await db
    .select({ symbol: instruments.symbol })
    .from(instruments)
    .where(and(eq(instruments.market, "cn"), eq(instruments.assetClass, "equity")))
    .orderBy(instruments.symbol);
  const symbols = rows.map((row) => row.symbol);
  return options.limit > 0 ? symbols.slice(0, options.limit) : symbols;
}

async function instrumentIds(db: Db): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: instruments.id, symbol: instruments.symbol })
    .from(instruments)
    .where(and(eq(instruments.market, "cn"), eq(instruments.assetClass, "equity")));
  return new Map(rows.map((row) => [row.symbol, row.id]));
}

function resolveClient(): DatasourceClient {
  registerBuiltinEndpoints();
  return createDatasourceClient();
}

async function main(): Promise<void> {
  loadRootEnv();
  process.env.DATASOURCE_DAILY_BUDGET ??= "12000";
  const options = parseCli(process.argv.slice(2));
  if (options.date !== undefined && !options.date) throw Error("Invalid archive date");
  const startedAt = Date.now();
  const target = options.date ?? process.env.EPOCH_AUCTION_TARGET;
  if (
    options.date &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(options.date) ||
      new Date(options.date).toISOString().slice(0, 10) !== options.date ||
      options.date < BIYING_TICKS_ARCHIVE_START ||
      options.date >= new Date(Date.now() + 28800000).toISOString().slice(0, 10) ||
      !isMarketTradingDay(new Date(options.date), cnMarket.definition))
  )
    throw Error("Expected an archived trading day");
  const handle = await createDatabase({ migrate: false, traceFeeds: !!options.date });

  const summary: Summary = {
    symbols: 0,
    attempted: 0,
    capturedOpen: 0,
    capturedClose: 0,
    missing: 0,
    unsupported: 0,
    failed: 0,
    dates: {},
    durationMs: 0,
    failures: [],
  };

  try {
    const client = resolveClient();
    const start = target ? Date.parse(`${target}T09:25:00+08:00`) : 0;
    if (
      target &&
      !options.date &&
      options.featured &&
      startedAt >= start &&
      startedAt < start + 300000 &&
      !options.dryRun
    ) {
      const r = await client.run(
        BROKER_BOOK_ID,
        { limit: BROKER_BOOK_LIMIT },
        { timeoutMs: 20000 },
      );
      const data = r.data as { rows: unknown[]; truncated: boolean };
      if (data.truncated || !Array.isArray(data.rows)) throw Error("Incomplete broker book");
      const saved = await storeBrokerOpening(handle.db, data.rows, target, Date.now());
      console.log(
        `[auction:receipt] ${JSON.stringify({ date: target, open: saved.observed, close: 0 })}`,
      );
      if (saved.observed < 1000 || saved.observed < saved.universe * 0.9) process.exitCode = 1;
      return;
    }
    let symbols = await cnUniverse(handle.db, { ...options, limit: 0 });
    const idBySymbol = await instrumentIds(handle.db);
    if (options.date) {
      const complete = new Set(
        (
          await handle.db.all<[string]>(
            sql`SELECT instrument_id FROM auction_prints WHERE date=${options.date} GROUP BY instrument_id HAVING count(*)=2`,
          )
        ).map((r) => r[0]),
      );
      symbols = symbols.filter((s) => !complete.has(idBySymbol.get(s) ?? ""));
    }
    if (options.limit > 0) symbols = symbols.slice(0, options.limit);
    summary.symbols = symbols.length;

    for (const [index, symbol] of symbols.entries()) {
      const instrumentId = idBySymbol.get(symbol);
      if (instrumentId === undefined) {
        // Indices (or unknown symbols) have no stock tick tape; not a failure.
        summary.unsupported += 1;
        continue;
      }
      summary.attempted += 1;
      try {
        const run = await client.run(
          ENDPOINT,
          { symbol, ...(options.date ? { date: options.date } : {}) },
          { timeoutMs: options.timeoutMs },
        );
        const payload = run.data as AuctionPayload;
        if (
          typeof payload?.date !== "string" ||
          payload.auction === undefined ||
          (target && payload.date !== target)
        ) {
          summary.missing += 1;
          continue;
        }
        const prints = [];
        if (
          payload.auction.open !== undefined &&
          /^09:25:[0-5]\d$/.test(payload.auction.open.time)
        ) {
          prints.push({
            instrumentId,
            date: payload.date,
            session: "open" as const,
            time: payload.auction.open.time,
            price: payload.auction.open.price,
            volume: payload.auction.open.volume,
            source: "biying",
            ...(payload.auction.openCurve === undefined || payload.auction.openCurve.length === 0
              ? {}
              : { curve: JSON.stringify(payload.auction.openCurve) }),
          });
        }
        if (
          payload.auction.close !== undefined &&
          /^15:00:[0-5]\d$/.test(payload.auction.close.time)
        ) {
          prints.push({
            instrumentId,
            date: payload.date,
            session: "close" as const,
            time: payload.auction.close.time,
            price: payload.auction.close.price,
            volume: payload.auction.close.volume,
            source: "biying",
          });
        }
        if (prints.length === 0) {
          summary.missing += 1;
          continue;
        }
        if (!options.dryRun) {
          if (options.date) {
            await handle.db
              .insert(auctionPrints)
              .values(
                prints.map((p) => ({ ...p, source: "biying.archive", capturedAt: new Date() })),
              )
              .onConflictDoNothing();
          } else await upsertAuctionPrints(handle.db, prints);
        }
        if (prints.some((p) => p.session === "open")) summary.capturedOpen += 1;
        if (prints.some((p) => p.session === "close")) summary.capturedClose += 1;
        summary.dates[payload.date] = (summary.dates[payload.date] ?? 0) + 1;
      } catch (error) {
        const reason =
          error instanceof DatasourceError
            ? `${error.code}${error.httpStatus ? ` HTTP ${error.httpStatus}` : ""}`
            : "capture_error";
        summary.failed += 1;
        summary.failures.push({ symbol, reason });
        if (summary.failures.length <= 20) {
          console.error(`[auction] FAIL ${symbol}: ${reason}`);
        }
        if (stopFeed(error) || (summary.attempted >= 10 && summary.failed === summary.attempted)) {
          process.exitCode = 1;
          break;
        }
      }
      if ((index + 1) % HEARTBEAT_EVERY === 0) {
        console.log(
          `[auction] ${index + 1}/${symbols.length} open=${summary.capturedOpen} close=${summary.capturedClose} failed=${summary.failed}`,
        );
      }
    }

    summary.durationMs = Date.now() - startedAt;
    console.log(
      `[auction] done symbols=${summary.symbols} attempted=${summary.attempted} ` +
        `open=${summary.capturedOpen} close=${summary.capturedClose} missing=${summary.missing} unsupported=${summary.unsupported} failed=${summary.failed} ` +
        `dates=${JSON.stringify(summary.dates)} ${Math.round(summary.durationMs / 1000)}s` +
        (options.dryRun ? " (dry-run)" : ""),
    );
    if (options.json)
      console.log(JSON.stringify({ ...summary, failures: summary.failures.slice(0, 20) }));
    if (target && !options.dryRun)
      console.log(
        `[auction:receipt] ${JSON.stringify({ date: target, open: summary.capturedOpen, close: summary.capturedClose })}`,
      );
    if (summary.failed > 0 && summary.capturedOpen === 0) process.exitCode = 1;
  } finally {
    await handle.close();
  }
}

await main();
