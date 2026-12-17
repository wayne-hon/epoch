import { cnMarket, isMarketTradingDay } from "@epoch/core";
import { sql } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { insertCandles } from "../repositories/candles";

/**
 * DEMO-ONLY: 为「演示环境」每个行业补几只标的的 synthetic 日线。
 *
 * 迁移 0017 重建 instruments 表时级联删除了 candles；真实全市场日线恢复需要
 * 长时间 backfill（供应商限速 + 复权一致性检查）。演示库的面板本来就标注
 * `Synthetic feed`，这里只补每个行业最多 5 只的合成日线，让行业热力图/排名
 * 在演示环境有数据可画——不代表真实行情，也不覆盖已有 bars。
 *
 * ```text
 * pnpm --filter @epoch/db seed:demo-candles
 * ```
 */

const BARS = 250;
const PER_INDUSTRY = 5;
const DAY_MS = 86_400_000;

function hash(text: string): number {
  let value = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

function rng(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

async function main(): Promise<void> {
  loadRootEnv();
  const handle = await createDatabase({
    url: process.env.EPOCH_DATABASE_URL ?? "sqlite://.data/epoch.sqlite",
  });
  const db = handle.db;
  try {
    const links = (await db.all(
      sql`SELECT symbol, industry_code FROM instrument_industries`,
    )) as string[][];
    const grouped = new Map<string, string[]>();
    for (const link of links) {
      const symbol = String(link[0] ?? "");
      const code = String(link[1] ?? "");
      if (symbol.length === 0 || code.length === 0) continue;
      const list = grouped.get(code) ?? [];
      if (list.length < PER_INDUSTRY * 2) list.push(symbol);
      grouped.set(code, list);
    }
    const candidates = new Set<string>();
    for (const symbols of grouped.values()) {
      for (const symbol of symbols.slice(0, PER_INDUSTRY)) candidates.add(symbol);
    }
    if (candidates.size === 0) throw new Error("no industry links found");

    const instrumentRows = (await db.all(
      sql`SELECT id, symbol FROM instruments WHERE symbol IN (${sql.join(
        [...candidates].map((symbol) => sql`${symbol}`),
        sql`, `,
      )})`,
    )) as string[][];
    const rows = instrumentRows.map((row) => ({
      id: String(row[0] ?? ""),
      symbol: String(row[1] ?? ""),
    }));
    const candleInstrumentIds = (await db.all(
      sql`SELECT DISTINCT instrument_id FROM candles WHERE interval = '1d'`,
    )) as string[][];
    const withCandles = new Set(candleInstrumentIds.map((row) => String(row[0] ?? "")));

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const bars: Array<{
      instrumentId: string;
      interval: "1d";
      ts: Date;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }> = [];
    let seeded = 0;
    for (const instrument of rows) {
      if (withCandles.has(instrument.id)) continue;
      const random = rng(hash(instrument.symbol));
      let price = 4 + random() * 120;
      let cursor = today.getTime() - (BARS - 1) * DAY_MS;
      for (let index = 0; index < BARS; index += 1) {
        const drift = (random() - 0.5) * 0.05;
        const close = Math.max(0.5, price * (1 + drift));
        const open = price;
        const high = Math.max(open, close) * (1 + random() * 0.012);
        const low = Math.min(open, close) * (1 - random() * 0.012);
        const day = new Date(cursor);
        if (isMarketTradingDay(day, cnMarket.definition)) {
          bars.push({
            instrumentId: instrument.id,
            interval: "1d",
            ts: day,
            open: Number(open.toFixed(2)),
            high: Number(high.toFixed(2)),
            low: Number(low.toFixed(2)),
            close: Number(close.toFixed(2)),
            volume: 1e6 + Math.floor(random() * 2e7),
          });
        }
        price = close;
        cursor += DAY_MS;
      }
      seeded += 1;
    }
    await insertCandles(db, bars);
    console.log(
      `[demo-candles] seeded ${seeded} instruments / ${bars.length} synthetic bars across ${grouped.size} industries`,
    );
  } finally {
    await handle.close();
  }
}

await main();
