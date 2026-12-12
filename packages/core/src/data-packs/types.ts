/**
 * `.epochpack` v1 — a columnar, symbol-chunked, compressed market-data pack.
 *
 * The pack is the on-the-wire / on-disk unit that lets Epoch ship a small
 * installer and still serve a large history: the engine (schema, calendars,
 * instrument metadata) is installed, while per-market and per-symbol bar packs
 * are downloaded on demand. A pack must therefore satisfy three properties at
 * once:
 *
 * 1. **Small** — columnar storage plus zstd. Prices are stored as int32 cents
 *    and volumes as uint32 lots instead of float64, and every column is
 *    compressed independently so unrelated bytes never dilute a frame.
 * 2. **Partially readable** — bars are chunked by symbol, and every chunk is a
 *    self-contained compressed unit. Reading one symbol's window decompresses
 *    only that symbol's chunk, never the whole file.
 * 3. **Deterministic** — encoding the same rows and symbols twice produces
 *    byte-identical output, so `sha256(pack)` can be used as a content address
 *    for caching and integrity checks.
 *
 * ## File layout (all integers little-endian)
 *
 * ```text
 * ┌────────────────────────────────────────────┐
 * │ preamble (16 B)                            │
 * │   0..6  magic  "EPOCHP" (ASCII)            │
 * │   6     version            u8  (= 1)       │
 * │   7     codec              u8  (0 none / 1 zstd / 2 gzip)
 * │   8..12 headerLength       u32             │
 * │   12..16 headerCrc32       u32 (zlib crc32)│
 * ├────────────────────────────────────────────┤
 * │ header JSON, UTF-8, headerLength bytes     │
 * │   magic/version/codec/rowCount/columns/    │
 * │   symbols table/chunk table/asOf           │
 * ├────────────────────────────────────────────┤
 * │ chunk 0 │ chunk 1 │ … (one per symbol)     │
 * └────────────────────────────────────────────┘
 * ```
 *
 * A chunk is:
 *
 * ```text
 * ┌────────────────────────────────────────────┐
 * │ prefix (16 B)                              │
 * │   0     chunkVersion       u8  (= 1)       │
 * │   1     columnCount        u8  (= 6)       │
 * │   2..4  reserved           u16             │
 * │   4..8  rowCount           u32             │
 * │   8..12 firstRow           u32 (pack-wide) │
 * │   12..16 symbolId          u32             │
 * ├────────────────────────────────────────────┤
 * │ column table, 12 B per column              │
 * │   0     columnId           u8              │
 * │   1     codec              u8              │
 * │   2..4  reserved           u16             │
 * │   4..8  rawLength          u32             │
 * │   8..12 storedLength       u32             │
 * ├────────────────────────────────────────────┤
 * │ payloads, one per column, table order      │
 * └────────────────────────────────────────────┘
 * ```
 *
 * Chunks are laid out sequentially after the header, so a chunk's absolute
 * offset is the preamble + header length plus the byte lengths of all previous
 * chunks. That keeps offsets out of the header (no circular size dependency)
 * and makes the header ~60 B per symbol.
 *
 * ## Column encoding
 *
 * | column  | storage | scale | unit  | notes                            |
 * | ------- | ------- | ----- | ----- | -------------------------------- |
 * | `ts`    | int32   | 1     | day   | days since 1970-01-01 UTC        |
 * | `open`  | int32   | 100   | CNY   | fixed-point, 1 unit = 1 cent     |
 * | `high`  | int32   | 100   | CNY   | fixed-point, 1 unit = 1 cent     |
 * | `low`   | int32   | 100   | CNY   | fixed-point, 1 unit = 1 cent     |
 * | `close` | int32   | 100   | CNY   | fixed-point, 1 unit = 1 cent     |
 * | `volume`| uint32  | 1     | lot   | shares traded in lots (手)       |
 *
 * 24 B per bar raw instead of ~120 B for a JSON object. The symbol id is not
 * stored per row: it is implied by the chunk. Intraday packs are out of scope
 * for v1 (a day-resolution `ts` is 4 B instead of 8 B and the calendar makes
 * gaps cheap to compress); a future v2 can add a `tsMs` column and a different
 * chunk key without changing the container framing.
 *
 * ## Not a database
 *
 * A pack is immutable and read-only. Filtering, joining, aggregation and
 * point-in-time bookkeeping stay in the query engine or the SQLite cache; the
 * pack only guarantees "give me these columns of this symbol's day range, fast
 * and without decoding anything else".
 */

