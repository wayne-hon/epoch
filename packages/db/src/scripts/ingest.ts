import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  type Candle,
  createEastmoneyProvider,
  type EastmoneyCandleSeries,
  type MarketInstrumentSeed,
  mapEastmoneyUniverse,
  toEastmoneySecid,
} from "@epoch/core";
import { and, eq, sql } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { refreshDailyReadModel } from "../repositories/daily-read-model";
import { findInstrumentBySymbol, upsertInstrument } from "../repositories/instruments";
import { type CandleRow, candles, type NewCandleRow } from "../schema/candles";
import type { InstrumentRow, NewInstrumentRow } from "../schema/instruments";
import { withBusyRetry as retryOnBusy } from "../sqlite/busy";
import { toIsoDateKey, toIsoString } from "../sqlite/time";
import type { Db } from "../types";
import { describeImplausibleBars, withoutImplausibleBars } from "./data-quality";
import { type DatasourceDailyFetch, fetchDailyBarsViaDatasource } from "./ingest-datasource";

/**
 * Ingest real daily bars into the `candles` table.
 *
 * Usage (from the repo root):
 *
 *   pnpm --filter @epoch/db ingest -- --symbol 600519.SH --from 2018-01-01 --to 2025-12-31
 *
 * Bars come from the datasource interface layer by default (`@epoch/datasource`):
 * `cn.equity.daily` (东方财富) with the declared fallback chain
 * `cn.equity.daily_tx` (腾讯) → `cn.equity.kline_sina` (新浪). That chain is what
 * keeps ingest working while Eastmoney's push2his WAF blocks this egress IP; the
 * run logs the endpoint that actually served it (`usedId`) and whether the
 * answer was degraded. `--source eastmoney` (or `INGEST_SOURCE=eastmoney`)
 * restores the old direct-provider path for comparison.
 *
 * The run is idempotent: bars are compared field by field against what is
 * already stored, so a second run reports `inserted=0 updated=0 skipped=N` and
 * writes nothing. Existing instrument metadata is never overwritten; a missing
 * instrument is created from the built-in A-share catalogue (or, for codes
 * outside it, from code-prefix rules plus the vendor display name).
 *
 * The fetch/diff/upsert helpers (`diffBars`, `writeBars`, `ensureInstrument`,
 * `inferredInstrument`, `withBusyRetry`) are exported so `ingest:universe`
 * reuses the exact same semantics instead of copying them. Importing this module
 * does **not** run the CLI: `main()` is only invoked when the file is the process
 * entrypoint.
 */

const USAGE = `Usage: pnpm --filter @epoch/db ingest -- --symbol <code> --from <YYYY-MM-DD> --to <YYYY-MM-DD> [options]

Ingest real A-share daily bars through the datasource interface layer.
Default chain: cn.equity.daily (东财) → cn.equity.daily_tx (腾讯) → cn.equity.kline_sina (新浪).
Forward-adjusted prices (qfq) where the source provides them; volume in shares.

Required:
  --symbol, -s    A-share code: "600519.SH", "000001.SZ", "830799.BJ" or "600519".
  --from          First bar date (inclusive), YYYY-MM-DD.
  --to            Last bar date (inclusive), YYYY-MM-DD.

Options:
  --interval      Bar interval; only "1d" is supported (default: 1d).
  --source        "datasource" (default, interface layer with fallback chain) or
                  "eastmoney" (legacy direct provider; fails while the WAF ban
                  is active). Env: INGEST_SOURCE.
  --provider      Alias of --source (accepts the same two values).
  --timeout       Per-request HTTP timeout in ms (default: 30000).
  --allow-unadjusted
                  Accept raw (不复权) bars from the last-resort Sina source.
                  Off by default: mixing raw and qfq prices corrupts the series.
  --dry-run       Fetch and diff, but write nothing.
  --help, -h      Show this help.

Politeness (docs/operations/crawl-policy.md — the access budget every script must obey):
  Requests are strictly serial, one host at a time. Batch callers space symbols by
  >=800ms plus jitter; this module owns the shared floor, the jitter and the
  "stop on block" rule so every ingest script agrees on them.

  INGEST_INTERVAL_MS    Per-symbol floor in ms (default 800; values below 800 are
                        clamped up — a faster default is how the WAF ban happened).
  INGEST_JITTER_MS      Extra uniform[0, n] ms per symbol (default 300).
  INGEST_STOP_ON_BLOCK  "1" (default): stop the run on the first 429/403/501.
                        "0" only for manual debugging; a block is NEVER retried.
`;

