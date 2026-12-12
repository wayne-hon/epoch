/**
 * Reproducible benchmark for the `.epochpack` format.
 *
 * Skipped by default: it builds 750,000 synthetic bars (300 symbols × 2500
 * trading days), writes a temporary SQLite database for the comparison and
 * takes a few seconds. Run it explicitly and paste the output into
 * `docs/design/embedded-db.md`:
 *
 * ```bash
 * EPOCH_PACK_BENCH=1 pnpm --filter @epoch/core exec vitest run src/data-packs/bench.test.ts
 * ```
 *
 * The dataset is deterministic (fixed seed, weekday calendar), so the numbers
 * are comparable from run to run. Absolute timings still depend on the machine;
 * ratios are the durable part.
 */

import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { describe, it } from "vitest";

import {
  dayToIsoDate,
  decodePack,
  encodePack,
  formatBytes,
  isoDateToDay,
  PACK_CHUNK_PREFIX_BYTES,
  PACK_COLUMN_ENTRY_BYTES,
  PACK_COLUMNS,
  PACK_PREAMBLE_BYTES,
  type PackBarInput,
  readAllBars,
  readColumn,
  readSymbolBars,
} from "./index";

const SYMBOL_COUNT = 300;
const BARS_PER_SYMBOL = 2_500;
const ROW_COUNT = SYMBOL_COUNT * BARS_PER_SYMBOL;
const BENCH_ENABLED = process.env.EPOCH_PACK_BENCH === "1";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** `count` consecutive weekdays as epoch days, starting 2016-01-04. */
function weekdayCalendar(count: number): number[] {
  const days: number[] = [];
  let day = isoDateToDay("2016-01-04");
  while (days.length < count) {
    const weekday = new Date(day * 86_400_000).getUTCDay();
    if (weekday !== 0 && weekday !== 6) days.push(day);
    day += 1;
  }
  return days;
}

const SYMBOLS = Array.from(
  { length: SYMBOL_COUNT },
  (_, index) => `${String(60_0000 + index * 17).padStart(6, "0")}.SH`,
);
const CALENDAR = weekdayCalendar(BARS_PER_SYMBOL);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Deterministic random-walk bars, one independent path per symbol. */
function generateRows(): PackBarInput[] {
  const rows: PackBarInput[] = [];
  for (let symbolId = 0; symbolId < SYMBOL_COUNT; symbolId += 1) {
    const random = mulberry32(0x9e3779b9 ^ ((symbolId + 1) * 2_654_435_761));
    let price = round2(5 + ((symbolId * 37) % 400));
    for (let bar = 0; bar < BARS_PER_SYMBOL; bar += 1) {
      const open = price;
      const shock = (random() - 0.5) * 0.04;
      const close = round2(Math.max(0.5, open * (1 + shock)));
      const high = round2(Math.max(open, close) * (1 + random() * 0.01));
      const low = round2(Math.max(0.01, Math.min(open, close) * (1 - random() * 0.01)));
      rows.push({
        symbolId,
        tsDay: CALENDAR[bar] as number,
        open,
        high,
        low,
        close,
        volume: Math.floor(1_000 + random() * 5_000_000),
      });
      price = close;
    }
  }
  return rows;
}

interface Timing {
  medianMs: number;
  p95Ms: number;
  runs: number;
}

function round3(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function measure(action: () => void, runs = 7): Timing {
  action(); // warm-up, discarded
  const samples: number[] = [];
  for (let run = 0; run < runs; run += 1) {
    const start = performance.now();
    action();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)] as number;
  const p95Index = Math.max(0, Math.ceil(samples.length * 0.95) - 1);
  return {
    medianMs: round3(median),
    p95Ms: round3(samples[p95Index] as number),
    runs,
  };
}