/** Preamble magic, ASCII, 6 bytes. */
export const PACK_MAGIC = "EPOCHP";

/** Header JSON magic, used to reject a header that does not belong to us. */
export const PACK_HEADER_MAGIC = "EPOCHPACK";

/** Bumped when the binary layout changes incompatibly. */
export const PACK_FORMAT_VERSION = 1;

/** Fixed preamble size in bytes. */
export const PACK_PREAMBLE_BYTES = 16;

/** Fixed chunk-prefix size in bytes (before the column table). */
export const PACK_CHUNK_PREFIX_BYTES = 16;

/** Size of one column-table entry in a chunk. */
export const PACK_COLUMN_ENTRY_BYTES = 12;

/** Chunk prefix version, independent of the container version. */
export const PACK_CHUNK_VERSION = 1;

/**
 * Price scales (fixed-point divisors) v1 understands.
 *
 * 100 = 分 (A-share stocks), 1000 = 3 decimals (ETFs/funds), 10000 = 4 decimals
 * (some low-priced instruments). The scale is recorded in the header and used
 * by every reader; it does not change the byte width (always int32), only the
 * precision and the maximum representable price (int32 max / scale, i.e.
 * 21,474,836.47 at 100 and 214,748.36 at 10000).
 */
export const PACK_SUPPORTED_PRICE_SCALES = [100, 1_000, 10_000] as const;

export type PackPriceScale = (typeof PACK_SUPPORTED_PRICE_SCALES)[number];

/** Fixed-point scale for OHLC prices: stored value / scale = quote currency. */
export const PACK_PRICE_SCALE: PackPriceScale = 100;

/** Time resolution of the `ts` column for v1. */
export const PACK_TIME_UNIT = "day" as const;

/** Compression used when the caller does not choose one. */
export const PACK_DEFAULT_CODEC = "zstd" as const;

/** `producer` string written into new headers; helps postmortems. */
export const PACK_PRODUCER = "epoch-core/data-packs";

/** Canonical column order; the chunk table must follow it exactly. */
export const PACK_COLUMNS = ["ts", "open", "high", "low", "close", "volume"] as const;

export type PackColumnName = (typeof PACK_COLUMNS)[number];

export type PackColumnKind = "int32" | "uint32";

/** Compression codecs supported by the container. */
export type PackCodec = "none" | "zstd" | "gzip";

/** Column semantics recorded in the header so readers need not guess. */
export interface PackColumnSpec {
  name: PackColumnName;
  kind: PackColumnKind;
  role: "time" | "price" | "volume";
  /** business value = stored value / scale */
  scale: number;
  unit: string;
}

/** Canonical column specs, in `PACK_COLUMNS` order. */
export const PACK_COLUMN_SPECS: readonly PackColumnSpec[] = [
  { name: "ts", kind: "int32", role: "time", scale: 1, unit: "day" },
  { name: "open", kind: "int32", role: "price", scale: PACK_PRICE_SCALE, unit: "CNY" },
  { name: "high", kind: "int32", role: "price", scale: PACK_PRICE_SCALE, unit: "CNY" },
  { name: "low", kind: "int32", role: "price", scale: PACK_PRICE_SCALE, unit: "CNY" },
  { name: "close", kind: "int32", role: "price", scale: PACK_PRICE_SCALE, unit: "CNY" },
  { name: "volume", kind: "uint32", role: "volume", scale: 1, unit: "lot" },
];

/** One bar handed to {@link encodePack}. Prices are quote currency, volume lots. */
export interface PackBarInput {
  /** Index into the pack's symbol table (`EncodePackOptions.symbols`). */
  symbolId: number;
  /** Trading day as days since 1970-01-01 UTC (int32). */
  tsDay: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Traded volume in lots (手). Non-negative integer. */
  volume: number;
}

