import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BARS,
  bytesToMiB,
  type Dataset,
  expectedChecksums,
  fileBytes,
  generateDataset,
  type LatencyStats,
  round,
  SMALL_SYMBOLS,
  SYMBOLS,
  sizesOf,
  summarize,
  TOTAL_ROWS,
  writeSection,
} from "./bench-shared";

/**
 * SQLite (node:sqlite) side of the embedded-db benchmark.
 *
 * - Same deterministic 750k-row dataset as bench-pglite.ts.
 * - One transaction + prepared statement for the bulk load (both engines use one transaction).
 * - Temp directory only; never touches the shared PGlite directory.
 * - Sizes are measured after `wal_checkpoint(TRUNCATE)` (open state) and again after VACUUM.
 */

const WARMUP = 3;
const REPS = 9;

interface VariantSpec {
  id: string;
  label: string;
  pragmas: string[];
  pageSize?: number;
  schema: "rowid" | "without_rowid";
  covering: boolean;
}

const TUNED_PRAGMAS = [
  "journal_mode = WAL",
  "synchronous = NORMAL",
  "cache_size = -64000",
  "temp_store = MEMORY",
  "mmap_size = 268435456",
];

const VARIANTS: VariantSpec[] = [
  {
    id: "baseline",
    label: "默认 PRAGMA（rollback journal）+ rowid 表 + 唯一索引",
    pragmas: [],
    schema: "rowid",
    covering: false,
  },
  {
    id: "tuned",
    label: "WAL + synchronous=NORMAL + cache_size=-64000 + temp_store=MEMORY + mmap_size=268435456",
    pragmas: TUNED_PRAGMAS,
    schema: "rowid",
    covering: false,
  },
  {
    id: "tuned_page8192",
    label: "tuned + page_size=8192（VACUUM 生效）",
    pragmas: TUNED_PRAGMAS,
    pageSize: 8192,
    schema: "rowid",
    covering: false,
  },
  {
    id: "without_rowid",
    label: "tuned + WITHOUT ROWID，主键 (symbol, interval, ts)",
    pragmas: TUNED_PRAGMAS,
    schema: "without_rowid",
    covering: false,
  },
  {
    id: "covering",
    label: "tuned + 覆盖索引 (symbol, interval, ts, close)",
    pragmas: TUNED_PRAGMAS,
    schema: "rowid",
    covering: true,
  },
];

const POINT_1_SQL =
  "SELECT open, high, low, close, volume FROM candles WHERE symbol = ? AND interval = ? AND ts = ?";
const POINT_250_SQL =
  "SELECT ts, open, high, low, close, volume FROM candles WHERE symbol = ? AND interval = ? AND ts >= ? AND ts <= ? ORDER BY ts";
const RANGE_SQL =
  "SELECT count(*) AS n, sum(close) AS s, sum(close * close) AS ss FROM candles WHERE symbol = ? AND interval = ? AND ts >= ? AND ts <= ?";
const CROSS_SQL =
  "SELECT symbol, close FROM candles WHERE interval = ? AND ts = ? ORDER BY close DESC LIMIT 20";
const COUNT_SQL = "SELECT count(*) FROM candles";

interface QueryBench {
  sql: string;
  params: (string | number)[];
  stats: LatencyStats;
  resultRows: number;
  plan: string[];
}

interface VariantResult {
  id: string;
  label: string;
  schema: string;
  pageSize: number;
  pragmas: Record<string, string>;
  ddlMs: number;
  write: { rows: number; ms: number; rowsPerSec: number };
  vacuumMs: number;
  analyzeMs: number;
  sizes: ReturnType<typeof sizesOf>;
  queries: {
    point1: QueryBench;
    point250: QueryBench;
    range: QueryBench;
    cross: QueryBench;
    countScan: QueryBench;
  };
  openToQueryable: LatencyStats;
}

