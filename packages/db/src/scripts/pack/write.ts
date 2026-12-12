import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  dayToIsoDate,
  decodePackHeader,
  encodePack,
  PACK_FORMAT_VERSION,
  PACK_PRICE_SCALE,
  PACK_PRODUCER,
  type PackBarInput,
  type PackCodec,
  packSha256,
} from "@epoch/core/data-packs";
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { candles } from "../../schema/candles";
import { instruments } from "../../schema/instruments";
import type { Db } from "../../types";

/**
 * Storage core shared by every `packs:build` mode: the pack/manifest types,
 * SQLite reads (bars, instrument listings), quote→unit mapping, pack ids,
 * the v1 encode → self-check → atomic write tail.
 */

/** Day-based interval supported by `.epochpack`. */
export type PackInterval = "1d";

/** Snapshot flavours recorded in the metadata `kind` field. */
export type PackKind = "symbol" | "market" | "daily";

/** Container format recorded in the metadata `format` field. */
export type PackFormat = "epochpack/1" | "epochpack-daily/1";

export const DAY_MS = 86_400_000;
/** `uint32` upper bound of the volume column (手). */
const MAX_VOLUME_LOTS = 4_294_967_295;

/** Pack identity + provenance persisted next to the binary. */
export interface PackMetadata {
  packId: string;
  /** `epochpack/1` is the v1 symbol-chunked container; `epochpack-daily/1` is v2. */
  format: PackFormat;
  formatVersion: number;
  kind: PackKind;
  file: string;
  interval: PackInterval;
  market: string;
  currency: string;
  /** Symbols in pack order; `symbolId` indexes this array. */
  symbols: string[];
  symbolCount: number;
  /** Requested first bar date (inclusive), `YYYY-MM-DD`. */
  from: string;
  /** Requested last bar date (inclusive), `YYYY-MM-DD`. */
  to: string;
  /** Actual first bar in the pack (null for an empty pack). */
  firstBar: string | null;
  /** Actual last bar in the pack. */
  lastBar: string | null;
  /**
   * Point-in-time marker: the instant the pack's data is complete through.
   * Always the end of the `to` day in UTC, so `asOf` never implies look-ahead.
   */
  asOf: string;
  rowCount: number;
  bytes: number;
  sha256: string;
  codec: PackCodec;
  level: number;
  priceScale: number;
  producer: string;
  /** Wall-clock build time; intentionally not part of the pack (see above). */
  generatedAt: string;
}

/** `PackMetadata` plus the resolved output paths and timing, for tests/scripts. */
export interface PackBuildSummary extends PackMetadata {
  packPath: string;
  metadataPath: string;
  durationMs: number;
}