/** A decoded bar. */
export interface PackBar {
  symbolId: number;
  symbol: string;
  tsDay: number;
  /** UTC calendar date, `YYYY-MM-DD`. */
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** One entry of the header's chunk table. */
export interface PackChunkInfo {
  symbolId: number;
  /** Pack-wide index of the chunk's first row. */
  firstRow: number;
  rowCount: number;
  /** Bytes occupied by the chunk (prefix + table + payloads). */
  byteLength: number;
}

/** Chunk info with its resolved absolute offset, as exposed by `decodePack`. */
export interface PackChunk extends PackChunkInfo {
  /** Absolute byte offset of the chunk prefix inside the pack buffer. */
  offset: number;
}

/** The parsed, uncompressed header of a pack. */
export interface PackHeader {
  magic: typeof PACK_HEADER_MAGIC;
  version: number;
  codec: PackCodec;
  rowCount: number;
  timeUnit: typeof PACK_TIME_UNIT;
  priceScale: number;
  columns: PackColumnSpec[];
  symbols: string[];
  chunks: PackChunkInfo[];
  /** Point-in-time marker the pack was cut at, ISO-8601, nullable. */
  asOf: string | null;
  /** Build timestamp, ISO-8601, nullable so builds stay deterministic. */
  createdAt: string | null;
  producer: string;
}

/** Options for {@link encodePack}. */
export interface EncodePackOptions {
  /** Symbol table; `PackBarInput.symbolId` indexes it. Must be unique. */
  symbols: readonly string[];
  codec?: PackCodec;
  /** zstd level 1..22 (default 3) or gzip level 0..9 (default 6). */
  level?: number;
  /** Price fixed-point scale: 100 (default), 1000 or 10000. */
  priceScale?: number;
  /** Point-in-time marker recorded in the header. */
  asOf?: string | Date | null;
  /** Build timestamp recorded in the header; null keeps builds reproducible. */
  createdAt?: string | Date | null;
  producer?: string;
}

/**
 * Half-open row range over the pack's row order (chunk order, then time).
 * Clamped to `[0, rowCount]`.
 */
export interface RowRange {
  from?: number;
  to?: number;
}

/** Inclusive day range used when reading a single symbol. */
export interface SymbolBarRange {
  fromDay?: number;
  toDay?: number;
}

export type PackErrorCode =
  /** Input rows/options were invalid; nothing was written. */
  | "ERR_PACK_INPUT"
  /** Not a pack (bad magic, too short). */
  | "ERR_PACK_BAD_MAGIC"
  /** Recognised pack, unsupported version. */
  | "ERR_PACK_UNSUPPORTED_VERSION"
  /** File ends before a declared structure does. */
  | "ERR_PACK_TRUNCATED"
  /** Header JSON is unparseable or inconsistent with the preamble. */
  | "ERR_PACK_HEADER"
  /** Header CRC mismatch. */
  | "ERR_PACK_CHECKSUM"
  /** Structurally valid but internally inconsistent (bad offsets/lengths). */
  | "ERR_PACK_CORRUPT"
  /** A compressed column could not be decompressed. */
  | "ERR_PACK_DECOMPRESS";

/**
 * Every failure raised by this module. `code` is stable and machine-readable so
 * a downloader can distinguish "retry the transfer" (truncation) from "the pack
 * is wrong" (bad magic/checksum) without matching on messages.
 */
export class PackFormatError extends Error {
  readonly code: PackErrorCode;

  constructor(code: PackErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PackFormatError";
    this.code = code;
  }
}

/** Days between the Unix epoch and 1970-01-01, i.e. the day-number origin. */
const MS_PER_DAY = 86_400_000;

/** Convert an epoch-day number to a UTC `YYYY-MM-DD` calendar date. */
export function dayToIsoDate(day: number): string {
  return new Date(day * MS_PER_DAY).toISOString().slice(0, 10);
}

/** Parse a `YYYY-MM-DD` UTC calendar date into an epoch-day number. */
export function isoDateToDay(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new PackFormatError("ERR_PACK_INPUT", `invalid date "${date}": expected YYYY-MM-DD`);
  }
  const ms = Date.parse(`${date}T00:00:00.000Z`);
  if (Number.isNaN(ms)) {
    throw new PackFormatError("ERR_PACK_INPUT", `invalid date "${date}"`);
  }
  return Math.floor(ms / MS_PER_DAY);
}

/** Human-readable byte size, e.g. `4.2 MB`; used by benchmarks and docs. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "n/a";
  if (bytes < 1_024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1_024;
  let unitIndex = 0;
  while (value >= 1_024 && unitIndex < units.length - 1) {
    value /= 1_024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unitIndex]}`;
}