function applyPragmas(db: DatabaseSync, spec: VariantSpec): void {
  if (spec.pageSize) {
    db.exec(`PRAGMA page_size = ${spec.pageSize}`);
    db.exec("VACUUM");
  }
  for (const pragma of spec.pragmas) db.exec(`PRAGMA ${pragma}`);
}

function readPragmas(db: DatabaseSync): Record<string, string> {
  const names = [
    "journal_mode",
    "synchronous",
    "cache_size",
    "temp_store",
    "mmap_size",
    "page_size",
    "auto_vacuum",
    "journal_size_limit",
  ];
  const applied: Record<string, string> = {};
  for (const name of names) {
    const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    if (row) applied[name] = String(Object.values(row)[0]);
  }
  return applied;
}

function createSchema(db: DatabaseSync, spec: VariantSpec): void {
  const columns = `symbol TEXT NOT NULL, interval TEXT NOT NULL, ts INTEGER NOT NULL,
    open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
    volume REAL NOT NULL DEFAULT 0`;
  if (spec.schema === "without_rowid") {
    db.exec(`CREATE TABLE candles (${columns}, PRIMARY KEY (symbol, interval, ts)) WITHOUT ROWID`);
  } else {
    db.exec(`CREATE TABLE candles (${columns})`);
    db.exec("CREATE UNIQUE INDEX candles_symbol_interval_ts_uq ON candles (symbol, interval, ts)");
    if (spec.covering) {
      db.exec("CREATE INDEX candles_covering_idx ON candles (symbol, interval, ts, close)");
    }
  }
  db.exec("CREATE INDEX candles_interval_ts_idx ON candles (interval, ts)");
}

function insertAll(db: DatabaseSync, dataset: Dataset): number {
  const statement = db.prepare(
    "INSERT INTO candles (symbol, interval, ts, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const started = performance.now();
  db.exec("BEGIN");
  for (let row = 0; row < dataset.rows; row++) {
    statement.run(
      dataset.symbols[dataset.symbolIndex[row] ?? 0] ?? "",
      "1d",
      dataset.ts[row] ?? 0,
      dataset.open[row] ?? 0,
      dataset.high[row] ?? 0,
      dataset.low[row] ?? 0,
      dataset.close[row] ?? 0,
      dataset.volume[row] ?? 0,
    );
  }
  db.exec("COMMIT");
  return performance.now() - started;
}

function timeQuery(
  db: DatabaseSync,
  sql: string,
  params: (string | number)[],
): { stats: LatencyStats; resultRows: number } {
  const statement = db.prepare(sql);
  for (let i = 0; i < WARMUP; i++) statement.all(...params);
  const samples: number[] = [];
  let resultRows = 0;
  for (let i = 0; i < REPS; i++) {
    const started = performance.now();
    const rows = statement.all(...params);
    samples.push(performance.now() - started);
    resultRows = rows.length;
  }
  return { stats: summarize(samples), resultRows };
}

function queryPlan(db: DatabaseSync, sql: string, params: (string | number)[]): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  return rows.map((row) => String((row as Record<string, unknown>).detail ?? ""));
}

