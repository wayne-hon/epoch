import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isoDateToDay, type PackCodec } from "@epoch/core/data-packs";
import type { Db } from "../../types";
import { normalizeLimit, normalizeMarket, normalizeSymbols } from "./args";
import {
  countMarketInstruments,
  DAY_MS,
  defaultLevel,
  encodeAndWritePack,
  listCoveredSymbols,
  listMarketSymbols,
  type PackBuildSummary,
  type PackInterval,
  packIdFor,
  readBars,
  universeStem,
  writeAtomic,
} from "./write";

/**
 * Build modes that read a date window: `buildPack` (one pack for an explicit
 * symbol list, the `--symbol` mode) and `buildUniversePacks` (one pack per
 * instrument of a market, the `--universe` mode). Both are library functions
 * taking a `Db`, so tests can run them against an in-memory database.
 */

export interface BuildPackOptions {
  db: Db;
  /** One or more symbols; duplicates are removed and the table is sorted. */
  symbols: readonly string[];
  /** First bar date (inclusive), `YYYY-MM-DD`. */
  from: string;
  /** Last bar date (inclusive), `YYYY-MM-DD`. */
  to: string;
  /** Output directory; created recursively. */
  outDir: string;
  interval?: PackInterval;
  codec?: PackCodec;
  level?: number;
  /** Override `asOf`; defaults to the last instant of the `to` day (UTC). */
  asOf?: string;
  log?: (line: string) => void;
}

/** An instrument of the universe that produced no pack, plus the reason. */
export interface SkippedSymbol {
  symbol: string;
  reason: string;
}

/** One pack written by a `--universe` sweep (the serialised manifest entry). */
export interface UniversePackEntry {
  packId: string;
  symbol: string;
  file: string;
  rows: number;
  bytes: number;
  sha256: string;
  firstBar: string | null;
  lastBar: string | null;
  durationMs: number;
}

export interface BuildUniverseOptions {
  db: Db;
  /** Market module to sweep (`cn`, `us`, `hk`, `crypto`). */
  market: string;
  /** First bar date (inclusive), `YYYY-MM-DD`. */
  from: string;
  /** Last bar date (inclusive), `YYYY-MM-DD`. */
  to: string;
  /** Output directory; created recursively. */
  outDir: string;
  interval?: PackInterval;
  codec?: PackCodec;
  level?: number;
  /** Debug: only consider the first N instruments (sorted by symbol). */
  limit?: number;
  log?: (line: string) => void;
}

export interface UniverseBuildSummary {
  market: string;
  from: string;
  to: string;
  interval: PackInterval;
  codec: PackCodec;
  level: number;
  asOf: string;
  /** Instruments of the market before `--limit`. */
  instrumentCount: number;
  /** Instruments considered after `--limit`. */
  requested: number;
  /** Packs written (one per instrument that has bars in the window). */
  built: number;
  skipped: SkippedSymbol[];
  packs: UniversePackEntry[];
  totalRows: number;
  totalBytes: number;
  durationMs: number;
  /** Path of `universe-<market>-1d-<from>_<to>.manifest.json`. */
  manifestPath: string;
}

/** Read the requested rows, map them to pack units and write both files. */
export async function buildPack(options: BuildPackOptions): Promise<PackBuildSummary> {
  const started = Date.now();
  const log = options.log ?? (() => {});
  const interval: PackInterval = options.interval ?? "1d";
  const codec: PackCodec = options.codec ?? "zstd";
  const level = options.level ?? defaultLevel(codec);

  const symbols = normalizeSymbols(options.symbols);
  if (symbols.length === 0) {
    throw new Error("at least one --symbol is required");
  }

  const fromDay = isoDateToDay(options.from);
  const toDay = isoDateToDay(options.to);
  if (fromDay > toDay) {
    throw new Error(`--from (${options.from}) must not be after --to (${options.to})`);
  }
  const fromDate = new Date(fromDay * DAY_MS);
  const toDate = new Date((toDay + 1) * DAY_MS - 1);
  const asOf = options.asOf ?? new Date((toDay + 1) * DAY_MS - 1).toISOString();

  log(
    `[packs] range ${options.from}..${options.to} interval=${interval} codec=${codec}${codec === "none" ? "" : ` level=${level}`} symbols=${symbols.length}`,
  );

  const rows = await readBars(options.db, { symbols }, interval, fromDate, toDate);
  if (rows.length === 0) {
    throw new Error(
      `no ${interval} bars in the database for ${symbols.join(", ")} between ${options.from} and ${options.to}`,
    );
  }

  const covered = new Set(rows.map((row) => row.symbol));
  const missing = symbols.filter((symbol) => !covered.has(symbol));
  if (missing.length > 0) {
    throw new Error(
      `no ${interval} bars for ${missing.join(", ")} between ${options.from} and ${options.to}`,
    );
  }

  const kind = symbols.length === 1 ? "symbol" : "market";
  return encodeAndWritePack({
    rows,
    symbols,
    interval,
    from: options.from,
    to: options.to,
    outDir: options.outDir,
    codec,
    level,
    asOf,
    packId: packIdFor(symbols, interval, options.from, options.to),
    kind,
    // A single-symbol pack can state its market/currency; a mixed pack cannot.
    market: kind === "symbol" ? (rows[0]?.market ?? "multi") : "multi",
    currency: kind === "symbol" ? (rows[0]?.currency ?? "multi") : "multi",
    startedAt: started,
    log,
    logSymbols: true,
  });
}

