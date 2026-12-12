/**
 * 集合竞价留痕采集（`auction_prints`）。
 *
 * 必盈逐笔接口只返回**最新交易日**（`?date=` 被忽略、路径式历史 502），历史竞价
 * 只能按日累积。本脚本每天收盘后跑一次：对每只标的请求逐笔，抽出两个撮合时点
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
 * - 开盘：`ts=0` 竞价行的最后一条（累计量的终值 = 竞价成交量）；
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
import {
  createDatasourceClient,
  type DatasourceClient,
  registerBuiltinEndpoints,
} from "@epoch/datasource";
import { and, eq } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { upsertAuctionPrints } from "../repositories/auction";
import { getFeaturedWatchlist } from "../repositories/watchlists";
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
  const startedAt = Date.now();
  const handle = await createDatabase({ url: "sqlite://.data/epoch.sqlite", migrate: false });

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
    const symbols = await cnUniverse(handle.db, options);
    const idBySymbol = await instrumentIds(handle.db);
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
        const run = await client.run(ENDPOINT, { symbol }, { timeoutMs: options.timeoutMs });
        const payload = run.data as AuctionPayload;
        if (typeof payload?.date !== "string" || payload.auction === undefined) {
          summary.missing += 1;
          continue;
        }
        const prints = [];
        if (payload.auction.open !== undefined) {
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
        if (payload.auction.close !== undefined) {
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
        if (!options.dryRun) await upsertAuctionPrints(handle.db, prints);
        if (payload.auction.open !== undefined) summary.capturedOpen += 1;
        if (payload.auction.close !== undefined) summary.capturedClose += 1;
        summary.dates[payload.date] = (summary.dates[payload.date] ?? 0) + 1;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (reason.includes("got object")) {
          // The vendor answers some instruments (SZSE indices) with an error
          // object instead of a tick array: a coverage gap, not a failure.
          summary.unsupported += 1;
          continue;
        }
        summary.failed += 1;
        summary.failures.push({ symbol, reason });
        if (summary.failures.length <= 20) {
          console.error(`[auction] FAIL ${symbol}: ${reason}`);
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
    if (options.json) console.log(JSON.stringify(summary));
    if (summary.failed > 0 && summary.capturedOpen === 0) process.exitCode = 1;
  } finally {
    await handle.close();
  }
}

await main();