describe.skipIf(!BENCH_ENABLED)("epochpack benchmark", () => {
  it("measures the 750k-row pack against JSON and SQLite", async () => {
    const rows = generateRows();
    expectRowCount(rows.length, ROW_COUNT);

    /* ------------------------------------------------------------------ */
    /* Reference encodings                                                 */
    /* ------------------------------------------------------------------ */

    const lines: string[] = new Array(rows.length);
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] as PackBarInput;
      lines[index] = JSON.stringify({
        symbol: SYMBOLS[row.symbolId],
        time: `${dayToIsoDate(row.tsDay)}T00:00:00.000Z`,
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close,
        volume: row.volume,
      });
    }
    const ndjsonText = lines.join("\n");
    const ndjsonBytes = Buffer.byteLength(ndjsonText);
    const jsonBytes = ndjsonBytes + 2; // "[" + lines + "]" has the same separators
    const ndjsonGzipBytes = gzipSync(ndjsonText, { level: 6 }).length;
    lines.length = 0;

    /* ------------------------------------------------------------------ */
    /* Pack sizes                                                          */
    /* ------------------------------------------------------------------ */

    const packNone = encodePack(rows, { symbols: SYMBOLS, codec: "none" });
    const packZstd3 = encodePack(rows, { symbols: SYMBOLS, codec: "zstd", level: 3 });
    const packGzip = encodePack(rows, { symbols: SYMBOLS, codec: "gzip", level: 6 });
    const packZstd1 = encodePack(rows, { symbols: SYMBOLS, codec: "zstd", level: 1 });
    const packZstd9 = encodePack(rows, { symbols: SYMBOLS, codec: "zstd", level: 9 });

    // Level 19 is the ratio ceiling; measure it once, it is slow.
    const zstd19Start = performance.now();
    const packZstd19 = encodePack(rows, { symbols: SYMBOLS, codec: "zstd", level: 19 });
    const encodeZstd19Ms = round3(performance.now() - zstd19Start);

    const decoded = decodePack(packZstd3);
    const decodedNone = decodePack(packNone);
    const chunkHeadersBytes =
      decodedNone.chunks.length *
      (PACK_CHUNK_PREFIX_BYTES + PACK_COLUMN_ENTRY_BYTES * PACK_COLUMNS.length);
    const headerOverheadBytes = packNone.length - chunkHeadersBytes - rows.length * 24;

    // One big column-major buffer compressed as a single frame: the ratio a
    // non-random-access format could reach. This is the cost of chunking.
    const globalColumns = buildGlobalColumns(rows);
    const globalColumnarBytes = globalColumns.reduce((sum, column) => sum + column.length, 0);
    const globalSingleFrame = zstdCompressSync(Buffer.concat(globalColumns), {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 },
    }).length;
    const globalPerColumnEntries = globalColumns.map((column, index) => ({
      column: PACK_COLUMNS[index] as string,
      bytes: zstdCompressSync(column, {
        params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 },
      }).length,
    }));
    const globalPerColumn = globalPerColumnEntries.reduce((sum, entry) => sum + entry.bytes, 0);

    // Alternative layout that keeps per-symbol chunks but opens one frame per
    // chunk instead of one per column: better ratio, 6× more bytes touched
    // when a single column is read. Reported to justify the per-column choice.
    const perChunkSingleFrame = sumPerChunkFrames(rows);

    // A single-symbol pack is the distribution unit for per-symbol downloads.
    const singleRows = rows.filter((row) => row.symbolId === 0);
    const singlePack = encodePack(singleRows, {
      symbols: [SYMBOLS[0] as string],
      codec: "zstd",
    });

    // "Just the last year" for a chart: the first-paint download unit.
    const recent250Cutoff = CALENDAR[BARS_PER_SYMBOL - 250] as number;
    const recentRows = singleRows.filter((row) => row.tsDay >= recent250Cutoff);
    const recentPack = encodePack(recentRows, {
      symbols: [SYMBOLS[0] as string],
      codec: "zstd",
    });

    // One trading day across the whole market: the incremental unit.
    const lastDay = CALENDAR[BARS_PER_SYMBOL - 1] as number;
    const incrementRows = rows.filter((row) => row.tsDay === lastDay);
    const incrementPack = encodePack(incrementRows, { symbols: SYMBOLS, codec: "zstd" });
    const incrementDecoded = decodePack(incrementPack);
    const incrementHeaderBytes = PACK_PREAMBLE_BYTES + incrementPack.readUInt32LE(8);
    const incrementChunkHeadersBytes =
      incrementDecoded.chunks.length *
      (PACK_CHUNK_PREFIX_BYTES + PACK_COLUMN_ENTRY_BYTES * PACK_COLUMNS.length);
    const incrementNdjson = incrementRows
      .map((row) =>
        JSON.stringify({
          symbol: SYMBOLS[row.symbolId],
          time: `${dayToIsoDate(row.tsDay)}T00:00:00.000Z`,
          open: row.open,
          high: row.high,
          low: row.low,
          close: row.close,
          volume: row.volume,
        }),
      )
      .join("\n");
    const incrementNdjsonGzip = gzipSync(incrementNdjson, { level: 6 }).length;

    /* ------------------------------------------------------------------ */
    /* Timings                                                             */
    /* ------------------------------------------------------------------ */

    const encodeNone = measure(() => encodePack(rows, { symbols: SYMBOLS, codec: "none" }), 5);
    const encodeZstd3 = measure(
      () => encodePack(rows, { symbols: SYMBOLS, codec: "zstd", level: 3 }),
      5,
    );

    const decodeHeader = measure(() => decodePack(packZstd3), 51);

    const readAllColumns = measure(() => {
      for (let columnIndex = 0; columnIndex < PACK_COLUMNS.length; columnIndex += 1) {
        const column = PACK_COLUMNS[columnIndex]!;
        readColumn(decoded, column);
      }
    }, 5);

    const readAll = measure(() => readAllBars(decoded), 5);

    // 1250 of one symbol's 2500 bars, out of a 750k-row pack.
    const windowFrom = CALENDAR[1_250] as number;
    const windowTo = CALENDAR[BARS_PER_SYMBOL - 1] as number;
    const symbolBars = readSymbolBars(decoded, 42, { fromDay: windowFrom, toDay: windowTo });
    expectRowCount(symbolBars.length, 1_250);

    const readSymbolWindow = measure(
      () => readSymbolBars(decoded, 42, { fromDay: windowFrom, toDay: windowTo }),
      51,
    );
    const readSymbolPoint = measure(
      () => readSymbolBars(decoded, 42, { fromDay: windowTo, toDay: windowTo }),
      201,
    );

    const readColumnClose = measure(() => readColumn(decoded, "close"), 7);
    const readColumnVolume = measure(() => readColumn(decoded, "volume"), 7);

    /* ------------------------------------------------------------------ */
    /* SQLite single-file comparison (node:sqlite, temp dir)               */
    /* ------------------------------------------------------------------ */

    const workDir = mkdtempSync(join(tmpdir(), "epochpack-bench-"));
    const databasePath = join(workDir, "bench.sqlite");
    const sqlite = await measureSqlite(databasePath, rows);
    rmSync(workDir, { recursive: true, force: true });

    /* ------------------------------------------------------------------ */
    /* Report                                                              */
    /* ------------------------------------------------------------------ */

    const bytesPerRow = packZstd3.length / rows.length;
    const report = {
      machine: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      dataset: {
        symbols: SYMBOL_COUNT,
        barsPerSymbol: BARS_PER_SYMBOL,
        rows: rows.length,
        columns: PACK_COLUMNS.length,
        rawColumnarBytes: rows.length * PACK_COLUMNS.length * 4,
      },
      sizes: {
        json: jsonBytes,
        ndjson: ndjsonBytes,
        ndjsonGzip: ndjsonGzipBytes,
        packNone: packNone.length,
        packZstd1: packZstd1.length,
        packZstd3: packZstd3.length,
        packZstd9: packZstd9.length,
        packZstd19: packZstd19.length,
        packGzip: packGzip.length,
        columnarGlobalSingleFrameZstd: globalSingleFrame,
        columnarGlobalPerColumnZstd: globalPerColumn,
        columnarGlobalPerColumnZstdByColumn: Object.fromEntries(
          globalPerColumnEntries.map((entry) => [entry.column, entry.bytes]),
        ),
        columnarGlobalRaw: globalColumnarBytes,
        perChunkSingleFrameZstd: perChunkSingleFrame,
        packHeaderAndPreambleBytes: headerOverheadBytes,
        chunkHeadersBytes,
        singleSymbolPackZstd: singlePack.length,
        singleSymbolLast250BarsPackZstd: recentPack.length,
        dailyIncrementPackZstd: incrementPack.length,
        dailyIncrementPackHeaderBytes: incrementHeaderBytes,
        dailyIncrementPackChunkHeadersBytes: incrementChunkHeadersBytes,
        dailyIncrementNdjsonGzip: incrementNdjsonGzip,
        dailyIncrementRawBars: incrementRows.length,
      },
      ratios: {
        zstdVsJson: round3(packZstd3.length / jsonBytes),
        zstdVsNdjsonGzip: round3(packZstd3.length / ndjsonGzipBytes),
        zstdVsRawColumnar: round3(packZstd3.length / (rows.length * 24)),
        zstdVsSingleFrame: round3(packZstd3.length / globalSingleFrame),
        zstdVsPerChunkSingleFrame: round3(packZstd3.length / perChunkSingleFrame),
        bytesPerRow: round3(bytesPerRow),
        bytesPerSymbol2500Bars: singlePack.length,
      },
      timings: {
        encodeNone,
        encodeZstd3,
        encodeZstd19Ms,
        decodeHeader,
        readAllColumns,
        readAllBars: readAll,
        readSymbolWindow1250Bars: readSymbolWindow,
        readSymbolPoint,
        readColumnCloseFull: readColumnClose,
        readColumnVolumeFull: readColumnVolume,
      },
      sqlite,
      extrapolation: {
        // Linear on bytes/row; real packs compress slightly better at scale
        // because the per-chunk frames amortise better, so this is an upper
        // bound for the pack and a fair figure for the budget table.
        packZstdFor5000Symbols2500Bars: Math.round(bytesPerRow * 5_000 * BARS_PER_SYMBOL),
        packZstdPerSymbol2500Bars: Math.round(bytesPerRow * BARS_PER_SYMBOL),
      },
    };

    // Compact human-readable table first, machine-readable JSON last.
    const reportLines = [
      `dataset: ${report.dataset.rows} rows = ${report.dataset.symbols} symbols × ${report.dataset.barsPerSymbol} bars`,
      `sizes: json=${formatBytes(jsonBytes)} ndjson.gz=${formatBytes(ndjsonGzipBytes)} ` +
        `pack(none)=${formatBytes(packNone.length)} pack(zstd3)=${formatBytes(packZstd3.length)} ` +
        `pack(gzip)=${formatBytes(packGzip.length)} sqlite=${formatBytes(sqlite.fileBytes)}`,
      `ratios: zstd ${((packZstd3.length / jsonBytes) * 100).toFixed(2)}% of JSON, ` +
        `${bytesPerRow.toFixed(1)} B/row, ${formatBytes(singlePack.length)} per symbol pack`,
      `timings: encode(zstd)=${encodeZstd3.medianMs}ms decodeHeader=${decodeHeader.medianMs}ms ` +
        `readAllBars=${readAll.medianMs}ms readSymbol1250=${readSymbolWindow.medianMs}ms ` +
        `readSymbolPoint=${readSymbolPoint.medianMs}ms readColumnClose=${readColumnClose.medianMs}ms`,
    ];
    console.log(reportLines.join("\n"));
    console.log(`EPOCHPACK_BENCH ${JSON.stringify(report)}`);
  }, 600_000);
});

