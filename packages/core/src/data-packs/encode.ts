/**
 * `.epochpack` encoder.
 *
 * `encodePack` is deliberately a *builder*, not a streaming writer: packs are
 * built offline by a packaging job (full-market rebuild, per-symbol export,
 * daily increment) and written once. The builder normalises the input, sorts it
 * into chunk order and compresses each column, so callers may hand rows in any
 * order — including overlapping slices whose duplicate bars are resolved
 * last-wins, which is what makes re-packing an incremental slice safe.
 */

import { Buffer } from "node:buffer";
import { crc32 } from "node:zlib";

import { codecToId, compressColumn, isPackCodec } from "./codec";
import {
  type EncodePackOptions,
  PACK_CHUNK_PREFIX_BYTES,
  PACK_CHUNK_VERSION,
  PACK_COLUMN_ENTRY_BYTES,
  PACK_COLUMN_SPECS,
  PACK_COLUMNS,
  PACK_DEFAULT_CODEC,
  PACK_FORMAT_VERSION,
  PACK_HEADER_MAGIC,
  PACK_MAGIC,
  PACK_PREAMBLE_BYTES,
  PACK_PRICE_SCALE,
  PACK_PRODUCER,
  PACK_SUPPORTED_PRICE_SCALES,
  PACK_TIME_UNIT,
  type PackBarInput,
  type PackChunkInfo,
  type PackCodec,
  PackFormatError,
  type PackHeader,
} from "./types";

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const UINT32_MAX = 4_294_967_295;

/** A bar with prices already converted to int32 cents. */
interface NormalizedBar {
  symbolId: number;
  tsDay: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Contiguous same-symbol run, i.e. the rows of one chunk. */
interface ChunkGroup {
  symbolId: number;
  firstRow: number;
  bars: NormalizedBar[];
}

function inputError(message: string): PackFormatError {
  return new PackFormatError("ERR_PACK_INPUT", `encodePack: ${message}`);
}

function normalizeSymbols(options: EncodePackOptions): string[] {
  const symbols = options?.symbols;
  if (!Array.isArray(symbols) || symbols.length === 0) {
    throw inputError("options.symbols must be a non-empty array of symbol strings");
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let index = 0; index < symbols.length; index += 1) {
    const symbol = symbols[index];
    if (typeof symbol !== "string" || symbol.length === 0) {
      throw inputError(`options.symbols[${index}] must be a non-empty string`);
    }
    if (seen.has(symbol)) {
      throw inputError(`options.symbols contains "${symbol}" more than once`);
    }
    seen.add(symbol);
    result.push(symbol);
  }
  return result;
}

function normalizeTimestamp(value: string | Date | null | undefined, field: string): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw inputError(`options.${field} is not a valid date: ${String(value)}`);
  }
  return date.toISOString();
}

function scaledPrice(value: number, field: string, rowIndex: number, priceScale: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw inputError(`row ${rowIndex}.${field} must be a finite number, got ${String(value)}`);
  }
  const scaled = Math.round(value * priceScale);
  if (scaled < INT32_MIN || scaled > INT32_MAX) {
    throw inputError(
      `row ${rowIndex}.${field} = ${value} does not fit int32 fixed-point (scale ${priceScale})`,
    );
  }
  return scaled;
}

function normalizePriceScale(value: number | undefined): number {
  const priceScale = value ?? PACK_PRICE_SCALE;
  if (!PACK_SUPPORTED_PRICE_SCALES.includes(priceScale as never)) {
    throw inputError(
      `options.priceScale must be one of ${PACK_SUPPORTED_PRICE_SCALES.join(", ")}, got ${String(value)}`,
    );
  }
  return priceScale;
}

