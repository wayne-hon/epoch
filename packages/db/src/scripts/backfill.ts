import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { candles } from "../schema/candles";
import { type InstrumentRow, instruments } from "../schema/instruments";
import { sleep, toIsoDateKey, toIsoString } from "../sqlite/time";
import type { Db } from "../types";
import { diffBars, withBusyRetry, writeBars } from "./ingest";
import {
  canonicalSymbol,
  type DatasourceDailyFetch,
  fetchDailyBarsViaDatasource,
} from "./ingest-datasource";

/**
 * Backfill real daily bars over the demo seed's synthetic 2026 tail.
 *
 * The repository ships a deterministic synthetic dataset so the app boots with
 * charts, but that seed wrote *invented* 2026 bars for the showcase instruments
 * (and a full 2026 for the non-cn markets). Validation and `db:reconcile` were
 * therefore running on fake prices: the 2025-12 part matched the vendor and every
 * 2026 bar drifted. This script replaces the synthetic tail with real,
 * forward-adjusted (qfq) bars fetched through the datasource interface layer,
 * and *inserts* the 2026 bars the seed never wrote for the rest of the universe.
 *
 * Design notes:
 *
 * - The per-symbol fetch/diff/write helpers are the exact ones `ingest` uses
 *   (`fetchDailyBarsViaDatasource`, `diffBars`, `writeBars`, `withBusyRetry`),
 *   so provenance (usedId/degraded), window slicing and idempotency stay in one
 *   place instead of being re-implemented here.
 * - Writes are upserts keyed by `(instrument_id, interval, ts)` inside **one
 *   short transaction per symbol** (`writeBars` chunks internally). That keeps
 *   the SQLite write lock free for the dev API, which may be serving requests
 *   from the same file, and `withBusyRetry` rides out a transient
 *   `SQLITE_BUSY` instead of losing a symbol.
 * - Requests are spaced by `--sleep` (default and minimum 120 ms per symbol):
 *   the vendor chain is shared infrastructure and 300 symbols × several HTTP
 *   calls is enough traffic to trip a rate limiter.
 * - A symbol with no vendor bars is recorded and skipped — never written as an
 *   empty or carried-forward bar. The trade date window is mirrored from the
 *   vendor, not invented.
 *
 * Usage (from the repo root):
 *
 *   pnpm --filter @epoch/db backfill -- --limit 5 --dry-run
 *   pnpm --filter @epoch/db backfill -- --limit 100
 *   pnpm --filter @epoch/db backfill -- --from 2025-12-01 --to 2026-12-03
 *
 * The run prints one JSON summary line prefixed `[backfill] summary` so a CI
 * job can assert on `replacedSynthetic2026`, `failed` and `no2026`.
 */

const USAGE = `Usage: pnpm --filter @epoch/db backfill -- [options]

Backfill real forward-adjusted (qfq) daily bars through the datasource interface
layer (cn.equity.daily → cn.equity.daily_tx → cn.equity.kline_sina) and upsert
them into the candles table, replacing the synthetic 2026 tail left by the seed.

Options:
  --from <YYYY-MM-DD>   First bar date (inclusive). Default: 2025-12-01.
  --to <YYYY-MM-DD>     Last bar date (inclusive). Default: today (UTC). A future
                        date is clamped to today: no bars exist beyond it.
  --market <id>         Instrument market to backfill. Default: cn.
  --limit <n>           Only the first n eligible symbols (0 = all). Default: 0.
  --symbols <list>      Comma-separated symbols to restrict the run (for a
                        targeted re-run after a partial failure).
  --sleep <ms>          Pause between symbols in ms (default 800, minimum 800).
                        The vendors rate-limit aggressively: a 120ms cadence has
                        already tripped a block, so this floor is deliberate.
  --jitter <ms>         Random 0..<ms> added on top of --sleep (default 400) so
                        the cadence is not a fixed fingerprint.
  --timeout <ms>        Per-request HTTP timeout in ms (default 30000).
  --max-consecutive-failures <n>
                        Stop the whole run after n consecutive symbols without a
                        successful qfq fetch (default 3). A 429/403/501/connection
                        reset aborts immediately, no matter the counter.
  --dry-run             Fetch and diff, but write nothing.
  --json                Print only the machine-readable summary (progress goes
                        to stderr).
  --help, -h            Show this help.

Examples:
  pnpm --filter @epoch/db backfill -- --limit 5 --dry-run
  pnpm --filter @epoch/db backfill -- --limit 100
  pnpm --filter @epoch/db backfill -- --from 2025-12-01 --to 2026-12-03
`;