export interface StoredBar {
  symbol: string;
  market: string;
  currency: string;
  /** Shares per lot (手) for this instrument; A-share equities are 100. */
  lotSize: number;
  tsDay: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export function defaultLevel(codec: PackCodec): number {
  if (codec === "zstd") return 19;
  if (codec === "gzip") return 6;
  return 0;
}

export function toPrice(value: number, column: string, symbol: string, tsDay: number): number {
  if (!Number.isFinite(value)) {
    throw new Error(`${symbol} ${dayToIsoDate(tsDay)} ${column}: not a finite number (${value})`);
  }
  const scaled = Math.round(value * PACK_PRICE_SCALE);
  if (scaled < -2_147_483_648 || scaled > 2_147_483_647) {
    throw new Error(`${symbol} ${dayToIsoDate(tsDay)} ${column}: out of int32 range (${value})`);
  }
  return value;
}

/** candles.volume is shares; the pack column is lots (手 = shares / lotSize). */
export function toLots(volume: number, lotSize: number, symbol: string, tsDay: number): number {
  if (!Number.isFinite(volume) || volume < 0) {
    throw new Error(`${symbol} ${dayToIsoDate(tsDay)} volume: invalid value (${volume})`);
  }
  const sharesPerLot = Number.isFinite(lotSize) && lotSize > 0 ? lotSize : 1;
  const lots = Math.max(0, Math.round(volume / sharesPerLot));
  if (lots > MAX_VOLUME_LOTS) {
    throw new Error(`${symbol} ${dayToIsoDate(tsDay)} volume: out of uint32 range (${volume})`);
  }
  return lots;
}

export function packIdFor(
  symbols: readonly string[],
  interval: PackInterval,
  from: string,
  to: string,
) {
  // A file name must stay inside the packs directory (`[A-Za-z0-9._-]+`). A
  // multi-symbol pack cannot list every symbol, so its stem carries a short
  // digest of the sorted table: different universes never collide, and the same
  // universe keeps the same name (idempotent rebuilds).
  const stem =
    symbols.length === 1
      ? (symbols[0] ?? "symbol")
      : `${symbols.length}symbols-${symbolSetDigest(symbols)}`;
  const safe = stem.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safe}-${interval}-${from}_${to}`;
}

/** `--kind daily`: `daily-<market>-<date>`; safe as a URL path segment and file stem. */
export function dailyPackId(market: string, date: string): string {
  return `daily-${safeStem(market)}-${date}`;
}

export function universeStem(
  market: string,
  interval: PackInterval,
  from: string,
  to: string,
): string {
  return `universe-${safeStem(market)}-${interval}-${from}_${to}`;
}

function safeStem(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

function symbolSetDigest(symbols: readonly string[]): string {
  return createHash("sha256").update(symbols.join(",")).digest("hex").slice(0, 8);
}

/** The one value shared by every entry, or `"multi"` when they disagree/empty. */
export function sharedOrMulti(values: readonly string[]): string {
  const first = values[0];
  if (first === undefined) return "multi";
  return values.every((value) => value === first) ? first : "multi";
}

export async function writeAtomic(filePath: string, data: Uint8Array): Promise<void> {
  const partPath = `${filePath}.${process.pid}.part`;
  await writeFile(partPath, data);
  await rename(partPath, filePath);
}

/** Which rows to load: an explicit symbol list, or every instrument of a market. */
export interface BarScope {
  symbols?: readonly string[];
  market?: string;
}

/** Loads the requested window from SQLite, joining instrument metadata. */
export async function readBars(
  db: Db,
  scope: BarScope,
  interval: PackInterval,
  fromDate: Date,
  toDate: Date,
): Promise<StoredBar[]> {
  const filters = [
    eq(candles.interval, interval),
    gte(candles.ts, fromDate),
    lte(candles.ts, toDate),
  ];
  if (scope.symbols !== undefined) {
    filters.push(inArray(instruments.symbol, [...scope.symbols]));
  }
  if (scope.market !== undefined) {
    filters.push(eq(instruments.market, scope.market));
  }

  const rows = await db
    .select({
      symbol: instruments.symbol,
      market: instruments.market,
      currency: instruments.currency,
      lotSize: instruments.lotSize,
      ts: candles.ts,
      open: candles.open,
      high: candles.high,
      low: candles.low,
      close: candles.close,
      volume: candles.volume,
    })
    .from(candles)
    .innerJoin(instruments, eq(candles.instrumentId, instruments.id))
    .where(and(...filters))
    .orderBy(asc(instruments.symbol), asc(candles.ts));

  // SQLite stores timestamps as UTC epoch milliseconds; the SQLite driver hands
  // drizzle a Date, but accept a raw number too so a mapping change cannot
  // silently shift the day keys.
  return rows.map((row) => {
    const ms = row.ts instanceof Date ? row.ts.getTime() : Number(row.ts);
    return {
      symbol: row.symbol,
      market: row.market,
      currency: row.currency,
      lotSize: row.lotSize,
      tsDay: Math.floor(ms / DAY_MS),
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume,
    };
  });
}

/** Number of instruments in a market (cheap count, used for run summaries). */
export async function countMarketInstruments(db: Db, market: string): Promise<number> {
  const rows = await db
    .select({ symbol: instruments.symbol })
    .from(instruments)
    .where(eq(instruments.market, market));
  return rows.length;
}

/** Every instrument symbol of a market, sorted (the `--universe` order). */
export async function listMarketSymbols(db: Db, market: string): Promise<string[]> {
  const rows = await db
    .select({ symbol: instruments.symbol })
    .from(instruments)
    .where(eq(instruments.market, market))
    .orderBy(asc(instruments.symbol));
  return rows.map((row) => row.symbol);
}

/** Symbols of a market that have at least one bar in the window. */
export async function listCoveredSymbols(
  db: Db,
  market: string,
  interval: PackInterval,
  fromDate: Date,
  toDate: Date,
): Promise<Set<string>> {
  const rows = await db
    .select({ symbol: instruments.symbol })
    .from(candles)
    .innerJoin(instruments, eq(candles.instrumentId, instruments.id))
    .where(
      and(
        eq(candles.interval, interval),
        eq(instruments.market, market),
        gte(candles.ts, fromDate),
        lte(candles.ts, toDate),
      ),
    )
    .groupBy(instruments.symbol);
  return new Set(rows.map((row) => row.symbol));
}

export interface WritePackRequest {
  rows: readonly StoredBar[];
  symbols: readonly string[];
  interval: PackInterval;
  from: string;
  to: string;
  outDir: string;
  codec: PackCodec;
  level: number;
  asOf: string;
  packId: string;
  kind: PackKind;
  market: string;
  currency: string;
  startedAt: number;
  log: (line: string) => void;
  /** Emit the per-symbol `[packs] <symbol>: N bars` lines. */
  logSymbols: boolean;
}

/** Shared tail of every mode: map rows → bars, encode, self-check, write both files. */
export async function encodeAndWritePack(request: WritePackRequest): Promise<PackBuildSummary> {
  const { rows, symbols, log } = request;
  const symbolIds = new Map(symbols.map((symbol, index) => [symbol, index]));
  const bars: PackBarInput[] = [];
  for (const row of rows) {
    const symbolId = symbolIds.get(row.symbol);
    if (symbolId === undefined) continue;
    bars.push({
      symbolId,
      tsDay: row.tsDay,
      // encodePack scales quotes internally (`round(value * priceScale)`), so the
      // input stays in quote currency; toPrice only validates the fixed-point range.
      open: toPrice(row.open, "open", row.symbol, row.tsDay),
      high: toPrice(row.high, "high", row.symbol, row.tsDay),
      low: toPrice(row.low, "low", row.symbol, row.tsDay),
      close: toPrice(row.close, "close", row.symbol, row.tsDay),
      volume: toLots(row.volume, row.lotSize, row.symbol, row.tsDay),
    });
  }

  const buffer = encodePack(bars, {
    symbols,
    codec: request.codec,
    level: request.level,
    priceScale: PACK_PRICE_SCALE,
    asOf: request.asOf,
    // Null keeps the byte layout reproducible: metadata carries the build time.
    createdAt: null,
  });
  const index = decodePackHeader(buffer);
  const header = index.header;
  // The header describes the whole file; a mismatch means encode/decode drift.
  if (index.totalBytes !== buffer.byteLength) {
    throw new Error(
      `encoded pack size ${buffer.byteLength} B disagrees with its header (${index.totalBytes} B)`,
    );
  }
  const sha256 = packSha256(buffer);

  const firstBarDay = rows.reduce((min, row) => Math.min(min, row.tsDay), Number.POSITIVE_INFINITY);
  const lastBarDay = rows.reduce((max, row) => Math.max(max, row.tsDay), Number.NEGATIVE_INFINITY);

  const file = `${request.packId}.epochpack`;
  const metadata: PackMetadata = {
    packId: request.packId,
    format: "epochpack/1",
    formatVersion: PACK_FORMAT_VERSION,
    kind: request.kind,
    file,
    interval: request.interval,
    market: request.market,
    currency: request.currency,
    symbols: [...symbols],
    symbolCount: symbols.length,
    from: request.from,
    to: request.to,
    firstBar: Number.isFinite(firstBarDay) ? dayToIsoDate(firstBarDay) : null,
    lastBar: Number.isFinite(lastBarDay) ? dayToIsoDate(lastBarDay) : null,
    asOf: request.asOf,
    rowCount: header.rowCount,
    bytes: buffer.byteLength,
    sha256,
    codec: request.codec,
    level: request.codec === "none" ? 0 : request.level,
    priceScale: PACK_PRICE_SCALE,
    producer: PACK_PRODUCER,
    generatedAt: new Date().toISOString(),
  };

  await mkdir(request.outDir, { recursive: true });
  const packPath = join(request.outDir, file);
  const metadataPath = join(request.outDir, `${request.packId}.json`);
  await writeAtomic(packPath, buffer);
  log(`[packs] wrote ${packPath} (${buffer.byteLength} B, sha256=${sha256})`);
  await writeAtomic(metadataPath, Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, "utf8"));
  log(`[packs] wrote ${metadataPath}`);

  if (request.logSymbols) {
    const counts = new Map<string, { count: number; first: StoredBar }>();
    for (const row of rows) {
      const current = counts.get(row.symbol);
      if (current === undefined) {
        counts.set(row.symbol, { count: 1, first: row });
      } else {
        current.count += 1;
      }
    }
    for (const symbol of symbols) {
      const entry = counts.get(symbol);
      const count = entry?.count ?? 0;
      const first = entry?.first;
      log(`[packs] ${symbol}: ${count} bars${first ? ` (from ${dayToIsoDate(first.tsDay)})` : ""}`);
    }
  }
  log(
    `[packs] rows=${header.rowCount} symbols=${symbols.length} bytes=${buffer.byteLength} asOf=${request.asOf} packId=${request.packId}`,
  );

  return {
    ...metadata,
    packPath,
    metadataPath,
    durationMs: Date.now() - request.startedAt,
  };
}
