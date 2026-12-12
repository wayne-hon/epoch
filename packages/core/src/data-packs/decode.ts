/**
 * `.epochpack` decoder and random access.
 *
 * `decodePack` validates the container and reads *only* the header — it
 * decompresses nothing. Columns are decoded on demand, per chunk, which is the
 * whole point of the format: reading one symbol's window touches one chunk
 * (~2.5k bars) instead of the file's full ~20 MB, regardless of how many
 * symbols the pack holds.
 *
 * All accessors throw {@link PackFormatError} with a stable `code` on corrupt
 * input and never return partially decoded data.
 */

import { Buffer } from "node:buffer";
import { crc32 } from "node:zlib";

import { decompressColumn, idToCodec } from "./codec";
import {
  dayToIsoDate,
  PACK_CHUNK_PREFIX_BYTES,
  PACK_CHUNK_VERSION,
  PACK_COLUMN_ENTRY_BYTES,
  PACK_COLUMN_SPECS,
  PACK_COLUMNS,
  PACK_FORMAT_VERSION,
  PACK_HEADER_MAGIC,
  PACK_MAGIC,
  PACK_PREAMBLE_BYTES,
  PACK_SUPPORTED_PRICE_SCALES,
  PACK_TIME_UNIT,
  type PackBar,
  type PackChunk,
  type PackChunkInfo,
  type PackCodec,
  type PackColumnName,
  type PackColumnSpec,
  type PackErrorCode,
  PackFormatError,
  type PackHeader,
  type RowRange,
  type SymbolBarRange,
} from "./types";

const CHUNK_HEADER_BYTES = PACK_CHUNK_PREFIX_BYTES + PACK_COLUMN_ENTRY_BYTES * PACK_COLUMNS.length;

function fail(code: PackErrorCode, message: string, options?: ErrorOptions): never {
  throw new PackFormatError(code, `epochpack: ${message}`, options);
}

/** The validated header and chunk table of a pack, without decoding any rows. */
export interface PackIndex {
  header: PackHeader;
  chunks: PackChunk[];
  /** Total file size the header describes: preamble + header + all chunks. */
  totalBytes: number;
}

/** A decoded, random-access pack. Immutable; safe to share between readers. */
export interface Pack {
  readonly header: PackHeader;
  readonly buffer: Buffer;
  readonly codec: PackCodec;
  readonly rowCount: number;
  readonly symbols: readonly string[];
  readonly columns: readonly PackColumnSpec[];
  readonly chunks: readonly PackChunk[];
  /** Symbol-table index, or `-1` when the pack does not carry that symbol. */
  symbolIdOf(symbol: string): number;
  /** One column over an absolute row range; unknown columns throw. */
  readColumn(column: PackColumnName, range?: RowRange): Int32Array | Uint32Array;
  /** One symbol's bars, optionally restricted to an inclusive day range. */
  readSymbolBars(symbol: string | number, range?: SymbolBarRange): PackBar[];
  /** Every bar in pack order (chunk order, then day ascending). */
  readAllBars(): PackBar[];
}

interface ColumnEntry {
  codec: PackCodec;
  rawLength: number;
  stored: Buffer;
}

