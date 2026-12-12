import { readFile, writeFile } from "node:fs/promises";
import {
  createEastmoneyProvider,
  type EastmoneyCandleSeries,
  EastmoneyError,
  type EastmoneyUniverse,
  type EastmoneyUniverseEntry,
} from "@epoch/core";
import { DatasourceError } from "@epoch/datasource";
import { and, eq, sql } from "drizzle-orm";
import { createDatabase } from "../../client";
import { findInstrumentBySymbol } from "../../repositories/instruments";
import { type CandleRow, candles, type NewCandleRow } from "../../schema/candles";
import { toIsoDateKey as formatDate, sleep } from "../../sqlite/time";
import type { Db } from "../../types";
import {
  blockSignalOf,
  describeBlock,
  diffBars,
  ensureInstrument,
  politenessDelayMs,
  stopOnBlock,
  withBusyRetry,
  writeBars,
} from "../ingest";
import { fetchDailyBarsViaDatasource, listUniverseViaDatasource } from "../ingest-datasource";
import type { UniverseIngestOptions } from "./args";
import {
  countBars,
  countInstruments,
  defaultOutPath,
  describeError,
  fileBytes,
  logProgress,
  printSummary,
  sqlitePathFromDescribe,
  type UniverseFailure,
  type UniverseIngestSummary,
} from "./summary";

/**
 * The `ingest:universe` run itself: open the database, obtain the universe
 * listing (cache → datasource → legacy provider), fetch every selected symbol
 * with retries and the stop-on-block / consecutive-failure breakers, batch the
 * upserts, then write + print the summary (`./summary`).
 */

const PROGRESS_EVERY = 20;
/** Commit a transaction every ~2.5k bars (spec: 2–5k rows per commit). */
const BATCH_ROWS = 2_500;
/** Rows per INSERT inside the batch transaction. */
const WRITE_CHUNK = 500;
/** Retries per symbol for 429/5xx/network/timeout failures. */
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 500;
/** How many trading days of slack `--resume` accepts. */
const RESUME_TRADING_DAYS = 5;

/**
 * On-disk universe snapshot used by `--universe-cache`.
 *
 * It is a plain JSON file (never in the repository) so a resumed or chunked run
 * does not re-list 56 pages and risk hitting the vendor's rate limiter again.
 */
export interface CachedUniverse extends EastmoneyUniverse {
  version: 1;
  market: "cn";
  /** ISO timestamp of the vendor listing this snapshot came from. */
  fetchedAt: string;
  /** Endpoint that served the listing when it was captured (datasource path). */
  sourceId?: string;
}

