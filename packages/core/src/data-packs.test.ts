import { describe, expect, it } from "vitest";

import {
  DAILY_HEADER_FORMAT,
  DAILY_MAGIC,
  type DailyBar,
  type DailyBarInput,
  type DailyPack,
  type DailySymbolInput,
  dayToIsoDate,
  decodeDailyPack,
  decodeDailyPackHeader,
  decodePack,
  decodePackHeader,
  decompressColumn,
  encodeDailyPack,
  encodePack,
  isoDateToDay,
  PACK_CHUNK_PREFIX_BYTES,
  PACK_COLUMN_ENTRY_BYTES,
  PACK_COLUMNS,
  PACK_FORMAT_VERSION,
  PACK_MAGIC,
  PACK_PREAMBLE_BYTES,
  PACK_PRICE_SCALE,
  type PackBar,
  type PackBarInput,
  PackFormatError,
  packMatchesSha256,
  packSha256,
  readAllBars,
  readAllDailyBars,
  readColumn,
  readDailyBar,
  readSymbolBars,
} from "./data-packs";

const SYMBOLS = ["600519.SH", "000001.SZ", "300750.SZ"];
const START_DAY = isoDateToDay("2020-01-02");

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Deterministic synthetic bars: every symbol gets an independent drift so a
 * cross-symbol mix-up in the reader shows up as a value mismatch.
 */
function seededRows(
  symbolCount: number,
  barsPerSymbol: number,
  startDay = START_DAY,
): PackBarInput[] {
  const rows: PackBarInput[] = [];
  for (let symbol = 0; symbol < symbolCount; symbol += 1) {
    let price = 10 + symbol * 3.25;
    for (let bar = 0; bar < barsPerSymbol; bar += 1) {
      const drift = Math.sin((symbol + 1) * (bar + 1) * 0.37) * 0.4 + ((bar % 7) - 3) * 0.01;
      const open = round2(price);
      const close = round2(Math.max(0.5, open * (1 + drift / 100)));
      rows.push({
        symbolId: symbol,
        tsDay: startDay + bar,
        open,
        high: round2(Math.max(open, close) + 0.05),
        low: round2(Math.min(open, close) - 0.05),
        close,
        volume: 1_000 + (((symbol + 1) * (bar + 1) * 37) % 50_000),
      });
      price = close;
    }
  }
  return rows;
}

function expectedBars(rows: readonly PackBarInput[], symbols: readonly string[]): PackBar[] {
  return [...rows]
    .sort((a, b) => a.symbolId - b.symbolId || a.tsDay - b.tsDay)
    .map((row) => ({
      symbolId: row.symbolId,
      symbol: symbols[row.symbolId] as string,
      tsDay: row.tsDay,
      date: dayToIsoDate(row.tsDay),
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume,
    }));
}

function capturePackError(action: () => unknown): PackFormatError {
  try {
    action();
  } catch (error) {
    if (error instanceof PackFormatError) return error;
    throw error;
  }
  throw new Error("expected a PackFormatError but the call succeeded");
}

/** Absolute start of the first (ts) payload of a chunk. */
function firstPayloadOffset(chunkOffset: number): number {
  return chunkOffset + PACK_CHUNK_PREFIX_BYTES + PACK_COLUMNS.length * PACK_COLUMN_ENTRY_BYTES;
}

describe("epochpack encode/decode round-trip", () => {
  it.each(["none", "zstd", "gzip"] as const)("is lossless with codec %s", (codec) => {
    const rows = seededRows(3, 12);
    const buffer = encodePack(rows, { symbols: SYMBOLS, codec });
    expect(buffer.length).toBeGreaterThan(PACK_PREAMBLE_BYTES);
    expect(buffer.toString("latin1", 0, PACK_MAGIC.length)).toBe(PACK_MAGIC);

    const pack = decodePack(buffer);
    expect(pack.codec).toBe(codec);
    expect(pack.rowCount).toBe(rows.length);
    expect(pack.symbols).toEqual(SYMBOLS);
    expect(readAllBars(pack)).toEqual(expectedBars(rows, SYMBOLS));
  });

  it("writes a self-describing header", () => {
    const buffer = encodePack(seededRows(2, 4), {
      symbols: SYMBOLS.slice(0, 2),
      codec: "zstd",
      asOf: "2025-12-31T00:00:00.000Z",
      createdAt: new Date("2026-01-02T03:04:05.000Z"),
      producer: "test-suite",
    });
    const pack = decodePack(buffer);

    expect(pack.header.magic).toBe("EPOCHPACK");
    expect(pack.header.version).toBe(PACK_FORMAT_VERSION);
    expect(pack.header.timeUnit).toBe("day");
    expect(pack.header.priceScale).toBe(PACK_PRICE_SCALE);
    expect(pack.header.asOf).toBe("2025-12-31T00:00:00.000Z");
    expect(pack.header.createdAt).toBe("2026-01-02T03:04:05.000Z");
    expect(pack.header.producer).toBe("test-suite");
    expect(pack.header.columns.map((column) => column.name)).toEqual([...PACK_COLUMNS]);
  });

  it("chunks the file per symbol with contiguous rows", () => {
    const rows = seededRows(3, 7);
    const pack = decodePack(encodePack(rows, { symbols: SYMBOLS }));

    expect(pack.chunks).toHaveLength(3);
    expect(pack.chunks.map((chunk) => chunk.symbolId)).toEqual([0, 1, 2]);
    expect(pack.chunks.map((chunk) => chunk.rowCount)).toEqual([7, 7, 7]);
    expect(pack.chunks.map((chunk) => chunk.firstRow)).toEqual([0, 7, 14]);
    // Chunks are laid out back to back after the header.
    const firstOffset = PACK_PREAMBLE_BYTES + bufferHeaderLength(pack.buffer);
    expect(pack.chunks[0]?.offset).toBe(firstOffset);
    for (let index = 1; index < pack.chunks.length; index += 1) {
      const previous = pack.chunks[index - 1];
      const current = pack.chunks[index];
      expect(current?.offset).toBe((previous?.offset ?? 0) + (previous?.byteLength ?? 0));
    }
    expect(pack.chunks.at(-1)!.offset + pack.chunks.at(-1)!.byteLength).toBe(pack.buffer.length);
  });

  it("is deterministic, so sha256 can be used as a content address", () => {
    const rows = seededRows(3, 10);
    const options = { symbols: SYMBOLS, codec: "zstd" } as const;
    const first = encodePack(rows, options);
    const second = encodePack(rows, options);
    expect(first.equals(second)).toBe(true);

    // Row order is normalised, so a shuffled input encodes to the same bytes.
    const shuffled = [...rows].reverse();
    expect(encodePack(shuffled, options).equals(first)).toBe(true);

    const digest = packSha256(first);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(packSha256(second)).toBe(digest);
    expect(packMatchesSha256(first, digest.toUpperCase())).toBe(true);
    expect(packMatchesSha256(first, "0".repeat(64))).toBe(false);
  });

  it("accepts a plain Uint8Array as well as a Buffer", () => {
    const buffer = encodePack(seededRows(2, 3), { symbols: SYMBOLS.slice(0, 2) });
    const pack = decodePack(new Uint8Array(buffer));
    expect(pack.rowCount).toBe(6);
    expect(readAllBars(pack)).toHaveLength(6);
  });
});