/** Default first bar date: one month before the synthetic tail starts. */
const DEFAULT_FROM = "2025-12-01";
/**
 * Politeness floor between symbols. The vendor chain is shared and rate-limits
 * hard: 296 symbols at a fixed 120ms cadence tripped a Tencent block (HTTP 501)
 * on 2026-12-04 after ~1,200 requests, so the default is 800ms + jitter.
 */
const MIN_SLEEP_MS = 800;
const DEFAULT_SLEEP_MS = 800;
/** Random extra pause on top of `--sleep`, so the cadence is not a fingerprint. */
const DEFAULT_JITTER_MS = 400;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Consecutive symbols without a usable qfq answer before the run gives up. */
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
/** Daily interval key; the table also holds `1h` bars this script never touches. */
const ONE_DAY = "1d" as const;
/** First instant the synthetic seed wrote: everything before it is real data. */
const JAN_1_2026 = new Date(Date.UTC(2026, 0, 1));

interface BackfillOptions {
  from: Date;
  to: Date;
  market: string;
  limit: number;
  symbols: string[] | null;
  sleepMs: number;
  jitterMs: number;
  timeoutMs: number;
  maxConsecutiveFailures: number;
  dryRun: boolean;
  json: boolean;
}

/** One symbol the run could not backfill, with the reason kept verbatim. */
export interface BackfillSymbolFailure {
  symbol: string;
  reason: string;
}

/** A symbol the vendor has bars for, but none inside the requested window 2026. */
export interface BackfillNo2026 {
  symbol: string;
  name: string;
  bars: number;
  firstBar: string | null;
  lastBar: string | null;
}

/** Machine-readable outcome of one backfill run. */
export interface BackfillSummary {
  market: string;
  window: { from: string; to: string };
  dryRun: boolean;
  sleepMs: number;
  instruments: {
    /** Rows in `instruments` for the requested market. */
    market: number;
    /** Symbols the daily interfaces can serve (`.SH`/`.SZ`). */
    eligible: number;
    /** Symbols actually attempted after `--symbols` / `--limit`. */
    selected: number;
    skippedBeijing: number;
    skippedOtherExchange: number;
  };
  attempted: number;
  /** Symbols that fetched bars (includes `no2026`: no real bar in the window). */
  succeeded: number;
  /** Symbols whose fetch failed for an unexpected reason. */
  failed: number;
  /** Symbols the vendor has no bars for at all (delisted / not on the chain). */
  noData: number;
  /** Symbols served bars but none in 2026 (suspended or not yet listed). */
  no2026: number;
  /** Symbols skipped because the only source answer was unadjusted (不复权). */
  unadjusted: number;
  bars: {
    fetched: number;
    inserted: number;
    updated: number;
    skipped: number;
    /** Rows written by *revising* a stored 2026 bar: the synthetic replacements. */
    replacedSynthetic2026: number;
    /** Rows written because 2026 had no stored bar at all (the rest of the universe). */
    inserted2026: number;
  };
  degraded: number;
  usedIds: Record<string, number>;
  /** Upstream HTTP calls issued this run (`fetch.runs` summed over symbols). */
  requests: number;
  /** Cadence actually used, for the review document / incident reports. */
  cadence: { sleepMs: number; jitterMs: number };
  /** Risk-control circuit breaker state (see §"风控" in the review doc). */
  stopped: {
    early: boolean;
    /** ISO timestamp of the abort, or null when the run finished its list. */
    at: string | null;
    reason: string | null;
    /** Symbols attempted (including the one that failed) and left untouched. */
    processed: number;
    remaining: number;
    consecutiveFailures: number;
  };
  db: {
    /** 1d bars of this market inside the window, before and after the run. */
    windowBarsBefore: number;
    windowBarsAfter: number;
    /** Instruments of this market holding at least one 2026 bar. */
    instruments2026Before: number;
    instruments2026After: number;
    firstBefore: string | null;
    lastBefore: string | null;
    firstAfter: string | null;
    lastAfter: string | null;
  };
  failureList: BackfillSymbolFailure[];
  noDataList: BackfillSymbolFailure[];
  no2026List: BackfillNo2026[];
  unknownSymbols: string[];
  durationMs: number;
  avgMsPerSymbol: number;
}