interface ValidatedHeader {
  header: PackHeader;
  chunks: PackChunk[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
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

function readColumns(parsed: Record<string, unknown>, priceScale: number): PackColumnSpec[] {
  const columns = parsed.columns;
  if (!Array.isArray(columns) || columns.length !== PACK_COLUMNS.length) {
    fail(
      "ERR_PACK_HEADER",
      `header.columns must be an array of ${PACK_COLUMNS.length} column specs`,
    );
  }
  const specs: PackColumnSpec[] = [];
  for (let index = 0; index < PACK_COLUMNS.length; index += 1) {
    const column = columns[index];
    const expected = PACK_COLUMN_SPECS[index] as PackColumnSpec;
    const expectedScale = expected.role === "price" ? priceScale : expected.scale;
    if (
      !isRecord(column) ||
      column.name !== expected.name ||
      column.kind !== expected.kind ||
      column.scale !== expectedScale
    ) {
      fail(
        "ERR_PACK_HEADER",
        `header.columns[${index}] does not match the v1 column layout (expected ${expected.name})`,
      );
    }
    specs.push({ ...expected, scale: expectedScale });
  }
  return specs;
}

function readSymbols(parsed: Record<string, unknown>): string[] {
  const symbols = parsed.symbols;
  if (!Array.isArray(symbols) || symbols.length === 0) {
    fail("ERR_PACK_HEADER", "header.symbols must be a non-empty array");
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let index = 0; index < symbols.length; index += 1) {
    const symbol = symbols[index];
    if (typeof symbol !== "string" || symbol.length === 0) {
      fail("ERR_PACK_HEADER", `header.symbols[${index}] must be a non-empty string`);
    }
    if (seen.has(symbol)) {
      fail("ERR_PACK_HEADER", `header.symbols contains "${symbol}" more than once`);
    }
    seen.add(symbol);
    result.push(symbol);
  }
  return result;
}

function readChunkTable(
  parsed: Record<string, unknown>,
  symbols: readonly string[],
  rowCount: number,
  bodyStart: number,
): PackChunk[] {
  const rawChunks = parsed.chunks;
  if (!Array.isArray(rawChunks)) fail("ERR_PACK_HEADER", "header.chunks must be an array");

  const chunks: PackChunk[] = [];
  let offset = bodyStart;
  let firstRow = 0;
  let previousSymbolId = -1;

  for (let index = 0; index < rawChunks.length; index += 1) {
    const raw = rawChunks[index];
    if (!isRecord(raw)) fail("ERR_PACK_HEADER", `header.chunks[${index}] must be an object`);

    const { symbolId, firstRow: chunkFirstRow, rowCount: chunkRowCount, byteLength } = raw;
    if (!isNonNegativeInteger(symbolId) || symbolId >= symbols.length) {
      fail("ERR_PACK_HEADER", `header.chunks[${index}].symbolId is out of range`);
    }
    if (symbolId <= previousSymbolId) {
      fail("ERR_PACK_HEADER", "header.chunks must be ordered by increasing symbolId");
    }
    if (!isNonNegativeInteger(byteLength) || byteLength < CHUNK_HEADER_BYTES) {
      fail(
        "ERR_PACK_HEADER",
        `header.chunks[${index}].byteLength is smaller than a chunk header (${CHUNK_HEADER_BYTES} B)`,
      );
    }
    if (!isNonNegativeInteger(chunkRowCount) || chunkRowCount === 0) {
      fail("ERR_PACK_HEADER", `header.chunks[${index}].rowCount must be a positive integer`);
    }
    if (chunkFirstRow !== firstRow) {
      fail(
        "ERR_PACK_HEADER",
        `header.chunks[${index}].firstRow is ${String(chunkFirstRow)}, expected ${firstRow}`,
      );
    }

    chunks.push({
      symbolId,
      firstRow,
      rowCount: chunkRowCount,
      byteLength,
      offset,
    });
    previousSymbolId = symbolId;
    firstRow += chunkRowCount;
    offset += byteLength;
  }

  if (firstRow !== rowCount) {
    fail("ERR_PACK_HEADER", `chunk row counts sum to ${firstRow}, header.rowCount is ${rowCount}`);
  }
  return chunks;
}

interface ParsedPack extends ValidatedHeader {
  totalBytes: number;
  headerLength: number;
}

function validateHeader(
  parsed: Record<string, unknown>,
  preambleCodec: PackCodec,
  headerLength: number,
): ParsedPack {
  if (parsed.magic !== PACK_HEADER_MAGIC) {
    fail("ERR_PACK_HEADER", `header.magic must be "${PACK_HEADER_MAGIC}"`);
  }
  if (parsed.version !== PACK_FORMAT_VERSION) {
    fail(
      "ERR_PACK_UNSUPPORTED_VERSION",
      `header.version ${String(parsed.version)} is not supported (this reader speaks v${PACK_FORMAT_VERSION})`,
    );
  }
  if (parsed.codec !== preambleCodec) {
    fail(
      "ERR_PACK_HEADER",
      `header.codec "${String(parsed.codec)}" disagrees with the preamble codec "${preambleCodec}"`,
    );
  }
  if (parsed.timeUnit !== PACK_TIME_UNIT) {
    fail("ERR_PACK_HEADER", `header.timeUnit must be "${PACK_TIME_UNIT}"`);
  }
  const rawPriceScale = parsed.priceScale;
  if (
    typeof rawPriceScale !== "number" ||
    !PACK_SUPPORTED_PRICE_SCALES.includes(rawPriceScale as never)
  ) {
    fail(
      "ERR_PACK_HEADER",
      `header.priceScale ${String(parsed.priceScale)} is not supported (expected one of ${PACK_SUPPORTED_PRICE_SCALES.join(", ")})`,
    );
  }
  const priceScale = rawPriceScale;
  if (!isNonNegativeInteger(parsed.rowCount)) {
    fail("ERR_PACK_HEADER", "header.rowCount must be a non-negative integer");
  }
  if (parsed.asOf !== null && typeof parsed.asOf !== "string") {
    fail("ERR_PACK_HEADER", "header.asOf must be an ISO-8601 string or null");
  }
  if (parsed.createdAt !== null && typeof parsed.createdAt !== "string") {
    fail("ERR_PACK_HEADER", "header.createdAt must be an ISO-8601 string or null");
  }
  if (typeof parsed.producer !== "string") {
    fail("ERR_PACK_HEADER", "header.producer must be a string");
  }

  const columns = readColumns(parsed, priceScale);
  const symbols = readSymbols(parsed);
  const bodyStart = PACK_PREAMBLE_BYTES + headerLength;
  const chunks = readChunkTable(parsed, symbols, parsed.rowCount, bodyStart);
  const totalBytes = bodyStart + chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);

  return {
    header: {
      magic: PACK_HEADER_MAGIC,
      version: PACK_FORMAT_VERSION,
      codec: preambleCodec,
      rowCount: parsed.rowCount,
      timeUnit: PACK_TIME_UNIT,
      priceScale,
      columns,
      symbols,
      chunks: chunks.map(
        (chunk): PackChunkInfo => ({
          symbolId: chunk.symbolId,
          firstRow: chunk.firstRow,
          rowCount: chunk.rowCount,
          byteLength: chunk.byteLength,
        }),
      ),
      asOf: parsed.asOf,
      createdAt: parsed.createdAt,
      producer: parsed.producer,
    },
    chunks,
    totalBytes,
    headerLength,
  };
}

class EpochPack implements Pack {
  readonly header: PackHeader;
  readonly buffer: Buffer;
  readonly codec: PackCodec;
  readonly rowCount: number;
  readonly symbols: readonly string[];
  readonly columns: readonly PackColumnSpec[];
  readonly chunks: readonly PackChunk[];