/** Per-symbol interval floor; below this a batch run is "crawler-fast". */
export const MIN_INGEST_INTERVAL_MS = 800;
/** Default extra random delay on top of {@link MIN_INGEST_INTERVAL_MS}. */
export const DEFAULT_INGEST_JITTER_MS = 300;
/** HTTP statuses that mean "the upstream does not want us here right now". */
const BLOCK_HTTP_STATUSES: ReadonlySet<number> = new Set([403, 429, 501]);
/** Transport-level codes that mean the same thing (task-44 HostPolicy naming). */
const BLOCK_ERROR_CODES: ReadonlySet<string> = new Set([
  "rate_limited",
  "upstream_blocked",
  "host_blocked",
]);

/**
 * A blocked response, as seen by a caller that must stop.
 *
 * Both shapes are recognised on purpose: before task-44 the interface layer only
 * reports `http_error` + `httpStatus`, while `HostPolicy` (task-44) adds the
 * classified `rate_limited` / `upstream_blocked` / `host_blocked` codes. The
 * ingest scripts must stop in either world.
 */
export interface BlockSignal {
  /** Upstream status when a response was actually received (403/429/501). */
  httpStatus: number | null;
  /** Classified transport code, if the layer already decided for us. */
  code: string | null;
  message: string;
}

/** Classify an error as a block, or `null` when it is an ordinary failure. */
export function blockSignalOf(error: unknown): BlockSignal | null {
  if (error === null || typeof error !== "object") return null;
  const record = error as {
    code?: unknown;
    httpStatus?: unknown;
    status?: unknown;
    message?: unknown;
  };
  const code = typeof record.code === "string" ? record.code : null;
  const httpStatus =
    typeof record.httpStatus === "number"
      ? record.httpStatus
      : typeof record.status === "number"
        ? record.status
        : null;
  const message =
    typeof record.message === "string"
      ? record.message
      : error instanceof Error
        ? error.message
        : String(error);

  if (code !== null && BLOCK_ERROR_CODES.has(code)) return { httpStatus, code, message };
  if (httpStatus !== null && BLOCK_HTTP_STATUSES.has(httpStatus))
    return { httpStatus, code, message };
  return null;
}

/** True when this error already is a block signal (`429` / `403` / `501` / breaker). */
export function isBlockError(error: unknown): boolean {
  return blockSignalOf(error) !== null;
}

/**
 * Whether a batch run stops at the first blocked response.
 *
 * Default **on**: `INGEST_STOP_ON_BLOCK=1`. Set `0` only to keep scanning after a
 * block for manual triage — even then no blocked request is retried.
 */
export function stopOnBlock(raw: string | undefined = process.env.INGEST_STOP_ON_BLOCK): boolean {
  if (raw === undefined) return true;
  const value = raw.trim().toLowerCase();
  if (value === "") return true;
  return !(value === "0" || value === "false" || value === "no" || value === "off");
}

/**
 * Effective per-symbol interval: env `INGEST_INTERVAL_MS`, clamped to the floor.
 *
 * The clamp is the point: lowering the pacing below the documented floor is a
 * configuration bug, not a tuning option (docs/operations/crawl-policy.md §三.1).
 */
export function ingestIntervalMs(raw: string | undefined = process.env.INGEST_INTERVAL_MS): number {
  const value = Number(raw);
  const requested =
    Number.isFinite(value) && value > 0 ? Math.floor(value) : MIN_INGEST_INTERVAL_MS;
  return Math.max(MIN_INGEST_INTERVAL_MS, requested);
}

