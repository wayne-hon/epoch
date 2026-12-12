/**
 * `.epochpack` v2 — the *day-major daily snapshot* container (`EPOCHD`).
 *
 * v1 ({@link ./types}) keys its chunks by symbol, which is the right layout for
 * a per-symbol history bundle but the wrong one for "every instrument, one day":
 * a 5,000-symbol snapshot pays 5,000 × 88 B of chunk headers plus a symbol +
 * chunk table in the header, and every 1-row column frame is pure overhead. The
 * same synthetic 5,000 × 1-day data measures **1,208,416 B** in v1 (zstd-19,
 * 36 % of it chunk headers) against **74,282 B** here — 6.1 %.
 *
 * v2 flips the major axis. One pack is one trading day; rows are symbols. There
 * are no chunks and no per-row symbol ids: the symbol is implied by a
 * `symbolIndex` column that indexes the header's symbol table, and the six (or
 * seven) columns are stored once, contiguous, as global frames. A 5,000-symbol
 * day therefore costs one header + 6–7 frames instead of 5,000 chunk headers.
 *
 * ## File layout (all integers little-endian)
 *
 * ```text
 * ┌───────────────────────────────────────────────────────┐
 * │ preamble (16 B, same convention as v1)                │
 * │   0..6  magic  "EPOCHD" (ASCII)                       │
 * │   6     version            u8  (= 1)                  │
 * │   7     codec              u8  (0 none / 1 zstd / 2 gzip)│
 * │   8..12 headerLength       u32 (stored, i.e. compressed)│
 * │   12..16 headerCrc32       u32 (zlib crc32 over stored)│
 * ├───────────────────────────────────────────────────────┤
 * │ header (JSON, UTF-8, stored with the file codec)      │
 * │   format "epochpacks-daily/1", asOf, interval "1d",   │
 * │   market, day, count, symbols[{id,code}],             │
 * │   columns[{name,codec,rawLen,storedLen}], rowCount    │
 * ├───────────────────────────────────────────────────────┤
 * │ column payloads, header.columns order                 │
 * │   symbolIndex | open | high | low | close | volume    │
 * │   [| prevClose]                                       │
 * └───────────────────────────────────────────────────────┘
 * ```
 *
 * ## Why the header is compressed
 *
 * The symbol table is the only part of a day pack that grows with the number of
 * instruments: ~38 B of JSON per `{id,code}` entry, i.e. ~190 KB at 5,000
 * symbols. Stored verbatim that alone would nearly exceed the 200 KB budget this
 * format exists to meet (and `none` packs would pay all of it). The header is
 * therefore stored with the same codec as the columns (`none` keeps it plain,
 * zstd/gzip compress it; `headerLength` and the CRC are over the *stored* bytes,
 * exactly like v1's preamble describes the header that follows it). Ticker JSON
 * is extremely repetitive: the measured 5,000-symbol table compresses from
 * 190,538 B to **1,412 B** with zstd-19 (synthetic zero-padded codes) and
 * **5,827 B** with realistic `.SH`/`.SZ` codes, so a 5,000-symbol zstd-19 pack
 * lands at 74–79 KB including rows.
 *
 * ## Column encoding
 *
 * | column        | kind   | scale | unit  | notes                          |
 * | ------------- | ------ | ----- | ----- | ------------------------------ |
 * | `symbolIndex` | int32  | 1     | index | 0..count-1, ascending          |
 * | `open`        | int32  | 100   | CNY   | fixed-point, 1 unit = 1 cent   |
 * | `high`        | int32  | 100   | CNY   | fixed-point                    |
 * | `low`         | int32  | 100   | CNY   | fixed-point                    |
 * | `close`       | int32  | 100   | CNY   | fixed-point                    |
 * | `volume`      | uint32 | 1     | lot   | shares traded in lots (手)     |
 * | `prevClose`   | int32  | 100   | CNY   | optional; 0 = unknown          |
 *
 * 24 B per row raw (28 B with `prevClose`); 5,000 symbols = 120–140 KB of raw
 * rows plus the shared header. The price scale is fixed at {@link
 * DAILY_PRICE_SCALE} (100, cents) in `epochpacks-daily/1`; a future daily/2 can
 * add a `priceScale` header field without changing the container framing.
 *
 * ## Trade-off against v1
 *
 * - **No random access.** Reading one symbol decompresses the whole (tiny) day,
 *   because the columns are global. That is the correct trade for a snapshot:
 *   the whole file is one day, not ten years of one symbol.
 * - **Day consistency is structural.** The header carries one `day`; every row
 *   is that day. Mixing days is an encode error, not a reader concern.
 * - **v1 stays the format for histories.** `encodePack`/`decodePack` are
 *   untouched; consumers dispatch on the magic (`EPOCHP` vs `EPOCHD`).
 */

import { Buffer } from "node:buffer";
import { crc32, gunzipSync, zstdDecompressSync } from "node:zlib";

