import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  DAILY_PACK_VERSION,
  DAILY_PRICE_SCALE,
  type DailyBarInput,
  decodeDailyPackHeader,
  encodeDailyPack,
  isoDateToDay,
  PACK_PRODUCER,
  type PackCodec,
  packSha256,
} from "@epoch/core/data-packs";
import type { Db } from "../../types";
import { normalizeLimit, normalizeMarket, requireDateArg } from "./args";
import type { SkippedSymbol } from "./build";
import {
  countMarketInstruments,
  DAY_MS,
  dailyPackId,
  defaultLevel,
  listMarketSymbols,
  type PackBuildSummary,
  type PackInterval,
  type PackMetadata,
  readBars,
  sharedOrMulti,
  toLots,
  toPrice,
  writeAtomic,
} from "./write";

/**
 * `--kind daily`: one v2 (`EPOCHD`) pack holding every instrument's bar for a
 * single day (day-major layout via `encodeDailyPack`, no per-symbol chunks).
 */

export interface BuildDailyPackOptions {
  db: Db;
  /** Market whose instruments form the snapshot. */
  market: string;
  /** Snapshot day, `YYYY-MM-DD` (from = to = date). */
  date: string;
  /** Output directory; created recursively. */
  outDir: string;
  interval?: PackInterval;
  codec?: PackCodec;
  level?: number;
  /** Debug: only consider the first N instruments (sorted by symbol). */
  limit?: number;
  log?: (line: string) => void;
}

export interface DailyPackSummary extends PackBuildSummary {
  /** Instruments of the market considered for the snapshot (after `--limit`). */
  considered: number;
  /** Instruments without a bar on `date` (suspended, new list, bad timestamp). */
  skipped: SkippedSymbol[];
}

/**
 * One v2 (`EPOCHD`) pack holding every instrument's bar for a single day.
 *
 * A day snapshot is day-major, so it is encoded with `encodeDailyPack`: one
 * shared symbol table, one global frame per column, no per-symbol chunk headers.
 * Symbols that did not trade that day are skipped and listed; an empty day fails
 * (fail-closed, so an interrupted ingest is never published as an empty day).
 */
export async function buildDailyPack(options: BuildDailyPackOptions): Promise<DailyPackSummary> {
  const started = Date.now();
  const log = options.log ?? (() => {});
  const interval: PackInterval = options.interval ?? "1d";
  const codec: PackCodec = options.codec ?? "zstd";
  const level = options.level ?? defaultLevel(codec);
  const market = normalizeMarket(options.market);
  const limit = normalizeLimit(options.limit);
  const date = requireDateArg("date", options.date);

  const day = isoDateToDay(date);
  const fromDate = new Date(day * DAY_MS);
  const toDate = new Date((day + 1) * DAY_MS - 1);
  const asOf = new Date((day + 1) * DAY_MS - 1).toISOString();

  const instrumentCount = await countMarketInstruments(options.db, market);
  if (instrumentCount === 0) {
    throw new Error(`no instruments found for market "${market}"`);
  }
  const universe = await listMarketSymbols(options.db, market);
  const considered = limit === undefined ? universe : universe.slice(0, limit);
  const consideredSet = new Set(considered);

  log(
    `[packs] daily ${market} ${date} instruments=${considered.length}/${instrumentCount} interval=${interval} codec=${codec}${codec === "none" ? "" : ` level=${level}`}`,
  );

  const dayRows = await readBars(options.db, { market }, interval, fromDate, toDate);
  const rows = dayRows.filter((row) => consideredSet.has(row.symbol));
  const present = new Set(rows.map((row) => row.symbol));
  const skipped: SkippedSymbol[] = considered
    .filter((symbol) => !present.has(symbol))
    .map((symbol) => ({ symbol, reason: `no ${interval} bar on ${date}` }));

  if (rows.length === 0) {
    throw new Error(
      `no ${interval} bars for market "${market}" on ${date} (skipped ${skipped.length} instruments); nothing was written`,
    );
  }

  const symbols = [...present].sort();
  const symbolIds = new Map(symbols.map((symbol, index) => [symbol, index]));
  const bars: DailyBarInput[] = [];
  for (const row of rows) {
    const symbolId = symbolIds.get(row.symbol);
    if (symbolId === undefined) continue;
    bars.push({
      symbolId,
      tsDay: row.tsDay,
      // encodeDailyPack scales quotes internally, same contract as encodePack.
      open: toPrice(row.open, "open", row.symbol, row.tsDay),
      high: toPrice(row.high, "high", row.symbol, row.tsDay),
      low: toPrice(row.low, "low", row.symbol, row.tsDay),
      close: toPrice(row.close, "close", row.symbol, row.tsDay),
      volume: toLots(row.volume, row.lotSize, row.symbol, row.tsDay),
      // `candles` has no previous close, so the optional column is omitted; a
      // producer with that data can fill it without a format change.
    });
  }

  const packId = dailyPackId(market, date);
  const file = `${packId}.epochpack`;
  const buffer = encodeDailyPack(bars, {
    symbols,
    day: date,
    market,
    asOf,
    codec,
    level,
  });
  const index = decodeDailyPackHeader(buffer);
  // The header describes the whole file; a mismatch means encode/decode drift.
  if (index.totalBytes !== buffer.byteLength) {
    throw new Error(
      `encoded daily pack size ${buffer.byteLength} B disagrees with its header (${index.totalBytes} B)`,
    );
  }
  const sha256 = packSha256(buffer);

  const metadata: PackMetadata = {
    packId,
    format: "epochpack-daily/1",
    formatVersion: DAILY_PACK_VERSION,
    kind: "daily",
    file,
    interval,
    market,
    currency: sharedOrMulti(rows.map((row) => row.currency)),
    symbols,
    symbolCount: symbols.length,
    from: date,
    to: date,
    firstBar: index.header.rowCount > 0 ? index.header.day : null,
    lastBar: index.header.rowCount > 0 ? index.header.day : null,
    asOf,
    rowCount: index.header.rowCount,
    bytes: buffer.byteLength,
    sha256,
    codec,
    level: codec === "none" ? 0 : level,
    priceScale: DAILY_PRICE_SCALE,
    producer: PACK_PRODUCER,
    generatedAt: new Date().toISOString(),
  };

  await mkdir(options.outDir, { recursive: true });
  const packPath = join(options.outDir, file);
  const metadataPath = join(options.outDir, `${packId}.json`);
  await writeAtomic(packPath, buffer);
  log(`[packs] wrote ${packPath} (${buffer.byteLength} B, sha256=${sha256})`);
  await writeAtomic(metadataPath, Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, "utf8"));
  log(`[packs] wrote ${metadataPath}`);

  const durationMs = Date.now() - started;
  log(
    `[packs] daily ${market} ${date}: symbols=${symbols.length} rows=${metadata.rowCount} bytes=${buffer.byteLength} skipped=${skipped.length} durationMs=${durationMs} packId=${packId}`,
  );
  for (const entry of skipped) {
    log(`[packs] skip ${entry.symbol}: ${entry.reason}`);
  }

  return {
    ...metadata,
    packPath,
    metadataPath,
    durationMs,
    considered: considered.length,
    skipped,
  };
}
