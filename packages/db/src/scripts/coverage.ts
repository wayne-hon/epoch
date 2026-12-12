/**
 * 数据覆盖报告（数据治理的一部分）。
 *
 * 回答四个问题，全部直接查库、不联网：
 *
 * 1. **覆盖**：每个市场有多少标的、多少根日线、时间范围；
 * 2. **质量**：多少根 bar 是不可能的行情（单日 >50%，A 股各板涨跌停 10/20/30%）；
 * 3. **新鲜度**：多少标的的最新 bar 已经过期（默认 30 天）；
 * 4. **成本**：SQLite 文件大小、平均每标的 bar 数。
 *
 * 用法：
 *
 * ```text
 * pnpm --filter @epoch/db coverage
 * pnpm --filter @epoch/db coverage -- --stale-days 10 --json
 * ```
 */

import { statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { and, asc, eq } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { candles } from "../schema/candles";
import { instruments } from "../schema/instruments";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

const ONE_DAY = "1d" as const;
/** Same impossibility threshold the ingest guard uses. */
const SUSPICIOUS_MOVE = 0.5;

function repoRoot(): string {
  let directory = resolve(process.cwd());
  for (;;) {
    if (existsSync(resolve(directory, "pnpm-workspace.yaml"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return resolve(process.cwd());
    directory = parent;
  }
}

function existsSync(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

interface Coverage {
  generatedAt: string;
  staleDays: number;
  dbBytes: number;
  markets: Array<{
    market: string;
    instruments: number;
    withBars: number;
    bars: number;
    first: string | null;
    last: string | null;
    averageBars: number;
    fullWindow: number;
    partial: number;
    empty: number;
    /** Symbols with zero daily bars (capped list, for the report). */
    emptySymbols: string[];
    stale: number;
    suspiciousBars: number;
  }>;
}

async function instrumentBars(
  db: Db,
  instrumentId: string,
): Promise<{ ts: Date; close: number }[]> {
  return db
    .select({ ts: candles.ts, close: candles.close })
    .from(candles)
    .where(and(eq(candles.instrumentId, instrumentId), eq(candles.interval, ONE_DAY)))
    .orderBy(asc(candles.ts));
}

async function buildCoverage(db: Db, staleDays: number, nowMs: number): Promise<Coverage> {
  const rows = await db.select().from(instruments);
  const byMarket = new Map<string, Coverage["markets"][number]>();
  /** A symbol is "full" when it has at least this many 2022→today sessions. */
  const FULL_WINDOW_BARS = 900;
  const staleCutoff = nowMs - staleDays * 24 * 60 * 60 * 1_000;

  for (const row of rows) {
    const entry = byMarket.get(row.market) ?? {
      market: row.market,
      instruments: 0,
      withBars: 0,
      bars: 0,
      first: null,
      last: null,
      averageBars: 0,
      fullWindow: 0,
      partial: 0,
      empty: 0,
      emptySymbols: [],
      stale: 0,
      suspiciousBars: 0,
    };
    entry.instruments += 1;
    byMarket.set(row.market, entry);

    // Only daily bars matter for coverage; hourly series would double-count.
    const bars = await instrumentBars(db, row.id);
    if (bars.length === 0) {
      entry.empty += 1;
      if (entry.emptySymbols.length < 20) entry.emptySymbols.push(row.symbol);
      continue;
    }
    entry.withBars += 1;
    entry.bars += bars.length;
    const first = bars[0];
    const last = bars.at(-1);
    if (first !== undefined) {
      const date = toIsoString(first.ts);
      if (entry.first === null || date < entry.first) entry.first = date;
    }
    if (last !== undefined) {
      const date = toIsoString(last.ts);
      if (entry.last === null || date > entry.last) entry.last = date;
      if (last.ts.getTime() < staleCutoff) entry.stale += 1;
    }
    if (bars.length >= FULL_WINDOW_BARS) entry.fullWindow += 1;
    else entry.partial += 1;
    for (let index = 1; index < bars.length; index += 1) {
      const previous = bars[index - 1];
      const current = bars[index];
      if (previous === undefined || current === undefined) continue;
      if (!(previous.close > 0)) continue;
      if (Math.abs(current.close / previous.close - 1) > SUSPICIOUS_MOVE) {
        entry.suspiciousBars += 1;
      }
    }
  }

  const markets = [...byMarket.values()]
    .map((entry) => ({
      ...entry,
      averageBars: entry.withBars === 0 ? 0 : Math.round(entry.bars / entry.withBars),
    }))
    .sort((left, right) => left.market.localeCompare(right.market));

  return {
    generatedAt: new Date(nowMs).toISOString(),
    staleDays,
    dbBytes: dbSize(),
    markets,
  };
}

function dbSize(): number {
  try {
    return statSync(resolve(repoRoot(), ".data/epoch.sqlite")).size;
  } catch {
    return 0;
  }
}

async function main(): Promise<void> {
  loadRootEnv();
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((entry) => entry !== "--"),
    options: {
      "stale-days": { type: "string" },
      json: { type: "boolean" },
      write: { type: "string" },
    },
    allowPositionals: false,
  });
  const staleDays = values["stale-days"] === undefined ? 30 : Number(values["stale-days"]);
  const handle = await createDatabase({
    url: process.env.EPOCH_DATABASE_URL ?? "sqlite://.data/epoch.sqlite",
    migrate: false,
  });

  try {
    const coverage = await buildCoverage(handle.db, staleDays, Date.now());
    process.stdout.write(`[coverage] db=${(coverage.dbBytes / 1024 / 1024).toFixed(1)}MB\n`);
    for (const market of coverage.markets) {
      process.stdout.write(
        `[coverage] ${market.market}: instruments=${market.instruments} withBars=${market.withBars} ` +
          `bars=${market.bars} avg=${market.averageBars} full(>=900)=${market.fullWindow} ` +
          `partial=${market.partial} empty=${market.empty} stale(>${staleDays}d)=${market.stale} ` +
          `suspicious=${market.suspiciousBars} ${market.first ?? "-"}..${market.last ?? "-"}\n`,
      );
      if (market.emptySymbols.length > 0) {
        process.stdout.write(
          `[coverage] ${market.market} empty: ${market.emptySymbols.join(", ")}\n`,
        );
      }
    }
    if (values.write !== undefined) {
      const target = resolve(repoRoot(), values.write);
      writeFileSync(target, `${JSON.stringify(coverage, null, 2)}\n`, "utf8");
      process.stdout.write(`[coverage] wrote ${target}\n`);
    }
    if (values.json === true) process.stdout.write(`${JSON.stringify(coverage)}\n`);
  } finally {
    await handle.close();
  }
}

await main();