import { codecToId, compressColumn, decompressColumn, idToCodec, isPackCodec } from "./codec";
import {
  dayToIsoDate,
  isoDateToDay,
  PACK_PREAMBLE_BYTES,
  type PackCodec,
  type PackErrorCode,
  PackFormatError,
} from "./types";

/** Preamble magic of the day-major daily container, ASCII, 6 bytes. */
export const DAILY_MAGIC = "EPOCHD";

/** Header `format` string; also the version of the header schema. */
export const DAILY_HEADER_FORMAT = "epochpacks-daily/1";

/** Container version stored in the preamble (per-magic, starts at 1). */
export const DAILY_PACK_VERSION = 1;

/** Time resolution of a daily pack; recorded in the header for readers. */
export const DAILY_TIME_UNIT = "1d" as const;

/** Fixed-point scale of every price column in `epochpacks-daily/1`. */
export const DAILY_PRICE_SCALE = 100;

/** Canonical column order; `symbolIndex` is first, `prevClose` last/optional. */
export const DAILY_COLUMNS = [
  "symbolIndex",
  "open",
  "high",
  "low",
  "close",
  "volume",
  "prevClose",
] as const;

export type DailyColumnName = (typeof DAILY_COLUMNS)[number];

export type DailyColumnKind = "int32" | "uint32";

export type DailyColumnRole = "symbol" | "price" | "volume";

/** Column semantics recorded in the header so readers need not guess. */
export interface DailyColumnSpec {
  name: DailyColumnName;
  kind: DailyColumnKind;
  role: DailyColumnRole;
  /** business value = stored value / scale */
  scale: number;
  unit: string;
  /** Optional columns are omitted entirely when no row carries a value. */
  optional: boolean;
}

/** Canonical column specs, in `DAILY_COLUMNS` order. */
export const DAILY_COLUMN_SPECS: readonly DailyColumnSpec[] = [
  { name: "symbolIndex", kind: "int32", role: "symbol", scale: 1, unit: "index", optional: false },
  {
    name: "open",
    kind: "int32",
    role: "price",
    scale: DAILY_PRICE_SCALE,
    unit: "CNY",
    optional: false,
  },
  {
    name: "high",
    kind: "int32",
    role: "price",
    scale: DAILY_PRICE_SCALE,
    unit: "CNY",
    optional: false,
  },
  {
    name: "low",
    kind: "int32",
    role: "price",
    scale: DAILY_PRICE_SCALE,
    unit: "CNY",
    optional: false,
  },
  {
    name: "close",
    kind: "int32",
    role: "price",
    scale: DAILY_PRICE_SCALE,
    unit: "CNY",
    optional: false,
  },
  { name: "volume", kind: "uint32", role: "volume", scale: 1, unit: "lot", optional: false },
  {
    name: "prevClose",
    kind: "int32",
    role: "price",
    scale: DAILY_PRICE_SCALE,
    unit: "CNY",
    optional: true,
  },
];

/** One entry of the pack's symbol table, as accepted by the encoder. */
export interface DailySymbolInput {
  /**
   * Stable instrument identifier. Optional: it defaults to `code`, which keeps
   * a self-contained pack compact. A producer that has a longer id (a database
   * UUID, a meta-pack id) may supply it; nothing in this container interprets
   * it beyond uniqueness.
   */
  id?: string;
  /** Ticker code, also the lookup key used by {@link readDailyBar}. */
  code: string;
}

/** One entry of the pack's symbol table, as stored in the header. */
export interface DailySymbol {
  id: string;
  code: string;
}

/** One bar handed to {@link encodeDailyPack}. Prices are quote currency, volume lots. */
export interface DailyBarInput {
  /** Index into the pack's symbol table (`EncodeDailyPackOptions.symbols`). */
  symbolId: number;
  /** Trading day as days since 1970-01-01 UTC (int32); must equal the pack day. */
  tsDay: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Traded volume in lots (手). Non-negative integer. */
  volume: number;
  /** Previous close, same units as the OHLC prices; omitted/`null` = unknown. */
  prevClose?: number | null;
}

/** A decoded daily bar. */
export interface DailyBar {
  /** Index into the pack's symbol table. */
  symbolId: number;
  /** Ticker code (`DailySymbol.code`). */
  symbol: string;
  /** Stable instrument id (`DailySymbol.id`). */
  id: string;
  /** Epoch-day number (int32). */
  tsDay: number;
  /** UTC calendar date, `YYYY-MM-DD`; always the pack day. */
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** `null` when the pack has no `prevClose` column or stored 0 for this row. */
  prevClose: number | null;
}

/** One entry of the header's column table. */
export interface DailyColumnInfo {
  name: DailyColumnName;
  codec: PackCodec;
  /** Raw (decoded) byte length: `rowCount × 4`. */
  rawLen: number;
  /** Stored (compressed) byte length in the file body. */
  storedLen: number;
}