function normalizeRow(
  row: PackBarInput,
  rowIndex: number,
  symbolCount: number,
  priceScale: number,
): NormalizedBar {
  if (row === null || typeof row !== "object") {
    throw inputError(`row ${rowIndex} must be an object`);
  }
  const { symbolId, tsDay, volume } = row;
  if (!Number.isInteger(symbolId) || symbolId < 0 || symbolId >= symbolCount) {
    throw inputError(
      `row ${rowIndex}.symbolId must be an integer in 0..${symbolCount - 1}, got ${String(symbolId)}`,
    );
  }
  if (!Number.isInteger(tsDay) || tsDay < INT32_MIN || tsDay > INT32_MAX) {
    throw inputError(`row ${rowIndex}.tsDay must be an int32 epoch-day, got ${String(tsDay)}`);
  }
  if (!Number.isInteger(volume) || volume < 0 || volume > UINT32_MAX) {
    throw inputError(
      `row ${rowIndex}.volume must be an integer in 0..${UINT32_MAX} lots, got ${String(volume)}`,
    );
  }
  return {
    symbolId,
    tsDay,
    open: scaledPrice(row.open, "open", rowIndex, priceScale),
    high: scaledPrice(row.high, "high", rowIndex, priceScale),
    low: scaledPrice(row.low, "low", rowIndex, priceScale),
    close: scaledPrice(row.close, "close", rowIndex, priceScale),
    volume,
  };
}

/**
 * Sort rows into pack order (symbol asc, day asc) and collapse duplicate
 * `(symbolId, tsDay)` keys, keeping the last occurrence handed in.
 *
 * Last-wins matches the ingest upsert semantics: packing an incremental slice
 * that overlaps a previous one replaces the old bar instead of emitting it
 * twice. It is documented rather than silent, because for market data a
 * duplicated day is a data error everywhere else in the system.
 */
function sortAndDedupe(bars: NormalizedBar[]): NormalizedBar[] {
  bars.sort((a, b) => a.symbolId - b.symbolId || a.tsDay - b.tsDay);
  if (bars.length < 2) return bars;

  let write = 0;
  for (let read = 1; read < bars.length; read += 1) {
    const bar = bars[read] as NormalizedBar;
    const kept = bars[write] as NormalizedBar;
    if (kept.symbolId === bar.symbolId && kept.tsDay === bar.tsDay) {
      bars[write] = bar;
    } else {
      write += 1;
      bars[write] = bar;
    }
  }
  bars.length = write + 1;
  return bars;
}

function groupBySymbol(bars: NormalizedBar[]): ChunkGroup[] {
  const groups: ChunkGroup[] = [];
  if (bars.length === 0) return groups;

  let start = 0;
  for (let index = 1; index <= bars.length; index += 1) {
    const previous = bars[index - 1] as NormalizedBar;
    const current = index < bars.length ? (bars[index] as NormalizedBar) : null;
    if (current === null || current.symbolId !== previous.symbolId) {
      groups.push({
        symbolId: (bars[start] as NormalizedBar).symbolId,
        firstRow: start,
        bars: bars.slice(start, index),
      });
      start = index;
    }
  }
  return groups;
}

/** Build the six raw column buffers of one chunk, in `PACK_COLUMNS` order. */
function buildColumnBuffers(bars: readonly NormalizedBar[]): Buffer[] {
  const count = bars.length;
  const ts = new Int32Array(count);
  const open = new Int32Array(count);
  const high = new Int32Array(count);
  const low = new Int32Array(count);
  const close = new Int32Array(count);
  const volume = new Uint32Array(count);

  for (let index = 0; index < count; index += 1) {
    const bar = bars[index] as NormalizedBar;
    ts[index] = bar.tsDay;
    open[index] = bar.open;
    high[index] = bar.high;
    low[index] = bar.low;
    close[index] = bar.close;
    volume[index] = bar.volume;
  }

  return [
    Buffer.from(ts.buffer, ts.byteOffset, ts.byteLength),
    Buffer.from(open.buffer, open.byteOffset, open.byteLength),
    Buffer.from(high.buffer, high.byteOffset, high.byteLength),
    Buffer.from(low.buffer, low.byteOffset, low.byteLength),
    Buffer.from(close.buffer, close.byteOffset, close.byteLength),
    Buffer.from(volume.buffer, volume.byteOffset, volume.byteLength),
  ];
}

interface EncodedChunk {
  buffer: Buffer;
  info: PackChunkInfo;
}