/** Extra jitter in ms (`INGEST_JITTER_MS`, default 300, capped at 5s). */
export function ingestJitterMs(raw: string | undefined = process.env.INGEST_JITTER_MS): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_INGEST_JITTER_MS;
  return Math.min(5_000, Math.floor(value));
}

/**
 * Delay before the next symbol: `interval + uniform[0, jitter]`.
 *
 * `random` is injectable so a test can assert the bounds deterministically
 * without sleeping.
 */
export function politenessDelayMs(
  options: { intervalMs?: number; jitterMs?: number; random?: () => number } = {},
): number {
  const interval = Math.max(
    MIN_INGEST_INTERVAL_MS,
    Math.floor(options.intervalMs ?? ingestIntervalMs()),
  );
  const jitter = Math.max(0, Math.floor(options.jitterMs ?? ingestJitterMs()));
  const random = options.random ?? Math.random;
  return interval + Math.floor(random() * (jitter + 1));
}

/** One-line guidance printed when a run stops because of a block. */
export function describeBlock(signal: BlockSignal): string {
  const what =
    signal.httpStatus !== null
      ? `HTTP ${signal.httpStatus}`
      : signal.code !== null
        ? `"${signal.code}"`
        : "blocked response";
  return (
    `upstream blocked (${what}): stop, do not retry, do not rotate UA/IP. ` +
    "Record it, switch to an official/paid source or cool down >=30min, then confirm manually " +
    "(docs/operations/crawl-policy.md §五)."
  );
}

/** Where the bars come from: the interface layer (default) or direct provider. */
export type IngestSource = "datasource" | "eastmoney";

interface IngestOptions {
  symbol: string;
  from: Date;
  to: Date;
  interval: "1d";
  timeoutMs: number;
  dryRun: boolean;
  source: IngestSource;
  allowUnadjusted: boolean;
}

/** Result of one ingestion run; printed as JSON at the end for verifiability. */
export interface IngestSummary {
  symbol: string;
  name: string;
  secid: string;
  instrumentId: string;
  from: string;
  to: string;
  /** `datasource` (interface layer) or `eastmoney` (legacy direct provider). */
  source: IngestSource;
  /** Endpoint that actually served the bars; null on the legacy provider path. */
  usedId: string | null;
  /** True when a fallback source served the request. */
  degraded: boolean;
  /** `qfq` or `none` (raw, only accepted with --allow-unadjusted). */
  adjustment: "qfq" | "none";
  fetched: number;
  mapped: number;
  dropped: number;
  /** Bars already stored in the requested range, before this run. */
  existing: number;
  inserted: number;
  updated: number;
  skipped: number;
  dbBars: number;
  dbFirst: string | null;
  dbLast: string | null;
  dryRun: boolean;
  durationMs: number;
}