/** The parsed, decomposed header of a daily pack. */
export interface DailyPackHeader {
  format: typeof DAILY_HEADER_FORMAT;
  /** Point-in-time marker the pack was cut at, ISO-8601, nullable. */
  asOf: string | null;
  interval: typeof DAILY_TIME_UNIT;
  market: string;
  /** The single trading day the pack carries, `YYYY-MM-DD`. */
  day: string;
  /** Number of symbols in the table (not rows). */
  count: number;
  symbols: DailySymbol[];
  columns: DailyColumnInfo[];
  rowCount: number;
}

/** Options for {@link encodeDailyPack}. */
export interface EncodeDailyPackOptions {
  /** Symbol table; `DailyBarInput.symbolId` indexes it. Codes must be unique. */
  symbols: readonly (DailySymbolInput | string)[];
  /**
   * The pack's trading day, `YYYY-MM-DD`. Optional: derived from the rows when
   * omitted (and then required to match every row). Required for empty packs,
   * which cannot derive a day.
   */
  day?: string;
  /** Market code recorded in the header; defaults to `"multi"`. */
  market?: string;
  codec?: PackCodec;
  /** zstd level 1..22 (default 3) or gzip level 0..9 (default 6). */
  level?: number;
  /** Point-in-time marker recorded in the header. */
  asOf?: string | Date | null;
  /**
   * Force the `prevClose` column in (default: it is emitted only when at least
   * one row supplies one). Useful for a producer that wants the same column
   * layout every day; rows without a value store 0.
   */
  includePrevClose?: boolean;
}

/** The validated header and body layout of a daily pack, without decoding rows. */
export interface DailyPackIndex {
  header: DailyPackHeader;
  /** Total file size the header describes: preamble + header + payloads. */
  totalBytes: number;
}

/** A decoded, random-access daily pack. Immutable; safe to share between readers. */
export interface DailyPack extends DailyPackIndex {
  readonly buffer: Buffer;
  readonly codec: PackCodec;
  readonly rowCount: number;
  /** The single trading day, `YYYY-MM-DD`. */
  readonly day: string;
  /** Epoch-day number of {@link day}. */
  readonly tsDay: number;
  readonly symbols: readonly DailySymbol[];
  /** Symbol-table index for a code, or `-1` when the pack does not carry it. */
  symbolIndex(code: string): number;
  /** One whole column as numbers (scale applied by the caller). */
  readColumn(name: DailyColumnName): Int32Array | Uint32Array;
  /** One symbol's bar for the day, or `null` when the pack does not carry it. */
  readDailyBar(symbol: string | number): DailyBar | null;
  /** Every bar in pack order (ascending `symbolIndex`). */
  readAllBars(): DailyBar[];
}

const INT32_MAX = 2_147_483_647;
const UINT32_MAX = 4_294_967_295;

const FAIL_PREFIX = "epochpacks-daily";

function fail(code: PackErrorCode, message: string, options?: ErrorOptions): never {
  throw new PackFormatError(code, `${FAIL_PREFIX}: ${message}`, options);
}

