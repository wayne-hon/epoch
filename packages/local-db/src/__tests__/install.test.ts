import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { PackFormatError } from "@epoch/core/data-packs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LocalDbError } from "../errors";
import { installPack } from "../install";
import { closeLocalDb, openLocalDb } from "../open";
import { dbStats } from "../stats";
import {
  buildPackFile,
  dayToMs,
  makeTempDir,
  removeTempDir,
  tamperPack,
  writeSidecar,
} from "./helpers";

function rows(
  db: DatabaseSync,
  sql: string,
  ...params: Array<string | number>
): Array<Record<string, unknown>> {
  return db
    .prepare(sql)
    .all(...params)
    .map((row) => ({ ...row }));
}

function scalar(db: DatabaseSync, sql: string, ...params: Array<string | number>): unknown {
  const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : Object.values(row)[0];
}

function expectLocalDbError(fn: () => unknown, code: string): LocalDbError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(LocalDbError);
    expect((error as LocalDbError).code).toBe(code);
    return error as LocalDbError;
  }
  throw new Error(`expected LocalDbError(${code}) but nothing was thrown`);
}

describe("installPack", () => {
  let dir: string;
  let db: DatabaseSync;

  beforeEach(() => {
    dir = makeTempDir();
    db = openLocalDb();
  });

  afterEach(() => {
    closeLocalDb(db);
    removeTempDir(dir);
  });

  it("installs two symbols × 300 bars and maps metadata/units correctly", () => {
    const pack = buildPackFile(dir, "two-symbols.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
      { symbol: "000001.SZ", startIso: "2025-01-01", count: 300 },
    ]);
    const now = new Date("2026-12-03T00:00:00.000Z");

    const result = installPack(db, pack.path, { expectedSha256: pack.sha256, now });

    expect(result).toEqual({
      packId: "two-symbols",
      sha256: pack.sha256,
      bytes: pack.buffer.length,
      asOf: null,
      symbols: ["600519.SH", "000001.SZ"],
      rows: 600,
      inserted: 600,
      updated: 0,
      skipped: false,
      verified: true,
      instrumentsCreated: 2,
    });

    const perSymbol = rows(
      db,
      `SELECT i.symbol AS symbol, count(*) AS n, min(c.ts) AS oldest, max(c.ts) AS newest
       FROM candles c JOIN instruments i ON i.id = c.instrument_id
       GROUP BY i.symbol ORDER BY i.symbol`,
    );
    expect(perSymbol).toEqual([
      {
        symbol: "000001.SZ",
        n: 300,
        oldest: dayToMs("2025-01-01"),
        newest: dayToMs("2025-01-01") + 299 * 86_400_000,
      },
      {
        symbol: "600519.SH",
        n: 300,
        oldest: dayToMs("2025-01-01"),
        newest: dayToMs("2025-01-01") + 299 * 86_400_000,
      },
    ]);

    const instrument = rows(
      db,
      "SELECT name, market, exchange, currency, asset_class, lot_size FROM instruments WHERE symbol = ?",
      "600519.SH",
    )[0];
    expect(instrument).toEqual({
      name: "600519.SH",
      market: "cn",
      exchange: "SH",
      currency: "CNY",
      asset_class: "equity",
      lot_size: 100,
    });

    // Pack volume is lots (手); candles.volume is shares.
    const bar = rows(
      db,
      `SELECT c.open, c.high, c.low, c.close, c.volume
       FROM candles c JOIN instruments i ON i.id = c.instrument_id
       WHERE i.symbol = ? AND c.ts = ?`,
      "600519.SH",
      dayToMs("2025-01-01"),
    )[0] as Record<string, number>;
    expect(bar.close).toBeCloseTo(10, 6);
    expect(bar.volume).toBe(1000 * 100);

    const recorded = rows(db, "SELECT * FROM local_packs")[0] as Record<string, unknown>;
    expect(recorded).toMatchObject({
      pack_id: "two-symbols",
      sha256: pack.sha256,
      symbols: JSON.stringify(["600519.SH", "000001.SZ"]),
      as_of: null,
      row_count: 600,
      bytes: pack.buffer.length,
      installed_at: now.getTime(),
    });
  });

  it("is idempotent: reinstalling the same content address writes nothing", () => {
    const pack = buildPackFile(dir, "idem.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
    ]);
    const first = installPack(db, pack.path, { expectedSha256: pack.sha256 });
    expect(first.skipped).toBe(false);

    const second = installPack(db, pack.path, { expectedSha256: pack.sha256 });
    expect(second).toEqual({
      packId: "idem",
      sha256: pack.sha256,
      bytes: pack.buffer.length,
      asOf: null,
      symbols: ["600519.SH"],
      rows: 0,
      inserted: 0,
      updated: 0,
      skipped: true,
      verified: true,
      instrumentsCreated: 0,
    });
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(300);
    expect(scalar(db, "SELECT count(*) FROM local_packs")).toBe(1);
    expect(scalar(db, "SELECT count(*) FROM instruments")).toBe(1);
  });

  it("merges an overlapping incremental pack (inserted/updated split)", () => {
    const initial = buildPackFile(dir, "base.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
      { symbol: "000001.SZ", startIso: "2025-01-01", count: 300 },
    ]);
    installPack(db, initial.path, { expectedSha256: initial.sha256 });

    const increment = buildPackFile(
      dir,
      "increment.epochpack",
      [
        {
          symbol: "600519.SH",
          startIso: "2025-04-11",
          count: 300,
          price: (index) => 20 + index / 100,
        },
        {
          symbol: "000001.SZ",
          startIso: "2025-04-11",
          count: 300,
          price: (index) => 30 + index / 100,
        },
      ],
      { asOf: "2026-12-03" },
    );

    const result = installPack(db, increment.path, { expectedSha256: increment.sha256 });

    // 200 overlapping days per symbol are updates, 100 are new inserts.
    expect(result.inserted).toBe(200);
    expect(result.updated).toBe(400);
    expect(result.rows).toBe(600);
    expect(result.asOf).toBe("2026-12-03T00:00:00.000Z");
    // 300 initial days + 100 new days per symbol.
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(800);

    const overlappingBar = rows(
      db,
      `SELECT c.close FROM candles c JOIN instruments i ON i.id = c.instrument_id
       WHERE i.symbol = ? AND c.ts = ?`,
      "600519.SH",
      dayToMs("2025-04-11"),
    )[0] as { close: number };
    expect(overlappingBar.close).toBeCloseTo(20, 6);

    const untouchedBar = rows(
      db,
      `SELECT c.close FROM candles c JOIN instruments i ON i.id = c.instrument_id
       WHERE i.symbol = ? AND c.ts = ?`,
      "600519.SH",
      dayToMs("2025-01-01"),
    )[0] as { close: number };
    expect(untouchedBar.close).toBeCloseTo(10, 6);
  });

  it("force reinstalls recorded content and refreshes local_packs", () => {
    const pack = buildPackFile(dir, "force.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
    ]);
    installPack(db, pack.path, { expectedSha256: pack.sha256, now: 1_000 });

    const forced = installPack(db, pack.path, {
      expectedSha256: pack.sha256,
      force: true,
      now: 2_000,
    });
    expect(forced.skipped).toBe(false);
    expect(forced.inserted).toBe(0);
    expect(forced.updated).toBe(300);
    expect(scalar(db, "SELECT count(*) FROM local_packs")).toBe(1);
    expect(scalar(db, "SELECT installed_at FROM local_packs")).toBe(2_000);
  });

  it("rejects one tampered payload byte via sha256 and writes nothing", () => {
    const pack = buildPackFile(dir, "tampered.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
    ]);
    const tamperedPath = tamperPack(pack, dir, "tampered-bad.epochpack", -1);

    const error = expectLocalDbError(
      () => installPack(db, tamperedPath, { expectedSha256: pack.sha256 }),
      "ERR_PACK_SHA_MISMATCH",
    );
    expect(error.message).toContain("sha256");
    expect(error.message).toContain(pack.sha256);
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(0);
    expect(scalar(db, "SELECT count(*) FROM local_packs")).toBe(0);
    expect(scalar(db, "SELECT count(*) FROM instruments")).toBe(0);
  });

  it("rejects a tampered header structurally when no hash is available", () => {
    const pack = buildPackFile(dir, "header.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
    ]);
    const tamperedPath = tamperPack(pack, dir, "header-bad.epochpack", 20);

    try {
      installPack(db, tamperedPath, { allowUnverified: true });
      throw new Error("expected the corrupted header to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(PackFormatError);
      expect((error as PackFormatError).code).toBe("ERR_PACK_CHECKSUM");
    }
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(0);
  });

  it("refuses to install a pack with no trusted hash by default", () => {
    const pack = buildPackFile(dir, "unverified.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
    ]);
    expectLocalDbError(() => installPack(db, pack.path), "ERR_PACK_UNVERIFIED");
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(0);
  });

  it("verifies downloads against the .json sidecar", () => {
    const pack = buildPackFile(
      dir,
      "sidecar.epochpack",
      [{ symbol: "600519.SH", startIso: "2025-01-01", count: 300 }],
      { asOf: "2026-12-03" },
    );
    writeSidecar(pack.path, {
      packId: "600519.SH-2025",
      sha256: pack.sha256,
      symbols: ["600519.SH"],
      asOf: "2026-12-03",
      rowCount: 300,
      bytes: pack.buffer.length,
      formatVersion: 1,
    });

    const result = installPack(db, pack.path);
    expect(result.packId).toBe("600519.SH-2025");
    expect(result.verified).toBe(true);
    expect(result.rows).toBe(300);
    expect(result.asOf).toBe("2026-12-03T00:00:00.000Z");
  });

  it("rejects a stale sidecar and an inconsistent sidecar", () => {
    const pack = buildPackFile(dir, "stale.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
    ]);
    writeSidecar(pack.path, {
      sha256: pack.sha256,
      symbols: ["600519.SH"],
      rowCount: 300,
      bytes: pack.buffer.length,
    });
    const tamperedPath = tamperPack(pack, dir, "stale.epochpack", -1);
    expectLocalDbError(() => installPack(db, tamperedPath), "ERR_PACK_SHA_MISMATCH");

    const inconsistent = buildPackFile(dir, "inconsistent.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
    ]);
    writeSidecar(inconsistent.path, { sha256: inconsistent.sha256, rowCount: 999 });
    expectLocalDbError(() => installPack(db, inconsistent.path), "ERR_PACK_SIDECAR");

    const malformed = buildPackFile(dir, "malformed.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
    ]);
    writeFileSync(malformed.path.replace(/\.epochpack$/, ".json"), "{not json");
    expectLocalDbError(() => installPack(db, malformed.path), "ERR_PACK_SIDECAR");

    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(0);
  });

  it("tags pack-created instruments with source='pack' when the column exists", () => {
    db.exec("ALTER TABLE instruments ADD COLUMN source text");
    const pack = buildPackFile(dir, "source.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 30 },
      { symbol: "00700.HK", startIso: "2025-01-01", count: 30 },
    ]);
    installPack(db, pack.path, { expectedSha256: pack.sha256 });

    expect(
      rows(db, "SELECT symbol, source FROM instruments ORDER BY symbol").map((row) => row.source),
    ).toEqual(["pack", "pack"]);
    const hk = rows(db, "SELECT market, currency FROM instruments WHERE symbol = ?", "00700.HK")[0];
    expect(hk).toEqual({ market: "hk", currency: "HKD" });
  });

  it("never overwrites richer instrument metadata that already exists", () => {
    db.prepare(
      `INSERT INTO instruments (id, symbol, name, market, exchange, currency, asset_class)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("existing-1", "600519.SH", "贵州茅台", "cn", "SH", "CNY", "equity");

    const pack = buildPackFile(dir, "existing.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 30 },
      { symbol: "000001.SZ", startIso: "2025-01-01", count: 30 },
    ]);
    const result = installPack(db, pack.path, { expectedSha256: pack.sha256 });

    expect(result.instrumentsCreated).toBe(1);
    const kept = rows(db, "SELECT id, name FROM instruments WHERE symbol = ?", "600519.SH")[0];
    expect(kept).toEqual({ id: "existing-1", name: "贵州茅台" });
  });

  it("derives packId from the file stem when no sidecar is present", () => {
    const pack = buildPackFile(dir, "600519.SH-2018-2025.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 10 },
    ]);
    const result = installPack(db, pack.path, { expectedSha256: pack.sha256 });
    expect(result.packId).toBe("600519.SH-2018-2025");
  });

  it("rolls the whole install back when a write fails mid-transaction", () => {
    const pack = buildPackFile(dir, "atomic.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
      { symbol: "000001.SZ", startIso: "2026-01-01", count: 300 },
    ]);
    // Fail on the second symbol's first bar: instruments and the first
    // symbol's bars have already been written when the trigger aborts.
    db.exec(
      `CREATE TRIGGER fail_mid_install BEFORE INSERT ON candles
       WHEN NEW.ts = ${dayToMs("2026-01-01")}
       BEGIN SELECT RAISE(ABORT, 'simulated disk failure'); END`,
    );

    expect(() => installPack(db, pack.path, { expectedSha256: pack.sha256 })).toThrow(
      /simulated disk failure/,
    );
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(0);
    expect(scalar(db, "SELECT count(*) FROM instruments")).toBe(0);
    expect(scalar(db, "SELECT count(*) FROM local_packs")).toBe(0);
    expect(dbStats(db)).toMatchObject({ rows: 0, symbols: 0, packs: 0 });
  });

  it("installs into a file database and stays idempotent across reopen", () => {
    const dbPath = join(dir, "local.sqlite");
    const pack = buildPackFile(dir, "persisted.epochpack", [
      { symbol: "600519.SH", startIso: "2025-01-01", count: 300 },
    ]);

    const first = openLocalDb(dbPath);
    try {
      installPack(first, pack.path, { expectedSha256: pack.sha256 });
    } finally {
      closeLocalDb(first);
    }

    const second = openLocalDb(dbPath);
    try {
      expect(dbStats(second)).toMatchObject({ rows: 300, symbols: 1, packs: 1 });
      const again = installPack(second, pack.path, { expectedSha256: pack.sha256 });
      expect(again.skipped).toBe(true);
      expect(scalar(second, "SELECT count(*) FROM candles")).toBe(300);
    } finally {
      closeLocalDb(second);
    }
  });
});