interface DbWindowStats {
  bars: number;
  instruments: number;
  first: string | null;
  last: string | null;
}

type SymbolStatus = "written" | "no-data" | "no-2026" | "unadjusted" | "failed";

interface SymbolResult {
  symbol: string;
  name: string;
  status: SymbolStatus;
  reason?: string;
  bars: number;
  inserted: number;
  updated: number;
  skipped: number;
  inserted2026: number;
  replaced2026: number;
  usedId: string;
  degraded: boolean;
  runs: number;
  cacheHits: number;
  firstBar: string | null;
  lastBar: string | null;
  /** True when the fetch trail contained a rate-limit / WAF signal (429/403/501/reset). */
  blocked: boolean;
  /** The matching log line, kept for the incident report. */
  blockSignal: string | null;
  durationMs: number;
}

async function main(): Promise<void> {
  loadRootEnv();

  let options: BackfillOptions | null;
  try {
    options = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(`[backfill] ${describeError(error)}`);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  if (!options) return;

  const log = options.json
    ? (line: string) => console.error(line)
    : (line: string) => console.log(line);

  const handle = await createDatabase({ migrate: false });
  try {
    log(`[backfill] database: ${handle.describe()}`);
    const summary = await runBackfill(handle.db, options, log);
    if (summary.failed > 0 || summary.stopped.early) process.exitCode = 1;
  } finally {
    await handle.close();
  }
}

/** Read the instrument universe and backfill every selected symbol in turn. */
export async function runBackfill(
  db: Db,
  options: BackfillOptions,
  log: (line: string) => void = () => {},
): Promise<BackfillSummary> {
  const started = Date.now();
  log(
    `[backfill] market=${options.market} window=${formatDate(options.from)}..${formatDate(options.to)} dryRun=${options.dryRun} cadence=${options.sleepMs}+0..${options.jitterMs}ms limit=${options.limit}`,
  );

  const marketRows = await db
    .select()
    .from(instruments)
    .where(eq(instruments.market, options.market))
    .orderBy(asc(instruments.symbol));

  // The daily interfaces' fallbacks only serve `.SH`/`.SZ`; 北交所 is explicit
  // (`fetchDailyBarsViaDatasource` refuses it) so it is counted and skipped here.
  const eligible: InstrumentRow[] = [];
  let skippedBeijing = 0;
  let skippedOtherExchange = 0;
  for (const row of marketRows) {
    if (/\.(SH|SZ)$/.test(row.symbol)) eligible.push(row);
    else if (row.symbol.endsWith(".BJ")) skippedBeijing += 1;
    else skippedOtherExchange += 1;
  }

  const unknownSymbols: string[] = [];
  let selected = eligible;
  if (options.symbols) {
    const eligibleSymbols = new Set(eligible.map((row) => row.symbol));
    selected = eligible.filter((row) => options.symbols?.includes(row.symbol) === true);
    for (const symbol of options.symbols) {
      if (!eligibleSymbols.has(symbol)) unknownSymbols.push(symbol);
    }
  }
  if (options.limit > 0) selected = selected.slice(0, options.limit);

  log(
    `[backfill] instruments market=${marketRows.length} eligible=${eligible.length} selected=${selected.length} skippedBeijing=${skippedBeijing} skippedOtherExchange=${skippedOtherExchange}`,
  );
  if (unknownSymbols.length > 0) {
    log(`[backfill] WARNING unknown/ineligible --symbols: ${unknownSymbols.join(", ")}`);
  }

  const windowBefore = await readWindowStats(db, options);
  const instruments2026Before = await count2026Instruments(db, options.market);

  const failureList: BackfillSymbolFailure[] = [];
  const noDataList: BackfillSymbolFailure[] = [];
  const no2026List: BackfillNo2026[] = [];
  const usedIds: Record<string, number> = {};
  const totals = {
    fetched: 0,
    inserted: 0,
    updated: 0,
    skipped: 0,
    inserted2026: 0,
    replaced2026: 0,
    degraded: 0,
    unadjusted: 0,
  };
  let succeeded = 0;
  let wrote = 0;

  // Risk-control state. The vendors are a shared resource; a run must stop at the
  // first hard sign of throttling instead of retrying the rest of the list.
  let requests = 0;
  let consecutiveFailures = 0;
  let stoppedEarly = false;
  let stoppedAt: string | null = null;
  let stopReason: string | null = null;
  let processed = 0;

  for (const [index, instrument] of selected.entries()) {
    const result = await processSymbol(db, options, instrument, log);
    const done = index + 1;
    processed = done;
    requests += result.runs;
    const usable = result.status === "written" || result.status === "no-2026";
    consecutiveFailures = usable ? 0 : consecutiveFailures + 1;

    if (result.status === "written" || result.status === "no-2026") succeeded += 1;
    if (result.status === "written") wrote += 1;
    if (result.status === "failed")
      failureList.push({ symbol: result.symbol, reason: result.reason ?? "unknown" });
    if (result.status === "no-data")
      noDataList.push({ symbol: result.symbol, reason: result.reason ?? "" });
    if (result.status === "no-2026") {
      no2026List.push({
        symbol: result.symbol,
        name: result.name,
        bars: result.bars,
        firstBar: result.firstBar,
        lastBar: result.lastBar,
      });
    }
    if (result.usedId) usedIds[result.usedId] = (usedIds[result.usedId] ?? 0) + 1;
    if (result.degraded) totals.degraded += 1;
    if (result.status === "unadjusted") totals.unadjusted += 1;
    totals.fetched += result.bars;
    totals.inserted += result.inserted;
    totals.updated += result.updated;
    totals.skipped += result.skipped;
    totals.inserted2026 += result.inserted2026;
    totals.replaced2026 += result.replaced2026;

    const elapsed = Date.now() - started;
    const avg = elapsed / done;
    const eta = Math.round(avg * (selected.length - done));
    const detail =
      result.status === "written" || result.status === "no-2026"
        ? `bars=${result.bars} ins=${result.inserted} upd=${result.updated} skip=${result.skipped} replaced2026=${result.replaced2026} inserted2026=${result.inserted2026} source=${result.usedId}${result.degraded ? " (degraded)" : ""}`
        : `${result.status}${result.reason ? ` ${result.reason}` : ""}`;
    log(
      `[backfill] ${done}/${selected.length} ${result.symbol} ${result.name} ${detail} ${result.durationMs}ms eta=${formatDuration(eta)}`,
    );

    if (result.blocked) {
      stoppedEarly = true;
      stoppedAt = new Date().toISOString();
      stopReason = `rate-limit/WAF signal: ${result.blockSignal ?? "unknown"}`;
      log(
        `[backfill] STOP at ${stoppedAt}: ${stopReason} (symbol ${result.symbol}); not continuing the list.`,
      );
      break;
    }
    if (consecutiveFailures >= options.maxConsecutiveFailures) {
      stoppedEarly = true;
      stoppedAt = new Date().toISOString();
      stopReason = `${consecutiveFailures} consecutive symbols without a usable qfq answer`;
      log(`[backfill] STOP at ${stoppedAt}: ${stopReason}; not continuing the list.`);
      break;
    }

    if (done < selected.length) {
      await sleep(options.sleepMs + randomIntInclusive(0, options.jitterMs));
    }
  }

  // A bulk upsert leaves the planner's histogram stale; refresh it once.
  if (!options.dryRun && wrote > 0) {
    await db.run(sql`ANALYZE candles`);
  }

  const windowAfter = await readWindowStats(db, options);
  const instruments2026After = await count2026Instruments(db, options.market);
  const durationMs = Date.now() - started;

  const summary: BackfillSummary = {
    market: options.market,
    window: { from: formatDate(options.from), to: formatDate(options.to) },
    dryRun: options.dryRun,
    sleepMs: options.sleepMs,
    instruments: {
      market: marketRows.length,
      eligible: eligible.length,
      selected: selected.length,
      skippedBeijing,
      skippedOtherExchange,
    },
    attempted: processed,
    succeeded,
    failed: failureList.length,
    noData: noDataList.length,
    no2026: no2026List.length,
    unadjusted: totals.unadjusted,
    bars: {
      fetched: totals.fetched,
      inserted: totals.inserted,
      updated: totals.updated,
      skipped: totals.skipped,
      replacedSynthetic2026: totals.replaced2026,
      inserted2026: totals.inserted2026,
    },
    degraded: totals.degraded,
    usedIds,
    requests,
    cadence: { sleepMs: options.sleepMs, jitterMs: options.jitterMs },
    stopped: {
      early: stoppedEarly,
      at: stoppedAt,
      reason: stopReason,
      processed,
      remaining: selected.length - processed,
      consecutiveFailures,
    },
    db: {
      windowBarsBefore: windowBefore.bars,
      windowBarsAfter: windowAfter.bars,
      instruments2026Before,
      instruments2026After,
      firstBefore: windowBefore.first,
      lastBefore: windowBefore.last,
      firstAfter: windowAfter.first,
      lastAfter: windowAfter.last,
    },
    failureList,
    noDataList,
    no2026List,
    unknownSymbols,
    durationMs,
    avgMsPerSymbol: processed > 0 ? Math.round(durationMs / processed) : 0,
  };

  printSummary(summary, options);
  return summary;
}

/**
 * Fetch, diff and upsert one symbol.
 *
 * Never throws for a per-symbol problem: a fetch failure or an unadjusted-only
 * answer is reported in the result so the run can continue. The only exceptions
 * that escape are genuine database errors (busy retries exhausted), which must
 * fail the run rather than be silently swallowed.
 */
async function processSymbol(
  db: Db,
  options: BackfillOptions,
  instrument: InstrumentRow,
  log: (line: string) => void,
): Promise<SymbolResult> {
  const started = Date.now();
  const base: Omit<SymbolResult, "status" | "durationMs"> = {
    symbol: instrument.symbol,
    name: instrument.name,
    bars: 0,
    inserted: 0,
    updated: 0,
    skipped: 0,
    inserted2026: 0,
    replaced2026: 0,
    usedId: "",
    degraded: false,
    runs: 0,
    cacheHits: 0,
    firstBar: null,
    lastBar: null,
    blocked: false,
    blockSignal: null,
  };

  let fetch: DatasourceDailyFetch;
  // The adapter folds per-source failures into a generic "no bars" error, so the
  // only place the HTTP status survives is its own progress log. Capture it and
  // inspect it: a 429/403/501 or a connection reset means "stop the run", not
  // "this symbol is broken".
  const fetchLines: string[] = [];
  try {
    fetch = await fetchDailyBarsViaDatasource(instrument.symbol, options.from, options.to, {
      timeoutMs: options.timeoutMs,
      log: (line) => fetchLines.push(line),
    });
  } catch (error) {
    const reason = describeError(error);
    // `fetchDailyBarsViaDatasource` throws exactly this when every source came
    // back empty: a delisted / chain-unsupported symbol, not an outage.
    const status: SymbolStatus = /no daily bars|nothing to ingest/i.test(reason)
      ? "no-data"
      : "failed";
    const signal = detectBlockSignal([...fetchLines, reason]);
    return {
      ...base,
      status,
      reason,
      blocked: signal !== null,
      blockSignal: signal,
      durationMs: Date.now() - started,
    };
  }

  const bars = fetch.bars;
  const blockSignal = detectBlockSignal(fetchLines);
  const provenance = {
    bars: bars.length,
    usedId: fetch.usedId,
    degraded: fetch.degraded,
    runs: fetch.runs,
    cacheHits: fetch.cacheHits,
    firstBar: bars[0]?.time ?? null,
    lastBar: bars[bars.length - 1]?.time ?? null,
    blocked: blockSignal !== null,
    blockSignal,
  };

  // Mixing raw (不复权, Sina spare tyre) with qfq bars corrupts the series; the
  // candles table holds qfq prices, so an unadjusted answer is a skip, not data.
  if (fetch.adjustment !== "qfq") {
    return {
      ...base,
      ...provenance,
      status: "unadjusted",
      reason: `only unadjusted bars available (${fetch.usedId})`,
      durationMs: Date.now() - started,
    };
  }

  const stored = await db
    .select()
    .from(candles)
    .where(and(eq(candles.instrumentId, instrument.id), eq(candles.interval, ONE_DAY)));

  const diff = diffBars(stored, bars, instrument.id, ONE_DAY);

  // Classify the pending rows: a key that already exists in the 2026 range is a
  // synthetic bar being *replaced*; a new 2026 key is a bar the seed never wrote.
  const storedKeys = new Set(stored.map((row) => toIsoString(row.ts)));
  const jan2026 = JAN_1_2026.getTime();
  let inserted2026 = 0;
  let replaced2026 = 0;
  for (const row of diff.pending) {
    if (row.ts.getTime() < jan2026) continue;
    if (storedKeys.has(toIsoString(row.ts))) replaced2026 += 1;
    else inserted2026 += 1;
  }

  if (!options.dryRun && diff.pending.length > 0) {
    // One short transaction per symbol keeps the SQLite write lock brief while
    // the dev API is serving from the same file; busy retries ride out a clash.
    await withBusyRetry(() => writeBars(db, diff.pending, () => {}), log);
  }

  // `no-2026` only means something when the window actually reaches 2026; for a
  // pre-2026 investigation window every symbol would trivially look "no-2026".
  const windowReaches2026 = options.to.getTime() >= jan2026;
  const has2026 = bars.some((bar) => Date.parse(bar.time) >= jan2026);
  return {
    ...base,
    ...provenance,
    status: has2026 || !windowReaches2026 ? "written" : "no-2026",
    inserted: diff.inserted,
    updated: diff.updated,
    skipped: diff.skipped,
    inserted2026,
    replaced2026,
    durationMs: Date.now() - started,
  };
}

/** Bars / instruments of one market inside `[from, to]` for the `1d` interval. */
async function readWindowStats(db: Db, options: BackfillOptions): Promise<DbWindowStats> {
  const [row] = await db
    .select({
      bars: sql<number>`count(*)`,
      instruments: sql<number>`count(distinct ${candles.instrumentId})`,
      first: sql<number | null>`min(${candles.ts})`,
      last: sql<number | null>`max(${candles.ts})`,
    })
    .from(candles)
    .innerJoin(instruments, eq(instruments.id, candles.instrumentId))
    .where(
      and(
        eq(instruments.market, options.market),
        eq(candles.interval, ONE_DAY),
        gte(candles.ts, options.from),
        lte(candles.ts, options.to),
      ),
    );

  return {
    bars: Number(row?.bars ?? 0),
    instruments: Number(row?.instruments ?? 0),
    first: row?.first == null ? null : toIsoString(row.first),
    last: row?.last == null ? null : toIsoString(row.last),
  };
}

/** How many instruments of `market` hold at least one `1d` bar in 2026. */
async function count2026Instruments(db: Db, market: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(distinct ${candles.instrumentId})` })
    .from(candles)
    .innerJoin(instruments, eq(instruments.id, candles.instrumentId))
    .where(
      and(
        eq(instruments.market, market),
        eq(candles.interval, ONE_DAY),
        gte(candles.ts, JAN_1_2026),
      ),
    );
  return Number(row?.count ?? 0);
}

function printSummary(summary: BackfillSummary, options: BackfillOptions): void {
  const log = options.json
    ? (line: string) => console.error(line)
    : (line: string) => console.log(line);
  log(
    `[backfill] market=${summary.market} ${summary.window.from}..${summary.window.to}${summary.dryRun ? " (dry-run)" : ""}`,
  );
  log(
    `[backfill] instruments market=${summary.instruments.market} eligible=${summary.instruments.eligible} selected=${summary.instruments.selected} skippedBeijing=${summary.instruments.skippedBeijing} skippedOtherExchange=${summary.instruments.skippedOtherExchange}`,
  );
  log(
    `[backfill] symbols attempted=${summary.attempted} succeeded=${summary.succeeded} failed=${summary.failed} noData=${summary.noData} no2026=${summary.no2026} unadjusted=${summary.unadjusted} degraded=${summary.degraded}`,
  );
  log(
    `[backfill] requests=${summary.requests} cadence=${summary.cadence.sleepMs}+0..${summary.cadence.jitterMs}ms`,
  );
  if (summary.stopped.early) {
    log(
      `[backfill] STOPPED EARLY at ${summary.stopped.at ?? "-"}: ${summary.stopped.reason ?? "unknown"}; processed=${summary.stopped.processed} remaining=${summary.stopped.remaining}`,
    );
  }
  log(
    `[backfill] bars fetched=${summary.bars.fetched} inserted=${summary.bars.inserted} updated=${summary.bars.updated} skipped=${summary.bars.skipped} replacedSynthetic2026=${summary.bars.replacedSynthetic2026} inserted2026=${summary.bars.inserted2026}${summary.dryRun ? " (nothing written)" : ""}`,
  );
  log(`[backfill] sources ${JSON.stringify(summary.usedIds)}`);
  log(
    `[backfill] db 1d bars in window: ${summary.db.windowBarsBefore} → ${summary.db.windowBarsAfter}; instruments with 2026 bars: ${summary.db.instruments2026Before} → ${summary.db.instruments2026After}`,
  );
  log(
    `[backfill] db coverage: ${summary.db.firstBefore ?? "-"}..${summary.db.lastBefore ?? "-"} → ${summary.db.firstAfter ?? "-"}..${summary.db.lastAfter ?? "-"}`,
  );
  log(`[backfill] durationMs=${summary.durationMs} avgMsPerSymbol=${summary.avgMsPerSymbol}`);
  for (const item of summary.failureList) {
    log(`[backfill] FAILED ${item.symbol}: ${item.reason}`);
  }
  for (const item of summary.noDataList) {
    log(`[backfill] no-data ${item.symbol}: ${item.reason}`);
  }
  for (const item of summary.no2026List) {
    log(
      `[backfill] no-2026 ${item.symbol} ${item.name}: vendor bars=${item.bars} cover ${item.firstBar ?? "-"}..${item.lastBar ?? "-"} (delisted/suspended/no bar in window)`,
    );
  }
  // The JSON summary is the contract for CI and the review document.
  log(`[backfill] summary ${JSON.stringify(summary)}`);
  if (!summary.dryRun && summary.unknownSymbols.length > 0) {
    log(`[backfill] unknown --symbols: ${summary.unknownSymbols.join(", ")}`);
  }
}

function parseCli(argv: readonly string[]): BackfillOptions | null {
  const args = [...argv];
  // `pnpm --filter @epoch/db backfill -- --limit 5` forwards the `--`.
  if (args[0] === "--") args.shift();

  const { values } = parseArgs({
    args,
    options: {
      from: { type: "string" },
      to: { type: "string" },
      market: { type: "string", default: "cn" },
      limit: { type: "string", default: "0" },
      symbols: { type: "string" },
      sleep: { type: "string", default: String(DEFAULT_SLEEP_MS) },
      jitter: { type: "string", default: String(DEFAULT_JITTER_MS) },
      "max-consecutive-failures": {
        type: "string",
        default: String(DEFAULT_MAX_CONSECUTIVE_FAILURES),
      },
      timeout: { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(USAGE);
    return null;
  }

  const market = (values.market ?? "cn").trim().toLowerCase();
  if (market === "") throw new Error("--market must not be empty.");
  const limit = parseIntArg("limit", values.limit, { min: 0 });
  const sleepMs = parseIntArg("sleep", values.sleep, { min: MIN_SLEEP_MS, max: 10_000 });
  const jitterMs = parseIntArg("jitter", values.jitter, { min: 0, max: 5_000 });
  const maxConsecutiveFailures = parseIntArg(
    "max-consecutive-failures",
    values["max-consecutive-failures"],
    { min: 1, max: 100 },
  );
  const timeoutMs = parseIntArg("timeout", values.timeout, { min: 1, max: 120_000 });

  const requestedTo = parseDateArg("to", values.to ?? formatDate(utcToday()));
  const today = utcToday();
  const from = parseDateArg("from", values.from ?? DEFAULT_FROM);
  const to = requestedTo.getTime() > today.getTime() ? today : requestedTo;
  if (to.getTime() !== requestedTo.getTime()) {
    console.log(
      `[backfill] --to ${formatDate(requestedTo)} is in the future; clamping the fetch window to today (${formatDate(today)}).`,
    );
  }
  if (from.getTime() > to.getTime()) {
    throw new Error(`--from (${formatDate(from)}) must not be after --to (${formatDate(to)}).`);
  }

  let symbols: string[] | null = null;
  const rawSymbols = values.symbols?.trim();
  if (rawSymbols) {
    symbols = rawSymbols
      .split(",")
      .map((item) => canonicalSymbol(item))
      .filter((item) => item.length > 0);
    if (symbols.length === 0) throw new Error("--symbols did not contain any symbol.");
  }

  return {
    from,
    to,
    market,
    limit,
    symbols,
    sleepMs,
    jitterMs,
    timeoutMs,
    maxConsecutiveFailures,
    dryRun: values["dry-run"] === true,
    json: values.json === true,
  };
}

function parseIntArg(
  name: string,
  value: string | undefined,
  bounds: { min: number; max?: number },
): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`--${name} must be an integer, got "${value}".`);
  }
  if (parsed < bounds.min) {
    throw new Error(`--${name} must be >= ${bounds.min}, got ${parsed}.`);
  }
  if (bounds.max !== undefined && parsed > bounds.max) {
    throw new Error(`--${name} must be <= ${bounds.max}, got ${parsed}.`);
  }
  return parsed;
}

function parseDateArg(name: string, value: string): Date {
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

function utcToday(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

const formatDate = toIsoDateKey;

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Recognise a rate-limit / WAF answer in the adapter's fetch trail.
 *
 * `DatasourceError` phrases HTTP failures as `Endpoint "<id>" returned HTTP
 * <status>.`, and a vendor that starts rate-limiting usually answers 429/403/501
 * (or drops the connection) for every subsequent request. Those must abort the
 * whole run: continuing only extends the block. `blocked_endpoint` is *not* a
 * signal — Eastmoney is permanently blocked on this egress IP and the chain is
 * expected to degrade past it on every single symbol.
 */
function detectBlockSignal(lines: readonly string[]): string | null {
  const pattern =
    /returned HTTP (?:429|403|501)\b|\b(?:429|403|501)\b.*(?:rate|limit|forbidden|not implemented)|ECONNRESET|UND_ERR_SOCKET|socket hang up|connection reset/i;
  for (const line of lines) {
    if (pattern.test(line)) return line.trim().slice(0, 240);
  }
  return null;
}

/** Uniform integer in `[min, max]` (inclusive); `max < min` collapses to `min`. */
function randomIntInclusive(min: number, max: number): number {
  if (max <= min) return min;
  return min + Math.floor(Math.random() * (max - min + 1));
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
    console.error(`[backfill] failed: ${describeError(error)}`);
    if (error instanceof Error && error.cause !== undefined) {
      console.error(`[backfill] cause: ${describeError(error.cause)}`);
    }
    process.exitCode = 1;
  }
}