export async function runUniverseIngest(options: UniverseIngestOptions): Promise<void> {
  const started = Date.now();
  const handle = await createDatabase({ migrate: process.env.RUN_MIGRATIONS !== "false" });
  try {
    console.log(`[universe] database: ${handle.describe()}`);
    const db = handle.db;
    const dbPath = sqlitePathFromDescribe(handle.describe());
    const dbBytesBefore = fileBytes(dbPath);
    const dbBarsBefore = await countBars(db);
    const dbInstrumentsBefore = await countInstruments(db);

    console.log(
      `[universe] market=${options.market} limit=${options.limit} range=${formatDate(options.from)}..${formatDate(options.to)} sleep=${options.sleepMs}ms jitter<=${options.jitterMs}ms dryRun=${options.dryRun} resume=${options.resume} source=${options.source} stopOnBlock=${stopOnBlock() ? "on" : "off"}`,
    );

    const cachedUniverse = await loadUniverseFromCache(
      options.universeCachePath,
      options.universeMaxAgeHours,
      options.refreshUniverse,
    );
    let universe: EastmoneyUniverse;
    let universeSource: "live" | "cache";
    let universeUsedId: string | null = null;
    let universeDegraded = false;
    if (cachedUniverse !== null) {
      universe = cachedUniverse;
      universeSource = "cache";
      universeUsedId = cachedUniverse.sourceId ?? null;
      console.log(
        `[universe] universe loaded from cache ${options.universeCachePath} (${universe.symbols.length} symbols, fetched ${cachedUniverse.fetchedAt}${universeUsedId ? `, served by ${universeUsedId}` : ""})`,
      );
    } else if (options.source === "datasource") {
      const listed = await listUniverseViaDatasource({
        pageSize: options.pageSize,
        maxPages: options.maxPages,
        sleepMs: options.sleepMs,
        includeSt: options.includeSt,
        // A limited run does not need to walk all 54 pages; the target only
        // applies while the source cannot rank by market cap (Sina fallback),
        // and only `.SH`/`.SZ` rows can actually be priced by this path.
        targetSymbolCount: Math.max(options.limit, 0),
        targetSymbolFilter: (symbol) => /\.(SH|SZ)$/.test(symbol),
        timeoutMs: options.timeoutMs,
        log: (line) => console.log(line),
      });
      universe = listed.universe;
      universeUsedId = listed.usedId;
      universeDegraded = listed.degraded;
      universeSource = "live";
      console.log(
        `[universe] universe via ${listed.usedId} (degraded=${listed.degraded} sources=${listed.usedIds.join(" → ")} marketCap=${listed.hasMarketCap ? "vendor" : "unavailable"})`,
      );
      if (listed.attempts.length > 0) {
        console.log(
          `[universe] universe fallback attempts: ${listed.attempts
            .map((attempt) => `${attempt.id}:${attempt.errorCode}`)
            .join(", ")}`,
        );
      }
      if (options.universeCachePath !== null) {
        await saveUniverseToCache(options.universeCachePath, universe, listed.usedId);
        console.log(`[universe] universe cached at ${options.universeCachePath}`);
      }
    } else {
      const provider = createEastmoneyProvider({ timeoutMs: options.timeoutMs });
      universe = await provider.listUniverse({
        pageSize: options.pageSize,
        maxPages: options.maxPages,
        sleepMs: options.sleepMs,
        includeSt: options.includeSt,
        onPage: (page) =>
          console.log(
            `[universe] list page ${page.page}: +${page.rows} rows (${page.collected}/${page.total})`,
          ),
      });
      universeSource = "live";
      if (options.universeCachePath !== null) {
        await saveUniverseToCache(options.universeCachePath, universe);
        console.log(`[universe] universe cached at ${options.universeCachePath}`);
      }
    }

    const filtered = universe.filtered;
    console.log(
      `[universe] vendor total=${universe.total} kept=${universe.symbols.length} pages=${universe.pagesFetched} truncated=${universe.truncated}`,
    );
    console.log(
      `[universe] filtered: st=${filtered.st} noPrice=${filtered.noPrice} delisted=${filtered.delisted} bShare=${filtered.bShare} unmapped=${filtered.unmapped} duplicate=${filtered.duplicate}`,
    );

    if (universe.symbols.length === 0) {
      throw new Error("The universe endpoint returned no tradable symbols; nothing to ingest.");
    }

    // The datasource daily endpoints only serve `.SH`/`.SZ`; 北交所 (`.BJ`) rows
    // stay in the listing but cannot be priced by that path. Excluding them here
    // keeps `--limit N` meaningful instead of burning the budget on failures.
    const selectable =
      options.source === "datasource"
        ? universe.symbols.filter((entry) => /\.(SH|SZ)$/.test(entry.symbol))
        : universe.symbols;
    const skippedUnsupportedExchange = universe.symbols.length - selectable.length;
    if (skippedUnsupportedExchange > 0) {
      console.log(
        `[universe] ${skippedUnsupportedExchange} .BJ symbol(s) excluded: cn.equity.daily's fallbacks do not serve 北交所`,
      );
    }

    const selected = options.limit > 0 ? selectable.slice(0, options.limit) : selectable;
    const hasMarketCap = universe.symbols.some((entry) => entry.marketCap !== null);
    console.log(
      `[universe] selected ${selected.length} symbol(s) (${
        options.limit === 0
          ? "whole universe"
          : hasMarketCap
            ? `top ${options.limit} by market cap`
            : `first ${options.limit} in code order — the serving source publishes no market cap`
      })`,
    );

    const state = {
      pending: [] as NewCandleRow[],
      batches: 0,
      inserted: 0,
      updated: 0,
      unchanged: 0,
      fetched: 0,
      dropped: 0,
      created: 0,
    };
    const failures: UniverseFailure[] = [];
    const skippedNoBars: UniverseFailure[] = [];
    /** How many symbols each daily endpoint served (datasource path only). */
    const dailySources: Record<string, number> = {};
    let skippedResume = 0;
    let succeeded = 0;
    let processed = 0;
    let consecutiveFailures = 0;
    let aborted = false;
    let abortedReason: UniverseIngestSummary["abortedReason"] = null;
    let blockedSymbol: string | null = null;
    const resumeThreshold = minusTradingDays(options.to, RESUME_TRADING_DAYS);
    // The legacy provider is only constructed on the `--source eastmoney` path.
    const provider =
      options.source === "eastmoney"
        ? createEastmoneyProvider({ timeoutMs: options.timeoutMs })
        : null;

    const flush = async (force: boolean): Promise<void> => {
      if (state.pending.length === 0) return;
      if (!force && state.pending.length < BATCH_ROWS) return;
      const rows = state.pending.splice(0, state.pending.length);
      await withBusyRetry(
        () => writeBars(db, rows, () => {}, { chunkSize: WRITE_CHUNK }),
        (line) => console.warn(line),
      );
      state.batches += 1;
      console.log(
        `[universe] committed ${rows.length} bars (batch ${state.batches}, ${state.inserted + state.updated} changed so far)`,
      );
    };

    for (const [index, entry] of selected.entries()) {
      const progress = `${index + 1}/${selected.length}`;
      if (index > 0) {
        // Floor + jitter instead of a fixed cadence: a perfectly periodic
        // request pattern is itself a crawler fingerprint. Paced at the top of
        // the iteration so the `continue` paths (resume-skip, empty window)
        // cannot bypass the pause after a request that did happen.
        await sleep(
          politenessDelayMs({
            intervalMs: options.sleepMs,
            jitterMs: options.jitterMs,
          }),
        );
      }
      try {
        const existing = await findInstrumentBySymbol(db, entry.symbol);

        if (options.resume && existing) {
          const newest = await newestBarTs(db, existing.id);
          if (newest !== null && newest >= resumeThreshold.getTime()) {
            skippedResume += 1;
            processed = index + 1;
            if ((index + 1) % PROGRESS_EVERY === 0 || index === selected.length - 1) {
              logProgress(
                index + 1,
                selected.length,
                started,
                state,
                succeeded,
                failures,
                skippedResume,
                skippedNoBars,
              );
            }
            continue;
          }
        }

        const series =
          options.source === "datasource"
            ? await fetchSeriesViaDatasourceWithRetry(entry, options)
            : await fetchSeriesWithRetry(provider!, entry, options);
        if (series.sourceId !== null) {
          dailySources[series.sourceId] = (dailySources[series.sourceId] ?? 0) + 1;
        }
        consecutiveFailures = 0;
        state.fetched += series.candles.length;
        state.dropped += series.rowsFetched - series.candles.length;

        if (series.candles.length === 0) {
          skippedNoBars.push({
            symbol: entry.symbol,
            name: entry.name,
            error: `no daily bars between ${formatDate(options.from)} and ${formatDate(options.to)}`,
          });
          processed = index + 1;
          console.warn(`[universe] ${progress} ${entry.symbol} ${entry.name}: no bars in range`);
          continue;
        }

        const stored = existing === null ? [] : await loadStoredBars(db, existing.id);
        if (options.dryRun) {
          const diff = diffBars(stored, series.candles, existing?.id ?? "dry-run", "1d");
          state.inserted += diff.inserted;
          state.updated += diff.updated;
          state.unchanged += diff.skipped;
          succeeded += 1;
        } else {
          const instrument =
            existing ??
            (await ensureInstrument(db, entry.symbol, series.name ?? entry.name, undefined));
          if (existing === null) state.created += 1;
          const diff = diffBars(stored, series.candles, instrument.id, "1d");
          state.inserted += diff.inserted;
          state.updated += diff.updated;
          state.unchanged += diff.skipped;
          state.pending.push(...diff.pending);
          await flush(false);
          succeeded += 1;
        }

        processed = index + 1;
        if ((index + 1) % PROGRESS_EVERY === 0 || index === selected.length - 1) {
          logProgress(
            index + 1,
            selected.length,
            started,
            state,
            succeeded,
            failures,
            skippedResume,
            skippedNoBars,
          );
        }
      } catch (error) {
        failures.push({ symbol: entry.symbol, name: entry.name, error: describeError(error) });
        consecutiveFailures += 1;
        processed = index + 1;
        console.error(
          `[universe] ${progress} FAILED ${entry.symbol} ${entry.name}: ${describeError(error)}`,
        );
        // A 429/403/501 (or a breaker rejection) is an operational stop, not a
        // per-symbol failure: continuing would just feed the WAF. Default is to
        // stop; `INGEST_STOP_ON_BLOCK=0` only exists for manual triage.
        const block = blockSignalOf(error);
        if (block !== null) {
          console.error(`[universe] ${describeBlock(block)}`);
          console.error(
            `[universe] blocked at symbol ${entry.symbol} (${index + 1}/${selected.length}); ` +
              `${Math.max(selected.length - processed, 0)} symbol(s) not attempted`,
          );
          logProgress(
            index + 1,
            selected.length,
            started,
            state,
            succeeded,
            failures,
            skippedResume,
            skippedNoBars,
          );
          if (stopOnBlock()) {
            aborted = true;
            abortedReason = "blocked";
            blockedSymbol = entry.symbol;
            console.error(
              "[universe] stopping the run per crawl policy (INGEST_STOP_ON_BLOCK=1): " +
                "cool down >=30min, pin the blocked endpoint in config/tier-pins.json, and rerun with --resume " +
                "(docs/operations/crawl-policy.md §五)",
            );
            break;
          }
          console.error(
            "[universe] INGEST_STOP_ON_BLOCK is off: continuing for manual triage; " +
              "blocked responses are still never retried",
          );
        }
        if (
          options.maxConsecutiveFailures > 0 &&
          consecutiveFailures >= options.maxConsecutiveFailures
        ) {
          aborted = true;
          abortedReason = "consecutive-failures";
          console.error(
            `[universe] circuit breaker open after ${consecutiveFailures} consecutive fetch failures; stopping early (rerun with --resume to continue)`,
          );
          break;
        }
      }
    }

    const remainingSymbols = Math.max(selected.length - processed, 0);

    await flush(true);
    if (!options.dryRun && state.inserted + state.updated > 0) {
      // Refresh the planner statistics after a bulk load (same reason as ingest.ts).
      try {
        await db.run(sql`ANALYZE candles`);
      } catch {
        // ANALYZE is an optimisation, not part of correctness.
      }
    }

    const dbBarsAfter = await countBars(db);
    const dbInstrumentsAfter = await countInstruments(db);
    const dbBytesAfter = fileBytes(dbPath);
    const outPath = options.outPath ?? defaultOutPath();

    const summary: UniverseIngestSummary = {
      market: options.market,
      limit: options.limit,
      from: formatDate(options.from),
      to: formatDate(options.to),
      dryRun: options.dryRun,
      resume: options.resume,
      sleepMs: options.sleepMs,
      jitterMs: options.jitterMs,
      source: options.source,
      universeTotal: universe.total,
      universeKept: universe.symbols.length,
      universeTruncated: universe.truncated,
      universePages: universe.pagesFetched,
      universeSource,
      universeUsedId,
      universeDegraded,
      universeCachePath: options.universeCachePath,
      universeFiltered: filtered,
      selected: selected.length,
      skippedUnsupportedExchange,
      succeeded,
      failed: failures,
      skippedResume,
      skippedNoBars,
      aborted,
      abortedReason,
      blockedSymbol,
      remainingSymbols,
      instrumentsCreated: state.created,
      barsFetched: state.fetched,
      barsDropped: state.dropped,
      barsInserted: state.inserted,
      barsUpdated: state.updated,
      barsUnchanged: state.unchanged,
      batches: state.batches,
      dailySources,
      durationMs: Date.now() - started,
      dbBarsBefore,
      dbBarsAfter,
      dbInstrumentsBefore,
      dbInstrumentsAfter,
      dbBytesBefore,
      dbBytesAfter,
      outPath,
    };

    await writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    printSummary(summary);
  } finally {
    await handle.close();
  }
}

