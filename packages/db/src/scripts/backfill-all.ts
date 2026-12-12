/**
 * 全市场 A 股日线入库（2022-01-01 起，所有股票，含北交所）。
 *
 * ## 为什么要这个脚本
 *
 * 平台原来只登记了 296 只标的。产品要求是**全市场覆盖**：所有股票都要有本地
 * 历史数据，这样个股页、选股器、回测、筹码估算才能对任意代码工作，而不是每次
 * 都去厂商现取。数据量按用户要求不做上限（存储够用），但必须**可治理**：
 *
 * - **窗口固定**：默认 2022-01-01 起（用户指定），不是「上市以来」；`--from` 可改。
 * - **一次性拿全窗口**：必盈日线在给定 `st`/`et` 时返回窗口内**全部** bar
 *   （实测 600519 的 2022→今天约 970 根，一次请求），所以每只股票 1 次请求。
 * - **可续跑**：进度写 `.data/ingest-runs/backfill-all.json`，中断后重跑跳过已完成
 *   标的；`--force` 强制全量重取。
 * - **配额可控**：默认 `INGEST_DAILY_ENDPOINT=cn.equity.daily_biying`；主机治理器
 *   串行 500ms + 厂商日预算。全市场约 5,600 次请求大于默认 5,000/日，用
 *   `DATASOURCE_DAILY_BUDGET=20000` 显式提高（本次操作已授权），或分批跑——
 *   脚本会用 `--max-requests` 主动停在配额内并打印续跑命令。
 * - **质量门**：写入前用 `withoutImplausibleBars` 剔除不可能的行情（单日 >50%），
 *   库内保留上一次有效值并记录剔除清单（`docs/subsystems/interface-fallback.md`）。
 * - **只增改不删**：`diffBars` + `writeBars` 是 upsert；唯一会删数据的是
 *   `repair:candles` 的定点幽灵行清理。
 *
 * 用法：
 *
 * ```text
 * DATASOURCE_DAILY_BUDGET=20000 pnpm --filter @epoch/db backfill:all -- --dry-run --limit 20
 * DATASOURCE_DAILY_BUDGET=20000 pnpm --filter @epoch/db backfill:all
 * DATASOURCE_DAILY_BUDGET=20000 pnpm --filter @epoch/db backfill:all -- --max-requests 4500
 * ```
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { eq } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { findInstrumentBySymbol, upsertInstrument } from "../repositories/instruments";
import { candles } from "../schema/candles";
import { sleep } from "../sqlite/time";
import type { Db } from "../types";
import { withoutImplausibleBars } from "./data-quality";

// The daily endpoint is chosen by env and read at module import time, so set the
// default before importing the ingest pipeline.
process.env.INGEST_DAILY_ENDPOINT ??= "cn.equity.daily_biying";

const { fetchDailyBarsViaDatasource } = await import("./ingest-datasource");
const { diffBars, inferredInstrument, writeBars } = await import("./ingest");

/** Workspace root: pnpm runs scripts with the package directory as cwd. */
function repoRoot(): string {
  let directory = resolve(process.cwd());
  for (;;) {
    if (existsSync(resolve(directory, "pnpm-workspace.yaml"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return resolve(process.cwd());
    directory = parent;
  }
}

const DEFAULT_FROM = "2022-01-01";
const ONE_DAY = "1d" as const;
/** Progress file: one stable path so a rerun resumes instead of restarting. */
const PROGRESS_PATH = resolve(repoRoot(), ".data/ingest-runs/backfill-all.json");
/** Request floor between symbols on top of the host governor's own pacing. */
const DEFAULT_SLEEP_MS = 0;
const DEFAULT_TIMEOUT_MS = 30_000;

interface Options {
  from: string;
  to: string;
  limit: number;
  symbols: string[] | null;
  sleepMs: number;
  maxRequests: number;
  timeoutMs: number;
  dryRun: boolean;
  force: boolean;
  json: boolean;
}

interface Progress {
  from: string;
  to: string;
  updatedAt: string;
  requests: number;
  completed: Record<
    string,
    { bars: number; newest: string | null; inserted: number; updated: number }
  >;
  failed: Record<string, string>;
}

interface Summary {
  window: { from: string; to: string };
  dryRun: boolean;
  universe: { fetched: number; aShare: number; upserted: number; skippedNonAShare: number };
  symbols: {
    total: number;
    attempted: number;
    completed: number;
    resumedSkip: number;
    failed: number;
  };
  bars: { inserted: number; updated: number; unchanged: number; anomaliesDropped: number };
  requests: number;
  stopped: { early: boolean; reason: string | null };
  durationMs: number;
  dbBytes: number;
  failures: Array<{ symbol: string; reason: string }>;
  progressPath: string;
}

function log(line: string): void {
  process.stdout.write(`${line}\n`);
}

function parseCli(argv: readonly string[]): Options {
  const args = argv.filter((entry) => entry !== "--");
  const { values } = parseArgs({
    args,
    options: {
      from: { type: "string" },
      to: { type: "string" },
      limit: { type: "string" },
      symbols: { type: "string" },
      sleep: { type: "string" },
      "max-requests": { type: "string" },
      timeout: { type: "string" },
      "dry-run": { type: "boolean" },
      force: { type: "boolean" },
      json: { type: "boolean" },
    },
    allowPositionals: false,
  });
  return {
    from: values.from ?? DEFAULT_FROM,
    to: values.to ?? new Date().toISOString().slice(0, 10),
    limit: values.limit === undefined ? 0 : Number(values.limit),
    symbols:
      values.symbols === undefined
        ? null
        : values.symbols
            .split(",")
            .map((entry) => entry.trim().toUpperCase())
            .filter((entry) => entry.length > 0),
    sleepMs: values.sleep === undefined ? DEFAULT_SLEEP_MS : Number(values.sleep),
    maxRequests: values["max-requests"] === undefined ? 0 : Number(values["max-requests"]),
    timeoutMs: values.timeout === undefined ? DEFAULT_TIMEOUT_MS : Number(values.timeout),
    dryRun: values["dry-run"] === true,
    force: values.force === true,
    json: values.json === true,
  };
}

function loadProgress(options: Options): Progress {
  const fresh: Progress = {
    from: options.from,
    to: options.to,
    updatedAt: new Date().toISOString(),
    requests: 0,
    completed: {},
    failed: {},
  };
  if (options.force || !existsSync(PROGRESS_PATH)) return fresh;
  try {
    const parsed = JSON.parse(readFileSync(PROGRESS_PATH, "utf8")) as Progress;
    if (parsed.from !== options.from || parsed.to !== options.to) {
      log(`[backfill] progress window ${parsed.from}..${parsed.to} differs; starting fresh`);
      return fresh;
    }
    return parsed;
  } catch {
    return fresh;
  }
}

function saveProgress(progress: Progress): void {
  mkdirSync(dirname(PROGRESS_PATH), { recursive: true });
  progress.updatedAt = new Date().toISOString();
  writeFileSync(PROGRESS_PATH, `${JSON.stringify(progress, null, 2)}\n`, "utf8");
}

/** A-share codes only; the vendor list may also carry indices/funds. */
const A_SHARE = /^\d{6}\.(SH|SZ|BJ)$/;

async function syncUniverse(
  db: Db,
  log_: (line: string) => void,
): Promise<{ symbols: string[]; fetched: number; upserted: number; skipped: number }> {
  const { createDatasourceClient, registerBuiltinEndpoints } = await import("@epoch/datasource");
  registerBuiltinEndpoints();
  const client = createDatasourceClient();
  const run = await client.run("cn.equity.universe_biying", {}, { timeoutMs: 60_000 });
  const payload = run.data as { symbols?: unknown } | null;
  const rows = Array.isArray(payload?.symbols) ? payload.symbols : [];
  const symbols: string[] = [];
  let skipped = 0;
  let upserted = 0;
  for (const raw of rows) {
    if (typeof raw !== "object" || raw === null) continue;
    const row = raw as Record<string, unknown>;
    const symbol = typeof row.symbol === "string" ? row.symbol.toUpperCase() : undefined;
    if (symbol === undefined || !A_SHARE.test(symbol)) {
      skipped += 1;
      continue;
    }
    const name = typeof row.name === "string" ? row.name : null;
    await upsertInstrument(db, inferredInstrument(symbol, name));
    symbols.push(symbol);
    upserted += 1;
  }
  log_(
    `[backfill] universe: vendor rows=${rows.length} aShare=${symbols.length} skipped=${skipped} upserted=${upserted}`,
  );
  return { symbols, fetched: rows.length, upserted, skipped };
}

async function main(): Promise<void> {
  loadRootEnv();
  const options = parseCli(process.argv.slice(2));
  const startedAt = Date.now();
  const handle = await createDatabase({
    url: process.env.EPOCH_DATABASE_URL ?? "sqlite://.data/epoch.sqlite",
    migrate: false,
  });

  const summary: Summary = {
    window: { from: options.from, to: options.to },
    dryRun: options.dryRun,
    universe: { fetched: 0, aShare: 0, upserted: 0, skippedNonAShare: 0 },
    symbols: { total: 0, attempted: 0, completed: 0, resumedSkip: 0, failed: 0 },
    bars: { inserted: 0, updated: 0, unchanged: 0, anomaliesDropped: 0 },
    requests: 0,
    stopped: { early: false, reason: null },
    durationMs: 0,
    dbBytes: 0,
    failures: [],
    progressPath: PROGRESS_PATH,
  };

  try {
    const progress = loadProgress(options);
    log(
      `[backfill] window ${options.from}..${options.to} endpoint ${process.env.INGEST_DAILY_ENDPOINT}` +
        ` budget=${process.env.DATASOURCE_DAILY_BUDGET ?? "default"} dryRun=${options.dryRun}`,
    );

    const universe = await syncUniverse(handle.db, log);
    summary.universe = {
      fetched: universe.fetched,
      aShare: universe.symbols.length,
      upserted: universe.upserted,
      skippedNonAShare: universe.skipped,
    };

    let symbols = options.symbols ?? universe.symbols;
    if (options.symbols !== null) {
      symbols = symbols.filter((symbol) => A_SHARE.test(symbol));
    }
    symbols = [...symbols].sort();
    if (options.limit > 0) symbols = symbols.slice(0, options.limit);
    summary.symbols.total = symbols.length;
    log(`[backfill] symbols to process: ${symbols.length}`);

    const fromDate = new Date(`${options.from}T00:00:00Z`);
    const toDate = new Date(`${options.to}T00:00:00Z`);

    for (const [index, symbol] of symbols.entries()) {
      if (progress.completed[symbol] !== undefined && !options.force) {
        summary.symbols.resumedSkip += 1;
        continue;
      }
      if (options.maxRequests > 0 && summary.requests >= options.maxRequests) {
        summary.stopped = {
          early: true,
          reason: `--max-requests ${options.maxRequests} reached`,
        };
        break;
      }

      summary.symbols.attempted += 1;
      summary.requests += 1;
      progress.requests += 1;

      try {
        const fetch = await fetchDailyBarsViaDatasource(symbol, fromDate, toDate, {
          timeoutMs: options.timeoutMs,
          log: () => {},
        });
        const quality = withoutImplausibleBars(fetch.bars);
        summary.bars.anomaliesDropped += quality.dropped.length;

        const instrument = await findInstrumentBySymbol(handle.db, symbol);
        if (instrument === null) throw new Error("instrument row missing after universe sync");

        const stored = await handle.db
          .select()
          .from(candles)
          .where(eq(candles.instrumentId, instrument.id));
        const diff = diffBars(stored, quality.kept, instrument.id, ONE_DAY);
        summary.bars.inserted += diff.inserted;
        summary.bars.updated += diff.updated;
        summary.bars.unchanged += diff.skipped;
        if (!options.dryRun && diff.pending.length > 0) {
          await writeBars(handle.db, diff.pending, () => {});
        }

        const newest = quality.kept.at(-1)?.time.slice(0, 10) ?? null;
        progress.completed[symbol] = {
          bars: quality.kept.length,
          newest,
          inserted: diff.inserted,
          updated: diff.updated,
        };
        delete progress.failed[symbol];
        summary.symbols.completed += 1;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        progress.failed[symbol] = reason;
        summary.symbols.failed += 1;
        summary.failures.push({ symbol, reason });
        log(`[backfill] FAIL ${symbol}: ${reason}`);
      }

      if ((index + 1) % 25 === 0 || index === symbols.length - 1) {
        saveProgress(progress);
        log(
          `[backfill] ${index + 1}/${symbols.length} completed=${summary.symbols.completed} ` +
            `failed=${summary.symbols.failed} inserted=${summary.bars.inserted} ` +
            `updated=${summary.bars.updated} anomalies=${summary.bars.anomaliesDropped}`,
        );
      }
      if (options.sleepMs > 0) await sleep(options.sleepMs);
    }

    saveProgress(progress);
    summary.durationMs = Date.now() - startedAt;
    try {
      summary.dbBytes = statSync(resolve(repoRoot(), ".data/epoch.sqlite")).size;
    } catch {
      summary.dbBytes = 0;
    }

    log(
      `[backfill] done symbols=${summary.symbols.total} attempted=${summary.symbols.attempted} ` +
        `completed=${summary.symbols.completed} resumedSkip=${summary.symbols.resumedSkip} ` +
        `failed=${summary.symbols.failed} requests=${summary.requests}` +
        (options.dryRun ? " (dry-run)" : ""),
    );
    log(
      `[backfill] bars inserted=${summary.bars.inserted} updated=${summary.bars.updated} ` +
        `unchanged=${summary.bars.unchanged} anomaliesDropped=${summary.bars.anomaliesDropped}`,
    );
    log(
      `[backfill] db=${(summary.dbBytes / 1024 / 1024).toFixed(1)}MB duration=${Math.round(
        summary.durationMs / 1000,
      )}s progress=${PROGRESS_PATH}`,
    );
    if (summary.stopped.early) {
      log(
        `[backfill] stopped early (${summary.stopped.reason}); resume with the same command — ` +
          `completed symbols are skipped`,
      );
    }
    if (options.json) log(JSON.stringify(summary));
    if (summary.stopped.early) process.exitCode = 2;
  } finally {
    await handle.close();
  }
}

await main();
