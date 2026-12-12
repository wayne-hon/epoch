import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Benchmark dataset: 300 symbols x 2500 daily bars = 750,000 rows, fixed seed. */
export const SYMBOLS = 300;
export const BARS = 2500;
export const TOTAL_ROWS = SYMBOLS * BARS;
/** Small dataset: 1 symbol x 2500 bars, byte-identical to the first symbol of the big one. */
export const SMALL_SYMBOLS = 1;
export const SEED = 42;
/** 2016-01-04T00:00:00Z, a Monday; bars only advance on weekdays. */
const FIRST_DAY = Date.UTC(2016, 0, 4) / 1000;
const DAY = 86_400;

export interface Dataset {
  symbolCount: number;
  bars: number;
  rows: number;
  symbols: string[];
  /** Per-bar epoch seconds (UTC midnight, weekdays only), length = bars. */
  days: number[];
  /** Per-row epoch seconds, length = rows. */
  ts: Int32Array;
  symbolIndex: Uint16Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
}

export interface LatencyStats {
  n: number;
  p50: number;
  p95: number;
  min: number;
  max: number;
  mean: number;
  samples: number[];
}

export interface Sizes {
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  totalBytes: number;
  afterVacuumBytes: number;
  dbMiB: number;
  walMiB: number;
  totalMiB: number;
  afterVacuumMiB: number;
}

/** Deterministic 32-bit LCG (numerical recipes constants); identical on both engines. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

export function makeSymbol(index: number): string {
  return `SYM${String(index + 1).padStart(4, "0")}`;
}

/** Weekday-only epoch-second timestamps starting at 2016-01-04. */
export function tradingDays(count: number): number[] {
  const days: number[] = [];
  let cursor = FIRST_DAY;
  while (days.length < count) {
    const weekday = new Date(cursor * 1000).getUTCDay();
    if (weekday !== 0 && weekday !== 6) days.push(cursor);
    cursor += DAY;
  }
  return days;
}

/**
 * Generates the dataset in symbol-major order with one shared RNG stream, so the
 * single-symbol dataset is exactly the first symbol of the multi-symbol dataset.
 */
export function generateDataset(symbolCount: number, bars = BARS): Dataset {
  const rows = symbolCount * bars;
  const days = tradingDays(bars);
  const rng = lcg(SEED);
  const symbols = Array.from({ length: symbolCount }, (_, index) => makeSymbol(index));
  const ts = new Int32Array(rows);
  const symbolIndex = new Uint16Array(rows);
  const open = new Float64Array(rows);
  const high = new Float64Array(rows);
  const low = new Float64Array(rows);
  const close = new Float64Array(rows);
  const volume = new Float64Array(rows);

  for (let symbol = 0; symbol < symbolCount; symbol++) {
    let price = 8 + symbol * 0.37 + rng() * 30;
    for (let bar = 0; bar < bars; bar++) {
      const row = symbol * bars + bar;
      const gap = (rng() - 0.5) * 0.012;
      const drift = 0.0002 + (rng() - 0.5) * 0.024;
      const openPrice = Math.max(0.5, price * (1 + gap));
      const closePrice = Math.max(0.5, openPrice * (1 + drift));
      ts[row] = days[bar] ?? 0;
      symbolIndex[row] = symbol;
      open[row] = round(openPrice, 4);
      close[row] = round(closePrice, 4);
      high[row] = round(Math.max(openPrice, closePrice) * (1 + rng() * 0.008), 4);
      low[row] = round(Math.min(openPrice, closePrice) * (1 - rng() * 0.008), 4);
      volume[row] = Math.round(1e5 + rng() * 5e6);
      price = closePrice;
    }
  }

  return {
    symbolCount,
    bars,
    rows,
    symbols,
    days,
    ts,
    symbolIndex,
    open,
    high,
    low,
    close,
    volume,
  };
}

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const lowerValue = sorted[lower] ?? 0;
  const upperValue = sorted[upper] ?? 0;
  return lowerValue + (upperValue - lowerValue) * (rank - lower);
}

export function summarize(samples: number[]): LatencyStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = samples.reduce((sum, value) => sum + value, 0);
  return {
    n: samples.length,
    p50: round(percentile(samples, 50), 3),
    p95: round(percentile(samples, 95), 3),
    min: round(sorted[0] ?? 0, 3),
    max: round(sorted[sorted.length - 1] ?? 0, 3),
    mean: round(total / samples.length, 3),
    samples: samples.map((value) => round(value, 3)),
  };
}

export function bytesToMiB(bytes: number): number {
  return round(bytes / (1024 * 1024), 2);
}

/** Sum of all file sizes below `dir` (recursive). Returns 0 when absent. */
export function dirBytes(dir: string): number {
  try {
    const entries = readdirSync(dir, { withFileTypes: true, encoding: "utf8" });
    let total = 0;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) total += dirBytes(path);
      else if (entry.isFile()) total += fileBytes(path);
    }
    return total;
  } catch {
    return 0;
  }
}