/**
 * `--universe`: sweep every instrument of one market, one pack per symbol.
 *
 * Instruments without any bar in `[from, to]` are skipped (suspended, newly
 * listed, or a wrong window) and listed in the summary + manifest; a sweep that
 * produces zero packs fails instead of publishing an empty universe.
 */
export async function buildUniversePacks(
  options: BuildUniverseOptions,
): Promise<UniverseBuildSummary> {
  const started = Date.now();
  const log = options.log ?? (() => {});
  const interval: PackInterval = options.interval ?? "1d";
  const codec: PackCodec = options.codec ?? "zstd";
  const level = options.level ?? defaultLevel(codec);
  const market = normalizeMarket(options.market);
  const limit = normalizeLimit(options.limit);

  const fromDay = isoDateToDay(options.from);
  const toDay = isoDateToDay(options.to);
  if (fromDay > toDay) {
    throw new Error(`--from (${options.from}) must not be after --to (${options.to})`);
  }
  const fromDate = new Date(fromDay * DAY_MS);
  const toDate = new Date((toDay + 1) * DAY_MS - 1);
  const asOf = new Date((toDay + 1) * DAY_MS - 1).toISOString();

  const instrumentCount = await countMarketInstruments(options.db, market);
  if (instrumentCount === 0) {
    throw new Error(`no instruments found for market "${market}"`);
  }
  const universe = await listMarketSymbols(options.db, market);
  const considered = limit === undefined ? universe : universe.slice(0, limit);

  log(
    `[packs] universe ${market} ${options.from}..${options.to} instruments=${considered.length}/${instrumentCount} interval=${interval} codec=${codec}${codec === "none" ? "" : ` level=${level}`}`,
  );

  const covered = await listCoveredSymbols(options.db, market, interval, fromDate, toDate);
  const packs: UniversePackEntry[] = [];
  const skipped: SkippedSymbol[] = [];
  let totalRows = 0;
  let totalBytes = 0;

  for (const symbol of considered) {
    if (!covered.has(symbol)) {
      const reason = `no ${interval} bars between ${options.from} and ${options.to}`;
      skipped.push({ symbol, reason });
      log(`[packs] skip ${symbol}: ${reason}`);
      continue;
    }
    // Silent per-symbol build: the sweep prints one compact line below instead
    // of the four lines a standalone `--symbol` run emits.
    const summary = await buildPack({
      db: options.db,
      symbols: [symbol],
      from: options.from,
      to: options.to,
      outDir: options.outDir,
      interval,
      codec,
      level,
      log: () => {},
    });
    packs.push({
      packId: summary.packId,
      symbol,
      file: summary.file,
      rows: summary.rowCount,
      bytes: summary.bytes,
      sha256: summary.sha256,
      firstBar: summary.firstBar,
      lastBar: summary.lastBar,
      durationMs: summary.durationMs,
    });
    totalRows += summary.rowCount;
    totalBytes += summary.bytes;
    log(
      `[packs] ${symbol}: rows=${summary.rowCount} bytes=${summary.bytes} durationMs=${summary.durationMs} sha256=${summary.sha256.slice(0, 12)}`,
    );
  }

  if (packs.length === 0) {
    const sample = skipped
      .slice(0, 10)
      .map((entry) => entry.symbol)
      .join(", ");
    throw new Error(
      `no ${interval} bars for any instrument of market "${market}" between ${options.from} and ${options.to} (skipped ${skipped.length}: ${sample}${skipped.length > 10 ? ", …" : ""})`,
    );
  }

  const durationMs = Date.now() - started;
  await mkdir(options.outDir, { recursive: true });
  const manifestPath = join(
    options.outDir,
    `${universeStem(market, interval, options.from, options.to)}.manifest.json`,
  );
  const manifest = {
    format: "epochpack-universe/1" as const,
    market,
    interval,
    from: options.from,
    to: options.to,
    asOf,
    codec,
    level: codec === "none" ? 0 : level,
    instrumentCount,
    requested: considered.length,
    built: packs.length,
    skipped,
    totalRows,
    totalBytes,
    durationMs,
    generatedAt: new Date().toISOString(),
    packs,
  };
  await writeAtomic(manifestPath, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));
  log(`[packs] wrote ${manifestPath}`);
  log(
    `[packs] universe ${market}: built=${packs.length} skipped=${skipped.length} rows=${totalRows} bytes=${totalBytes} durationMs=${durationMs}`,
  );

  return {
    market,
    from: options.from,
    to: options.to,
    interval,
    codec,
    level,
    asOf,
    instrumentCount,
    requested: considered.length,
    built: packs.length,
    skipped,
    packs,
    totalRows,
    totalBytes,
    durationMs,
    manifestPath,
  };
}