  private readonly symbolIndex: Map<string, number>;
  private readonly priceScale: number;

  constructor(header: PackHeader, buffer: Buffer, chunks: readonly PackChunk[]) {
    this.header = header;
    this.buffer = buffer;
    this.codec = header.codec;
    this.rowCount = header.rowCount;
    this.priceScale = header.priceScale;
    this.symbols = header.symbols;
    this.columns = header.columns;
    this.chunks = chunks;
    this.symbolIndex = new Map(header.symbols.map((symbol, index) => [symbol, index]));
  }

  symbolIdOf(symbol: string): number {
    return this.symbolIndex.get(symbol) ?? -1;
  }

  readColumn(column: PackColumnName, range: RowRange = {}): Int32Array | Uint32Array {
    const columnIndex = PACK_COLUMNS.indexOf(column);
    if (columnIndex < 0) {
      fail(
        "ERR_PACK_INPUT",
        `unknown column "${String(column)}": known columns are ${PACK_COLUMNS.join(", ")}`,
      );
    }
    const { from, to } = this.clampRange(range);
    const width = to - from;
    const output = column === "volume" ? new Uint32Array(width) : new Int32Array(width);
    if (width === 0) return output;

    for (const chunk of this.chunks) {
      const chunkEnd = chunk.firstRow + chunk.rowCount;
      if (chunkEnd <= from) continue;
      if (chunk.firstRow >= to) break;

      const localFrom = Math.max(from, chunk.firstRow) - chunk.firstRow;
      const localTo = Math.min(to, chunkEnd) - chunk.firstRow;
      const values = this.readChunkColumn(chunk, columnIndex);
      output.set(values.subarray(localFrom, localTo), Math.max(from, chunk.firstRow) - from);
    }
    return output;
  }