function inputError(message: string): PackFormatError {
  return new PackFormatError("ERR_PACK_INPUT", `encodeDailyPack: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/* -------------------------------------------------------------------------- */
/* encoding                                                                   */
/* -------------------------------------------------------------------------- */

/** A bar with prices already converted to int32 cents. */
interface NormalizedDailyBar {
  symbolId: number;
  tsDay: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  prevClose: number | null;
}

function normalizeSymbols(options: EncodeDailyPackOptions): DailySymbol[] {
  const raw = options?.symbols;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw inputError("options.symbols must be a non-empty array of symbol codes");
  }
  const codes = new Set<string>();
  const ids = new Set<string>();
  const symbols: DailySymbol[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index] as DailySymbolInput | string;
    const code = typeof entry === "string" ? entry : entry?.code;
    if (typeof code !== "string" || code.length === 0) {
      throw inputError(`options.symbols[${index}] must be a non-empty code string`);
    }
    const id = typeof entry === "string" ? code : (entry?.id ?? code);
    if (typeof id !== "string" || id.length === 0) {
      throw inputError(`options.symbols[${index}].id must be a non-empty string`);
    }
    if (codes.has(code)) {
      throw inputError(`options.symbols contains code "${code}" more than once`);
    }
    if (ids.has(id)) {
      throw inputError(`options.symbols contains id "${id}" more than once`);
    }
    codes.add(code);
    ids.add(id);
    symbols.push({ id, code });
  }
  return symbols;
}

function normalizeDay(value: string | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw inputError(`options.day must be a YYYY-MM-DD string, got ${String(value)}`);
  }
  try {
    return isoDateToDay(value);
  } catch (cause) {
    throw new PackFormatError("ERR_PACK_INPUT", `encodeDailyPack: options.day "${value}"`, {
      cause,
    });
  }
}

function normalizeTimestamp(value: string | Date | null | undefined, field: string): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw inputError(`options.${field} is not a valid date: ${String(value)}`);
  }
  return date.toISOString();
}

/** Quote-currency price → int32 fixed point; rejects non-positive prices. */
function scaledPrice(
  value: number | null | undefined,
  field: string,
  rowIndex: number,
  optional: boolean,
): number | null {
  if (value == null) {
    if (optional) return null;
    throw inputError(`row ${rowIndex}.${field} must be a positive finite number`);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw inputError(`row ${rowIndex}.${field} must be a finite number, got ${String(value)}`);
  }
  const scaled = Math.round(value * DAILY_PRICE_SCALE);
  if (scaled <= 0) {
    throw inputError(
      `row ${rowIndex}.${field} = ${value} is not a positive price at scale ${DAILY_PRICE_SCALE} (scaled to ${scaled})`,
    );
  }
  if (scaled > INT32_MAX) {
    throw inputError(
      `row ${rowIndex}.${field} = ${value} does not fit int32 fixed-point (scale ${DAILY_PRICE_SCALE})`,
    );
  }
  return scaled;
}

function normalizeRow(
  row: DailyBarInput,
  rowIndex: number,
  symbolCount: number,
): NormalizedDailyBar {
  if (!isRecord(row)) {
    throw inputError(`row ${rowIndex} must be an object`);
  }
  const { symbolId, tsDay, volume } = row;
  if (!Number.isInteger(symbolId) || symbolId < 0 || symbolId >= symbolCount) {
    throw inputError(
      `row ${rowIndex}.symbolId must be an integer in 0..${symbolCount - 1}, got ${String(symbolId)}`,
    );
  }
  if (!Number.isInteger(tsDay) || tsDay < -2_147_483_648 || tsDay > INT32_MAX) {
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
    open: scaledPrice(row.open, "open", rowIndex, false) as number,
    high: scaledPrice(row.high, "high", rowIndex, false) as number,
    low: scaledPrice(row.low, "low", rowIndex, false) as number,
    close: scaledPrice(row.close, "close", rowIndex, false) as number,
    volume,
    prevClose: scaledPrice(row.prevClose, "prevClose", rowIndex, true),
  };
}

/**
 * Sort rows by `symbolIndex` and collapse duplicate symbol rows last-wins.
 *
 * A day pack holds at most one bar per instrument; a duplicate is either an
 * overlapping repair slice or a data error everywhere else in the system, so it
 * is resolved the same way v1 resolves duplicate `(symbol, day)` keys: the last
 * row handed in wins (documented, not silent).
 */
function sortAndDedupe(bars: NormalizedDailyBar[]): NormalizedDailyBar[] {
  bars.sort((left, right) => left.symbolId - right.symbolId);
  if (bars.length < 2) return bars;
  let write = 0;
  for (let read = 1; read < bars.length; read += 1) {
    const bar = bars[read] as NormalizedDailyBar;
    const kept = bars[write] as NormalizedDailyBar;
    if (kept.symbolId === bar.symbolId) {
      bars[write] = bar;
    } else {
      write += 1;
      bars[write] = bar;
    }
  }
  bars.length = write + 1;
  return bars;
}

/** Build one raw column buffer (little-endian by construction). */
function buildColumn(
  name: DailyColumnName,
  bars: readonly NormalizedDailyBar[],
  includePrevClose: boolean,
): Buffer | null {
  if (name === "prevClose" && !includePrevClose) return null;
  const count = bars.length;
  if (name === "volume") {
    const values = new Uint32Array(count);
    for (let index = 0; index < count; index += 1) {
      values[index] = (bars[index] as NormalizedDailyBar).volume;
    }
    return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
  }
  const values = new Int32Array(count);
  for (let index = 0; index < count; index += 1) {
    const bar = bars[index] as NormalizedDailyBar;
    values[index] =
      name === "symbolIndex"
        ? bar.symbolId
        : name === "prevClose"
          ? (bar.prevClose ?? 0)
          : (bar[name] as number);
  }
  return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
}

/**
 * Encode a day-major daily snapshot into an `EPOCHD` buffer.
 *
 * Rows are sorted by `symbolId` and duplicate symbols collapse last-wins, so
 * the bytes are a pure function of the row set, the symbol table and the
 * options — encoding the same data twice yields identical bytes (and the same
 * `sha256`, provided `asOf` is fixed), which keeps content addressing working.
 *
 * @throws {PackFormatError} `ERR_PACK_INPUT` when rows or options are invalid.
 */
export function encodeDailyPack(
  rows: readonly DailyBarInput[],
  options: EncodeDailyPackOptions,
): Buffer {
  if (!Array.isArray(rows)) {
    throw inputError("rows must be an array");
  }
  if (!isRecord(options)) {
    throw inputError("options must be an object carrying at least `symbols`");
  }

  const symbols = normalizeSymbols(options);
  const codec = options.codec ?? "zstd";
  if (!isPackCodec(codec)) {
    throw inputError(`unknown codec "${String(codec)}": expected none, zstd or gzip`);
  }
  const optionDay = normalizeDay(options.day);

  const normalized = new Array<NormalizedDailyBar>(rows.length);
  for (let index = 0; index < rows.length; index += 1) {
    normalized[index] = normalizeRow(rows[index] as DailyBarInput, index, symbols.length);
  }
  const bars = sortAndDedupe(normalized);

  // One pack = one day. Derive it from the rows when the caller did not state
  // it, and reject a mixed-day input instead of silently taking the first row.
  let tsDay = optionDay;
  if (bars.length > 0) {
    const rowDay = (bars[0] as NormalizedDailyBar).tsDay;
    if (tsDay !== null && tsDay !== rowDay) {
      throw inputError(
        `row 0.tsDay is ${dayToIsoDate(rowDay)} but options.day is ${dayToIsoDate(tsDay)}`,
      );
    }
    tsDay = rowDay;
    for (let index = 1; index < bars.length; index += 1) {
      const bar = bars[index] as NormalizedDailyBar;
      if (bar.tsDay !== rowDay) {
        throw inputError(
          `row ${index}.tsDay is ${dayToIsoDate(bar.tsDay)}, but the pack is a single day (${dayToIsoDate(rowDay)}); a day pack cannot mix days`,
        );
      }
    }
  } else if (tsDay === null) {
    throw inputError("options.day is required when rows is empty (a pack must name its day)");
  }
  const day = dayToIsoDate(tsDay as number);

  const includePrevClose =
    options.includePrevClose === true || bars.some((bar) => bar.prevClose !== null);

  const columnInfos: DailyColumnInfo[] = [];
  const payloads: Buffer[] = [];
  for (const spec of DAILY_COLUMN_SPECS) {
    const raw = buildColumn(spec.name, bars, includePrevClose);
    if (raw === null) continue;
    const stored = compressColumn(codec, raw, options.level);
    columnInfos.push({
      name: spec.name,
      codec,
      rawLen: raw.length,
      storedLen: stored.length,
    });
    payloads.push(stored);
  }

  const header: DailyPackHeader = {
    format: DAILY_HEADER_FORMAT,
    asOf: normalizeTimestamp(options.asOf, "asOf"),
    interval: DAILY_TIME_UNIT,
    market:
      typeof options.market === "string" && options.market.length > 0 ? options.market : "multi",
    day,
    count: symbols.length,
    symbols,
    columns: columnInfos,
    rowCount: bars.length,
  };

  // The header is stored with the file codec: at 5,000 symbols the symbol table
  // would otherwise dominate the pack (see the module docstring).
  const headerStored = compressColumn(
    codec,
    Buffer.from(JSON.stringify(header), "utf8"),
    options.level,
  );
  const payloadBytes = payloads.reduce((sum, payload) => sum + payload.length, 0);
  const totalBytes = PACK_PREAMBLE_BYTES + headerStored.length + payloadBytes;
  const out = Buffer.allocUnsafe(totalBytes);

  out.write(DAILY_MAGIC, 0, "ascii");
  out[6] = DAILY_PACK_VERSION;
  out[7] = codecToId(codec);
  out.writeUInt32LE(headerStored.length, 8);
  out.writeUInt32LE(crc32(headerStored) >>> 0, 12);

  let cursor = PACK_PREAMBLE_BYTES;
  headerStored.copy(out, cursor);
  cursor += headerStored.length;
  for (const payload of payloads) {
    payload.copy(out, cursor);
    cursor += payload.length;
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/* decoding                                                                   */
/* -------------------------------------------------------------------------- */

interface ParsedDailyPack extends DailyPackIndex {
  codec: PackCodec;
  headerLength: number;
  /** Absolute byte offset of each column payload, `header.columns` order. */
  offsets: number[];
}

function decompressHeader(codec: PackCodec, stored: Buffer, context: string): Buffer {
  if (codec === "none") return stored;
  try {
    return codec === "zstd" ? zstdDecompressSync(stored) : gunzipSync(stored);
  } catch (cause) {
    fail(
      "ERR_PACK_DECOMPRESS",
      `${context}: ${codec} decompress failed (${stored.length} B stored): ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause },
    );
  }
}

