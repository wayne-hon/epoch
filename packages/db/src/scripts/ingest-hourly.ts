import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Candle } from "@epoch/core";
import { createDatasourceClient, registerBuiltinEndpoints } from "@epoch/datasource";
import { and, asc, eq, sql } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { getFlag, setFlag } from "../repositories/system-flags";
import { type CandleRow, candles } from "../schema/candles";
import { instruments } from "../schema/instruments";
import type { JsonValue } from "../schema/system-flags";
import { sleep } from "../sqlite/time";
import type { Db } from "../types";
import {
  blockSignalOf,
  describeBlock,
  diffBars,
  ingestJitterMs,
  MIN_INGEST_INTERVAL_MS,
  politenessDelayMs,
  stopOnBlock,
  withBusyRetry,
  writeBars,
} from "./ingest";
import {
  defaultOutPath,
  describeError,
  fileBytes,
  sqlitePathFromDescribe,
} from "./universe/summary";

/**
 * `pnpm db:ingest-hourly -- --symbols 600519.SH,... --limit N`
 *
 * Materialise **real** A-share hourly bars into `candles.interval = '1h'` from
 * the existing `cn.equity.minute_bars` endpoint (`scale=60`, Sina
 * `CN_MarketDataService.getKLineData`): the free interface layer already serves
 * 60-minute bars, so no new endpoint is needed — only a writer.
 *
 * Conventions that matter:
 *
 * - **Bar label.** Sina prints the 60-minute bar's *end* clock (`10:30`,
 *   `11:30`, `14:00`, `15:00`). The platform labels hourly bars by their
 *   **start** (`core`'s synthetic generator and every consumer assume that), so
 *   the writer subtracts 60 minutes: `10:30+08:00` → `09:30+08:00` → `01:30Z`.
 *   That also makes the real bar land on the same `(instrument, interval, ts)`
 *   key as the seeded synthetic bar it replaces instead of creating a duplicate
 *   hour.
 * - **Idempotency.** Rows go through the shared `diffBars`/`writeBars` upsert, so
 *   a second run reports `inserted=0 updated=0 unchanged=N`.
 * - **Provenance.** After a successful real write the run records
 *   `data.provenance.cn.1h = { synthetic: false, source: "cn.equity.minute_bars",
 *   … }` in `system_flags`. The schema has no per-row source column (adding one
 *   is a migration outside this task's scope), and the seeded non-CN
 *   instruments keep synthetic hourly bars because no free US/HK hourly feed is
 *   available — that flag states it rather than pretending uniformity.
 *
 * Politeness: same floor as every ingest (>=800ms + jitter per symbol, serial,
 * stop on 429/403/501). `--datalen` is capped at 1000 by the endpoint (≈166
 * trading days × 4 bars). Nothing is fabricated: a symbol the feed does not
 * serve is reported and skipped, and its stored bars are left untouched.
 */

export const HOURLY_ENDPOINT = "cn.equity.minute_bars";
/** `cn.equity.minute_bars` caps `datalen` at 1000 (≈166 trading days of 60m). */
const MAX_DATALEN = 1_000;
/** 60 minutes: the shift from Sina's bar-end clock to the platform's start key. */
const ONE_HOUR_MS = 3_600_000;

const USAGE = `Usage: pnpm --filter @epoch/db ingest:hourly -- [options]
       (from the repo root: pnpm db:ingest-hourly -- --symbols 600519.SH,000001.SZ)

Write real A-share 60-minute bars into candles.interval='1h' through the
datasource endpoint cn.equity.minute_bars (Sina getKLineData scale=60).
The bar's start clock is stored (Sina prints the end clock), so a real bar
replaces the seeded synthetic bar on the same (instrument, interval, ts) key.

Options:
  --symbols <list>   Comma-separated A-share symbols ("600519.SH,000001.SZ").
                     Omitted: every cn instrument (capped by --limit).
  --limit <n>        Max symbols to process (0 = all; also caps --symbols).
                     Default: 0.
  --datalen <n>      Bars requested per symbol (default 1000 = the vendor cap,
                     ≈166 trading days × 4 hourly bars).
  --sleep <ms>       Pause between symbols in ms (default: 800; the floor is
                     800 and lower values are rejected — docs/operations/crawl-policy.md).
  --jitter <ms>      Extra uniform[0, n] ms per symbol (default: 300).
  --timeout <ms>     Per-request HTTP timeout in ms (default: 30000).
  --dry-run          Fetch and diff, but write neither candles nor the flag.
  --json             Print only the machine-readable summary (progress to stderr).
  --out <path>       Where to write the JSON summary (default: $TEMP).
  --help, -h         Show this help.

Examples:
  pnpm db:ingest-hourly -- --symbols 600519.SH,000001.SZ,000300.SH,600036.SH,300750.SZ
  pnpm db:ingest-hourly -- --limit 27
`;