async function main(): Promise<void> {
  loadRootEnv();

  let options: IngestOptions | null;
  try {
    options = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(`[ingest] ${describeError(error)}`);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  if (!options) return;

  const handle = await createDatabase({ migrate: process.env.RUN_MIGRATIONS !== "false" });
  try {
    console.log(`[ingest] database: ${handle.describe()}`);
    console.log(
      `[ingest] politeness: symbol interval >=${ingestIntervalMs()}ms, jitter <=${ingestJitterMs()}ms, ` +
        `stopOnBlock=${stopOnBlock() ? "on" : "off (manual debugging; blocks are still never retried)"}`,
    );
    const summary = await ingestDailyBars(handle.db, options, { log: (line) => console.log(line) });
    // Bulk upserts leave the planner's histogram stale; refresh it once so the
    // next range/section query is planned against the loaded table.
    if (!summary.dryRun && (summary.inserted > 0 || summary.updated > 0)) {
      await handle.db.run(sql`ANALYZE candles`);
    }
    printSummary(summary);
    if (summary.inserted === 0 && summary.updated === 0 && summary.skipped > 0) {
      console.log("[ingest] idempotent: every fetched bar already matched the database.");
    }
  } finally {
    await handle.close();
  }
}

/** Fetch + diff + upsert one symbol's daily bars. Pure of process exit codes. */
export async function ingestDailyBars(
  db: Db,
  options: IngestOptions,
  hooks: { log?: (line: string) => void } = {},
): Promise<IngestSummary> {
  const log = hooks.log ?? (() => {});
  const started = Date.now();

  // The built-in catalogue is static metadata (no network), so it is safe to use
  // for the instrument descriptor and the canonical symbol on both paths.
  const catalogue = mapEastmoneyUniverse();
  const secid = toEastmoneySecid(options.symbol);
  const descriptor = catalogue.find((item) => toEastmoneySecid(item.symbol) === secid);
  const symbol = descriptor?.symbol ?? canonicalSymbol(options.symbol, secid);

  log(
    `[ingest] ${symbol} → secid=${secid} source=${options.source} ${formatDate(options.from)}..${formatDate(options.to)}`,
  );

  // Fetch before touching the database: a network failure must leave no trace.
  const series =
    options.source === "datasource"
      ? await fetchSeriesViaDatasource(symbol, options, log)
      : await fetchSeriesViaEastmoney(symbol, options);

  const dropped = Math.max(0, series.rowsFetched - series.candles.length);
  log(`[ingest] fetched ${series.rowsFetched} rows → ${series.candles.length} usable bars`);
  if (dropped > 0) {
    log(
      `[ingest] dropped ${dropped} row(s) during mapping/windowing (out of range, bad date/OHLC, high<low)`,
    );
  }
  if (series.candles.length === 0) {
    throw new Error(
      `No daily bars for ${symbol} between ${formatDate(options.from)} and ${formatDate(options.to)}; nothing to ingest.`,
    );
  }

  const instrument = await ensureInstrument(db, symbol, series.name, descriptor);
  log(`[ingest] instrument: ${instrument.symbol} ${instrument.name} (${instrument.id})`);

  const stored = await db
    .select()
    .from(candles)
    .where(and(eq(candles.instrumentId, instrument.id), eq(candles.interval, options.interval)));
  log(`[ingest] database holds ${stored.length} bars for this instrument/interval`);

  // 数据质量守卫（策略 2026-12-07）：不可能的行情不写库，保留库内上一次的有效值，
  // 并把剔除清单打进日志。异常本身由 `repair:candles` 用权威源替换，不在这里猜。
  const quality = withoutImplausibleBars(series.candles);
  if (quality.dropped.length > 0) {
    log(
      `[ingest] WARNING dropped ${quality.dropped.length} implausible bar(s) (not written, stored values kept): ${describeImplausibleBars(quality.dropped)}`,
    );
  }

  const { pending, inserted, updated, skipped } = diffBars(
    stored,
    quality.kept,
    instrument.id,
    options.interval,
  );
  if (options.dryRun) {
    log(
      `[ingest] dry-run: would insert ${inserted}, update ${updated}, skip ${skipped}; nothing written`,
    );
  } else if (pending.length > 0) {
    // SQLite has a single writer; a concurrent API request can hold the write
    // lock for a moment. Retry briefly instead of failing the whole run.
    await withBusyRetry(
      () => writeBars(db, pending, log),
      (line) => log(line),
    );
  }

  const [stats] = await db
    .select({
      count: sql<number>`count(*)`,
      first: sql<number | null>`min(${candles.ts})`,
      last: sql<number | null>`max(${candles.ts})`,
    })
    .from(candles)
    .where(and(eq(candles.instrumentId, instrument.id), eq(candles.interval, options.interval)));

  return {
    symbol: instrument.symbol,
    name: instrument.name,
    secid,
    instrumentId: instrument.id,
    from: formatDate(options.from),
    to: formatDate(options.to),
    source: options.source,
    usedId: series.usedId,
    degraded: series.degraded,
    adjustment: series.adjustment,
    fetched: series.rowsFetched,
    mapped: series.candles.length,
    dropped,
    existing: updated + skipped,
    inserted,
    updated,
    skipped,
    dbBars: Number(stats?.count ?? 0),
    dbFirst: stats?.first == null ? null : toIsoString(stats.first),
    dbLast: stats?.last == null ? null : toIsoString(stats.last),
    dryRun: options.dryRun,
    durationMs: Date.now() - started,
  };
}

/** Daily series plus the provenance the CLI has to log. */
interface FetchedSeries extends EastmoneyCandleSeries {
  /** Endpoint that served the bars; null on the legacy direct-provider path. */
  usedId: string | null;
  degraded: boolean;
  adjustment: "qfq" | "none";
}

/**
 * Default path: fetch through `@epoch/datasource`, which owns the fallback chain.
 *
 * The adapter escalates to a window-preserving request when the chain's tail
 * payload cannot cover a historical range (see `ingest-datasource.ts`), so this
 * function only has to translate the result into the provider shape the rest of
 * the script already understands, and refuse unadjusted data unless asked.
 */
async function fetchSeriesViaDatasource(
  symbol: string,
  options: IngestOptions,
  log: (line: string) => void,
): Promise<FetchedSeries> {
  const fetch: DatasourceDailyFetch = await fetchDailyBarsViaDatasource(
    symbol,
    options.from,
    options.to,
    { timeoutMs: options.timeoutMs, log },
  );

  const sources = fetch.usedIds.length > 0 ? fetch.usedIds.join(" → ") : fetch.usedId;
  log(
    `[ingest] datasource usedId=${fetch.usedId} degraded=${fetch.degraded} sources=${sources} runs=${fetch.runs} cacheHits=${fetch.cacheHits}`,
  );
  if (fetch.attempts.length > 0) {
    log(
      `[ingest] fallback attempts: ${fetch.attempts
        .map((attempt) => `${attempt.id}:${attempt.errorCode}`)
        .join(", ")}`,
    );
  }
  if (fetch.incompleteSlices > 0) {
    log(
      `[ingest] WARNING ${fetch.incompleteSlices}/${fetch.slices} window slice(s) were not fully covered by any source`,
    );
  }
  if (fetch.adjustment !== "qfq" && !options.allowUnadjusted) {
    throw new Error(
      `Only unadjusted (不复权) bars were available for ${symbol} (usedId=${fetch.usedId}). ` +
        "Mixing raw and qfq prices corrupts the series, so ingest refuses it by default; " +
        "rerun with --allow-unadjusted only if the candles table is known to hold raw prices.",
    );
  }
  if (fetch.adjustment !== "qfq") {
    log("[ingest] WARNING writing UNADJUSTED prices (--allow-unadjusted): history is not restated");
  }

  return {
    name: null,
    code: symbol.slice(0, 6),
    rowsFetched: fetch.vendorBars,
    candles: fetch.bars,
    usedId: fetch.usedId,
    degraded: fetch.degraded,
    adjustment: fetch.adjustment,
  };
}

/** Legacy path: the direct Eastmoney provider (`--source eastmoney`). */
async function fetchSeriesViaEastmoney(
  symbol: string,
  options: IngestOptions,
): Promise<FetchedSeries> {
  const provider = createEastmoneyProvider({ timeoutMs: options.timeoutMs });
  const series = await provider.getCandleSeries({
    symbol,
    interval: options.interval,
    from: options.from,
    to: options.to,
  });
  return { ...series, usedId: null, degraded: false, adjustment: "qfq" };
}

/** Row-level diff between the vendor series and what the database already holds. */
export interface BarDiff {
  /** Rows to upsert (new bars plus revised bars). */
  pending: NewCandleRow[];
  inserted: number;
  updated: number;
  skipped: number;
}

/**
 * Compare freshly mapped candles against stored rows, keyed by UTC timestamp.
 *
 * Shared by the single-symbol script and `ingest:universe`: a bar is *inserted*
 * when the key is new, *skipped* when every OHLCV field already matches and
 * *updated* when it differs (the vendor rewrites forward-adjusted history).
 */
export function diffBars(
  stored: readonly CandleRow[],
  candles: readonly Candle[],
  instrumentId: string,
  interval: NewCandleRow["interval"],
): BarDiff {
  const storedByTs = new Map<string, CandleRow>();
  for (const row of stored) storedByTs.set(toIsoString(row.ts), row);

  const pending: NewCandleRow[] = [];
  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const candle of candles) {
    const row: NewCandleRow = {
      instrumentId,
      interval,
      ts: new Date(candle.time),
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
    };

    const prior = storedByTs.get(toIsoString(row.ts));
    if (!prior) {
      pending.push(row);
      inserted += 1;
      continue;
    }
    if (sameBar(prior, row)) {
      skipped += 1;
      continue;
    }
    pending.push(row);
    updated += 1;
  }

  return { pending, inserted, updated, skipped };
}