function parseHeaderJson(bytes: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (cause) {
    fail("ERR_PACK_HEADER", "header is not valid UTF-8 JSON", { cause });
  }
  if (!isRecord(parsed)) fail("ERR_PACK_HEADER", "header JSON is not an object");
  return parsed;
}

function readSymbols(parsed: Record<string, unknown>): DailySymbol[] {
  const raw = parsed.symbols;
  const count = parsed.count;
  if (!isNonNegativeInteger(count) || count === 0) {
    fail("ERR_PACK_HEADER", "header.count must be a positive integer");
  }
  if (!Array.isArray(raw) || raw.length !== count) {
    fail("ERR_PACK_HEADER", `header.symbols must be an array of header.count (${count}) entries`);
  }
  const codes = new Set<string>();
  const ids = new Set<string>();
  const symbols: DailySymbol[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!isRecord(entry)) {
      fail("ERR_PACK_HEADER", `header.symbols[${index}] must be an object {id, code}`);
    }
    const code = entry.code;
    if (typeof code !== "string" || code.length === 0) {
      fail("ERR_PACK_HEADER", `header.symbols[${index}].code must be a non-empty string`);
    }
    const id = entry.id ?? code;
    if (typeof id !== "string" || id.length === 0) {
      fail("ERR_PACK_HEADER", `header.symbols[${index}].id must be a non-empty string`);
    }
    if (codes.has(code)) {
      fail("ERR_PACK_HEADER", `header.symbols contains code "${code}" more than once`);
    }
    if (ids.has(id)) {
      fail("ERR_PACK_HEADER", `header.symbols contains id "${id}" more than once`);
    }
    codes.add(code);
    ids.add(id);
    symbols.push({ id, code });
  }
  return symbols;
}