/**
 * Size of the alternative "one zstd frame per symbol chunk" layout: all six
 * columns of a symbol concatenated and compressed together. Better ratio than
 * per-column frames, but reading one column decompresses the whole chunk.
 */
function sumPerChunkFrames(rows: readonly PackBarInput[]): number {
  const bySymbol = new Map<number, PackBarInput[]>();
  for (const row of rows) {
    const bucket = bySymbol.get(row.symbolId);
    if (bucket) bucket.push(row);
    else bySymbol.set(row.symbolId, [row]);
  }
  let total = 0;
  for (const symbolRows of bySymbol.values()) {
    const columnBuffers: Buffer[] = [];
    for (const column of PACK_COLUMNS) {
      const values = new Int32Array(symbolRows.length);
      for (let index = 0; index < symbolRows.length; index += 1) {
        const row = symbolRows[index] as PackBarInput;
        values[index] =
          column === "ts"
            ? row.tsDay
            : column === "volume"
              ? row.volume
              : Math.round(row[column] * 100);
      }
      columnBuffers.push(Buffer.from(values.buffer, values.byteOffset, values.byteLength));
    }
    total += zstdCompressSync(Buffer.concat(columnBuffers), {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 },
    }).length;
  }
  return total;
}

/** Concatenate the same column across every symbol, in `PACK_COLUMNS` order. */
function buildGlobalColumns(rows: readonly PackBarInput[]): Buffer[] {
  const columns: Int32Array[] = [
    new Int32Array(rows.length),
    new Int32Array(rows.length),
    new Int32Array(rows.length),
    new Int32Array(rows.length),
    new Int32Array(rows.length),
    new Int32Array(rows.length),
  ];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] as PackBarInput;
    (columns[0] as Int32Array)[index] = row.tsDay;
    (columns[1] as Int32Array)[index] = Math.round(row.open * 100);
    (columns[2] as Int32Array)[index] = Math.round(row.high * 100);
    (columns[3] as Int32Array)[index] = Math.round(row.low * 100);
    (columns[4] as Int32Array)[index] = Math.round(row.close * 100);
    (columns[5] as Int32Array)[index] = row.volume;
  }
  return columns.map((column) => Buffer.from(column.buffer, column.byteOffset, column.byteLength));
}