export function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function sizesOf(dbPath: string, afterVacuumBytes: number): Sizes {
  const dbBytes = fileBytes(dbPath);
  const walBytes = fileBytes(`${dbPath}-wal`);
  const shmBytes = fileBytes(`${dbPath}-shm`);
  const totalBytes = dbBytes + walBytes + shmBytes;
  return {
    dbBytes,
    walBytes,
    shmBytes,
    totalBytes,
    afterVacuumBytes,
    dbMiB: bytesToMiB(dbBytes),
    walMiB: bytesToMiB(walBytes),
    totalMiB: bytesToMiB(totalBytes),
    afterVacuumMiB: bytesToMiB(afterVacuumBytes),
  };
}

/** One transaction per engine, both loading the same rows: reproducible checksums. */
export function expectedChecksums(dataset: Dataset): Record<string, number | string> {
  const symbol = dataset.symbols[Math.floor(dataset.symbolCount / 2)] ?? "";
  const pointBar = Math.floor(dataset.bars / 2);
  const pointTs = dataset.days[pointBar] ?? 0;
  const pointRow = Math.floor(dataset.symbolCount / 2) * dataset.bars + pointBar;
  const rangeStart = dataset.days[Math.floor(dataset.bars * 0.24)] ?? 0;
  const rangeEnd = dataset.days[Math.floor(dataset.bars * 0.74) - 1] ?? 0;
  let rangeCount = 0;
  let rangeSum = 0;
  let rangeSumSq = 0;
  let topSymbol = "";
  let topClose = Number.NEGATIVE_INFINITY;
  for (let row = 0; row < dataset.rows; row++) {
    const rowSymbol = dataset.symbols[dataset.symbolIndex[row] ?? 0] ?? "";
    const rowTs = dataset.ts[row] ?? 0;
    const rowClose = dataset.close[row] ?? 0;
    if (rowSymbol === symbol && rowTs >= rangeStart && rowTs <= rangeEnd) {
      rangeCount++;
      rangeSum += rowClose;
      rangeSumSq += rowClose * rowClose;
    }
    if (rowTs === pointTs && rowClose > topClose) {
      topClose = rowClose;
      topSymbol = rowSymbol;
    }
  }
  return {
    pointSymbol: symbol,
    pointTs,
    pointClose: round(dataset.close[pointRow] ?? 0, 6),
    rangeStart,
    rangeEnd,
    rangeCount,
    rangeSum: round(rangeSum, 6),
    rangeSumSq: round(rangeSumSq, 6),
    crossTs: pointTs,
    crossTopSymbol: topSymbol,
    crossTopClose: round(topClose, 6),
    crossRows: dataset.symbolCount,
  };
}

export function environment(): Record<string, unknown> {
  const cpu = cpus()[0];
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpu?.model ?? "unknown",
    cpuCount: cpus().length,
    totalMemGiB: round(totalmem() / (1024 * 1024 * 1024), 2),
    database: "sqlite (node:sqlite)",
    date: new Date().toISOString(),
  };
}

export const RESULT_PATH = fileURLToPath(
  new URL("../../../../docs/data/bench-embedded-db.json", import.meta.url),
);

export type BenchSection = "sqlite";

/**
 * Merges one engine's section into docs/data/bench-embedded-db.json.
 * The two bench scripts can run independently in either order.
 */
export function writeSection(section: BenchSection, value: unknown): void {
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(readFileSync(RESULT_PATH, "utf8")) as Record<string, unknown>;
  } catch {
    existing = {};
  }
  const next: Record<string, unknown> = {
    ...existing,
    generatedAt: new Date().toISOString(),
    dataset: datasetMeta(),
    environment: environment(),
    [section]: value,
  };
  // EPOCH_BENCH_OUT lets CI/verification runs write somewhere else (e.g. a temp file).
  const outputPath = process.env.EPOCH_BENCH_OUT ?? RESULT_PATH;
  writeFileSync(outputPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`[bench] wrote ${outputPath}`);
}

export function datasetMeta(): Record<string, unknown> {
  const start = FIRST_DAY;
  const days = tradingDays(BARS);
  return {
    symbols: SYMBOLS,
    bars: BARS,
    rows: TOTAL_ROWS,
    seed: SEED,
    interval: "1d",
    tsUnit: "epoch-seconds UTC midnight (weekday-only calendar)",
    firstBar: new Date(start * 1000).toISOString(),
    lastBar: new Date((days[days.length - 1] ?? 0) * 1000).toISOString(),
    order: "symbol-major (symbol asc, ts asc)",
    columns: {
      symbol: "TEXT",
      interval: "TEXT",
      ts: "INTEGER (int32 epoch seconds; fits until 2038-01-19)",
      open: "REAL / float8",
      high: "REAL / float8",
      low: "REAL / float8",
      close: "REAL / float8",
      volume: "REAL / float8",
    },
  };
}