describe("edge cases", () => {
  it("encodes and reads an empty pack", () => {
    const buffer = encodePack([], { symbols: ["600519.SH"], codec: "zstd" });
    const pack = decodePack(buffer);

    expect(pack.rowCount).toBe(0);
    expect(pack.chunks).toHaveLength(0);
    expect(readAllBars(pack)).toEqual([]);
    expect(readColumn(pack, "close")).toHaveLength(0);
    expect(readSymbolBars(pack, "600519.SH")).toEqual([]);
    expect(readSymbolBars(pack, 0)).toEqual([]);
  });

  it("encodes and reads a single bar", () => {
    const row: PackBarInput = {
      symbolId: 0,
      tsDay: START_DAY,
      open: 100.5,
      high: 101.25,
      low: 99.75,
      close: 100,
      volume: 12_345,
    };
    const pack = decodePack(encodePack([row], { symbols: ["600519.SH"] }));
    expect(readSymbolBars(pack, "600519.SH")).toEqual([
      {
        symbolId: 0,
        symbol: "600519.SH",
        tsDay: START_DAY,
        date: "2020-01-02",
        open: 100.5,
        high: 101.25,
        low: 99.75,
        close: 100,
        volume: 12_345,
      },
    ]);
  });

  it("sorts out-of-order rows by symbol and day", () => {
    const rows = seededRows(2, 5);
    const shuffled = [3, 0, 8, 1, 6, 9, 2, 7, 4, 5].map((index) => rows[index] as PackBarInput);
    const pack = decodePack(encodePack(shuffled, { symbols: SYMBOLS.slice(0, 2) }));

    const bars = readSymbolBars(pack, "000001.SZ");
    expect(bars.map((bar) => bar.tsDay)).toEqual([0, 1, 2, 3, 4].map((i) => START_DAY + i));
  });

  it("collapses duplicate (symbol, day) keys last-wins", () => {
    const rows: PackBarInput[] = [
      { symbolId: 0, tsDay: START_DAY, open: 1, high: 1, low: 1, close: 1, volume: 1 },
      { symbolId: 0, tsDay: START_DAY, open: 2, high: 2, low: 2, close: 2, volume: 2 },
      {
        symbolId: 0,
        tsDay: START_DAY + 1,
        open: 3,
        high: 3,
        low: 3,
        close: 3,
        volume: 3,
      },
    ];
    const pack = decodePack(encodePack(rows, { symbols: ["600519.SH"] }));
    expect(pack.rowCount).toBe(2);
    const bars = readSymbolBars(pack, "600519.SH");
    expect(bars.map((bar) => bar.close)).toEqual([2, 3]);
    expect(bars.map((bar) => bar.volume)).toEqual([2, 3]);
  });

  it("returns an empty result for a symbol the pack does not carry", () => {
    const pack = decodePack(encodePack(seededRows(1, 3), { symbols: SYMBOLS }));
    expect(pack.symbolIdOf("300750.SZ")).toBe(2);
    expect(readSymbolBars(pack, "300750.SZ")).toEqual([]);
    expect(readSymbolBars(pack, "NOT.A.SYMBOL")).toEqual([]);
  });
});

