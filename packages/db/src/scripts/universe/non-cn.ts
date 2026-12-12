import { writeFile } from "node:fs/promises";
import type { Candle } from "@epoch/core";
import {
  createDatasourceClient,
  type DatasourceClient,
  registerBuiltinEndpoints,
} from "@epoch/datasource";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { createDatabase } from "../../client";
import { getFlag, setFlag } from "../../repositories/system-flags";
import { type CandleRow, candles } from "../../schema/candles";
import { instruments } from "../../schema/instruments";
import type { JsonValue } from "../../schema/system-flags";
import { sleep, toIsoDateKey } from "../../sqlite/time";
import type { Db } from "../../types";
import {
  blockSignalOf,
  describeBlock,
  diffBars,
  politenessDelayMs,
  stopOnBlock,
  withBusyRetry,
  writeBars,
} from "../ingest";
import { estimateLimit, planWindows } from "../ingest-datasource";
import type { UniverseIngestOptions } from "./args";
import {
  countBars,
  defaultOutPath,
  describeError,
  fileBytes,
  sqlitePathFromDescribe,
} from "./summary";

/**
 * `ingest:universe --market us|hk`: replace the seeded **synthetic** daily bars
 * of the non-CN demo universe with real bars from the datasource interface layer.
 *
 * Why this path differs from the CN runner (`./runner`):
 *
 * - The non-CN universe is a curated, fixed set already present in
 *   `instruments` (US 15 + HK 5 in the seeded database). There is no free
 *   "list all US/HK tickers" endpoint behind our vendors, so the stored rows ARE
 *   the universe: the run never invents or creates an instrument.
 * - The daily feeds are per symbol: `us.equity.daily_sina` returns one unbounded
 *   history (tail-sliced by `limit`), while `hk.equity.daily_tx` (Tencent
 *   `hkfqkline`) returns at most 640 rows ending at `to`, so HK history is
 *   fetched in bounded windows (`planWindows`, 800 calendar days ≈ 570 bars).
 * - Bars are upserted per symbol through the **same** `diffBars` / `writeBars`
 *   helpers as every other ingest, so a second run is idempotent
 *   (inserted=0 updated=0 unchanged=N) and a vendor restatement updates rows.
 *
 * Provenance: the schema has no per-row source column (and adding one is a
 * migration outside this task's write scope), so after a successful real ingest
 * the run records the market/interval provenance in the existing `system_flags`
 * table: `data.provenance.<market>.1d = { synthetic: false, source, … }`. The
 * `1h` interval of US/HK stays seed-synthetic (no free hourly source for those
 * markets), which the same flag states explicitly instead of silently mixing.
 *
 * A source that is unavailable is **never faked**: symbols with no bars land in
 * `noBars`, failures in `failed`, and the stored synthetic candles are not
 * deleted. `--dry-run` fetches and diffs but writes neither candles nor flags.
 */

export const US_DAILY_ENDPOINT = "us.equity.daily_sina";
export const HK_DAILY_ENDPOINT = "hk.equity.daily_tx";
/** US daily endpoint's own `limit` ceiling (its reply is always full history). */
const US_MAX_LIMIT = 12_000;
/** HK qfqkline returns at most 640 rows per request. */
const HK_WINDOW_MAX_LIMIT = 640;
/** Calendar days per HK window (≈570 trading days < the 640-row vendor cap). */
const HK_WINDOW_DAYS = 800;
/** How far past `from` the vendor's first bar may sit before an alias is tried. */
const GAP_SLACK_DAYS = 20;
/**
 * Ticker renames whose new vendor symbol may not carry the pre-rename history.
 *
 * Measured 2026-12-05: Sina's `META` daily series starts on 2022-06-09 (the FB →
 * META rename), leaving 109 trading days of the requested window without a real
 * bar, while the legacy symbol `FB` still serves the same security's history.
 * The ingest merges the alias **only for dates before the primary's first bar**,
 * so the platform symbol stays META and no overlapping row is taken from the
 * alias.
 */
const US_LEGACY_TICKERS: Readonly<Record<string, string>> = { META: "FB" };
/** Today, clamped to UTC midnight, is the default right edge of the window. */
const US_TICKER = /^[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)*$/;
const HK_SYMBOL = /^(\d{1,5})(?:\.HK)?$/i;