function encodeChunk(codec: PackCodec, level: number | undefined, group: ChunkGroup): EncodedChunk {
  const rawColumns = buildColumnBuffers(group.bars);
  const storedColumns = rawColumns.map((raw) => compressColumn(codec, raw, level));
  const headerBytes = PACK_CHUNK_PREFIX_BYTES + PACK_COLUMN_ENTRY_BYTES * PACK_COLUMNS.length;
  const payloadBytes = storedColumns.reduce((sum, stored) => sum + stored.length, 0);
  const chunk = Buffer.allocUnsafe(headerBytes + payloadBytes);

  chunk[0] = PACK_CHUNK_VERSION;
  chunk[1] = PACK_COLUMNS.length;
  chunk.writeUInt16LE(0, 2);
  chunk.writeUInt32LE(group.bars.length, 4);
  chunk.writeUInt32LE(group.firstRow, 8);
  chunk.writeUInt32LE(group.symbolId, 12);

  let cursor = headerBytes;
  for (let index = 0; index < PACK_COLUMNS.length; index += 1) {
    const entry = PACK_CHUNK_PREFIX_BYTES + index * PACK_COLUMN_ENTRY_BYTES;
    const raw = rawColumns[index] as Buffer;
    const stored = storedColumns[index] as Buffer;

    chunk[entry] = index;
    chunk[entry + 1] = codecToId(codec);
    chunk.writeUInt16LE(0, entry + 2);
    chunk.writeUInt32LE(raw.length, entry + 4);
    chunk.writeUInt32LE(stored.length, entry + 8);
    stored.copy(chunk, cursor);
    cursor += stored.length;
  }

  return {
    buffer: chunk,
    info: {
      symbolId: group.symbolId,
      firstRow: group.firstRow,
      rowCount: group.bars.length,
      byteLength: chunk.length,
    },
  };
}

/**
 * Encode bars into a `.epochpack` buffer.
 *
 * Rows are sorted by `(symbolId, tsDay)` and duplicate keys collapse last-wins,
 * so the encoded bytes are a pure function of the *set* of bars plus the
 * options — encoding the same data twice yields identical bytes (and therefore
 * the same `sha256`), provided `createdAt`/`asOf` are left null or fixed.
 *
 * @throws {PackFormatError} `ERR_PACK_INPUT` when rows or options are invalid.
 */
export function encodePack(rows: readonly PackBarInput[], options: EncodePackOptions): Buffer {
  if (!Array.isArray(rows)) {
    throw inputError("rows must be an array");
  }
  if (options === null || typeof options !== "object") {
    throw inputError("options must be an object carrying at least `symbols`");
  }

  const symbols = normalizeSymbols(options);
  const codec = options.codec ?? PACK_DEFAULT_CODEC;
  if (!isPackCodec(codec)) {
    throw inputError(`unknown codec "${String(codec)}": expected none, zstd or gzip`);
  }
  const priceScale = normalizePriceScale(options.priceScale);

  const normalized = new Array<NormalizedBar>(rows.length);
  for (let index = 0; index < rows.length; index += 1) {
    normalized[index] = normalizeRow(
      rows[index] as PackBarInput,
      index,
      symbols.length,
      priceScale,
    );
  }

  const bars = sortAndDedupe(normalized);
  const chunks = groupBySymbol(bars).map((group) => encodeChunk(codec, options.level, group));

  const header: PackHeader = {
    magic: PACK_HEADER_MAGIC,
    version: PACK_FORMAT_VERSION,
    codec,
    rowCount: bars.length,
    timeUnit: PACK_TIME_UNIT,
    priceScale,
    columns: PACK_COLUMN_SPECS.map((spec) =>
      spec.role === "price" ? { ...spec, scale: priceScale } : { ...spec },
    ),
    symbols,
    chunks: chunks.map((chunk) => chunk.info),
    asOf: normalizeTimestamp(options.asOf, "asOf"),
    createdAt: normalizeTimestamp(options.createdAt, "createdAt"),
    producer: options.producer ?? PACK_PRODUCER,
  };

  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const dataBytes = chunks.reduce((sum, chunk) => sum + chunk.buffer.length, 0);
  const totalBytes = PACK_PREAMBLE_BYTES + headerBytes.length + dataBytes;
  const out = Buffer.allocUnsafe(totalBytes);

  out.write(PACK_MAGIC, 0, "ascii");
  out[6] = PACK_FORMAT_VERSION;
  out[7] = codecToId(codec);
  out.writeUInt32LE(headerBytes.length, 8);
  out.writeUInt32LE(crc32(headerBytes) >>> 0, 12);

  let cursor = PACK_PREAMBLE_BYTES;
  headerBytes.copy(out, cursor);
  cursor += headerBytes.length;
  for (const chunk of chunks) {
    chunk.buffer.copy(out, cursor);
    cursor += chunk.buffer.length;
  }

  return out;
}