describe("readColumn", () => {
  const rows = seededRows(3, 10);
  const pack = decodePack(encodePack(rows, { symbols: SYMBOLS, codec: "zstd" }));
  const expected = expectedBars(rows, SYMBOLS);

  it("reads a full column in pack order", () => {
    const close = readColumn(pack, "close");
    expect(close).toBeInstanceOf(Int32Array);
    expect(Array.from(close)).toEqual(
      expected.map((bar) => Math.round(bar.close * PACK_PRICE_SCALE)),
    );

    const volume = readColumn(pack, "volume");
    expect(volume).toBeInstanceOf(Uint32Array);
    expect(Array.from(volume)).toEqual(expected.map((bar) => bar.volume));

    const ts = readColumn(pack, "ts");
    expect(Array.from(ts)).toEqual(expected.map((bar) => bar.tsDay));
  });

  it("slices by row range and clamps out-of-range bounds", () => {
    const full = Array.from(readColumn(pack, "open"));
    expect(Array.from(readColumn(pack, "open", { from: 2, to: 5 }))).toEqual(full.slice(2, 5));
    expect(Array.from(readColumn(pack, "open", { from: 28 }))).toEqual(full.slice(28));
    expect(Array.from(readColumn(pack, "open", { from: -10, to: 2 }))).toEqual(full.slice(0, 2));
    expect(readColumn(pack, "open", { from: 5, to: 5 })).toHaveLength(0);
    expect(readColumn(pack, "open", { from: 1_000_000 })).toHaveLength(0);
  });

  it("throws a clear error for an unknown column", () => {
    const error = capturePackError(() => readColumn(pack, "vwap" as never));
    expect(error.code).toBe("ERR_PACK_INPUT");
    expect(error.message).toContain('unknown column "vwap"');
    expect(error.message).toContain("close");
  });
});

describe("readSymbolBars ranges", () => {
  const rows = seededRows(3, 20);
  const pack = decodePack(encodePack(rows, { symbols: SYMBOLS, codec: "zstd" }));

  it("reads one symbol's inclusive day window without touching other symbols", () => {
    const fromDay = START_DAY + 5;
    const toDay = START_DAY + 9;
    const bars = readSymbolBars(pack, "000001.SZ", { fromDay, toDay });

    expect(bars).toHaveLength(5);
    expect(bars.map((bar) => bar.tsDay)).toEqual([
      fromDay,
      fromDay + 1,
      fromDay + 2,
      fromDay + 3,
      fromDay + 4,
    ]);
    expect(new Set(bars.map((bar) => bar.symbolId))).toEqual(new Set([1]));
    expect(bars.map((bar) => bar.date)).toEqual([
      "2020-01-07",
      "2020-01-08",
      "2020-01-09",
      "2020-01-10",
      "2020-01-11",
    ]);

    const expected = expectedBars(rows, SYMBOLS).filter(
      (bar) => bar.symbolId === 1 && bar.tsDay >= fromDay && bar.tsDay <= toDay,
    );
    expect(bars).toEqual(expected);
  });

  it("supports open-ended day ranges and empty windows", () => {
    const all = readSymbolBars(pack, 2);
    expect(all).toHaveLength(20);
    expect(readSymbolBars(pack, 2, { fromDay: START_DAY + 15 })).toEqual(all.slice(-5));
    expect(readSymbolBars(pack, 2, { toDay: START_DAY + 2 })).toEqual(all.slice(0, 3));
    expect(readSymbolBars(pack, 2, { fromDay: START_DAY + 100 })).toEqual([]);
    expect(readSymbolBars(pack, 2, { fromDay: START_DAY + 5, toDay: START_DAY + 4 })).toEqual([]);
  });

  it("rejects an out-of-range numeric symbol id", () => {
    const error = capturePackError(() => readSymbolBars(pack, 99));
    expect(error.code).toBe("ERR_PACK_INPUT");
    expect(error.message).toContain("symbolId");
  });
});

describe("header-only decode (ranged download)", () => {
  const rows = seededRows(3, 5);
  const buffer = encodePack(rows, { symbols: SYMBOLS, codec: "zstd" });
  const headerLength = buffer.readUInt32LE(8);
  const headerOnly = buffer.subarray(0, PACK_PREAMBLE_BYTES + headerLength);

  it("exposes chunk offsets and the described total size", () => {
    const index = decodePackHeader(buffer);
    expect(index.totalBytes).toBe(buffer.length);
    expect(index.chunks).toHaveLength(3);
    expect(index.chunks[0]?.offset).toBe(PACK_PREAMBLE_BYTES + headerLength);
    expect(index.header.rowCount).toBe(rows.length);

    const partial = decodePackHeader(headerOnly);
    expect(partial.header.symbols).toEqual(SYMBOLS);
    expect(partial.chunks).toEqual(index.chunks);
    expect(partial.totalBytes).toBe(buffer.length);
  });

  it("keeps the header CRC check active without the body", () => {
    const tampered = Buffer.from(headerOnly);
    const offset = PACK_PREAMBLE_BYTES + 5;
    tampered[offset] = (tampered[offset] ?? 0) ^ 0xff;
    expect(capturePackError(() => decodePackHeader(tampered)).code).toBe("ERR_PACK_CHECKSUM");
  });

  it("requires the full file for a real decode", () => {
    expect(capturePackError(() => decodePack(headerOnly)).code).toBe("ERR_PACK_TRUNCATED");
    expect(
      capturePackError(() => decodePackHeader(buffer.subarray(0, PACK_PREAMBLE_BYTES + 3))).code,
    ).toBe("ERR_PACK_TRUNCATED");
  });
});