type NonCnStatus = "written" | "no-bars" | "failed" | "skipped";

export interface NonCnSymbolResult {
  symbol: string;
  name: string;
  status: NonCnStatus;
  bars: number;
  inserted: number;
  updated: number;
  unchanged: number;
  usedIds: string[];
  /** Legacy ticker whose pre-rename history was merged in (e.g. META ← FB). */
  legacyTicker?: string;
  /** Stored bars deleted because the covering vendor series has no such date. */
  pruned?: string[];
  firstBar: string | null;
  lastBar: string | null;
  error?: string;
}

export interface NonCnUniverseSummary {
  market: "us" | "hk";
  from: string;
  to: string;
  limit: number;
  sleepMs: number;
  jitterMs: number;
  dryRun: boolean;
  /** Instruments stored for the market, before limiting. */
  instruments: number;
  selected: number;
  skippedUnsupported: Array<{ symbol: string; reason: string }>;
  results: NonCnSymbolResult[];
  succeeded: number;
  failed: number;
  noBars: number;
  bars: {
    fetched: number;
    inserted: number;
    updated: number;
    unchanged: number;
    /** Mapped bars dropped because they fell outside `[from, to]`. */
    droppedOutOfWindow: number;
    /** Stale synthetic bars deleted because the vendor has no such trading day. */
    pruned: number;
  };
  usedIds: Record<string, number>;
  requests: number;
  db: {
    marketDailyBarsBefore: number;
    marketDailyBarsAfter: number;
    firstBefore: string | null;
    lastBefore: string | null;
    firstAfter: string | null;
    lastAfter: string | null;
  };
  provenanceFlag: { key: string; synthetic: boolean } | null;
  durationMs: number;
  outPath: string | null;
}

/** Canonical US ticker (`aapl` → `AAPL`); throws for non-US symbols. */
export function canonicalUsTicker(value: string): string {
  const ticker = value.trim().toUpperCase();
  if (ticker.length > 12 || !US_TICKER.test(ticker)) {
    throw new Error(`not a US ticker: "${value}"`);
  }
  return ticker;
}

/** HK vendor digits (`0700.HK` → `00700`); throws for non-numeric symbols (e.g. HSI). */
export function hkDigits(value: string): string {
  const match = HK_SYMBOL.exec(value.trim());
  const digits = match?.[1];
  if (!digits) throw new Error(`not an HK stock code: "${value}"`);
  return digits.padStart(5, "0");
}

