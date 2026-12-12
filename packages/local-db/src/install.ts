/**
 * Installing a `.epochpack` into the edge database.
 *
 * Two container formats are accepted, dispatched by file magic:
 *
 * - `EPOCHP` (v1, symbol-chunked) — history and universe packs. Bars are
 *   decoded one symbol chunk at a time, so installing a market pack never holds
 *   the whole history in memory.
 * - `EPOCHD` (v2, day-major) — daily snapshot packs. The whole file is one day,
 *   so every bar is decoded once and written in the same transaction.
 *
 * The install is the trust boundary: bytes arrive from a CDN, get verified
 * against a manifest SHA-256 (content address), are decoded, and only then are
 * rows written — inside one transaction, with prepared statements. A pack that
 * fails verification or fails to parse leaves the database byte-for-byte
 * unchanged; a pack installed twice is a no-op record, not a duplicate write.
 *
 * Volume units: `.epochpack` stores volume in lots (手) as a uint32, while the
 * `candles` table (shared with the server) stores shares. An install multiplies
 * by 100, and `packs:build` divides again when reading the table back.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";

import {
  DAILY_MAGIC,
  DAILY_PACK_VERSION,
  type DailyPack,
  decodeDailyPack,
  decodePack,
  type Pack,
  packMatchesSha256,
  packSha256,
} from "@epoch/core/data-packs";

import { LocalDbError } from "./errors.ts";
import { inferInstrument, instrumentColumns } from "./instruments.ts";
import { assertLocalSchema } from "./open.ts";

/** Epoch milliseconds per UTC day; `candles.ts` stores epoch ms. */
const MS_PER_DAY = 86_400_000;

/** Pack volume unit is lots (手); the shared candles table stores shares. */
const LOTS_TO_SHARES = 100;

/** Every pack format is day-resolution only, so every installed bar is a daily bar. */
export const PACK_CANDLE_INTERVAL = "1d";

/** Sidecar JSON written by `packs:build` next to the pack file. */
export interface PackSidecar {
  packId?: string;
  sha256?: string;
  symbols?: string[];
  asOf?: string | null;
  rowCount?: number;
  bytes?: number;
  formatVersion?: number;
}

export interface InstallPackOptions {
  /** Trusted hash from the manifest; overrides the sidecar. */
  expectedSha256?: string;
  /** Logical pack id; defaults to sidecar `packId`, then the file stem. */
  packId?: string;
  /** Read the `<name>.json` sidecar next to the pack (default `true`). */
  sidecar?: boolean;
  /** Reinstall even when this content address is already recorded. */
  force?: boolean;
  /** Accept a structurally valid pack with no trusted hash (local builds only). */
  allowUnverified?: boolean;
  /** Timestamp recorded as `local_packs.installed_at`; injectable for tests. */
  now?: Date | number;
}

export interface InstallPackResult {
  /** Logical pack id (`600519.SH-2018-2025` by default). */
  packId: string;
  /** SHA-256 of the exact bytes that were installed (content address). */
  sha256: string;
  /** Size of the pack file in bytes. */
  bytes: number;
  /** PIT marker from the pack header, `null` when the pack carries none. */
  asOf: string | null;
  /** Symbols the pack carries (also recorded in `local_packs.symbols`). */
  symbols: string[];
  /** Bars written by this call; `0` when the install was skipped. */
  rows: number;
  /** Bars whose `(instrument_id, interval, ts)` key did not exist yet. */
  inserted: number;
  /** Bars whose key existed and whose OHLCV was overwritten. */
  updated: number;
  /** `true` when this content address was already installed and nothing was written. */
  skipped: boolean;
  /** `true` when the bytes were checked against a trusted SHA-256. */
  verified: boolean;
  /** `instruments` rows created for symbols the edge did not know. */
  instrumentsCreated: number;
}

interface Statements {
  selectInstrumentId: StatementSync;
  insertInstrument: StatementSync;
  upsertCandle: StatementSync;
  upsertPack: StatementSync;
  findPackBySha: StatementSync;
  countCandles: StatementSync;
  countInstruments: StatementSync;
}