describe("corruption handling", () => {
  const rows = seededRows(2, 6);
  const clean = encodePack(rows, { symbols: SYMBOLS.slice(0, 2), codec: "zstd" });

  it("rejects a non-pack buffer", () => {
    expect(capturePackError(() => decodePack(Buffer.alloc(64))).code).toBe("ERR_PACK_BAD_MAGIC");
    expect(capturePackError(() => decodePack(Buffer.alloc(4))).code).toBe("ERR_PACK_TRUNCATED");
  });

  it("rejects an unsupported format version", () => {
    const tampered = Buffer.from(clean);
    tampered[6] = 9;
    const error = capturePackError(() => decodePack(tampered));
    expect(error.code).toBe("ERR_PACK_UNSUPPORTED_VERSION");
    expect(error.message).toContain("format version 9");
  });

  it("detects a corrupted header through its CRC32", () => {
    const tampered = Buffer.from(clean);
    tampered[PACK_PREAMBLE_BYTES + 10] = 0x00;
    const error = capturePackError(() => decodePack(tampered));
    expect(error.code).toBe("ERR_PACK_CHECKSUM");
    expect(error.message).toContain("CRC32");
  });

  it("reports a truncated file instead of reading garbage", () => {
    const truncated = clean.subarray(0, clean.length - 1);
    const error = capturePackError(() => decodePack(truncated));
    expect(error.code).toBe("ERR_PACK_TRUNCATED");
  });

  it("reports a corrupt chunk prefix", () => {
    const tampered = Buffer.from(clean);
    const pack = decodePack(tampered);
    const chunk = pack.chunks[0]!;
    tampered[chunk.offset + 4] = (tampered[chunk.offset + 4]! + 1) & 0xff;
    const error = capturePackError(() => readSymbolBars(decodePack(tampered), 0));
    expect(error.code).toBe("ERR_PACK_CORRUPT");
    expect(error.message).toContain("rowCount");
  });

  it("fails clearly when a zstd payload is corrupted, and only for that symbol", () => {
    const tampered = Buffer.from(clean);
    const pack = decodePack(tampered);
    // Corner case worth stating: the header is intact, so decodePack succeeds —
    // corruption is only detected when the affected column is actually read.
    const lastChunk = pack.chunks.at(-1)!;
    const payloadStart = firstPayloadOffset(lastChunk.offset);
    tampered.fill(0, payloadStart, payloadStart + 4);

    const lazy = decodePack(tampered);
    expect(readSymbolBars(lazy, 0)).toHaveLength(6);
    expect(readColumn(lazy, "close", { from: 0, to: 6 })).toHaveLength(6);

    const error = capturePackError(() => readSymbolBars(lazy, 1));
    expect(error.code).toBe("ERR_PACK_DECOMPRESS");
    expect(error.message).toContain("zstd decompress failed");
    expect(error.message).toContain("column=ts");
  });

  it("wraps codec decompression failures with context", () => {
    const zstd = capturePackError(() =>
      decompressColumn("zstd", Buffer.from([0, 0, 0, 0]), 16, "chunk symbol=X column=close"),
    );
    expect(zstd.code).toBe("ERR_PACK_DECOMPRESS");
    expect(zstd.message).toContain("chunk symbol=X column=close");

    const gzip = capturePackError(() =>
      decompressColumn("gzip", Buffer.from([1, 2, 3, 4]), 16, "chunk symbol=Y column=open"),
    );
    expect(gzip.code).toBe("ERR_PACK_DECOMPRESS");
    expect(gzip.message).toContain("gzip decompress failed");
  });
});

describe("encodePack input validation", () => {
  const symbols = ["600519.SH"];

  it.each([
    [
      "symbolId out of range",
      { symbolId: 3, tsDay: START_DAY, open: 1, high: 1, low: 1, close: 1, volume: 1 },
      "symbolId",
    ],
    [
      "non-finite price",
      {
        symbolId: 0,
        tsDay: START_DAY,
        open: Number.NaN,
        high: 1,
        low: 1,
        close: 1,
        volume: 1,
      },
      "open",
    ],
    [
      "negative volume",
      { symbolId: 0, tsDay: START_DAY, open: 1, high: 1, low: 1, close: 1, volume: -1 },
      "volume",
    ],
    [
      "fractional day",
      { symbolId: 0, tsDay: 1.5, open: 1, high: 1, low: 1, close: 1, volume: 1 },
      "tsDay",
    ],
  ])("rejects %s", (_label, row, field) => {
    const error = capturePackError(() => encodePack([row as PackBarInput], { symbols }));
    expect(error.code).toBe("ERR_PACK_INPUT");
    expect(error.message).toContain(field);
    expect(error.message).toContain("row 0");
  });

  it("rejects an empty or duplicated symbol table", () => {
    expect(capturePackError(() => encodePack([], { symbols: [] })).code).toBe("ERR_PACK_INPUT");
    expect(capturePackError(() => encodePack([], { symbols: ["A", "A"] })).message).toContain(
      "more than once",
    );
  });

  it("supports 3- and 4-decimal price scales for ETFs and low-priced instruments", () => {
    const row: PackBarInput = {
      symbolId: 0,
      tsDay: START_DAY,
      open: 2.3456,
      high: 2.4567,
      low: 2.2345,
      close: 2.3,
      volume: 1_000,
    };
    const buffer = encodePack([row], { symbols: ["510300.SH"], priceScale: 10_000 });
    const pack = decodePack(buffer);
    expect(pack.header.priceScale).toBe(10_000);
    expect(pack.header.columns.find((column) => column.name === "close")?.scale).toBe(10_000);

    const bar = readSymbolBars(pack, "510300.SH")[0]!;
    expect(bar.open).toBe(2.3456);
    expect(bar.high).toBe(2.4567);
    expect(bar.low).toBe(2.2345);
    expect(bar.close).toBe(2.3);

    // Scale 100 would round 2.3456 to 2.35 — prove the default keeps 2 decimals.
    const centsPack = decodePack(
      encodePack([{ ...row, open: 2.3456 }], { symbols: ["510300.SH"] }),
    );
    expect(readSymbolBars(centsPack, "510300.SH")[0]?.open).toBe(2.35);
  });

  it("rejects an unsupported price scale", () => {
    const error = capturePackError(() => encodePack(seededRows(1, 2), { symbols, priceScale: 7 }));
    expect(error.code).toBe("ERR_PACK_INPUT");
    expect(error.message).toContain("priceScale");
  });

  it("rejects an unknown codec and an invalid level", () => {
    expect(capturePackError(() => encodePack([], { symbols, codec: "lz4" as never })).code).toBe(
      "ERR_PACK_INPUT",
    );
    expect(capturePackError(() => encodePack(seededRows(1, 2), { symbols, level: 99 })).code).toBe(
      "ERR_PACK_INPUT",
    );
  });
});