/**
 * How many distinct instruments one `writeBars` call will re-derive.
 *
 * A whole-market ingest batches ~1.1k bars for one symbol at a time, so this
 * only skips the refresh for callers that write the entire market in one call
 * (those are bulk loads that should run `pnpm db:read-model:rebuild` instead).
 */
const READ_MODEL_REFRESH_BUDGET = 400;

export interface WriteBarsOptions {
  /** Rows per INSERT statement inside the transaction (default 500). */
  chunkSize?: number;
}

/**
 * Upsert rows in idempotent chunks inside **one short transaction**; on conflict
 * the freshly fetched bar wins.
 *
 * One transaction per call and a bounded chunk size keep the write lock short
 * enough that a running API/ingest can interleave (the caller decides how many
 * rows to batch; `ingest:universe` commits every 2–3k rows).
 */
export async function writeBars(
  db: Db,
  rows: readonly NewCandleRow[],
  log: (line: string) => void,
  options: WriteBarsOptions = {},
): Promise<void> {
  const chunkSize = options.chunkSize ?? 500;
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`writeBars chunkSize must be a positive integer, got ${chunkSize}.`);
  }
  await db.transaction(async (tx) => {
    for (let offset = 0; offset < rows.length; offset += chunkSize) {
      const chunk = rows.slice(offset, offset + chunkSize);
      await tx
        .insert(candles)
        .values([...chunk])
        .onConflictDoUpdate({
          target: [candles.instrumentId, candles.interval, candles.ts],
          set: {
            open: sql`excluded.open`,
            high: sql`excluded.high`,
            low: sql`excluded.low`,
            close: sql`excluded.close`,
            volume: sql`excluded.volume`,
            // Re-ingesting a bar is a fresh arrival of revised data: the row's
            // point-in-time clock restarts, so an as-of read after the revision
            // correctly refuses to treat the new values as old news.
            ingestedAt: sql`excluded.ingested_at`,
          },
        });
      log(`[ingest] wrote ${Math.min(offset + chunkSize, rows.length)}/${rows.length} rows`);
    }
  });
  // Keep the materialised summary read model in lockstep with the candles. It is
  // derived state: a failed refresh only costs the fallback path, never data.
  try {
    const ids = [...new Set(rows.map((row) => String(row.instrumentId)))];
    if (ids.length > 0 && ids.length <= READ_MODEL_REFRESH_BUDGET) {
      await refreshDailyReadModel(db, ids);
    }
  } catch {
    // The candle write already committed; the next rebuild restores the model.
  }
}