  readSymbolBars(symbol: string | number, range: SymbolBarRange = {}): PackBar[] {
    const symbolId =
      typeof symbol === "number" ? this.requireSymbolId(symbol) : this.symbolIdOf(symbol);
    // Query semantics: a symbol the pack does not carry is an empty result, not
    // an error — a universe pack legitimately does not contain every ticker.
    if (symbolId < 0) return [];

    const chunk = this.chunkForSymbol(symbolId);
    if (!chunk) return [];

    const fromDay = this.requireOptionalDay(range.fromDay, "fromDay");
    const toDay = this.requireOptionalDay(range.toDay, "toDay");

    const columns = this.readChunkColumns(chunk);
    const ts = columns[0] as Int32Array;
    const start = fromDay == null ? 0 : lowerBound(ts, fromDay);
    const end = toDay == null ? ts.length : upperBound(ts, toDay);
    if (end <= start) return [];

    const symbolName = this.symbols[symbolId] as string;
    const bars: PackBar[] = [];
    for (let index = start; index < end; index += 1) {
      bars.push(this.makeBar(symbolId, symbolName, index, columns, ts[index] as number));
    }
    return bars;
  }

  readAllBars(): PackBar[] {
    const bars: PackBar[] = [];
    for (const chunk of this.chunks) {
      const columns = this.readChunkColumns(chunk);
      const ts = columns[0] as Int32Array;
      const symbolName = this.symbols[chunk.symbolId] as string;
      for (let index = 0; index < chunk.rowCount; index += 1) {
        bars.push(this.makeBar(chunk.symbolId, symbolName, index, columns, ts[index] as number));
      }
    }
    return bars;
  }

  /* ---------------------------------------------------------------------- */
  /* internals                                                              */
  /* ---------------------------------------------------------------------- */

  private makeBar(
    symbolId: number,
    symbol: string,
    index: number,
    columns: readonly (Int32Array | Uint32Array)[],
    tsDay: number,
  ): PackBar {
    return {
      symbolId,
      symbol,
      tsDay,
      date: dayToIsoDate(tsDay),
      open: ((columns[1] as Int32Array)[index] as number) / this.priceScale,
      high: ((columns[2] as Int32Array)[index] as number) / this.priceScale,
      low: ((columns[3] as Int32Array)[index] as number) / this.priceScale,
      close: ((columns[4] as Int32Array)[index] as number) / this.priceScale,
      volume: (columns[5] as Uint32Array)[index] as number,
    };
  }

  private clampRange(range: RowRange): { from: number; to: number } {
    const rawFrom = range.from ?? 0;
    const rawTo = range.to ?? this.rowCount;
    if (typeof rawFrom !== "number" || !Number.isFinite(rawFrom)) {
      fail("ERR_PACK_INPUT", `range.from must be a finite number, got ${String(range.from)}`);
    }
    if (typeof rawTo !== "number" || !Number.isFinite(rawTo)) {
      fail("ERR_PACK_INPUT", `range.to must be a finite number, got ${String(range.to)}`);
    }
    const from = Math.min(Math.max(Math.trunc(rawFrom), 0), this.rowCount);
    const to = Math.min(Math.max(Math.trunc(rawTo), from), this.rowCount);
    return { from, to };
  }

  private requireSymbolId(symbolId: number): number {
    if (!Number.isInteger(symbolId) || symbolId < 0 || symbolId >= this.symbols.length) {
      fail(
        "ERR_PACK_INPUT",
        `symbolId must be an integer in 0..${this.symbols.length - 1}, got ${String(symbolId)}`,
      );
    }
    return symbolId;
  }

  private requireOptionalDay(day: number | undefined, field: string): number | null {
    if (day == null) return null;
    if (!Number.isInteger(day)) {
      fail("ERR_PACK_INPUT", `range.${field} must be an integer epoch day, got ${String(day)}`);
    }
    return day;
  }

  private chunkForSymbol(symbolId: number): PackChunk | undefined {
    let low = 0;
    let high = this.chunks.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const chunk = this.chunks[middle] as PackChunk;
      if (chunk.symbolId === symbolId) return chunk;
      if (chunk.symbolId < symbolId) low = middle + 1;
      else high = middle - 1;
    }
    return undefined;
  }

  private assertChunkPrefix(chunk: PackChunk): void {
    const offset = chunk.offset;
    const buffer = this.buffer;
    const context = `chunk symbol=${this.symbols[chunk.symbolId] ?? chunk.symbolId}`;
    if (buffer[offset] !== PACK_CHUNK_VERSION) {
      fail("ERR_PACK_CORRUPT", `${context}: unsupported chunk version ${String(buffer[offset])}`);
    }
    if (buffer[offset + 1] !== PACK_COLUMNS.length) {
      fail(
        "ERR_PACK_CORRUPT",
        `${context}: chunk declares ${String(buffer[offset + 1])} columns, expected ${PACK_COLUMNS.length}`,
      );
    }
    if (buffer.readUInt32LE(offset + 4) !== chunk.rowCount) {
      fail("ERR_PACK_CORRUPT", `${context}: chunk rowCount disagrees with the header`);
    }
    if (buffer.readUInt32LE(offset + 8) !== chunk.firstRow) {
      fail("ERR_PACK_CORRUPT", `${context}: chunk firstRow disagrees with the header`);
    }
    if (buffer.readUInt32LE(offset + 12) !== chunk.symbolId) {
      fail("ERR_PACK_CORRUPT", `${context}: chunk symbolId disagrees with the header`);
    }
  }