export interface HourlyOptions {
  symbols: string[] | null;
  limit: number;
  datalen: number;
  sleepMs: number;
  jitterMs: number;
  timeoutMs: number;
  dryRun: boolean;
  json: boolean;
  outPath: string | null;
}

export interface HourlySymbolResult {
  symbol: string;
  name: string;
  status: "written" | "no-bars" | "failed";
  bars: number;
  inserted: number;
  updated: number;
  unchanged: number;
  firstBar: string | null;
  lastBar: string | null;
  usedId?: string;
  error?: string;
}

export interface HourlyIngestSummary {
  window: { datalen: number; firstBar: string | null; lastBar: string | null };
  dryRun: boolean;
  symbols: number;
  succeeded: number;
  noBars: number;
  failed: number;
  skipped: Array<{ symbol: string; reason: string }>;
  results: HourlySymbolResult[];
  bars: { fetched: number; inserted: number; updated: number; unchanged: number };
  requests: number;
  usedIds: Record<string, number>;
  db: {
    hourlyBarsBefore: number;
    hourlyBarsAfter: number;
    /** Instruments holding at least one 1h bar before/after. */
    instrumentsBefore: number;
    instrumentsAfter: number;
    /** Revised rows on an existing key: the synthetic bars a real write replaced. */
    replacedRows: number;
  };
  provenanceFlag: string | null;
  durationMs: number;
  outPath: string;
}