/** Price precision: US quotes print cents, HK quotes print up to 3 decimals. */
function roundPrice(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** Normalised vendor bar → the platform's UTC-midnight daily candle. */
function toCandle(
  date: string,
  bar: { open: number; high: number; low: number; close: number; volume: number },
  digits: number,
): Candle {
  return {
    time: `${date}T00:00:00.000Z`,
    open: roundPrice(bar.open, digits),
    high: roundPrice(bar.high, digits),
    low: roundPrice(bar.low, digits),
    close: roundPrice(bar.close, digits),
    volume: Math.round(bar.volume),
  };
}

interface FetchOutcome {
  bars: Candle[];
  usedIds: string[];
  requests: number;
  vendorBars: number;
  dropped: number;
  notes: string[];
  /** True when the vendor series spans the requested window (within slack). */
  coverageComplete: boolean;
  legacyTicker?: string;
}

/** `YYYY-MM-DD` shifted by whole days (UTC); used only for the gap heuristic. */
function addDaysIso(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Extract `{date, open…}` daily rows from a normalised endpoint payload. */
function payloadBars(runData: unknown): Array<{
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}> {
  const payload = runData as { bars?: unknown };
  const rows = Array.isArray(payload.bars) ? payload.bars : [];
  return rows as Array<{
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>;
}

/** Run one symbol through the non-CN daily endpoint(s), window-filtered. */
async function fetchDaily(
  client: DatasourceClient,
  market: "us" | "hk",
  symbol: string,
  from: Date,
  to: Date,
  log: (line: string) => void,
): Promise<FetchOutcome> {
  const fromKey = toIsoDateKey(from);
  const toKey = toIsoDateKey(to);
  const usedIds: string[] = [];
  const notes: string[] = [];
  const byDate = new Map<string, Candle>();
  let requests = 0;
  let vendorBars = 0;
  let dropped = 0;
  let legacyTicker: string | undefined;

  const adopt = (bars: Candle[], usedId: string): void => {
    if (!usedIds.includes(usedId)) usedIds.push(usedId);
    for (const bar of bars) {
      const date = bar.time.slice(0, 10);
      vendorBars += 1;
      if (date < fromKey || date > toKey) {
        dropped += 1;
        continue;
      }
      byDate.set(date, bar);
    }
  };

  if (market === "us") {
    const limit = estimateLimit(from, to, US_MAX_LIMIT);
    const run = await client.run(US_DAILY_ENDPOINT, { symbol, limit });
    requests += 1;
    adopt(
      payloadBars(run.data).map((bar) => toCandle(bar.date, bar, 2)),
      run.usedId,
    );

    // A renamed ticker can start its vendor series at the rename date. Fill the
    // earlier part of the window from the legacy symbol, only for dates the
    // primary did not serve — never overwrite a primary row.
    const alias = US_LEGACY_TICKERS[symbol];
    const earliest = [...byDate.keys()].sort()[0];
    if (
      alias !== undefined &&
      earliest !== undefined &&
      earliest > addDaysIso(fromKey, GAP_SLACK_DAYS)
    ) {
      const aliasRun = await client.run(US_DAILY_ENDPOINT, { symbol: alias, limit });
      requests += 1;
      const aliasBars = payloadBars(aliasRun.data)
        .map((bar) => toCandle(bar.date, bar, 2))
        .filter((bar) => bar.time.slice(0, 10) < earliest);
      adopt(aliasBars, aliasRun.usedId);
      legacyTicker = alias;
      notes.push(
        `${symbol} primary series starts ${earliest}; merged ${aliasBars.length} earlier bar(s) from ${alias} (ticker rename, same security)`,
      );
      log(`[universe:us] ${symbol}: ${notes[notes.length - 1]}`);
    }
  } else {
    for (const window of planWindows(from, to, HK_WINDOW_DAYS)) {
      const limit = estimateLimit(window.from, window.to, HK_WINDOW_MAX_LIMIT);
      const run = await client.run(HK_DAILY_ENDPOINT, {
        symbol,
        from: toIsoDateKey(window.from),
        to: toIsoDateKey(window.to),
        limit,
      });
      requests += 1;
      const payload = run.data as { bars?: unknown };
      const rows = Array.isArray(payload.bars) ? payload.bars : [];
      adopt(
        rows.map((row) => {
          const bar = row as {
            date: string;
            open: number;
            high: number;
            low: number;
            close: number;
            volume: number;
          };
          return toCandle(bar.date, bar, 3);
        }),
        run.usedId,
      );
      log(
        `[universe:${market}] ${symbol} window ${toIsoDateKey(window.from)}..${toIsoDateKey(window.to)}: usedId=${run.usedId} bars=${rows.length}`,
      );
    }
  }

  const bars = [...byDate.values()].sort((left, right) => left.time.localeCompare(right.time));
  const coverageComplete =
    bars.length > 0 &&
    bars[0]!.time.slice(0, 10) <= addDaysIso(fromKey, GAP_SLACK_DAYS) &&
    bars[bars.length - 1]!.time.slice(0, 10) >= addDaysIso(toKey, -GAP_SLACK_DAYS);
  return {
    bars,
    usedIds,
    requests,
    vendorBars,
    dropped,
    notes,
    coverageComplete,
    ...(legacyTicker === undefined ? {} : { legacyTicker }),
  };
}

async function loadStoredDaily(db: Db, instrumentId: string): Promise<CandleRow[]> {
  return db
    .select()
    .from(candles)
    .where(and(eq(candles.instrumentId, instrumentId), eq(candles.interval, "1d")));
}

async function marketDailyStats(
  db: Db,
  market: string,
): Promise<{ bars: number; first: string | null; last: string | null }> {
  const rows = await db
    .select({ ts: candles.ts })
    .from(candles)
    .innerJoin(instruments, eq(candles.instrumentId, instruments.id))
    .where(and(eq(instruments.market, market), eq(candles.interval, "1d")))
    .orderBy(asc(candles.ts));
  if (rows.length === 0) return { bars: 0, first: null, last: null };
  return {
    bars: rows.length,
    first: rows[0]!.ts.toISOString().slice(0, 10),
    last: rows[rows.length - 1]!.ts.toISOString().slice(0, 10),
  };
}

/**
 * Record `data.provenance.<market>.<interval>` in `system_flags`.
 *
 * Idempotent read-modify-write: the flag holds one JSON document per key, so a
 * later run keeps the other interval's entry instead of replacing the document.
 */
async function writeProvenance(
  db: Db,
  market: "us" | "hk",
  interval: "1d" | "1h",
  entry: { [key: string]: JsonValue },
): Promise<string> {
  const key = `data.provenance.${market}`;
  const stored = (await getFlag(db, key))?.value;
  const existing =
    typeof stored === "object" && stored !== null && !Array.isArray(stored)
      ? (stored as { [key: string]: JsonValue })
      : {};
  const next = { ...existing, [interval]: entry };
  await setFlag(db, {
    key,
    value: next,
    updatedBy: "ingest-universe",
    reason: `ingest-universe --market ${market} (${interval})`,
  });
  return `${key}.${interval}`;
}

/**
 * Run the non-CN universe ingest. Opens its own database handle (like the CN
 * runner) so `pnpm db:ingest:universe -- --market us` is a single command.
 */
export async function runNonCnUniverseIngest(options: UniverseIngestOptions): Promise<void> {
  if (options.market !== "us" && options.market !== "hk") {
    throw new Error(`runNonCnUniverseIngest only handles us/hk (got "${options.market}")`);
  }
  const market = options.market;
  const started = Date.now();
  registerBuiltinEndpoints();
  const client = createDatasourceClient({ timeoutMs: options.timeoutMs });
  const handle = await createDatabase({ migrate: process.env.RUN_MIGRATIONS !== "false" });
  const log = (line: string): void => console.log(line);

  try {
    const db = handle.db;
    log(`[universe:${market}] database: ${handle.describe()}`);
    const dbPath = sqlitePathFromDescribe(handle.describe());
    const before = await marketDailyStats(db, market);
    const barsBefore = await countBars(db);
    const dbBytesBefore = fileBytes(dbPath);

    const stored = await db
      .select({
        id: instruments.id,
        symbol: instruments.symbol,
        name: instruments.name,
        assetClass: instruments.assetClass,
      })
      .from(instruments)
      .where(eq(instruments.market, market))
      .orderBy(asc(instruments.symbol));
    if (stored.length === 0) {
      throw new Error(
        `No instruments stored for market "${market}"; seed the database first (pnpm db:seed).`,
      );
    }

    const skippedUnsupported: Array<{ symbol: string; reason: string }> = [];
    const eligible: typeof stored = [];
    for (const row of stored) {
      try {
        if (market === "us") canonicalUsTicker(row.symbol);
        else hkDigits(row.symbol);
        eligible.push(row);
      } catch (error) {
        skippedUnsupported.push({ symbol: row.symbol, reason: describeError(error) });
      }
    }
    const selected = options.limit > 0 ? eligible.slice(0, options.limit) : eligible;

    log(
      `[universe:${market}] instruments=${stored.length} eligible=${eligible.length} selected=${selected.length} window=${toIsoDateKey(options.from)}..${toIsoDateKey(options.to)} sleep=${options.sleepMs}ms jitter<=${options.jitterMs}ms dryRun=${options.dryRun}`,
    );
    for (const skipped of skippedUnsupported) {
      log(`[universe:${market}] skipped ${skipped.symbol}: ${skipped.reason}`);
    }

    const results: NonCnSymbolResult[] = [];
    const usedIds: Record<string, number> = {};
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    let fetched = 0;
    let dropped = 0;
    let prunedBars = 0;
    let requests = 0;
    let consecutiveFailures = 0;
    let aborted = false;

    for (const [index, row] of selected.entries()) {
      const progress = `${index + 1}/${selected.length}`;
      if (index > 0) {
        // Same politeness floor as every other ingest: interval + jitter, never
        // a fixed cadence (a periodic fingerprint is what gets IPs banned).
        await sleep(politenessDelayMs({ intervalMs: options.sleepMs, jitterMs: options.jitterMs }));
      }
      const symbol = market === "us" ? canonicalUsTicker(row.symbol) : hkDigits(row.symbol);
      try {
        const outcome = await fetchDaily(client, market, symbol, options.from, options.to, log);
        requests += outcome.requests;
        fetched += outcome.vendorBars;
        dropped += outcome.dropped;
        for (const usedId of outcome.usedIds) usedIds[usedId] = (usedIds[usedId] ?? 0) + 1;

        if (outcome.bars.length === 0) {
          consecutiveFailures += 1;
          results.push({
            symbol: row.symbol,
            name: row.name,
            status: "no-bars",
            bars: 0,
            inserted: 0,
            updated: 0,
            unchanged: 0,
            usedIds: outcome.usedIds,
            firstBar: null,
            lastBar: null,
          });
          log(`[universe:${market}] ${progress} ${row.symbol} ${row.name}: no bars in window`);
          continue;
        }

        consecutiveFailures = 0;
        const prior = await loadStoredDaily(db, row.id);
        const diff = diffBars(prior, outcome.bars, row.id, "1d");
        inserted += diff.inserted;
        updated += diff.updated;
        unchanged += diff.skipped;
        let pruned: string[] = [];
        if (options.pruneSynthetic && outcome.coverageComplete && !options.dryRun) {
          // A stored bar on a date the window-covering vendor does not return is
          // a fake seed row (e.g. a synthetic bar on a market holiday), not
          // missing real data. Only rows inside the vendor's own coverage range
          // are eligible, so a vendor gap at either edge is never pruned.
          const first = outcome.bars[0]!.time.slice(0, 10);
          const last = outcome.bars[outcome.bars.length - 1]!.time.slice(0, 10);
          const realDates = new Set(outcome.bars.map((bar) => bar.time.slice(0, 10)));
          const stale = prior.filter((row) => {
            const date = toIsoDateKey(row.ts);
            return date >= first && date <= last && !realDates.has(date);
          });
          if (stale.length > 0) {
            await withBusyRetry(() =>
              db.delete(candles).where(
                and(
                  eq(candles.instrumentId, row.id),
                  eq(candles.interval, "1d"),
                  inArray(
                    candles.ts,
                    stale.map((entry) => entry.ts),
                  ),
                ),
              ),
            );
            pruned = stale.map((entry) => toIsoDateKey(entry.ts));
            prunedBars += stale.length;
            log(
              `[universe:${market}] ${row.symbol}: pruned ${stale.length} stale synthetic bar(s): ${pruned.join(",")}`,
            );
          }
        }
        if (!options.dryRun && diff.pending.length > 0) {
          await withBusyRetry(() => writeBars(db, diff.pending, () => {}));
        }
        results.push({
          symbol: row.symbol,
          name: row.name,
          status: "written",
          bars: outcome.bars.length,
          inserted: diff.inserted,
          updated: diff.updated,
          unchanged: diff.skipped,
          usedIds: outcome.usedIds,
          ...(outcome.legacyTicker === undefined ? {} : { legacyTicker: outcome.legacyTicker }),
          ...(pruned.length === 0 ? {} : { pruned }),
          firstBar: outcome.bars[0]!.time.slice(0, 10),
          lastBar: outcome.bars[outcome.bars.length - 1]!.time.slice(0, 10),
        });
        log(
          `[universe:${market}] ${progress} ${row.symbol} ${row.name}: bars=${outcome.bars.length} inserted=${diff.inserted} updated=${diff.updated} unchanged=${diff.skipped} usedId=${outcome.usedIds.join("+")}`,
        );
      } catch (error) {
        consecutiveFailures += 1;
        const message = describeError(error);
        results.push({
          symbol: row.symbol,
          name: row.name,
          status: "failed",
          bars: 0,
          inserted: 0,
          updated: 0,
          unchanged: 0,
          usedIds: [],
          firstBar: null,
          lastBar: null,
          error: message,
        });
        log(`[universe:${market}] ${progress} FAILED ${row.symbol} ${row.name}: ${message}`);
        const block = blockSignalOf(error);
        if (block !== null) {
          log(`[universe:${market}] ${describeBlock(block)}`);
          if (stopOnBlock()) {
            aborted = true;
            break;
          }
        }
        if (
          options.maxConsecutiveFailures > 0 &&
          consecutiveFailures >= options.maxConsecutiveFailures
        ) {
          aborted = true;
          log(
            `[universe:${market}] circuit breaker open after ${consecutiveFailures} consecutive failures; stopping early`,
          );
          break;
        }
      }
    }

    try {
      // Refresh planner statistics after a bulk load (same reason as ingest.ts).
      await db.run(sql`ANALYZE candles`);
    } catch {
      // ANALYZE is an optimisation, not part of correctness.
    }

    const after = await marketDailyStats(db, market);
    const barsAfter = await countBars(db);
    const dbBytesAfter = fileBytes(dbPath);
    const written = results.filter((result) => result.status === "written").length;
    const provenanceKey =
      options.dryRun || written === 0
        ? null
        : await writeProvenance(db, market, "1d", {
            synthetic: false,
            source: Object.keys(usedIds).join(","),
            instruments: written,
            bars: inserted + updated + unchanged,
            window: { from: toIsoDateKey(options.from), to: toIsoDateKey(options.to) },
            updatedAt: new Date().toISOString(),
          });
    if (!options.dryRun) {
      // US/HK hourly has no free real source: state that explicitly instead of
      // letting a mixed real-daily / synthetic-hourly instrument look uniform.
      await writeProvenance(db, market, "1h", {
        synthetic: true,
        note: "no free real 1h source for this market; seed synthetic hourly bars are retained",
        updatedAt: new Date().toISOString(),
      });
    }

    const summary: NonCnUniverseSummary = {
      market,
      from: toIsoDateKey(options.from),
      to: toIsoDateKey(options.to),
      limit: options.limit,
      sleepMs: options.sleepMs,
      jitterMs: options.jitterMs,
      dryRun: options.dryRun,
      instruments: stored.length,
      selected: selected.length,
      skippedUnsupported,
      results,
      succeeded: written,
      failed: results.filter((result) => result.status === "failed").length,
      noBars: results.filter((result) => result.status === "no-bars").length,
      bars: {
        fetched,
        inserted,
        updated,
        unchanged,
        droppedOutOfWindow: dropped,
        pruned: prunedBars,
      },
      usedIds,
      requests,
      db: {
        marketDailyBarsBefore: before.bars,
        marketDailyBarsAfter: after.bars,
        firstBefore: before.first,
        lastBefore: before.last,
        firstAfter: after.first,
        lastAfter: after.last,
      },
      provenanceFlag: provenanceKey === null ? null : { key: provenanceKey, synthetic: false },
      durationMs: Date.now() - started,
      outPath: options.outPath ?? defaultOutPath(),
    };

    await writeFile(summary.outPath!, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    log(
      `[universe:${market}] done: selected=${summary.selected} written=${summary.succeeded} noBars=${summary.noBars} failed=${summary.failed} inserted=${inserted} updated=${updated} unchanged=${unchanged} pruned=${prunedBars} requests=${requests}${aborted ? " (aborted)" : ""}`,
    );
    log(
      `[universe:${market}] db: 1d bars ${summary.db.marketDailyBarsBefore} → ${summary.db.marketDailyBarsAfter} (${summary.db.firstBefore}..${summary.db.lastBefore} → ${summary.db.firstAfter}..${summary.db.lastAfter}); all bars ${barsBefore} → ${barsAfter}; bytes ${dbBytesBefore} → ${dbBytesAfter}`,
    );
    if (provenanceKey !== null)
      log(`[universe:${market}] provenance flag: ${provenanceKey} synthetic=false`);
    log(`[universe:${market}] summary: ${summary.outPath}`);
  } finally {
    await handle.close();
  }
}