  /** Walk a chunk's column table, validating sizes and returning payload slices. */
  private chunkColumnEntries(chunk: PackChunk): ColumnEntry[] {
    this.assertChunkPrefix(chunk);
    const tableStart = chunk.offset + PACK_CHUNK_PREFIX_BYTES;
    const chunkEnd = chunk.offset + chunk.byteLength;
    const expectedRawLength = chunk.rowCount * 4;
    const entries: ColumnEntry[] = [];
    let cursor = tableStart + PACK_COLUMN_ENTRY_BYTES * PACK_COLUMNS.length;

    for (let index = 0; index < PACK_COLUMNS.length; index += 1) {
      const entry = tableStart + index * PACK_COLUMN_ENTRY_BYTES;
      const columnName = PACK_COLUMNS[index] as PackColumnName;
      const context = `chunk symbol=${this.symbols[chunk.symbolId] ?? chunk.symbolId} column=${columnName}`;

      const columnId = this.buffer[entry];
      if (columnId !== index) {
        fail(
          "ERR_PACK_CORRUPT",
          `${context}: column table entry ${index} points at column ${String(columnId)}`,
        );
      }
      const codec = idToCodec(this.buffer[entry + 1] ?? -1);
      if (!codec) {
        fail(
          "ERR_PACK_CORRUPT",
          `${context}: unknown column codec id ${String(this.buffer[entry + 1])}`,
        );
      }
      const rawLength = this.buffer.readUInt32LE(entry + 4);
      const storedLength = this.buffer.readUInt32LE(entry + 8);
      if (rawLength !== expectedRawLength) {
        fail(
          "ERR_PACK_CORRUPT",
          `${context}: raw length ${rawLength} B does not match ${chunk.rowCount} rows × 4 B`,
        );
      }
      if (cursor + storedLength > chunkEnd) {
        fail(
          "ERR_PACK_CORRUPT",
          `${context}: payload of ${storedLength} B runs past the end of its chunk`,
        );
      }
      entries.push({
        codec,
        rawLength,
        stored: this.buffer.subarray(cursor, cursor + storedLength),
      });
      cursor += storedLength;
    }

    if (cursor !== chunkEnd) {
      fail(
        "ERR_PACK_CORRUPT",
        `chunk symbol=${this.symbols[chunk.symbolId] ?? chunk.symbolId}: ${chunkEnd - cursor} B of unused chunk payload`,
      );
    }
    return entries;
  }

  private toValues(raw: Buffer, wide: boolean): Int32Array | Uint32Array {
    // Copy into a fresh ArrayBuffer: Buffer views can start at an unaligned
    // byteOffset, and an Int32Array view requires 4-byte alignment.
    const arrayBuffer = new ArrayBuffer(raw.length);
    new Uint8Array(arrayBuffer).set(raw);
    return wide ? new Uint32Array(arrayBuffer) : new Int32Array(arrayBuffer);
  }

  private readChunkColumn(chunk: PackChunk, columnIndex: number): Int32Array | Uint32Array {
    const entries = this.chunkColumnEntries(chunk);
    const entry = entries[columnIndex] as ColumnEntry;
    const columnName = PACK_COLUMNS[columnIndex] as PackColumnName;
    const context = `chunk symbol=${this.symbols[chunk.symbolId] ?? chunk.symbolId} column=${columnName}`;
    const raw = decompressColumn(entry.codec, entry.stored, entry.rawLength, context);
    return this.toValues(raw, columnName === "volume");
  }

  private readChunkColumns(chunk: PackChunk): (Int32Array | Uint32Array)[] {
    const entries = this.chunkColumnEntries(chunk);
    return entries.map((entry, index) => {
      const columnName = PACK_COLUMNS[index] as PackColumnName;
      const context = `chunk symbol=${this.symbols[chunk.symbolId] ?? chunk.symbolId} column=${columnName}`;
      const raw = decompressColumn(entry.codec, entry.stored, entry.rawLength, context);
      return this.toValues(raw, columnName === "volume");
    });
  }
}