/** Series plus where it came from, so the summary can count daily sources. */
interface UniverseSeries extends EastmoneyCandleSeries {
  /** Endpoint that served the bars on the datasource path; null on the legacy path. */
  sourceId: string | null;
  adjustment: "qfq" | "none";
}

/** Fetch one symbol's daily series, retrying recoverable vendor/network failures. */
async function fetchSeriesWithRetry(
  provider: ReturnType<typeof createEastmoneyProvider>,
  entry: EastmoneyUniverseEntry,
  options: UniverseIngestOptions,
): Promise<UniverseSeries> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const series = await provider.getCandleSeries({
        symbol: entry.symbol,
        interval: "1d",
        from: options.from,
        to: options.to,
      });
      return { ...series, sourceId: null, adjustment: "qfq" };
    } catch (error) {
      if (attempt >= MAX_RETRIES || !isRetriableSymbolError(error)) throw error;
      const delay = RETRY_BASE_DELAY_MS * 2 ** attempt;
      console.warn(
        `[universe] retry ${attempt + 1}/${MAX_RETRIES} ${entry.symbol} in ${delay}ms: ${describeError(error)}`,
      );
      await sleep(delay);
    }
  }
}

/**
 * Datasource-path variant of `fetchSeriesWithRetry`.
 *
 * The interface layer already retries the fallback chain once per request, so
 * this only retries *transient* failures (network/timeout/429/5xx) a few times
 * per symbol. A symbol whose window returns no bar at all is not an exception
 * here — the caller records it in `skippedNoBars`.
 */