/**
 * Retry a write when the database is temporarily locked.
 *
 * SQLite allows exactly one writer. The dev API may be writing when a CLI ingest
 * commits, so a `SQLITE_BUSY`/`SQLITE_LOCKED` is expected and transient — the
 * driver already sets `busy_timeout=5000`, and this adds a bounded retry on top
 * instead of failing (and losing) a whole run. Anything else is rethrown.
 *
 * The implementation lives in `sqlite/busy.ts` so ingest, backfill and the
 * snapshot job share one predicate and one backoff schedule.
 */
export const withBusyRetry = retryOnBusy;

/** Insert the instrument only when it is missing; existing metadata is kept. */
export async function ensureInstrument(
  db: Db,
  symbol: string,
  vendorName: string | null,
  descriptor: MarketInstrumentSeed | undefined,
): Promise<InstrumentRow> {
  const existing = await findInstrumentBySymbol(db, symbol);
  if (existing) return existing;

  if (descriptor) {
    return upsertInstrument(db, {
      symbol,
      name: descriptor.name,
      market: descriptor.market,
      exchange: descriptor.exchange,
      board: descriptor.board,
      currency: descriptor.currency,
      assetClass: descriptor.assetClass,
      sector: descriptor.sector,
      country: descriptor.country,
      sharesOutstanding: descriptor.sharesOutstanding,
      lotSize: descriptor.lotSize,
      priceLimitPct: descriptor.priceLimitPct,
      description: descriptor.description,
    });
  }

  return upsertInstrument(db, inferredInstrument(symbol, vendorName));
}