describe("date helpers", () => {
  it("round-trips epoch days and ISO dates", () => {
    expect(isoDateToDay("1970-01-01")).toBe(0);
    expect(isoDateToDay("2020-01-02")).toBe(18_263);
    expect(dayToIsoDate(18_263)).toBe("2020-01-02");
    expect(dayToIsoDate(isoDateToDay("2026-12-03"))).toBe("2026-12-03");
  });

  it("rejects malformed dates", () => {
    expect(capturePackError(() => isoDateToDay("2020-1-2")).code).toBe("ERR_PACK_INPUT");
  });
});

/** Read the header length back out of a pack buffer (test-only helper). */
function bufferHeaderLength(buffer: Buffer): number {
  return buffer.readUInt32LE(8);
}

/* -------------------------------------------------------------------------- */
/* v2 — day-major daily snapshot                                              */
/* -------------------------------------------------------------------------- */

const DAILY_DAY = "2026-12-03";
const DAILY_TS = isoDateToDay(DAILY_DAY);

/** Unique, realistic-looking A-share codes: `600000.SH`, `600007.SH`, … */
function dailySymbolCodes(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `${String(600_000 + index * 7).padStart(6, "0")}.SH`,
  );
}

/** Deterministic synthetic rows: one bar per symbol, independent price paths. */
function dailyRows(count: number, withPrevClose = false): DailyBarInput[] {
  const rows: DailyBarInput[] = [];
  for (let symbolId = 0; symbolId < count; symbolId += 1) {
    const base = 5 + symbolId * 3.25;
    const row: DailyBarInput = {
      symbolId,
      tsDay: DAILY_TS,
      open: round2(base),
      high: round2(base + 0.37),
      low: round2(base - 0.29),
      close: round2(base * 1.01),
      volume: 1_000 + symbolId * 37,
    };
    if (withPrevClose) row.prevClose = round2(base - 0.05);
    rows.push(row);
  }
  return rows;
}

function expectedDailyBars(
  rows: readonly DailyBarInput[],
  symbols: readonly (string | DailySymbolInput)[],
): DailyBar[] {
  return [...rows]
    .sort((left, right) => left.symbolId - right.symbolId)
    .map((row) => {
      const entry = symbols[row.symbolId] as string | DailySymbolInput;
      const code = typeof entry === "string" ? entry : entry.code;
      const id = typeof entry === "string" ? entry : (entry.id ?? entry.code);
      return {
        symbolId: row.symbolId,
        symbol: code,
        id,
        tsDay: row.tsDay,
        date: dayToIsoDate(row.tsDay),
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close,
        volume: row.volume,
        prevClose: row.prevClose ?? null,
      };
    });
}