/** Parse the CLI surface; pure apart from printing `USAGE` on `--help`. */
export function parseHourlyCli(argv: readonly string[]): HourlyOptions | null {
  const args = [...argv];
  // `pnpm --filter @epoch/db ingest:hourly -- --symbols …` forwards the `--`.
  if (args[0] === "--") args.shift();
  const { values } = parseArgs({
    args,
    options: {
      symbols: { type: "string" },
      limit: { type: "string", default: "0" },
      datalen: { type: "string", default: String(MAX_DATALEN) },
      sleep: { type: "string", default: String(MIN_INGEST_INTERVAL_MS) },
      jitter: { type: "string" },
      timeout: { type: "string", default: "30000" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      out: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    console.log(USAGE);
    return null;
  }

  const symbols =
    values.symbols === undefined
      ? null
      : [
          ...new Set(
            values.symbols
              .split(/[,\s]+/)
              .map((value) => value.trim().toUpperCase())
              .filter((value) => value.length > 0),
          ),
        ];
  if (symbols !== null && symbols.length === 0) {
    throw new Error("--symbols was given but contained no symbol.");
  }

  return {
    symbols,
    limit: intArg("limit", values.limit, { min: 0, max: 5_000 }),
    datalen: intArg("datalen", values.datalen, { min: 1, max: MAX_DATALEN }),
    sleepMs: intArg("sleep", values.sleep, { min: MIN_INGEST_INTERVAL_MS, max: 60_000 }),
    jitterMs:
      values.jitter === undefined
        ? ingestJitterMs()
        : intArg("jitter", values.jitter, { min: 0, max: 5_000 }),
    timeoutMs: intArg("timeout", values.timeout, { min: 1_000, max: 300_000 }),
    dryRun: values["dry-run"] === true,
    json: values.json === true,
    outPath: values.out?.trim() || null,
  };
}

function intArg(
  name: string,
  raw: string | undefined,
  bounds: { min: number; max: number },
): number {
  if (raw === undefined || raw.trim() === "") throw new Error(`--${name} is required.`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    throw new Error(`--${name} must be an integer between ${bounds.min} and ${bounds.max}.`);
  }
  return value;
}

/**
 * Map the endpoint payload (`{ interval: "60m", bars: [...] }`) to platform
 * candles, shifting the vendor's end clock to the platform's start convention.
 *
 * Exported for offline tests; pure.
 */
export function mapHourlyBars(payload: unknown): Candle[] {
  const record = payload as { interval?: unknown; bars?: unknown };
  if (record.interval !== "60m") {
    throw new Error(
      `expected 60m bars from ${HOURLY_ENDPOINT}, got interval "${String(record.interval)}"`,
    );
  }
  const rows = Array.isArray(record.bars) ? record.bars : [];
  // Keyed by the shifted start instant: a duplicate vendor bar collapses to the
  // later row (same policy as the endpoint parsers) instead of producing two
  // pending upserts for the same primary key.
  const byTime = new Map<string, Candle>();
  for (const raw of rows) {
    if (typeof raw !== "object" || raw === null) continue;
    const bar = raw as {
      time?: unknown;
      open?: unknown;
      high?: unknown;
      low?: unknown;
      close?: unknown;
      volume?: unknown;
    };
    const end = typeof bar.time === "string" ? Date.parse(bar.time) : Number.NaN;
    const open = Number(bar.open);
    const high = Number(bar.high);
    const low = Number(bar.low);
    const close = Number(bar.close);
    const volume = Number(bar.volume);
    if (
      !Number.isFinite(end) ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      !Number.isFinite(volume) ||
      open <= 0 ||
      close <= 0 ||
      high <= 0 ||
      low <= 0 ||
      high < low ||
      volume < 0
    ) {
      continue;
    }
    const time = new Date(end - ONE_HOUR_MS).toISOString();
    byTime.set(time, {
      time,
      open: round3(open),
      high: round3(high),
      low: round3(low),
      close: round3(close),
      volume: Math.round(volume),
    });
  }
  return [...byTime.values()].sort((left, right) => left.time.localeCompare(right.time));
}

function round3(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000) / 1_000;
}

/**
 * Second-precision view of an ISO instant.
 *
 * A helper (not an inline ternary) on purpose: the values are assigned inside a
 * closure, which control-flow analysis does not track, so an inline check would
 * narrow the variable to `null` at the call site.
 */
function trimInstant(value: string | null): string | null {
  return value === null ? null : value.slice(0, 19);
}

async function loadStoredHourly(db: Db, instrumentId: string): Promise<CandleRow[]> {
  return db
    .select()
    .from(candles)
    .where(and(eq(candles.instrumentId, instrumentId), eq(candles.interval, "1h")));
}

async function hourlyStats(db: Db): Promise<{ bars: number; instruments: number }> {
  const [row] = await db
    .select({
      bars: sql<number>`count(*)`,
      instruments: sql<number>`count(distinct ${candles.instrumentId})`,
    })
    .from(candles)
    .innerJoin(instruments, eq(candles.instrumentId, instruments.id))
    .where(and(eq(candles.interval, "1h"), eq(instruments.market, "cn")));
  return { bars: Number(row?.bars ?? 0), instruments: Number(row?.instruments ?? 0) };
}

/** Record `data.provenance.cn.1h` without clobbering the other interval entry. */
async function writeHourlyProvenance(db: Db, entry: { [key: string]: JsonValue }): Promise<string> {
  const key = "data.provenance.cn";
  const stored = (await getFlag(db, key))?.value;
  const existing =
    typeof stored === "object" && stored !== null && !Array.isArray(stored)
      ? (stored as { [key: string]: JsonValue })
      : {};
  await setFlag(db, {
    key,
    value: { ...existing, "1h": entry },
    updatedBy: "ingest-hourly",
    reason: "ingest-hourly (real cn 60m bars)",
  });
  return `${key}.1h`;
}

/** Symbol rows the run will attempt, plus the ones it cannot resolve. */
async function selectTargets(
  db: Db,
  options: HourlyOptions,
): Promise<{
  all: number;
  wanted: Array<{ id: string; symbol: string; name: string }>;
  skipped: Array<{ symbol: string; reason: string }>;
}> {
  const rows = await db
    .select({ id: instruments.id, symbol: instruments.symbol, name: instruments.name })
    .from(instruments)
    .where(eq(instruments.market, "cn"))
    .orderBy(asc(instruments.symbol));
  const bySymbol = new Map(rows.map((row) => [row.symbol, row]));
  const skipped: Array<{ symbol: string; reason: string }> = [];

  if (options.symbols !== null) {
    const wanted: typeof rows = [];
    for (const symbol of options.symbols) {
      const row = bySymbol.get(symbol);
      if (row === undefined) {
        skipped.push({ symbol, reason: "no cn instrument with this symbol in the database" });
      } else {
        wanted.push(row);
      }
    }
    return {
      all: rows.length,
      wanted: options.limit > 0 ? wanted.slice(0, options.limit) : wanted,
      skipped,
    };
  }
  return {
    all: rows.length,
    wanted: options.limit > 0 ? rows.slice(0, options.limit) : rows,
    skipped,
  };
}

/** Main entry: opens the database, writes bars, prints + persists the summary. */
export async function runHourlyIngest(options: HourlyOptions): Promise<void> {
  const started = Date.now();
  registerBuiltinEndpoints();
  const client = createDatasourceClient({ timeoutMs: options.timeoutMs });
  const handle = await createDatabase({ migrate: process.env.RUN_MIGRATIONS !== "false" });
  const log = (line: string): void => {
    if (options.json) console.error(line);
    else console.log(line);
  };

  try {
    const db = handle.db;
    const dbPath = sqlitePathFromDescribe(handle.describe());
    const before = await hourlyStats(db);
    const bytesBefore = fileBytes(dbPath);
    const { all, wanted, skipped } = await selectTargets(db, options);

    log(
      `[hourly] database: ${handle.describe()}; cn instruments=${all} selected=${wanted.length} datalen=${options.datalen} sleep=${options.sleepMs}ms jitter<=${options.jitterMs}ms dryRun=${options.dryRun}`,
    );
    for (const entry of skipped) log(`[hourly] skipped ${entry.symbol}: ${entry.reason}`);

    const results: HourlySymbolResult[] = [];
    const usedIds: Record<string, number> = {};
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    let fetched = 0;
    let requests = 0;
    let consecutiveFailures = 0;
    let aborted = false;
    let firstBar: string | null = null;
    let lastBar: string | null = null;

    const runSymbol = async (
      row: { id: string; symbol: string; name: string },
      progress: string,
    ): Promise<void> => {
      const run = await client.run(HOURLY_ENDPOINT, {
        symbol: row.symbol,
        interval: "60m",
        limit: options.datalen,
      });
      requests += 1;
      usedIds[run.usedId] = (usedIds[run.usedId] ?? 0) + 1;
      const mapped = mapHourlyBars(run.data);
      fetched += mapped.length;
      if (mapped.length === 0) {
        results.push({
          symbol: row.symbol,
          name: row.name,
          status: "no-bars",
          bars: 0,
          inserted: 0,
          updated: 0,
          unchanged: 0,
          firstBar: null,
          lastBar: null,
          usedId: run.usedId,
        });
        log(`[hourly] ${progress} ${row.symbol} ${row.name}: no 60m bars returned`);
        return;
      }
      const first = mapped[0]!.time;
      const last = mapped[mapped.length - 1]!.time;
      if (firstBar === null || first < firstBar) firstBar = first;
      if (lastBar === null || last > lastBar) lastBar = last;

      const prior = await loadStoredHourly(db, row.id);
      const diff = diffBars(prior, mapped, row.id, "1h");
      inserted += diff.inserted;
      updated += diff.updated;
      unchanged += diff.skipped;
      if (!options.dryRun && diff.pending.length > 0) {
        await withBusyRetry(() => writeBars(db, diff.pending, () => {}));
      }
      results.push({
        symbol: row.symbol,
        name: row.name,
        status: "written",
        bars: mapped.length,
        inserted: diff.inserted,
        updated: diff.updated,
        unchanged: diff.skipped,
        firstBar: first.slice(0, 10),
        lastBar: last.slice(0, 10),
        usedId: run.usedId,
      });
      log(
        `[hourly] ${progress} ${row.symbol} ${row.name}: bars=${mapped.length} inserted=${diff.inserted} updated=${diff.updated} unchanged=${diff.skipped}`,
      );
    };

    for (const [index, row] of wanted.entries()) {
      const progress = `${index + 1}/${wanted.length}`;
      if (index > 0) {
        // Same politeness floor as every other ingest: interval + jitter, never
        // a fixed cadence (a periodic fingerprint is what gets IPs banned).
        await sleep(politenessDelayMs({ intervalMs: options.sleepMs, jitterMs: options.jitterMs }));
      }
      try {
        await runSymbol(row, progress);
        consecutiveFailures = 0;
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
          firstBar: null,
          lastBar: null,
          error: message,
        });
        log(`[hourly] ${progress} FAILED ${row.symbol} ${row.name}: ${message}`);
        const block = blockSignalOf(error);
        if (block !== null) {
          log(`[hourly] ${describeBlock(block)}`);
          if (stopOnBlock()) {
            aborted = true;
            break;
          }
        }
        if (consecutiveFailures >= 10) {
          aborted = true;
          log(`[hourly] stopping after ${consecutiveFailures} consecutive failures`);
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

    const after = await hourlyStats(db);
    const bytesAfter = fileBytes(dbPath);
    const written = results.filter((result) => result.status === "written").length;
    const provenanceFlag =
      options.dryRun || written === 0
        ? null
        : await writeHourlyProvenance(db, {
            synthetic: false,
            source: HOURLY_ENDPOINT,
            instruments: written,
            bars: inserted + updated + unchanged,
            datalen: options.datalen,
            updatedAt: new Date().toISOString(),
          });

    const summary: HourlyIngestSummary = {
      window: {
        datalen: options.datalen,
        firstBar: trimInstant(firstBar),
        lastBar: trimInstant(lastBar),
      },
      dryRun: options.dryRun,
      symbols: wanted.length,
      succeeded: written,
      noBars: results.filter((result) => result.status === "no-bars").length,
      failed: results.filter((result) => result.status === "failed").length,
      skipped,
      results,
      bars: { fetched, inserted, updated, unchanged },
      requests,
      usedIds,
      db: {
        hourlyBarsBefore: before.bars,
        hourlyBarsAfter: after.bars,
        instrumentsBefore: before.instruments,
        instrumentsAfter: after.instruments,
        replacedRows: updated,
      },
      provenanceFlag,
      durationMs: Date.now() - started,
      outPath: options.outPath ?? defaultOutPath(),
    };
    await writeFile(summary.outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    log(
      `[hourly] done: selected=${summary.symbols} written=${summary.succeeded} noBars=${summary.noBars} failed=${summary.failed} fetched=${fetched} inserted=${inserted} updated=${updated} unchanged=${unchanged} requests=${requests}${aborted ? " (aborted)" : ""}`,
    );
    log(
      `[hourly] db: cn 1h rows ${before.bars} → ${after.bars}; instruments with 1h ${before.instruments} → ${after.instruments}; bytes ${bytesBefore} → ${bytesAfter}`,
    );
    if (provenanceFlag !== null) log(`[hourly] provenance flag: ${provenanceFlag} synthetic=false`);
    log(`[hourly] summary: ${summary.outPath}`);
    if (options.json) console.log(JSON.stringify(summary));
  } finally {
    await handle.close();
  }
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
  loadRootEnv();
  try {
    const options = parseHourlyCli(process.argv.slice(2));
    if (options !== null) await runHourlyIngest(options);
  } catch (error) {
    console.error(`[hourly] failed: ${describeError(error)}`);
    process.exitCode = 1;
  }
}