/**
 * Metadata for a code outside the built-in catalogue. Exchange/board/limit
 * come from A-share code conventions, so it is explicit about being inferred.
 */
export function inferredInstrument(symbol: string, vendorName: string | null): NewInstrumentRow {
  const code = symbol.slice(0, 6);
  const suffix = symbol.slice(-2);
  const exchange = suffix === "SH" ? "SSE" : suffix === "SZ" ? "SZSE" : "BSE";
  const isStar = code.startsWith("688");
  // 创业板 codes are 300/301/302: 301xxx arrived in 2021 and 302xxx later, but
  // the 20% limit and 创业板 board apply to all of them.
  const isChiNext = /^30[0-2]/.test(code);
  const isBeijing = suffix === "BJ";
  const name = vendorName?.trim() || symbol;

  return {
    symbol,
    name,
    market: "cn",
    exchange,
    board: isStar ? "科创板" : isChiNext ? "创业板" : isBeijing ? "北交所" : "主板",
    currency: "CNY",
    assetClass: "equity",
    sector: null,
    country: "CN",
    sharesOutstanding: null,
    lotSize: 100,
    priceLimitPct: isStar || isChiNext ? 0.2 : isBeijing ? 0.3 : 0.1,
    description: "东方财富前复权日线导入；交易所/板块/涨跌幅由代码规则推导，待人工补充。",
  };
}

/** Canonical `.SH/.SZ/.BJ` symbol for a bare code, mirroring the secid rules. */
function canonicalSymbol(input: string, secid: string): string {
  const trimmed = input.trim().toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(trimmed)) return trimmed;

  const [market, code] = secid.split(".");
  if (!code) throw new Error(`Cannot canonicalise "${input}" (secid ${secid}).`);
  const first = code[0];
  const suffix = market === "1" ? "SH" : first === "4" || first === "8" ? "BJ" : "SZ";
  return `${code}.${suffix}`;
}

function sameBar(
  prior: { open: number; high: number; low: number; close: number; volume: number },
  next: NewCandleRow,
): boolean {
  return (
    prior.open === next.open &&
    prior.high === next.high &&
    prior.low === next.low &&
    prior.close === next.close &&
    prior.volume === next.volume
  );
}

