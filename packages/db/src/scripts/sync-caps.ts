/**
 * 从实时全市场快照反推并持久化**总股本**（数据治理：让库内兜底也能按市值加权）。
 *
 * 背景：`/market/map` 的库内兜底曾经只有 close/volume，没有市值，于是客户端把
 * 「3 万亿的银行」画成和 30 亿小盘一样大的等面积方块——用户看到的就是这个。
 * 实时快照带 `marketCap` 与 `price`，两者一除就是总股本；把它写进
 * `instruments.shares_outstanding` 后，库内兜底也能算出 `shares × close` 的市值。
 *
 * 口径说明（不造假）：
 * - 股本 = 快照总市值 / 快照价，四舍五入到股；这是**反推值**，页面沿用既有的
 *   「反推」标注，不当作公司披露口径；
 * - 快照缺价或缺市值的行跳过并计数，绝不用 0 或旧值填充；
 * - 只写 `shares_outstanding`，不动其它字段；重复执行结果相同（幂等）。
 *
 * 用法：
 *
 * ```text
 * pnpm --filter @epoch/db sync:caps -- --dry-run
 * pnpm --filter @epoch/db sync:caps
 * ```
 */

import { parseArgs } from "node:util";
import { createDatasourceClient, registerBuiltinEndpoints } from "@epoch/datasource";
import { eq } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { instruments } from "../schema/instruments";

interface Options {
  dryRun: boolean;
  json: boolean;
  timeoutMs: number;
}

interface Summary {
  snapshotRows: number;
  withCap: number;
  matched: number;
  updated: number;
  unchanged: number;
  skipped: number;
  coverageBefore: number;
  coverageAfter: number;
  durationMs: number;
}

function parseCli(argv: readonly string[]): Options {
  const { values } = parseArgs({
    args: argv.filter((entry) => entry !== "--"),
    options: {
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
      timeout: { type: "string" },
    },
    allowPositionals: false,
  });
  return {
    dryRun: values["dry-run"] === true,
    json: values.json === true,
    timeoutMs: values.timeout === undefined ? 60_000 : Number(values.timeout),
  };
}

/** Shares implied by one live row, or `null` when the row cannot support it. */
function impliedShares(row: { price?: unknown; marketCap?: unknown }): number | null {
  const price = typeof row.price === "number" && Number.isFinite(row.price) ? row.price : null;
  const cap =
    typeof row.marketCap === "number" && Number.isFinite(row.marketCap) ? row.marketCap : null;
  if (price === null || cap === null || price <= 0 || cap <= 0) return null;
  const shares = Math.round(cap / price);
  return shares > 0 ? shares : null;
}

async function main(): Promise<void> {
  loadRootEnv();
  const options = parseCli(process.argv.slice(2));
  const startedAt = Date.now();

  registerBuiltinEndpoints();
  const client = createDatasourceClient();
  const run = await client.run("quote.all.cn", {}, { timeoutMs: options.timeoutMs });
  const payload = run.data as { quotes?: unknown } | null;
  const rows = (Array.isArray(payload?.quotes) ? payload.quotes : []).filter(
    (row): row is Record<string, unknown> => typeof row === "object" && row !== null,
  );

  const handle = await createDatabase({ url: "sqlite://.data/epoch.sqlite", migrate: false });
  try {
    const existing = await handle.db
      .select({ symbol: instruments.symbol, shares: instruments.sharesOutstanding })
      .from(instruments);
    const before = existing.filter((row) => row.shares !== null && row.shares > 0).length;

    const summary: Summary = {
      snapshotRows: rows.length,
      withCap: 0,
      matched: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      coverageBefore: existing.length === 0 ? 0 : before / existing.length,
      coverageAfter: 0,
      durationMs: 0,
    };

    const bySymbol = new Map(existing.map((row) => [row.symbol, row.shares]));
    for (const row of rows) {
      const symbol = typeof row.symbol === "string" ? row.symbol.toUpperCase() : undefined;
      const shares = impliedShares(row);
      if (symbol === undefined) {
        summary.skipped += 1;
        continue;
      }
      if (shares === null) {
        summary.skipped += 1;
        continue;
      }
      summary.withCap += 1;
      if (!bySymbol.has(symbol)) {
        summary.matched += 1; // tracked in the store but the update decides below
        continue;
      }
      const current = bySymbol.get(symbol) ?? null;
      if (current !== null && Math.abs(current - shares) <= Math.max(1, current * 0.0001)) {
        summary.unchanged += 1;
        continue;
      }
      summary.matched += 1;
      if (!options.dryRun) {
        await handle.db
          .update(instruments)
          .set({ sharesOutstanding: shares })
          .where(eq(instruments.symbol, symbol));
      }
      bySymbol.set(symbol, shares);
      summary.updated += 1;
    }

    const covered = [...bySymbol.values()].filter((shares) => shares !== null && shares > 0).length;
    summary.coverageAfter = existing.length === 0 ? 0 : covered / existing.length;
    summary.durationMs = Date.now() - startedAt;

    process.stdout.write(
      `[caps] snapshot rows=${summary.snapshotRows} usable=${summary.withCap} ` +
        `updated=${summary.updated} unchanged=${summary.unchanged} skipped=${summary.skipped} ` +
        `coverage=${(summary.coverageBefore * 100).toFixed(1)}% → ${(
          summary.coverageAfter * 100
        ).toFixed(1)}%${options.dryRun ? " (dry-run)" : ""}\n`,
    );
    if (options.json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  } finally {
    await handle.close();
  }
}

await main();