async function fetchSeriesViaDatasourceWithRetry(
  entry: EastmoneyUniverseEntry,
  options: UniverseIngestOptions,
): Promise<UniverseSeries> {
  const verbose = process.env.INGEST_VERBOSE === "1";
  for (let attempt = 0; ; attempt += 1) {
    try {
      const fetched = await fetchDailyBarsViaDatasource(entry.symbol, options.from, options.to, {
        timeoutMs: options.timeoutMs,
        ...(verbose
          ? { log: (line: string) => console.log(`[universe] ${entry.symbol}: ${line}`) }
          : {}),
      });
      if (fetched.adjustment !== "qfq") {
        if (!options.allowUnadjusted) {
          throw new DatasourceError(
            "decode_error",
            `Only unadjusted (不复权) bars were available for ${entry.symbol} (usedId=${fetched.usedId}); ingest refuses to mix raw and qfq prices (pass --allow-unadjusted to override).`,
          );
        }
        console.warn(`[universe] ${entry.symbol}: writing UNADJUSTED prices (--allow-unadjusted)`);
      }
      return {
        name: null,
        code: entry.symbol.slice(0, 6),
        rowsFetched: fetched.vendorBars,
        candles: fetched.bars,
        sourceId: fetched.usedId,
        adjustment: fetched.adjustment,
      };
    } catch (error) {
      if (attempt >= MAX_RETRIES || !isRetriableDatasourceError(error)) throw error;
      const delay = RETRY_BASE_DELAY_MS * 2 ** attempt;
      console.warn(
        `[universe] retry ${attempt + 1}/${MAX_RETRIES} ${entry.symbol} in ${delay}ms: ${describeError(error)}`,
      );
      await sleep(delay);
    }
  }
}