function parseCli(argv: readonly string[]): IngestOptions | null {
  const args = [...argv];
  // `pnpm --filter @epoch/db ingest -- --symbol …` forwards the `--` separator
  // verbatim; `node:util.parseArgs` would treat it as "end of options".
  if (args[0] === "--") args.shift();

  const { values } = parseArgs({
    args,
    options: {
      symbol: { type: "string", short: "s" },
      from: { type: "string" },
      to: { type: "string" },
      interval: { type: "string", default: "1d" },
      source: { type: "string" },
      provider: { type: "string" },
      timeout: { type: "string", default: "30000" },
      "allow-unadjusted": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(USAGE);
    return null;
  }

  if (values.interval !== "1d") {
    throw new Error(`--interval only supports "1d" (daily bars); got "${values.interval}".`);
  }

  const timeoutMs = Number(values.timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `--timeout must be a positive number of milliseconds, got "${values.timeout}".`,
    );
  }

  const source = parseSource(values.source ?? values.provider, values["allow-unadjusted"] === true);

  const symbol = values.symbol?.trim();
  if (!symbol) throw new Error("--symbol is required, e.g. --symbol 600519.SH.");

  const from = parseDateArg("from", values.from);
  const to = parseDateArg("to", values.to);
  if (from.getTime() > to.getTime()) {
    throw new Error(`--from (${formatDate(from)}) must not be after --to (${formatDate(to)}).`);
  }

  return {
    symbol,
    from,
    to,
    interval: "1d",
    timeoutMs,
    dryRun: values["dry-run"] === true,
    source,
    allowUnadjusted: values["allow-unadjusted"] === true,
  };
}

/**
 * Resolve `--source` / `--provider` / `INGEST_SOURCE`.
 *
 * `--provider eastmoney` is kept as the documented escape hatch back to the
 * direct provider; the interface layer is the default because it carries the
 * fallback chain that makes ingest survive an Eastmoney ban.
 */
export function parseSource(value: string | undefined, allowUnadjusted: boolean): IngestSource {
  const raw = (value ?? process.env.INGEST_SOURCE ?? "datasource").trim().toLowerCase();
  if (raw === "" || raw === "datasource" || raw === "interface") return "datasource";
  if (raw === "eastmoney" || raw === "provider") {
    if (allowUnadjusted) {
      throw new Error("--allow-unadjusted is meaningless with --source eastmoney (qfq only).");
    }
    return "eastmoney";
  }
  throw new Error(
    `--source/--provider must be "datasource" or "eastmoney", got "${value ?? raw}".`,
  );
}

function parseDateArg(name: string, value: string | undefined): Date {
  if (!value) throw new Error(`--${name} is required, e.g. --${name} 2018-01-01.`);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) throw new Error(`--${name} must be YYYY-MM-DD, got "${value}".`);

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`--${name} is not a real calendar date: "${value}".`);
  }
  return date;
}

const formatDate = toIsoDateKey;

function printSummary(summary: IngestSummary): void {
  const provenance =
    summary.source === "datasource"
      ? `usedId=${summary.usedId} degraded=${summary.degraded} adjustment=${summary.adjustment}`
      : `source=eastmoney (direct provider) adjustment=${summary.adjustment}`;
  console.log(
    `[ingest] ${summary.symbol} ${summary.name} (secid=${summary.secid}) ${summary.from}..${summary.to}`,
  );
  console.log(`[ingest] ${provenance}`);
  console.log(
    `[ingest] fetched=${summary.fetched} mapped=${summary.mapped} dropped=${summary.dropped}`,
  );
  console.log(
    `[ingest] existing=${summary.existing} inserted=${summary.inserted} updated=${summary.updated} skipped=${summary.skipped}${summary.dryRun ? " (dry-run)" : ""}`,
  );
  console.log(`[ingest] candles in database: ${summary.dbBars}`);
  console.log(`[ingest] summary ${JSON.stringify(summary)}`);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** True when this module is the script the runtime was asked to execute. */
const isEntrypoint = (() => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  try {
    await main();
  } catch (error) {
    const block = blockSignalOf(error);
    console.error(`[ingest] failed: ${describeError(error)}`);
    if (block !== null) {
      // A blocked upstream is an operational stop, not a bug: print the policy
      // instead of a stack trace and leave the exit code non-zero.
      console.error(`[ingest] ${describeBlock(block)}`);
    }
    if (error instanceof Error && error.cause !== undefined) {
      console.error(`[ingest] cause: ${describeError(error.cause)}`);
    }
    process.exitCode = 1;
  }
}