function readColumns(parsed: Record<string, unknown>, rowCount: number): DailyColumnInfo[] {
  const raw = parsed.columns;
  if (!Array.isArray(raw)) fail("ERR_PACK_HEADER", "header.columns must be an array");
  if (raw.length < 6 || raw.length > DAILY_COLUMNS.length) {
    fail(
      "ERR_PACK_HEADER",
      `header.columns must have 6 or 7 entries (${DAILY_COLUMNS.slice(0, 6).join(", ")}[, prevClose]), got ${raw.length}`,
    );
  }
  const expectedRawLength = rowCount * 4;
  const columns: DailyColumnInfo[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const spec = DAILY_COLUMN_SPECS[index] as DailyColumnSpec;
    const entry = raw[index];
    if (!isRecord(entry)) {
      fail("ERR_PACK_HEADER", `header.columns[${index}] must be an object`);
    }
    if (entry.name !== spec.name) {
      fail(
        "ERR_PACK_HEADER",
        `header.columns[${index}].name is ${JSON.stringify(entry.name)}, expected "${spec.name}"`,
      );
    }
    if (!isPackCodec(entry.codec)) {
      fail(
        "ERR_PACK_HEADER",
        `header.columns[${index}].codec is ${JSON.stringify(entry.codec)}; expected none, zstd or gzip`,
      );
    }
    if (entry.rawLen !== expectedRawLength) {
      fail(
        "ERR_PACK_HEADER",
        `header.columns[${index}].rawLen is ${String(entry.rawLen)}, expected ${expectedRawLength} B (${rowCount} rows × 4 B)`,
      );
    }
    if (!isNonNegativeInteger(entry.storedLen)) {
      fail("ERR_PACK_HEADER", `header.columns[${index}].storedLen must be a non-negative integer`);
    }
    columns.push({
      name: spec.name,
      codec: entry.codec,
      rawLen: expectedRawLength,
      storedLen: entry.storedLen,
    });
  }
  return columns;
}

function validateHeader(
  parsed: Record<string, unknown>,
  codec: PackCodec,
  headerLength: number,
): ParsedDailyPack {
  if (parsed.format !== DAILY_HEADER_FORMAT) {
    fail(
      "ERR_PACK_HEADER",
      `header.format must be "${DAILY_HEADER_FORMAT}", got ${JSON.stringify(parsed.format)}`,
    );
  }
  if (parsed.interval !== DAILY_TIME_UNIT) {
    fail("ERR_PACK_HEADER", `header.interval must be "${DAILY_TIME_UNIT}"`);
  }
  if (typeof parsed.market !== "string" || parsed.market.length === 0) {
    fail("ERR_PACK_HEADER", "header.market must be a non-empty string");
  }
  if (typeof parsed.day !== "string") {
    fail("ERR_PACK_HEADER", "header.day must be a YYYY-MM-DD string");
  }
  let tsDay: number;
  try {
    tsDay = isoDateToDay(parsed.day);
  } catch (cause) {
    fail("ERR_PACK_HEADER", `header.day ${JSON.stringify(parsed.day)} is not a valid date`, {
      cause,
    });
  }
  const symbols = readSymbols(parsed);
  if (!isNonNegativeInteger(parsed.rowCount)) {
    fail("ERR_PACK_HEADER", "header.rowCount must be a non-negative integer");
  }
  if (parsed.rowCount > symbols.length) {
    fail(
      "ERR_PACK_HEADER",
      `header.rowCount is ${parsed.rowCount} but the pack carries only ${symbols.length} symbols (at most one row per symbol)`,
    );
  }
  if (parsed.asOf !== null && typeof parsed.asOf !== "string") {
    fail("ERR_PACK_HEADER", "header.asOf must be an ISO-8601 string or null");
  }
  const columns = readColumns(parsed, parsed.rowCount);

  let offset = PACK_PREAMBLE_BYTES + headerLength;
  const offsets: number[] = [];
  for (const column of columns) {
    offsets.push(offset);
    offset += column.storedLen;
  }

  return {
    header: {
      format: DAILY_HEADER_FORMAT,
      asOf: parsed.asOf as string | null,
      interval: DAILY_TIME_UNIT,
      market: parsed.market,
      day: dayToIsoDate(tsDay),
      count: symbols.length,
      symbols,
      columns,
      rowCount: parsed.rowCount,
    },
    totalBytes: offset,
    codec,
    headerLength,
    offsets,
  };
}