function isRetriableSymbolError(error: unknown): boolean {
  if (!(error instanceof EastmoneyError)) return false;
  if (error.kind === "network" || error.kind === "timeout") return true;
  if (error.kind !== "http") return false;
  const status = error.status ?? 0;
  // 429/403/501 are blocks: retrying them is what escalates a WAF ban.
  if (status === 429 || status === 403 || status === 501) return false;
  return status >= 500;
}

/** Retriable datasource failures; blocks and `blocked_endpoint` are not (see execute.ts). */
function isRetriableDatasourceError(error: unknown): boolean {
  if (!(error instanceof DatasourceError)) return false;
  if (error.code === "network_error" || error.code === "timeout") return true;
  if (error.code === "http_error") {
    const status = error.httpStatus ?? 0;
    // Same rule as above: a block is answered by stopping, never by a retry.
    if (status === 429 || status === 403 || status === 501) return false;
    return status >= 500;
  }
  return false;
}

async function loadStoredBars(db: Db, instrumentId: string): Promise<CandleRow[]> {
  return db
    .select()
    .from(candles)
    .where(and(eq(candles.instrumentId, instrumentId), eq(candles.interval, "1d")));
}

async function newestBarTs(db: Db, instrumentId: string): Promise<number | null> {
  const [row] = await db
    .select({ last: sql<number | null>`max(${candles.ts})` })
    .from(candles)
    .where(and(eq(candles.instrumentId, instrumentId), eq(candles.interval, "1d")));
  return row?.last == null ? null : Number(row.last);
}