/** First index whose value is >= `target` (values are sorted ascending). */
function lowerBound(values: Int32Array, target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((values[middle] as number) < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** First index whose value is > `target` (values are sorted ascending). */
function upperBound(values: Int32Array, target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((values[middle] as number) <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Read and validate the preamble + header, ignoring the chunk body. */
function parsePackIndex(buffer: Buffer): ParsedPack {
  if (buffer.length < PACK_PREAMBLE_BYTES) {
    fail(
      "ERR_PACK_TRUNCATED",
      `file is ${buffer.length} B, shorter than the ${PACK_PREAMBLE_BYTES} B preamble`,
    );
  }
  if (buffer.toString("latin1", 0, PACK_MAGIC.length) !== PACK_MAGIC) {
    fail(
      "ERR_PACK_BAD_MAGIC",
      `not an .epochpack file (magic "${buffer.toString("latin1", 0, PACK_MAGIC.length)}", expected "${PACK_MAGIC}")`,
    );
  }

  const version = buffer[6];
  if (version !== PACK_FORMAT_VERSION) {
    fail(
      "ERR_PACK_UNSUPPORTED_VERSION",
      `format version ${String(version)} is not supported (this reader speaks v${PACK_FORMAT_VERSION})`,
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

  const headerBytes = buffer.subarray(PACK_PREAMBLE_BYTES, headerEnd);
  if (crc32(headerBytes) >>> 0 !== expectedCrc) {
    fail("ERR_PACK_CHECKSUM", "header CRC32 mismatch (file corrupted in transit?)");
  }

  const parsed = parseHeaderJson(headerBytes);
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
 * Parse and validate a pack without decompressing any column.
 *
 * This is the cheap step: header JSON + CRC plus a consistency pass over the
 * chunk table. It still requires the complete file (truncation and trailing
 * bytes are rejected), so callers can validate a freshly downloaded pack before
 * writing it to the cache.
 */
export function decodePack(input: Buffer | Uint8Array): Pack {
  const buffer = toBuffer(input, "decodePack");
  const parsed = parsePackIndex(buffer);

  if (buffer.length < parsed.totalBytes) {
    fail(
      "ERR_PACK_TRUNCATED",
      `file is ${buffer.length} B but the header describes ${parsed.totalBytes} B of chunks`,
    );
  }
  if (buffer.length > parsed.totalBytes) {
    fail(
      "ERR_PACK_CORRUPT",
      `${buffer.length - parsed.totalBytes} B of trailing data after the last chunk`,
    );
  }
  return new EpochPack(parsed.header, buffer, parsed.chunks);
}

/**
 * Decode only the preamble + header, without the chunk body.
 *
 * This is the enabler for ranged downloads: fetch the first
 * `16 + headerLength` bytes (one HTTP Range request, ~25 KB for a 300-symbol
 * market pack), call this, and you know every chunk's absolute byte offset and
 * length. A client can then fetch one symbol's chunk (~28 KB) instead of the
 * whole 8 MB pack. The returned `totalBytes` is the size the complete file must
 * have; the chunk-level reader that turns a ranged chunk into typed columns is
 * not implemented yet (see the distribution section of
 * `docs/design/embedded-db.md`).
 */
export function decodePackHeader(input: Buffer | Uint8Array): PackIndex {
  const buffer = toBuffer(input, "decodePackHeader");
  const parsed = parsePackIndex(buffer);
  return { header: parsed.header, chunks: parsed.chunks, totalBytes: parsed.totalBytes };
}

/** Read one column over an absolute row range. See {@link Pack.readColumn}. */
export function readColumn(
  pack: Pack,
  column: PackColumnName,
  range?: RowRange,
): Int32Array | Uint32Array {
  return pack.readColumn(column, range);
}

/** Read one symbol's bars. See {@link Pack.readSymbolBars}. */
export function readSymbolBars(
  pack: Pack,
  symbol: string | number,
  range?: SymbolBarRange,
): PackBar[] {
  return pack.readSymbolBars(symbol, range);
}

/** Read every bar in pack order. See {@link Pack.readAllBars}. */
export function readAllBars(pack: Pack): PackBar[] {
  return pack.readAllBars();
}