function parseDailyPack(buffer: Buffer): ParsedDailyPack {
  if (buffer.length < PACK_PREAMBLE_BYTES) {
    fail(
      "ERR_PACK_TRUNCATED",
      `file is ${buffer.length} B, shorter than the ${PACK_PREAMBLE_BYTES} B preamble`,
    );
  }
  const magic = buffer.toString("latin1", 0, DAILY_MAGIC.length);
  if (magic !== DAILY_MAGIC) {
    const hint =
      magic === "EPOCHP" ? " (this is a v1 symbol-chunked pack; decode it with decodePack)" : "";
    fail(
      "ERR_PACK_BAD_MAGIC",
      `not an .epochpack daily file (magic ${JSON.stringify(magic)}, expected "${DAILY_MAGIC}")${hint}`,
    );
  }
  const version = buffer[6];
  if (version !== DAILY_PACK_VERSION) {
    fail(
      "ERR_PACK_UNSUPPORTED_VERSION",
      `format version ${String(version)} is not supported (this reader speaks v${DAILY_PACK_VERSION})`,
    );
  }
  const codec = idToCodec(buffer[7] ?? -1);
  if (!codec) {
    fail("ERR_PACK_CORRUPT", `preamble codec id ${String(buffer[7])} is unknown`);
  }

  const headerLength = buffer.readUInt32LE(8);
  const expectedCrc = buffer.readUInt32LE(12);
  if (headerLength === 0) {
    fail("ERR_PACK_CORRUPT", "preamble declares an empty header");
  }
  const headerEnd = PACK_PREAMBLE_BYTES + headerLength;
  if (headerEnd > buffer.length) {
    fail(
      "ERR_PACK_TRUNCATED",
      `header of ${headerLength} B runs past the end of a ${buffer.length} B file`,
    );
  }

  const headerStored = buffer.subarray(PACK_PREAMBLE_BYTES, headerEnd);
  if (crc32(headerStored) >>> 0 !== expectedCrc) {
    fail("ERR_PACK_CHECKSUM", "header CRC32 mismatch (file corrupted in transit?)");
  }

  const headerRaw = decompressHeader(codec, headerStored, "header");
  const parsed = parseHeaderJson(headerRaw);
  return validateHeader(parsed, codec, headerLength);
}