interface LocalPackRow {
  pack_id?: string;
  sha256?: string;
  symbols?: string;
  as_of?: string | null;
  row_count?: number;
  bytes?: number;
}

function toEpochMs(value: Date | number | undefined): number {
  if (value === undefined) return Date.now();
  const ms = value instanceof Date ? value.getTime() : value;
  if (!Number.isFinite(ms)) {
    throw new LocalDbError("ERR_LOCAL_INPUT", `now must be a valid date, got ${String(value)}`);
  }
  return Math.trunc(ms);
}

function sha256PatternOk(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(value.trim());
}

/** Candidate sidecar paths, most specific first (`name.json`, then `name.epochpack.json`). */
function sidecarCandidates(filePath: string): string[] {
  const stripped = filePath.replace(/\.epochpack$/i, "");
  return stripped === filePath ? [`${filePath}.json`] : [`${stripped}.json`, `${filePath}.json`];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Array.isArray(value) === false;
}

function readSidecar(filePath: string): { path: string; data: PackSidecar } | null {
  for (const candidate of sidecarCandidates(filePath)) {
    let text: string;
    try {
      text = readFileSync(candidate, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new LocalDbError("ERR_LOCAL_IO", `cannot read pack sidecar "${candidate}"`, {
        cause: error,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new LocalDbError(
        "ERR_PACK_SIDECAR",
        `pack sidecar "${candidate}" is not valid JSON: ${(cause as Error).message}`,
        { cause },
      );
    }
    if (!isRecord(parsed)) {
      throw new LocalDbError(
        "ERR_PACK_SIDECAR",
        `pack sidecar "${candidate}" must be a JSON object`,
      );
    }
    return { path: candidate, data: parsed as PackSidecar };
  }
  return null;
}

/**
 * The sidecar-facing facts both container formats expose, so the manifest
 * cross-check does not need to know which layout the bytes use.
 */
interface PackFacts {
  version: number;
  rowCount: number;
  asOf: string | null;
  symbols: readonly string[];
}

/** Validate sidecar field types and cross-check the ones that describe the file. */
function validateSidecar(
  sidecar: { path: string; data: PackSidecar },
  pack: PackFacts,
  bytes: number,
): void {
  const { data, path } = sidecar;
  const fail = (detail: string): never => {
    throw new LocalDbError(
      "ERR_PACK_SIDECAR",
      `pack sidecar "${path}" disagrees with the pack: ${detail}`,
    );
  };

  if (data.sha256 !== undefined && !sha256PatternOk(String(data.sha256))) {
    fail(`sha256 ${JSON.stringify(data.sha256)} is not a lowercase/uppercase hex SHA-256`);
  }
  if (data.packId !== undefined && (typeof data.packId !== "string" || data.packId.length === 0)) {
    fail("packId must be a non-empty string");
  }
  if (data.rowCount !== undefined) {
    if (!Number.isInteger(data.rowCount) || data.rowCount < 0) {
      fail(`rowCount ${String(data.rowCount)} must be a non-negative integer`);
    }
    if (data.rowCount !== pack.rowCount) {
      fail(`rowCount ${data.rowCount} but the pack header says ${pack.rowCount}`);
    }
  }
  if (data.bytes !== undefined) {
    if (!Number.isInteger(data.bytes) || data.bytes < 0) {
      fail(`bytes ${String(data.bytes)} must be a non-negative integer`);
    }
    if (data.bytes !== bytes) {
      fail(`bytes ${data.bytes} but the file is ${bytes} B (truncated download?)`);
    }
  }
  if (data.formatVersion !== undefined && data.formatVersion !== pack.version) {
    fail(`formatVersion ${String(data.formatVersion)} but the pack header says ${pack.version}`);
  }
  if (data.symbols !== undefined) {
    if (!Array.isArray(data.symbols) || data.symbols.length === 0) {
      fail("symbols must be a non-empty array of symbol strings");
    }
    const expected = new Set(pack.symbols);
    const listed = data.symbols as string[];
    const sameSet =
      listed.length === expected.size && listed.every((symbol) => expected.has(String(symbol)));
    if (!sameSet) {
      fail(
        `symbols ${JSON.stringify(listed)} but the pack header carries ${JSON.stringify(pack.symbols)}`,
      );
    }
  }
  if (data.asOf !== undefined && data.asOf !== null) {
    const sidecarAsOf = new Date(String(data.asOf)).getTime();
    const headerAsOf = pack.asOf === null ? null : new Date(pack.asOf).getTime();
    const sameInstant =
      !Number.isNaN(sidecarAsOf) && headerAsOf !== null && sidecarAsOf === headerAsOf;
    if (!sameInstant && data.asOf !== pack.asOf) {
      fail(
        `asOf ${JSON.stringify(data.asOf)} but the pack header says ${JSON.stringify(pack.asOf)}`,
      );
    }
  }
}

/** `600519.SH-2018-2025.epochpack` → `600519.SH-2018-2025`. */
function inferPackId(filePath: string): string {
  const stem = basename(filePath).replace(/\.(epochpack|json)$/i, "");
  return stem.length > 0 ? stem : "pack";
}

function prepareStatements(db: DatabaseSync): Statements {
  const columns = instrumentColumns(db);
  const extraColumns = columns.has("source") ? ", source" : "";
  const extraValues = columns.has("source") ? ", 'pack'" : "";

  return {
    selectInstrumentId: db.prepare("SELECT id FROM instruments WHERE symbol = ? LIMIT 1"),
    insertInstrument: db.prepare(
      `INSERT INTO instruments (id, symbol, name, market, exchange, currency, asset_class,
         lot_size, created_at, updated_at${extraColumns})
       VALUES (?, ?, ?, ?, ?, ?, 'equity', ?, ?, ?${extraValues})
       ON CONFLICT (symbol) DO NOTHING`,
    ),
    upsertCandle: db.prepare(
      `INSERT INTO candles (instrument_id, interval, ts, open, high, low, close, volume)
       VALUES (?, '${PACK_CANDLE_INTERVAL}', ?, ?, ?, ?, ?, ?)
       ON CONFLICT (instrument_id, interval, ts) DO UPDATE SET
         open = excluded.open,
         high = excluded.high,
         low = excluded.low,
         close = excluded.close,
         volume = excluded.volume`,
    ),
    upsertPack: db.prepare(
      `INSERT INTO local_packs (pack_id, sha256, symbols, as_of, row_count, bytes, installed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (pack_id) DO UPDATE SET
         sha256 = excluded.sha256,
         symbols = excluded.symbols,
         as_of = excluded.as_of,
         row_count = excluded.row_count,
         bytes = excluded.bytes,
         installed_at = excluded.installed_at`,
    ),
    findPackBySha: db.prepare(
      "SELECT pack_id, sha256, symbols, as_of, row_count, bytes FROM local_packs WHERE sha256 = ? LIMIT 1",
    ),
    countCandles: db.prepare("SELECT count(*) AS n FROM candles"),
    countInstruments: db.prepare("SELECT count(*) AS n FROM instruments"),
  };
}

function count(statement: StatementSync): number {
  const row = statement.get() as { n?: number | bigint } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Installs one `.epochpack` file into the edge database.
 *
 * Order of operations — each step is a gate, and no step after the transaction
 * starts can leave partial data:
 *
 * 1. read the file and its optional `.json` sidecar;
 * 2. verify SHA-256 against `expectedSha256` / sidecar (fail-closed by default);
 * 3. dispatch on the file magic and parse + validate the container header
 *    (`decodePack` for `EPOCHP`, `decodeDailyPack` for `EPOCHD`);
 * 4. cross-check sidecar fields against the header;
 * 5. skip when this content address is already recorded (`force` overrides);
 * 6. in one `BEGIN IMMEDIATE` transaction: ensure instruments, upsert bars,
 *    record the pack, commit — rollback on any error.
 *
 * @throws {LocalDbError} `ERR_PACK_SHA_MISMATCH` / `ERR_PACK_UNVERIFIED` /
 * `ERR_PACK_SIDECAR` / `ERR_LOCAL_IO` / `ERR_LOCAL_INPUT`.
 * @throws {PackFormatError} when the bytes are not a valid pack.
 */
export function installPack(
  db: DatabaseSync,
  filePath: string,
  options: InstallPackOptions = {},
): InstallPackResult {
  const absolutePath = resolve(filePath);
  assertLocalSchema(db);

  let buffer: Buffer;
  try {
    buffer = readFileSync(absolutePath);
  } catch (cause) {
    throw new LocalDbError("ERR_LOCAL_IO", `cannot read pack file "${absolutePath}"`, { cause });
  }

  const sha256 = packSha256(buffer);
  const sidecar = options.sidecar === false ? null : readSidecar(absolutePath);

  const rawExpected = options.expectedSha256 ?? sidecar?.data.sha256;
  if (rawExpected !== undefined && !sha256PatternOk(String(rawExpected))) {
    const message = `expected sha256 ${JSON.stringify(rawExpected)} is not a hex SHA-256`;
    throw new LocalDbError(
      options.expectedSha256 !== undefined ? "ERR_LOCAL_INPUT" : "ERR_PACK_SIDECAR",
      message,
    );
  }
  const expectedSha256 =
    rawExpected === undefined ? null : String(rawExpected).trim().toLowerCase();
  const verified = expectedSha256 !== null;
  if (verified && !packMatchesSha256(buffer, expectedSha256 as string)) {
    throw new LocalDbError(
      "ERR_PACK_SHA_MISMATCH",
      `pack "${basename(absolutePath)}" failed sha256 verification: expected ${expectedSha256}, got ${sha256}. The download is corrupt or the manifest is stale; nothing was written.`,
    );
  }
  if (!verified && options.allowUnverified !== true) {
    throw new LocalDbError(
      "ERR_PACK_UNVERIFIED",
      `pack "${basename(absolutePath)}" has no trusted sha256: pass expectedSha256 or keep ${sidecarCandidates(absolutePath)[0]} next to it (allowUnverified: true is for locally built packs only)`,
    );
  }

  // Dispatch by magic: a v1 pack is symbol-chunked and can be decoded one symbol
  // at a time; a v2 pack is one day and is decoded once. Any other magic goes to
  // `decodePack` so the error message stays the canonical "not an .epochpack".
  const magic = buffer.toString("latin1", 0, Math.min(8, buffer.length));
  const dailyPack: DailyPack | null = magic.startsWith(DAILY_MAGIC)
    ? decodeDailyPack(buffer)
    : null;
  const symbolPack: Pack | null = dailyPack === null ? decodePack(buffer) : null;
  const symbols =
    dailyPack === null
      ? [...(symbolPack as Pack).symbols]
      : dailyPack.symbols.map((symbol) => symbol.code);
  const facts: PackFacts =
    dailyPack === null
      ? {
          version: (symbolPack as Pack).header.version,
          rowCount: (symbolPack as Pack).rowCount,
          asOf: (symbolPack as Pack).header.asOf,
          symbols,
        }
      : {
          // The daily container's version lives in the preamble and its header
          // `format` string (`epochpacks-daily/1`), not as a JSON field.
          version: DAILY_PACK_VERSION,
          rowCount: dailyPack.rowCount,
          asOf: dailyPack.header.asOf,
          symbols,
        };
  if (sidecar !== null) validateSidecar(sidecar, facts, buffer.length);

  const statements = prepareStatements(db);
  const installedAt = toEpochMs(options.now);
  const packId = options.packId ?? sidecar?.data.packId ?? inferPackId(absolutePath);
  if (typeof packId !== "string" || packId.length === 0) {
    throw new LocalDbError("ERR_LOCAL_INPUT", "packId must be a non-empty string");
  }

  if (options.force !== true) {
    const existing = statements.findPackBySha.get(sha256) as LocalPackRow | undefined;
    if (existing !== undefined) {
      let recordedSymbols: string[] = symbols;
      try {
        recordedSymbols = JSON.parse(String(existing.symbols)) as string[];
      } catch {
        // A corrupted bookkeeping row must not block the idempotent path.
      }
      return {
        packId: String(existing.pack_id ?? packId),
        sha256,
        bytes: Number(existing.bytes ?? buffer.length),
        asOf: existing.as_of ?? null,
        symbols: recordedSymbols,
        rows: 0,
        inserted: 0,
        updated: 0,
        skipped: true,
        verified,
        instrumentsCreated: 0,
      };
    }
  }

  const candlesBefore = count(statements.countCandles);
  const instrumentsBefore = count(statements.countInstruments);
  let rowsWritten = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    if (dailyPack === null) {
      // v1: one chunk per symbol; only the chunk of the symbol being written is
      // ever decompressed, so a market pack install stays memory-bounded.
      for (let symbolId = 0; symbolId < symbols.length; symbolId += 1) {
        const symbol = symbols[symbolId] as string;
        const instrumentId = ensureInstrument(statements, symbol, installedAt);
        for (const bar of (symbolPack as Pack).readSymbolBars(symbolId)) {
          writeBar(statements, instrumentId, bar);
          rowsWritten += 1;
        }
      }
    } else {
      // v2: one day, one global column set. Create every instrument in the
      // symbol table first (a day pack's table is the instruments it covers),
      // then decode the columns once and stream the rows.
      const instrumentIds = new Array<string>(symbols.length);
      for (let symbolId = 0; symbolId < symbols.length; symbolId += 1) {
        instrumentIds[symbolId] = ensureInstrument(
          statements,
          symbols[symbolId] as string,
          installedAt,
        );
      }
      for (const bar of dailyPack.readAllBars()) {
        writeBar(statements, instrumentIds[bar.symbolId] as string, bar);
        rowsWritten += 1;
      }
    }

    statements.upsertPack.run(
      packId,
      sha256,
      JSON.stringify(symbols),
      facts.asOf,
      rowsWritten,
      buffer.length,
      installedAt,
    );
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ROLLBACK can itself fail if SQLite already aborted the transaction;
      // the original error is the one worth reporting.
    }
    throw error;
  }

  const candlesAfter = count(statements.countCandles);
  const inserted = Math.max(0, candlesAfter - candlesBefore);
  return {
    packId,
    sha256,
    bytes: buffer.length,
    asOf: facts.asOf,
    symbols,
    rows: rowsWritten,
    inserted,
    updated: Math.max(0, rowsWritten - inserted),
    skipped: false,
    verified,
    instrumentsCreated: Math.max(0, count(statements.countInstruments) - instrumentsBefore),
  };
}

/** One bar in pack units: prices quote currency, volume lots (手). */
interface WritableBar {
  tsDay: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function writeBar(statements: Statements, instrumentId: string, bar: WritableBar): void {
  statements.upsertCandle.run(
    instrumentId,
    bar.tsDay * MS_PER_DAY,
    bar.open,
    bar.high,
    bar.low,
    bar.close,
    Math.round(bar.volume * LOTS_TO_SHARES),
  );
}

/** Find or create the `instruments` row for `symbol`; returns its id. */
function ensureInstrument(statements: Statements, symbol: string, installedAt: number): string {
  const existing = readInstrumentId(statements, symbol);
  if (existing !== null) return existing;
  const metadata = inferInstrument(symbol);
  statements.insertInstrument.run(
    randomUUID(),
    symbol,
    symbol,
    metadata.market,
    metadata.exchange,
    metadata.currency,
    metadata.lotSize,
    installedAt,
    installedAt,
  );
  const created = readInstrumentId(statements, symbol);
  if (created === null) {
    throw new LocalDbError(
      "ERR_LOCAL_SCHEMA",
      `could not create an instruments row for "${symbol}"`,
    );
  }
  return created;
}

function readInstrumentId(statements: Statements, symbol: string): string | null {
  const row = statements.selectInstrumentId.get(symbol) as { id?: string } | undefined;
  return row?.id ?? null;
}
