import { createDatasourceClient, registerBuiltinEndpoints } from "@epoch/datasource";
import { eq } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { insertCandles } from "../repositories/candles";
import { instruments } from "../schema/instruments";

/**
 * 用必盈全市场实时快照恢复「最新两根日线」。
 *
 * 背景：迁移 0017 级联删除了 candles，逐只回补历史需要数小时。全市场快照
 * （`quote.all.cn`，一次 5,900+ 行）自带 price / prevClose / volume / 总市值，
 * 足以恢复最新两个交易日收盘价，让首页市场地图、行业排名与涨跌幅先恢复完整；
 * 历史 K 线仍由 `ingest:universe` 在后台补齐。
 *
 * - 只补 `market=cn` 的股票/ETF/指数，按 symbol 关联 instruments；
 * - `ON CONFLICT DO NOTHING`：已有真实 bar 不覆盖；
 * - 前一日 volume 记为 0（快照只有当日量），当日 volume 用快照；
 * - 快照缺失股本时，用 `marketCap / price` 反推 `shares_outstanding`。
 *
 * ```text
 * pnpm --filter @epoch/db restore:candles-snapshot
 * ```
 */

const DAY_MS = 86_400_000;

interface SnapshotQuote {
  symbol: string;
  price: number;
  prevClose: number;
  volume?: number;
  amount?: number;
  marketCap?: number;
  time: string;
}

async function main(): Promise<void> {
  loadRootEnv();
  registerBuiltinEndpoints();
  const handle = await createDatabase({
    url: process.env.EPOCH_DATABASE_URL ?? "sqlite://.data/epoch.sqlite",
  });
  const db = handle.db;
  try {
    const client = createDatasourceClient();
    const run = await client.run("quote.all.cn", {}, { timeoutMs: 30_000 });
    const payload = run.data as { quotes?: SnapshotQuote[]; received?: number };
    const quotes = payload.quotes ?? [];
    if (quotes.length === 0) throw new Error("quote.all.cn returned no quotes");
    console.log(`[restore] snapshot ${quotes.length} quotes via ${run.usedId}`);

    const rows = await db
      .select({ id: instruments.id, symbol: instruments.symbol })
      .from(instruments)
      .where(eq(instruments.market, "cn"));
    const bySymbol = new Map(rows.map((row) => [row.symbol, row.id]));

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
    let matched = 0;
    let sharesFilled = 0;
    for (const quote of quotes) {
      const instrumentId = bySymbol.get(quote.symbol);
      if (instrumentId === undefined) continue;
      if (!(quote.price > 0) || !(quote.prevClose > 0)) continue;
      matched += 1;
      const date = quote.time.slice(0, 10);
      const latestTs = Date.parse(`${date}T00:00:00Z`);
      const prevTs = latestTs - DAY_MS;
      bars.push(
        {
          instrumentId,
          interval: "1d",
          ts: new Date(prevTs),
          open: quote.prevClose,
          high: quote.prevClose,
          low: quote.prevClose,
          close: quote.prevClose,
          volume: 0,
        },
        {
          instrumentId,
          interval: "1d",
          ts: new Date(latestTs),
          open: quote.prevClose,
          high: Math.max(quote.price, quote.prevClose),
          low: Math.min(quote.price, quote.prevClose),
          close: quote.price,
          volume: quote.volume ?? 0,
        },
      );
      if (quote.marketCap !== undefined && quote.marketCap > 0) {
        await db
          .update(instruments)
          .set({ sharesOutstanding: Math.round(quote.marketCap / quote.price) })
          .where(eq(instruments.id, instrumentId));
        sharesFilled += 1;
      }
    }
    await insertCandles(db, bars);
    console.log(
      `[restore] matched ${matched}/${quotes.length} instruments, wrote ${bars.length} bars, shares refreshed ${sharesFilled}`,
    );
  } finally {
    await handle.close();
  }
}

await main();