function toBuffer(input: Buffer | Uint8Array, caller: string): Buffer {
  if (!(input instanceof Uint8Array)) {
    fail("ERR_PACK_INPUT", `${caller} expects a Buffer or Uint8Array`);
  }
  return Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

/**
 * Parse and validate a daily pack header without decompressing any column
 * payload.
 *
 * This is the cheap step (header CRC + a consistency pass over the column
 * table). Like v1's `decodePackHeader` it only needs the preamble + header, so a
 * client can fetch ~1 KB of a range request, validate the manifest and learn the
 * byte ranges of the column payloads; `decodeDailyPack` is the one that requires
 * the complete file.
 */
export function decodeDailyPackHeader(input: Buffer | Uint8Array): DailyPackIndex {
  const buffer = toBuffer(input, "decodeDailyPackHeader");
  const parsed = parseDailyPack(buffer);
  return { header: parsed.header, totalBytes: parsed.totalBytes };
}

function toValues(raw: Buffer, wide: boolean): Int32Array | Uint32Array {
  // Copy into a fresh ArrayBuffer: Buffer views can start at an unaligned
  // byteOffset, and an Int32Array view requires 4-byte alignment.
  const arrayBuffer = new ArrayBuffer(raw.length);
  new Uint8Array(arrayBuffer).set(raw);
  return wide ? new Uint32Array(arrayBuffer) : new Int32Array(arrayBuffer);
}

class EpochDailyPack implements DailyPack {
  readonly header: DailyPackHeader;
  readonly buffer: Buffer;
  readonly codec: PackCodec;
  readonly rowCount: number;
  readonly day: string;
  readonly tsDay: number;
  readonly symbols: readonly DailySymbol[];
  totalBytes: number;

  private readonly offsets: readonly number[];
  private readonly indexByCode: Map<string, number>;

  constructor(parsed: ParsedDailyPack, buffer: Buffer) {
    this.header = parsed.header;
    this.buffer = buffer;
    this.codec = parsed.codec;
    this.rowCount = parsed.header.rowCount;
    this.day = parsed.header.day;
    this.tsDay = isoDateToDay(parsed.header.day);
    this.symbols = parsed.header.symbols;
    this.totalBytes = parsed.totalBytes;
    this.offsets = parsed.offsets;
    this.indexByCode = new Map(parsed.header.symbols.map((symbol, index) => [symbol.code, index]));
  }

  symbolIndex(code: string): number {
    return this.indexByCode.get(code) ?? -1;
  }

  readColumn(name: DailyColumnName): Int32Array | Uint32Array {
    const spec = DAILY_COLUMN_SPECS.find((candidate) => candidate.name === name);
    if (spec === undefined) {
      fail(
        "ERR_PACK_INPUT",
        `unknown column "${String(name)}": known columns are ${DAILY_COLUMNS.join(", ")}`,
      );
    }
    // Optional columns may be absent: the header is the authority, not the spec.
    const position = this.header.columns.findIndex((column) => column.name === name);
    if (position < 0) {
      fail(
        "ERR_PACK_INPUT",
        `column "${name}" is not present in this pack (columns: ${this.header.columns
          .map((column) => column.name)
          .join(", ")})`,
      );
    }
    const column = this.header.columns[position] as DailyColumnInfo;
    const offset = this.offsets[position] as number;
    const context = `day=${this.day} column=${name}`;
    const raw = decompressColumn(
      column.codec,
      this.buffer.subarray(offset, offset + column.storedLen),
      column.rawLen,
      context,
    );
    return toValues(raw, spec.kind === "uint32");
  }

  readDailyBar(symbol: string | number): DailyBar | null {
    let symbolId: number;
    if (typeof symbol === "number") {
      if (!Number.isInteger(symbol) || symbol < 0 || symbol >= this.symbols.length) {
        fail(
          "ERR_PACK_INPUT",
          `symbolId must be an integer in 0..${this.symbols.length - 1}, got ${String(symbol)}`,
        );
      }
      symbolId = symbol;
    } else {
      symbolId = this.symbolIndex(symbol);
      if (symbolId < 0) return null;
    }

    const indexes = this.readColumn("symbolIndex");
    let row = -1;
    for (let index = 0; index < indexes.length; index += 1) {
      if (indexes[index] === symbolId) {
        row = index;
        break;
      }
    }
    if (row < 0) return null;
    return this.makeBar(symbolId, row, this.readPresentColumns());
  }

  readAllBars(): DailyBar[] {
    const indexes = this.readColumn("symbolIndex");
    let previous = -1;
    for (let index = 0; index < indexes.length; index += 1) {
      const value = indexes[index] as number;
      if (value <= previous || value >= this.symbols.length) {
        fail(
          "ERR_PACK_CORRUPT",
          `day=${this.day} symbolIndex column is not a strictly increasing list of symbol indexes (row ${index} holds ${value})`,
        );
      }
      previous = value;
    }
    const columns = this.readPresentColumns();
    const bars: DailyBar[] = [];
    for (let row = 0; row < indexes.length; row += 1) {
      bars.push(this.makeBar(indexes[row] as number, row, columns));
    }
    return bars;
  }

  /* ---------------------------------------------------------------------- */
  /* internals                                                              */
  /* ---------------------------------------------------------------------- */

  private readPresentColumns(): Map<DailyColumnName, Int32Array | Uint32Array> {
    const present = new Map<DailyColumnName, Int32Array | Uint32Array>();
    for (const column of this.header.columns) {
      present.set(column.name, this.readColumn(column.name));
    }
    return present;
  }

  private makeBar(
    symbolId: number,
    row: number,
    columns: Map<DailyColumnName, Int32Array | Uint32Array>,
  ): DailyBar {
    const symbol = this.symbols[symbolId] as DailySymbol;
    const price = (name: DailyColumnName): number =>
      (columns.get(name) as Int32Array)[row] as number;
    const prevClose = columns.get("prevClose");
    const rawPrevClose = prevClose === undefined ? 0 : (prevClose[row] as number);
    return {
      symbolId,
      symbol: symbol.code,
      id: symbol.id,
      tsDay: this.tsDay,
      date: this.day,
      open: price("open") / DAILY_PRICE_SCALE,
      high: price("high") / DAILY_PRICE_SCALE,
      low: price("low") / DAILY_PRICE_SCALE,
      close: price("close") / DAILY_PRICE_SCALE,
      volume: (columns.get("volume") as Uint32Array)[row] as number,
      prevClose: rawPrevClose === 0 ? null : rawPrevClose / DAILY_PRICE_SCALE,
    };
  }
}

/**
 * Decode a day-major daily pack.
 *
 * Validates the preamble, header CRC, header JSON and column table; column
 * payloads are decompressed on demand. Requires the complete file (truncation
 * and trailing bytes are rejected).
 */
export function decodeDailyPack(input: Buffer | Uint8Array): DailyPack {
  const buffer = toBuffer(input, "decodeDailyPack");
  const parsed = parseDailyPack(buffer);
  if (buffer.length < parsed.totalBytes) {
    fail(
      "ERR_PACK_TRUNCATED",
      `file is ${buffer.length} B but the header describes ${parsed.totalBytes} B of column payloads`,
    );
  }
  if (buffer.length > parsed.totalBytes) {
    fail(
      "ERR_PACK_CORRUPT",
      `${buffer.length - parsed.totalBytes} B of trailing data after the last column`,
    );
  }
  return new EpochDailyPack(parsed, buffer);
}

/** One symbol's bar from a decoded daily pack. See {@link DailyPack.readDailyBar}. */
export function readDailyBar(pack: DailyPack, symbol: string | number): DailyBar | null {
  return pack.readDailyBar(symbol);
}

/** Every bar in pack order. See {@link DailyPack.readAllBars}. */
export function readAllDailyBars(pack: DailyPack): DailyBar[] {
  return pack.readAllBars();
}