/**
 * Load a cached universe snapshot when it is fresh enough, otherwise `null`
 * (which makes the caller page the vendor again).
 *
 * The cache is deliberately tolerant: a corrupt or stale file is ignored with a
 * warning, never fatal. `refresh` bypasses the cache entirely.
 */
async function loadUniverseFromCache(
  path: string | null,
  maxAgeHours: number,
  refresh: boolean,
): Promise<CachedUniverse | null> {
  if (path === null || refresh) return null;

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    if (parsed.version !== 1 || parsed.market !== "cn" || typeof parsed.fetchedAt !== "string") {
      console.warn(`[universe] ignoring universe cache ${path}: unsupported format`);
      return null;
    }
    const fetchedAtMs = Date.parse(parsed.fetchedAt);
    const ageHours = (Date.now() - fetchedAtMs) / 3_600_000;
    if (!Number.isFinite(ageHours) || ageHours > maxAgeHours) {
      console.warn(
        `[universe] universe cache ${path} is ${ageHours.toFixed(1)}h old (> ${maxAgeHours}h); re-fetching`,
      );
      return null;
    }

    const rawSymbols = parsed.symbols;
    if (!Array.isArray(rawSymbols)) return null;
    const symbols: EastmoneyUniverseEntry[] = [];
    for (const item of rawSymbols) {
      if (!isRecord(item)) continue;
      const symbol = typeof item.symbol === "string" ? item.symbol : null;
      const name = typeof item.name === "string" ? item.name : null;
      const price = typeof item.price === "number" ? item.price : null;
      if (symbol === null || !/^\d{6}\.(SH|SZ|BJ)$/.test(symbol)) continue;
      if (name === null || price === null || !(price > 0)) continue;
      const code = typeof item.code === "string" ? item.code : symbol.slice(0, 6);
      const marketCap =
        typeof item.marketCap === "number" && Number.isFinite(item.marketCap)
          ? item.marketCap
          : null;
      symbols.push({ symbol, code, name, price, marketCap, st: item.st === true });
    }
    if (symbols.length === 0) {
      console.warn(`[universe] universe cache ${path} has no usable symbols; re-fetching`);
      return null;
    }

    const filteredSource = isRecord(parsed.filtered) ? parsed.filtered : null;
    return {
      version: 1,
      market: "cn",
      fetchedAt: parsed.fetchedAt,
      ...(typeof parsed.sourceId === "string" ? { sourceId: parsed.sourceId } : {}),
      total: typeof parsed.total === "number" ? parsed.total : symbols.length,
      rowsFetched: typeof parsed.rowsFetched === "number" ? parsed.rowsFetched : symbols.length,
      pagesFetched: typeof parsed.pagesFetched === "number" ? parsed.pagesFetched : 0,
      truncated: parsed.truncated === true,
      filtered: {
        bShare: readCount(filteredSource, "bShare"),
        delisted: readCount(filteredSource, "delisted"),
        noPrice: readCount(filteredSource, "noPrice"),
        st: readCount(filteredSource, "st"),
        unmapped: readCount(filteredSource, "unmapped"),
        duplicate: readCount(filteredSource, "duplicate"),
      },
      symbols,
    };
  } catch (error) {
    console.warn(`[universe] ignoring unreadable universe cache ${path}: ${describeError(error)}`);
    return null;
  }
}

async function saveUniverseToCache(
  path: string,
  universe: EastmoneyUniverse,
  sourceId?: string,
): Promise<void> {
  const payload: CachedUniverse = {
    version: 1,
    market: "cn",
    fetchedAt: new Date().toISOString(),
    ...(sourceId === undefined ? {} : { sourceId }),
    total: universe.total,
    symbols: universe.symbols,
    rowsFetched: universe.rowsFetched,
    pagesFetched: universe.pagesFetched,
    truncated: universe.truncated,
    filtered: universe.filtered,
  };
  await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readCount(source: Record<string, unknown> | null, key: string): number {
  const value = source?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** `to - n` trading days (weekends skipped; exchange holidays are not modelled). */
function minusTradingDays(date: Date, days: number): Date {
  const result = new Date(date.getTime());
  let remaining = days;
  while (remaining > 0) {
    result.setUTCDate(result.getUTCDate() - 1);
    const weekday = result.getUTCDay();
    if (weekday !== 0 && weekday !== 6) remaining -= 1;
  }
  return result;
}