describe("epochpack v2 (day-major daily pack)", () => {
  const symbols = dailySymbolCodes(5);

  it.each(["none", "zstd", "gzip"] as const)("round-trips one day of %s losslessly", (codec) => {
    const rows = dailyRows(5);
    const buffer = encodeDailyPack(rows, {
      symbols,
      day: DAILY_DAY,
      market: "cn",
      codec,
      level: codec === "zstd" ? 3 : undefined,
    });
    expect(buffer.toString("latin1", 0, DAILY_MAGIC.length)).toBe(DAILY_MAGIC);

    const pack = decodeDailyPack(buffer);
    expect(pack.codec).toBe(codec);
    expect(pack.header.format).toBe(DAILY_HEADER_FORMAT);
    expect(pack.header.asOf).toBeNull();
    expect(pack.header.interval).toBe("1d");
    expect(pack.header.market).toBe("cn");
    expect(pack.header.day).toBe(DAILY_DAY);
    expect(pack.header.count).toBe(5);
    expect(pack.rowCount).toBe(5);
    expect(pack.symbols.map((symbol) => symbol.code)).toEqual(symbols);
    expect(pack.header.columns.map((column) => column.name)).toEqual([
      "symbolIndex",
      "open",
      "high",
      "low",
      "close",
      "volume",
    ]);

    const expected = expectedDailyBars(rows, symbols);
    expect(readAllDailyBars(pack)).toEqual(expected);
    expect(readDailyBar(pack, symbols[3] as string)).toEqual(expected[3]);
    expect(readDailyBar(pack, 1)).toEqual(expected[1]);
    expect(readDailyBar(pack, "NOT.A.SYMBOL")).toBeNull();
  });

  it("keeps the symbol table in the header and the payload as global columns", () => {
    const rows = dailyRows(5);
    const buffer = encodeDailyPack(rows, { symbols, day: DAILY_DAY, codec: "none" });
    const pack = decodeDailyPack(buffer);
    const headerLength = buffer.readUInt32LE(8);

    // codec none: the header is plain JSON, so the file reads as self-describing.
    expect(buffer.toString("utf8", PACK_PREAMBLE_BYTES, PACK_PREAMBLE_BYTES + 1)).toBe("{");
    // No chunk prefixes: body bytes = one frame per present column.
    expect(pack.header.columns).toHaveLength(6);
    for (const column of pack.header.columns) {
      expect(column.storedLen).toBe(column.rawLen);
      expect(column.rawLen).toBe(rows.length * 4);
    }
    expect(buffer.length).toBe(
      PACK_PREAMBLE_BYTES + headerLength + pack.header.columns.length * rows.length * 4,
    );
    // The header declares the symbols so a reader never needs a side channel.
    expect(pack.header.symbols).toEqual(symbols.map((code) => ({ id: code, code })));
  });

  it("stores the header with the file codec so the symbol table stays small", () => {
    const rows = dailyRows(5);
    const none = encodeDailyPack(rows, { symbols, day: DAILY_DAY, codec: "none" });
    const zstd = encodeDailyPack(rows, { symbols, day: DAILY_DAY, codec: "zstd", level: 19 });

    // zstd compresses the ~700 B symbol-table JSON; none keeps it verbatim.
    expect(zstd.readUInt32LE(8)).toBeLessThan(none.readUInt32LE(8));
    expect(decodeDailyPackHeader(none).totalBytes).toBe(none.length);
    expect(decodeDailyPackHeader(zstd).totalBytes).toBe(zstd.length);
  });

  it("accepts explicit symbol ids and a custom asOf/market", () => {
    const withIds: DailySymbolInput[] = [
      { id: "inst-1", code: "600000.SH" },
      { id: "inst-2", code: "000001.SZ" },
    ];
    const rows = dailyRows(2);
    const pack = decodeDailyPack(
      encodeDailyPack(rows, {
        symbols: withIds,
        day: DAILY_DAY,
        market: "multi",
        asOf: new Date("2026-12-03T15:00:00.000Z"),
      }),
    );
    expect(pack.header.asOf).toBe("2026-12-03T15:00:00.000Z");
    expect(pack.header.symbols).toEqual(withIds);
    expect(readAllDailyBars(pack).map((bar) => bar.id)).toEqual(["inst-1", "inst-2"]);
    expect(readDailyBar(pack, "000001.SZ")?.id).toBe("inst-2");
  });

  it("is deterministic and invariant to row order, so sha256 is a content address", () => {
    const rows = dailyRows(7);
    const options = { symbols: dailySymbolCodes(7), day: DAILY_DAY, codec: "zstd" } as const;
    const first = encodeDailyPack(rows, options);
    expect(encodeDailyPack([...rows].reverse(), options).equals(first)).toBe(true);
    expect(packSha256(encodeDailyPack(rows, options))).toBe(packSha256(first));
    expect(first).toHaveLength(decodeDailyPackHeader(first).totalBytes);

    // Reordering the symbol table is a different content address by design.
    const reordered = encodeDailyPack(rows, {
      ...options,
      symbols: [...dailySymbolCodes(7)].reverse(),
    });
    expect(reordered.equals(first)).toBe(false);
  });

  it("collapses duplicate symbol rows last-wins", () => {
    const first = dailyRows(1)[0] as DailyBarInput;
    const replacement: DailyBarInput = { ...first, close: first.close + 1, volume: 99 };
    const pack = decodeDailyPack(
      encodeDailyPack([first, replacement], { symbols: dailySymbolCodes(1), day: DAILY_DAY }),
    );
    expect(pack.rowCount).toBe(1);
    const bar = readDailyBar(pack, 0);
    expect(bar?.close).toBe(replacement.close);
    expect(bar?.volume).toBe(99);
  });

  it("stores prevClose only when a producer supplies it", () => {
    const withPrev = dailyRows(3, true);
    const pack = decodeDailyPack(
      encodeDailyPack(withPrev, { symbols: dailySymbolCodes(3), day: DAILY_DAY }),
    );
    expect(pack.header.columns.map((column) => column.name)).toContain("prevClose");
    expect(readAllDailyBars(pack).map((bar) => bar.prevClose)).toEqual(
      withPrev.map((row) => row.prevClose ?? null),
    );

    const without = decodeDailyPack(
      encodeDailyPack(dailyRows(3), { symbols: dailySymbolCodes(3), day: DAILY_DAY }),
    );
    expect(without.header.columns.map((column) => column.name)).not.toContain("prevClose");
    expect(readAllDailyBars(without).every((bar) => bar.prevClose === null)).toBe(true);
    const missing = capturePackError(() => without.readColumn("prevClose"));
    expect(missing.code).toBe("ERR_PACK_INPUT");
    expect(missing.message).toContain("not present");

    // Forced column: present in the header, every row null because none supplied.
    const forced = decodeDailyPack(
      encodeDailyPack(dailyRows(3), {
        symbols: dailySymbolCodes(3),
        day: DAILY_DAY,
        includePrevClose: true,
      }),
    );
    expect(forced.header.columns.map((column) => column.name)).toContain("prevClose");
    expect(readAllDailyBars(forced).map((bar) => bar.prevClose)).toEqual([null, null, null]);
  });

  it("mixes rows with and without prevClose in one pack", () => {
    const rows = dailyRows(2);
    (rows[0] as DailyBarInput).prevClose = 4.5;
    const pack = decodeDailyPack(
      encodeDailyPack(rows, { symbols: dailySymbolCodes(2), day: DAILY_DAY }),
    );
    expect(readAllDailyBars(pack).map((bar) => bar.prevClose)).toEqual([4.5, null]);
  });

  it("supports header-only decoding for manifest validation", () => {
    const buffer = encodeDailyPack(dailyRows(3), {
      symbols: dailySymbolCodes(3),
      day: DAILY_DAY,
      codec: "zstd",
    });
    const headerLength = buffer.readUInt32LE(8);
    const headerOnly = buffer.subarray(0, PACK_PREAMBLE_BYTES + headerLength);

    const index = decodeDailyPackHeader(headerOnly);
    expect(index.header.rowCount).toBe(3);
    expect(index.header.day).toBe(DAILY_DAY);
    expect(index.totalBytes).toBe(buffer.length);
    expect(capturePackError(() => decodeDailyPack(headerOnly)).code).toBe("ERR_PACK_TRUNCATED");
  });

  describe("input validation", () => {
    it("rejects an empty, duplicated or malformed symbol table", () => {
      const rows = dailyRows(1);
      expect(
        capturePackError(() => encodeDailyPack(rows, { symbols: [], day: DAILY_DAY })).code,
      ).toBe("ERR_PACK_INPUT");
      expect(
        capturePackError(() =>
          encodeDailyPack(rows, { symbols: ["600000.SH", "600000.SH"], day: DAILY_DAY }),
        ).message,
      ).toContain("more than once");
      expect(
        capturePackError(() =>
          encodeDailyPack(rows, {
            symbols: [
              { id: "same", code: "600000.SH" },
              { id: "same", code: "000001.SZ" },
            ],
            day: DAILY_DAY,
          }),
        ).message,
      ).toContain('id "same" more than once');
    });

    it("rejects mixed days and a mismatched options.day", () => {
      const rows = dailyRows(2);
      const mixed: DailyBarInput[] = [
        rows[0] as DailyBarInput,
        { ...(rows[1] as DailyBarInput), tsDay: DAILY_TS + 1 },
      ];
      const mixedError = capturePackError(() =>
        encodeDailyPack(mixed, { symbols: dailySymbolCodes(2), day: DAILY_DAY }),
      );
      expect(mixedError.code).toBe("ERR_PACK_INPUT");
      expect(mixedError.message).toContain("cannot mix days");

      const dayError = capturePackError(() =>
        encodeDailyPack(dailyRows(1), { symbols: dailySymbolCodes(1), day: "2026-12-04" }),
      );
      expect(dayError.code).toBe("ERR_PACK_INPUT");
      expect(dayError.message).toContain("options.day");
    });

    it.each([
      ["zero price", { open: 0 }, "open"],
      ["negative price", { close: -1 }, "close"],
      ["negative volume", { volume: -1 }, "volume"],
      ["fractional volume", { volume: 1.5 }, "volume"],
      ["fractional day", { tsDay: DAILY_TS + 0.5 }, "tsDay"],
      ["zero prevClose", { prevClose: 0 }, "prevClose"],
    ])("rejects %s", (_label, overrides, field) => {
      const row = { ...(dailyRows(1)[0] as DailyBarInput), ...overrides } as DailyBarInput;
      const error = capturePackError(() =>
        encodeDailyPack([row], { symbols: dailySymbolCodes(1), day: DAILY_DAY }),
      );
      expect(error.code).toBe("ERR_PACK_INPUT");
      expect(error.message).toContain("row 0");
      expect(error.message).toContain(field);
    });

    it("rejects an unknown codec and an invalid level", () => {
      expect(
        capturePackError(() =>
          encodeDailyPack(dailyRows(1), {
            symbols: dailySymbolCodes(1),
            day: DAILY_DAY,
            codec: "lz4" as never,
          }),
        ).code,
      ).toBe("ERR_PACK_INPUT");
      expect(
        capturePackError(() =>
          encodeDailyPack(dailyRows(1), {
            symbols: dailySymbolCodes(1),
            day: DAILY_DAY,
            level: 99,
          }),
        ).code,
      ).toBe("ERR_PACK_INPUT");
    });

    it("requires an explicit day for an empty pack and accepts one with it", () => {
      expect(
        capturePackError(() => encodeDailyPack([], { symbols: dailySymbolCodes(1) })).message,
      ).toContain("options.day is required");
      const pack = decodeDailyPack(
        encodeDailyPack([], { symbols: dailySymbolCodes(1), day: DAILY_DAY }),
      );
      expect(pack.rowCount).toBe(0);
      expect(pack.header.day).toBe(DAILY_DAY);
      expect(readAllDailyBars(pack)).toEqual([]);
      expect(readDailyBar(pack, 0)).toBeNull();
    });
  });

  describe("corruption handling", () => {
    const rows = dailyRows(3);
    const clean = encodeDailyPack(rows, {
      symbols: dailySymbolCodes(3),
      day: DAILY_DAY,
      codec: "zstd",
      level: 3,
    });

    it("rejects a v1 pack with a hint to use decodePack", () => {
      const v1 = encodePack([], { symbols: ["600519.SH"] });
      const error = capturePackError(() => decodeDailyPack(v1));
      expect(error.code).toBe("ERR_PACK_BAD_MAGIC");
      expect(error.message).toContain("decodePack");
    });

    it("rejects an unsupported container version", () => {
      const tampered = Buffer.from(clean);
      tampered[6] = 2;
      const error = capturePackError(() => decodeDailyPack(tampered));
      expect(error.code).toBe("ERR_PACK_UNSUPPORTED_VERSION");
      expect(error.message).toContain("format version 2");
    });

    it("detects a corrupted header through its CRC32", () => {
      const tampered = Buffer.from(clean);
      tampered[PACK_PREAMBLE_BYTES + 2] = (tampered[PACK_PREAMBLE_BYTES + 2] as number) ^ 0xff;
      const error = capturePackError(() => decodeDailyPack(tampered));
      expect(error.code).toBe("ERR_PACK_CHECKSUM");
      expect(error.message).toContain("CRC32");
    });

    it("reports a truncated file and trailing bytes", () => {
      const truncated = clean.subarray(0, clean.length - 1);
      expect(capturePackError(() => decodeDailyPack(truncated)).code).toBe("ERR_PACK_TRUNCATED");
      const padded = Buffer.concat([clean, Buffer.from([0])]);
      const error = capturePackError(() => decodeDailyPack(padded));
      expect(error.code).toBe("ERR_PACK_CORRUPT");
      expect(error.message).toContain("trailing");
    });

    it("rejects an out-of-range symbolIndex when the body is read", () => {
      const none = encodeDailyPack(rows, {
        symbols: dailySymbolCodes(3),
        day: DAILY_DAY,
        codec: "none",
      });
      const payloadStart = PACK_PREAMBLE_BYTES + none.readUInt32LE(8);
      none.writeInt32LE(999, payloadStart);
      const lazy = decodeDailyPack(none);
      const error = capturePackError(() => readAllDailyBars(lazy));
      expect(error.code).toBe("ERR_PACK_CORRUPT");
      expect(error.message).toContain("symbolIndex");
    });

    it("wraps a corrupted zstd column with column context", () => {
      const tampered = Buffer.from(clean);
      const lazy = decodeDailyPack(tampered);
      const closeIndex = lazy.header.columns.findIndex((column) => column.name === "close");
      expect(closeIndex).toBeGreaterThan(0);
      let payloadStart = PACK_PREAMBLE_BYTES + tampered.readUInt32LE(8);
      for (let index = 0; index < closeIndex; index += 1) {
        payloadStart += (lazy.header.columns[index] as { storedLen: number }).storedLen;
      }
      tampered.fill(0, payloadStart, payloadStart + 4);

      const error = capturePackError(() => readAllDailyBars(decodeDailyPack(tampered)));
      expect(error.code).toBe("ERR_PACK_DECOMPRESS");
      expect(error.message).toContain("column=close");
    });

    it("rejects an unknown column name", () => {
      const pack = decodeDailyPack(clean);
      const error = capturePackError(() => pack.readColumn("vwap" as never));
      expect(error.code).toBe("ERR_PACK_INPUT");
      expect(error.message).toContain("vwap");
    });
  });

  it("meets the 5,000-symbol size budget", () => {
    const count = 5_000;
    const manySymbols = Array.from(
      { length: count },
      (_, index) => `${String(index).padStart(6, "0")}.SZ`,
    );
    const manyRows: DailyBarInput[] = Array.from({ length: count }, (_, symbolId) => {
      const base = 3 + ((symbolId * 7_919) % 5_000) / 100;
      const open = round2(base);
      const close = round2(base * 1.01);
      return {
        symbolId,
        tsDay: DAILY_TS,
        open,
        high: round2(close + 0.2),
        low: round2(open - 0.15),
        close,
        volume: 1_000 + ((symbolId * 104_729) % 5_000_000),
      };
    });

    const none = encodeDailyPack(manyRows, { symbols: manySymbols, day: DAILY_DAY, codec: "none" });
    const payloadBytes = none.length - PACK_PREAMBLE_BYTES - none.readUInt32LE(8);
    // 6 columns × 4 B × 5,000 rows: the "120–140 KB uncompressed" budget.
    expect(payloadBytes).toBe(count * 6 * 4);
    expect(payloadBytes).toBeGreaterThanOrEqual(120_000);
    expect(payloadBytes).toBeLessThanOrEqual(140_000);

    const zstd = encodeDailyPack(manyRows, {
      symbols: manySymbols,
      day: DAILY_DAY,
      codec: "zstd",
      level: 19,
    });
    expect(zstd.length).toBeLessThan(200 * 1024);

    // The budget is not bought by dropping data: the full day round-trips.
    const pack = decodeDailyPack(zstd);
    expect(pack.rowCount).toBe(count);
    const bars = readAllDailyBars(pack);
    expect(bars).toHaveLength(count);
    expect(bars[0]?.symbol).toBe("000000.SZ");
    expect(bars.at(-1)?.symbol).toBe("004999.SZ");
    expect(bars.at(-1)?.close).toBe((manyRows.at(-1) as DailyBarInput).close);
    expect(bars.at(-1)?.volume).toBe((manyRows.at(-1) as DailyBarInput).volume);
  });

  it("decodes the same day pack through a plain Uint8Array", () => {
    const buffer = encodeDailyPack(dailyRows(2), {
      symbols: dailySymbolCodes(2),
      day: DAILY_DAY,
    });
    const pack: DailyPack = decodeDailyPack(new Uint8Array(buffer));
    expect(pack.rowCount).toBe(2);
    expect(readAllDailyBars(pack)).toEqual(expectedDailyBars(dailyRows(2), dailySymbolCodes(2)));
  });
});