function runVariant(
  spec: VariantSpec,
  tmpDir: string,
  dataset: Dataset,
  queryParams: {
    symbol: string;
    pointTs: number;
    rangeStart: number;
    rangeEnd: number;
    fiveYearStart: number;
    fiveYearEnd: number;
    crossTs: number;
  },
): VariantResult {
  const dbPath = join(tmpDir, `${spec.id}.sqlite`);
  const db = new DatabaseSync(dbPath);
  applyPragmas(db, spec);
  const pragmas = readPragmas(db);
  const ddlStarted = performance.now();
  createSchema(db, spec);
  const ddlMs = performance.now() - ddlStarted;
  const writeMs = insertAll(db, dataset);

  // Steady state while open: force a TRUNCATE checkpoint so WAL bytes are not left inflated.
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const openState = sizesOf(dbPath, 0);
  const vacuumStarted = performance.now();
  db.exec("VACUUM");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const vacuumMs = performance.now() - vacuumStarted;
  const afterVacuumBytes = fileBytes(dbPath);
  const sizes = {
    ...openState,
    afterVacuumBytes,
    afterVacuumMiB: bytesToMiB(afterVacuumBytes),
  };

  const analyzeStarted = performance.now();
  db.exec("ANALYZE");
  const analyzeMs = performance.now() - analyzeStarted;

  const bench = (sql: string, params: (string | number)[]): QueryBench => {
    const { stats, resultRows } = timeQuery(db, sql, params);
    return { sql, params, stats, resultRows, plan: queryPlan(db, sql, params) };
  };

  const point1 = bench(POINT_1_SQL, [queryParams.symbol, "1d", queryParams.pointTs]);
  const point250 = bench(POINT_250_SQL, [
    queryParams.symbol,
    "1d",
    queryParams.fiveYearStart,
    queryParams.fiveYearEnd,
  ]);
  const range = bench(RANGE_SQL, [
    queryParams.symbol,
    "1d",
    queryParams.rangeStart,
    queryParams.rangeEnd,
  ]);
  const cross = bench(CROSS_SQL, ["1d", queryParams.crossTs]);
  const countScan = bench(COUNT_SQL, []);

  if (point1.resultRows !== 1) throw new Error(`${spec.id}: point1 returned ${point1.resultRows}`);
  if (point250.resultRows !== 250) {
    throw new Error(`${spec.id}: point250 returned ${point250.resultRows}`);
  }
  if (cross.resultRows !== 20) throw new Error(`${spec.id}: cross returned ${cross.resultRows}`);

  const rangeRow = db
    .prepare(RANGE_SQL)
    .get(queryParams.symbol, "1d", queryParams.rangeStart, queryParams.rangeEnd) as
    | Record<string, number>
    | undefined;
  if (Number(rangeRow?.n) !== 1250) {
    throw new Error(`${spec.id}: range returned ${String(rangeRow?.n)} rows`);
  }

  db.close();

  // Open-to-queryable: reopen the file and run the point query as the first statement.
  const openSamples: number[] = [];
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    const reopened = new DatabaseSync(dbPath);
    const statement = reopened.prepare(POINT_1_SQL);
    statement.get(queryParams.symbol, "1d", queryParams.pointTs);
    openSamples.push(performance.now() - started);
    reopened.close();
  }

  return {
    id: spec.id,
    label: spec.label,
    schema: spec.schema,
    pageSize: Number(pragmas.page_size ?? 0),
    pragmas,
    ddlMs: round(ddlMs, 2),
    write: {
      rows: dataset.rows,
      ms: round(writeMs, 2),
      rowsPerSec: Math.round(dataset.rows / (writeMs / 1000)),
    },
    vacuumMs: round(vacuumMs, 2),
    analyzeMs: round(analyzeMs, 2),
    sizes,
    queries: { point1, point250, range, cross, countScan },
    openToQueryable: summarize(openSamples),
  };
}

const tmpDir = mkdtempSync(join(tmpdir(), "epoch-bench-sqlite-"));
const startedAt = performance.now();
const dataset = generateDataset(SYMBOLS);
const checksums = expectedChecksums(dataset);
const queryParams = {
  symbol: dataset.symbols[Math.floor(SYMBOLS / 2)] ?? "SYM0151",
  pointTs: dataset.days[Math.floor(BARS / 2)] ?? 0,
  rangeStart: dataset.days[Math.floor(BARS * 0.24)] ?? 0,
  rangeEnd: dataset.days[Math.floor(BARS * 0.74) - 1] ?? 0,
  fiveYearStart: dataset.days[1000] ?? 0,
  fiveYearEnd: dataset.days[1249] ?? 0,
  crossTs: dataset.days[Math.floor(BARS / 2)] ?? 0,
};

