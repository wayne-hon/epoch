/**
 * 重建物化读模型 `instrument_daily_read_model`。
 *
 * 这张表是 `candles` 的纯派生（最新两根 + 最近 30 根），正常由 `writeBars` 在
 * 写入后增量维护。以下情况需要手动重建：
 *
 * - 历史数据是从别的入口灌进来的（种子、修复脚本、直接 SQL）；
 * - 读模型被清空/损坏；
 * - 想确认读模型与 `candles` 完全一致。
 *
 * 命令：
 *
 * ```text
 * pnpm --filter @epoch/db read-model:rebuild          # 迁移 + 重建
 * pnpm --filter @epoch/db read-model:rebuild -- --dry-run
 * ```
 */

import { parseArgs } from "node:util";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { readModelStatus, rebuildDailyReadModel } from "../repositories/daily-read-model";

function parseCli(argv: readonly string[]) {
  const { values } = parseArgs({
    args: argv.filter((entry) => entry !== "--"),
    options: {
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
    allowPositionals: false,
  });
  return { dryRun: values["dry-run"] === true, json: values.json === true };
}

async function main(): Promise<void> {
  loadRootEnv();
  const options = parseCli(process.argv.slice(2));
  const startedAt = Date.now();
  const handle = await createDatabase({ url: "sqlite://.data/epoch.sqlite", migrate: true });
  try {
    if (options.dryRun) {
      const status = await readModelStatus(handle.db);
      process.stdout.write(
        `[read-model] dry-run rows=${status.rows} modelMax=${status.modelMax ?? "-"} ` +
          `candlesMax=${status.candlesMax ?? "-"} fresh=${status.fresh}\n`,
      );
      return;
    }
    const rows = await rebuildDailyReadModel(handle.db);
    const status = await readModelStatus(handle.db);
    process.stdout.write(
      `[read-model] rebuilt instruments=${rows} rows=${status.rows} fresh=${status.fresh} ` +
        `duration=${Math.round((Date.now() - startedAt) / 100) / 10}s\n`,
    );
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ rows, status, durationMs: Date.now() - startedAt })}\n`,
      );
    }
  } finally {
    await handle.close();
  }
}

await main();