function expectRowCount(actual: number, expected: number): void {
  if (actual !== expected) {
    throw new Error(`benchmark dataset is wrong: expected ${expected} rows, got ${actual}`);
  }
}

interface SqliteMeasurement {
  fileBytes: number;
  insertMs: number;
  pointQuery: Timing;
  rangeQuery1250Bars: Timing;
}

async function measureSqlite(
  databasePath: string,
  rows: readonly PackBarInput[],
): Promise<SqliteMeasurement> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE candles (
      symbol TEXT NOT NULL,
      ts INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume INTEGER NOT NULL
    );
  `);

  const insert = database.prepare(
    "INSERT INTO candles (symbol, ts, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertStart = performance.now();
  database.exec("BEGIN");
  for (const row of rows) {
    insert.run(
      SYMBOLS[row.symbolId] as string,
      row.tsDay,
      row.open,
      row.high,
      row.low,
      row.close,
      row.volume,
    );
  }
  database.exec("COMMIT");
  const insertMs = round3(performance.now() - insertStart);

  database.exec("CREATE INDEX candles_symbol_ts ON candles (symbol, ts)");
  database.exec("VACUUM");

  const pointStatement = database.prepare(
    "SELECT ts, open, high, low, close, volume FROM candles WHERE symbol = ? AND ts = ?",
  );
  const rangeStatement = database.prepare(
    "SELECT ts, open, high, low, close, volume FROM candles WHERE symbol = ? AND ts BETWEEN ? AND ? ORDER BY ts",
  );
  const symbol = SYMBOLS[42] as string;
  const fromDay = CALENDAR[1_250] as number;
  const toDay = CALENDAR[BARS_PER_SYMBOL - 1] as number;

  const pointQuery = measure(() => {
    pointStatement.get(symbol, toDay);
  }, 201);
  const rangeQuery1250Bars = measure(() => {
    const result = rangeStatement.all(symbol, fromDay, toDay);
    return result.length;
  }, 51);

  database.close();
  return {
    fileBytes: statSync(databasePath).size,
    insertMs,
    pointQuery,
    rangeQuery1250Bars,
  };
}