console.log(
  `[bench:sqlite] node ${process.version}, ${SYMBOLS} symbols x ${BARS} bars = ${TOTAL_ROWS} rows`,
);
console.log(`[bench:sqlite] temp dir ${tmpDir}`);

let sqliteVersion = "unknown";
try {
  const probe = new DatabaseSync(":memory:");
  sqliteVersion = String(
    (probe.prepare("SELECT sqlite_version() AS v").get() as Record<string, unknown> | undefined)
      ?.v ?? "unknown",
  );
  probe.close();

  const variants = VARIANTS.map((spec) => {
    console.log(`[bench:sqlite] variant ${spec.id} ...`);
    const result = runVariant(spec, tmpDir, dataset, queryParams);
    console.log(
      `[bench:sqlite]   total ${result.sizes.totalMiB} MiB, vacuum ${result.sizes.afterVacuumMiB} MiB, write ${result.write.ms} ms (${result.write.rowsPerSec} rows/s)`,
    );
    console.log(
      `[bench:sqlite]   point1 p50 ${result.queries.point1.stats.p50} ms, point250 p50 ${result.queries.point250.stats.p50} ms, range p50 ${result.queries.range.stats.p50} ms, cross p50 ${result.queries.cross.stats.p50} ms, open p50 ${result.openToQueryable.p50} ms`,
    );
    return result;
  });

  // Small database (1 symbol x 2500 bars): open + point-query latency, same tuned schema.
  const smallPath = join(tmpDir, "small.sqlite");
  const tunedSpec = VARIANTS[1];
  if (!tunedSpec) throw new Error("tuned variant spec missing");
  const small = new DatabaseSync(smallPath);
  for (const pragma of TUNED_PRAGMAS) small.exec(`PRAGMA ${pragma}`);
  createSchema(small, tunedSpec);
  const smallDataset = generateDataset(SMALL_SYMBOLS);
  insertAll(small, smallDataset);
  small.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  small.exec("VACUUM");
  small.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  small.exec("ANALYZE");
  small.close();
  const smallSamples: number[] = [];
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    const reopened = new DatabaseSync(smallPath);
    const statement = reopened.prepare(POINT_1_SQL);
    statement.get(smallDataset.symbols[0] ?? "SYM0001", "1d", smallDataset.days[BARS - 1] ?? 0);
    smallSamples.push(performance.now() - started);
    reopened.close();
  }

  const smallResult = {
    rows: smallDataset.rows,
    bytes: fileBytes(smallPath),
    MiB: bytesToMiB(fileBytes(smallPath)),
    walBytes: fileBytes(`${smallPath}-wal`),
    openToQueryable: summarize(smallSamples),
  };
  console.log(
    `[bench:sqlite] small db ${smallResult.MiB} MiB, open+point p50 ${smallResult.openToQueryable.p50} ms`,
  );

  // Empty database (schema only) for packaging estimates.
  const emptyPath = join(tmpDir, "empty.sqlite");
  const empty = new DatabaseSync(emptyPath);
  for (const pragma of TUNED_PRAGMAS) empty.exec(`PRAGMA ${pragma}`);
  createSchema(empty, tunedSpec);
  empty.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  empty.exec("VACUUM");
  empty.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  empty.exec("ANALYZE");
  empty.close();
  const emptyBytes = fileBytes(emptyPath);
  console.log(`[bench:sqlite] empty schema db ${bytesToMiB(emptyBytes)} MiB`);

  // Deterministic equality check between the two engines' datasets is covered by checksums;
  // verify the SQLite query answers against the in-memory dataset here.
  const checkRow = new DatabaseSync(join(tmpDir, "tuned.sqlite"));
  const pointRow = checkRow
    .prepare("SELECT close FROM candles WHERE symbol = ? AND interval = ? AND ts = ?")
    .get(queryParams.symbol, "1d", queryParams.pointTs) as Record<string, number> | undefined;
  const rangeRow = checkRow
    .prepare(
      "SELECT count(*) AS n, sum(close) AS s, sum(close * close) AS ss FROM candles WHERE symbol = ? AND interval = ? AND ts >= ? AND ts <= ?",
    )
    .get(queryParams.symbol, "1d", queryParams.rangeStart, queryParams.rangeEnd) as
    | Record<string, number>
    | undefined;
  const crossRows = checkRow
    .prepare(
      "SELECT symbol, close FROM candles WHERE interval = ? AND ts = ? ORDER BY close DESC LIMIT 1",
    )
    .all("1d", queryParams.crossTs) as Record<string, string | number>[];
  checkRow.close();

  const checks = {
    pointClose: round(Number(pointRow?.close ?? Number.NaN), 6),
    rangeCount: Number(rangeRow?.n ?? -1),
    rangeSum: round(Number(rangeRow?.s ?? Number.NaN), 6),
    rangeSumSq: round(Number(rangeRow?.ss ?? Number.NaN), 6),
    crossTopSymbol: String(crossRows[0]?.symbol ?? ""),
    crossTopClose: round(Number(crossRows[0]?.close ?? Number.NaN), 6),
  };
  const mismatches = [
    Math.abs(checks.pointClose - Number(checksums.pointClose)) > 1e-9
      ? `pointClose ${checks.pointClose} != ${checksums.pointClose}`
      : null,
    checks.rangeCount !== Number(checksums.rangeCount)
      ? `rangeCount ${checks.rangeCount} != ${checksums.rangeCount}`
      : null,
    Math.abs(checks.rangeSum - Number(checksums.rangeSum)) > 1e-6
      ? `rangeSum ${checks.rangeSum} != ${checksums.rangeSum}`
      : null,
    Math.abs(checks.rangeSumSq - Number(checksums.rangeSumSq)) > 1e-6
      ? `rangeSumSq ${checks.rangeSumSq} != ${checksums.rangeSumSq}`
      : null,
    checks.crossTopSymbol !== String(checksums.crossTopSymbol)
      ? `crossTopSymbol ${checks.crossTopSymbol} != ${checksums.crossTopSymbol}`
      : null,
  ].filter((item): item is string => item !== null);
  if (mismatches.length > 0) throw new Error(`dataset checksum mismatch: ${mismatches.join("; ")}`);

  writeSection("sqlite", {
    engine: "node:sqlite (built into Node.js)",
    sqliteVersion,
    api: "DatabaseSync (synchronous, in-process)",
    datasetRows: TOTAL_ROWS,
    pragmasTested: TUNED_PRAGMAS,
    transactionsForLoad: 1,
    checksums,
    checks,
    checksumVerified: true,
    variants,
    smallDatabase: smallResult,
    emptyDatabase: {
      bytes: emptyBytes,
      MiB: bytesToMiB(emptyBytes),
      description: "schema only (table + unique index + interval/ts index), tuned pragmas, no rows",
    },
    notes: [
      "Sizes are measured with wal_checkpoint(TRUNCATE) so WAL bytes reflect steady state; afterVacuum is the file size after VACUUM.",
      "All variants load 750,000 rows inside a single transaction with one prepared INSERT statement.",
      "Query timings are per-call p50/p95 over 9 samples after 3 warm-up calls; timings include statement bind + row materialisation.",
      "The mmap_size pragma is set but node:sqlite may ignore it on some platforms; PRAGMA read-back values are recorded per variant.",
      "Temp directory bench, deleted afterwards; the shared packages/db/.data/epoch directory is never opened.",
    ],
    elapsedMs: round(performance.now() - startedAt, 1),
  });
  console.log(`[bench:sqlite] done in ${round(performance.now() - startedAt, 0)} ms`);
} catch (error) {
  console.error("[bench:sqlite] failed:", error);
  throw error;
} finally {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
    console.log(`[bench:sqlite] removed temp dir ${tmpDir}`);
  } catch (error) {
    console.warn(`[bench:sqlite] temp dir left behind (${tmpDir}): ${String(error)}`);
  }
}
