/**
 * Installing the v2 (`EPOCHD`) day-major daily pack.
 *
 * The v1 install path is covered by `install.test.ts`; these tests pin the magic
 * dispatch (`EPOCHD` → `decodeDailyPack`), the day-major write path (one day,
 * every symbol), idempotence, sidecar cross-checks and v1/v2 coexistence.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { DAILY_MAGIC, PackFormatError } from "@epoch/core/data-packs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LocalDbError } from "../errors";
import { installPack } from "../install";
import { closeLocalDb, openLocalDb } from "../open";
import { dbStats } from "../stats";
import {
  buildDailyPackFile,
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

/** 27 unique A-share codes, the size of the real `cn` universe in the dev DB. */
const DAY = "2026-12-03";
const DAY_TS = dayToMs(DAY);
const CN_SYMBOLS = Array.from(
  { length: 27 },
  (_, index) => `${String(600_000 + index * 7).padStart(6, "0")}.SH`,
);

describe("installPack (v2 day-major)", () => {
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

  it("installs a 27-symbol daily snapshot: 27 rows, correct day/prices/units", () => {
    const pack = buildDailyPackFile(
      dir,
      "daily-cn-2026-12-03.epochpack",
      DAY,
      CN_SYMBOLS.map((symbol, index) => ({
        symbol,
        close: 10 + index,
        volume: 1_000 + index,
      })),
      { asOf: "2026-12-03T23:59:59.999Z", market: "cn" },
    );
    // Sanity: this is a v2 pack, not a v1 accident.
    expect(pack.buffer.toString("latin1", 0, DAILY_MAGIC.length)).toBe(DAILY_MAGIC);

    const now = new Date("2026-12-04T00:00:00.000Z");
    const result = installPack(db, pack.path, { expectedSha256: pack.sha256, now });

    expect(result).toEqual({
      packId: "daily-cn-2026-12-03",
      sha256: pack.sha256,
      bytes: pack.buffer.length,
      asOf: "2026-12-03T23:59:59.999Z",
      symbols: CN_SYMBOLS,
      rows: 27,
      inserted: 27,
      updated: 0,
      skipped: false,
      verified: true,
      instrumentsCreated: 27,
    });

    // One candle per instrument, all on the pack day.
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(27);
    expect(
      rows(
        db,
        `SELECT count(*) AS n, min(c.ts) AS oldest, max(c.ts) AS newest
         FROM candles c JOIN instruments i ON i.id = c.instrument_id`,
      ),
    ).toEqual([{ n: 27, oldest: DAY_TS, newest: DAY_TS }]);

    // Prices are the pack's close (CNY), volume is lots → shares.
    const first = rows(
      db,
      `SELECT c.open, c.high, c.low, c.close, c.volume
       FROM candles c JOIN instruments i ON i.id = c.instrument_id
       WHERE i.symbol = ? AND c.ts = ?`,
      CN_SYMBOLS[0] as string,
      DAY_TS,
    )[0] as Record<string, number>;
    expect(first).toEqual({
      open: 10,
      high: 10.2,
      low: 9.8,
      close: 10,
      volume: 1_000 * 100,
    });

    // Instruments are auto-created from the ticker, like the v1 path.
    const instrument = rows(
      db,
      "SELECT market, exchange, currency, asset_class, lot_size FROM instruments WHERE symbol = ?",
      "600000.SH",
    )[0];
    expect(instrument).toEqual({
      market: "cn",
      exchange: "SH",
      currency: "CNY",
      asset_class: "equity",
      lot_size: 100,
    });

    const recorded = rows(db, "SELECT * FROM local_packs")[0] as Record<string, unknown>;
    expect(recorded).toMatchObject({
      pack_id: "daily-cn-2026-12-03",
      sha256: pack.sha256,
      symbols: JSON.stringify(CN_SYMBOLS),
      as_of: "2026-12-03T23:59:59.999Z",
      row_count: 27,
      bytes: pack.buffer.length,
      installed_at: now.getTime(),
    });
  });

  it("is idempotent: reinstalling the same day pack writes nothing", () => {
    const pack = buildDailyPackFile(
      dir,
      "daily-cn-2026-12-03.epochpack",
      DAY,
      CN_SYMBOLS.slice(0, 5).map((symbol, index) => ({ symbol, close: 10 + index })),
    );
    const first = installPack(db, pack.path, { expectedSha256: pack.sha256 });
    expect(first.skipped).toBe(false);

    const second = installPack(db, pack.path, { expectedSha256: pack.sha256 });
    expect(second).toMatchObject({ rows: 0, inserted: 0, updated: 0, skipped: true });
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(5);
    expect(scalar(db, "SELECT count(*) FROM local_packs")).toBe(1);
    expect(scalar(db, "SELECT count(*) FROM instruments")).toBe(5);
  });

  it("overwrites the same-day bar on force, and a later day appends", () => {
    const first = buildDailyPackFile(dir, "daily-cn-2026-12-03.epochpack", DAY, [
      { symbol: "600519.SH", close: 10 },
    ]);
    installPack(db, first.path, { expectedSha256: first.sha256 });

    const revised = buildDailyPackFile(dir, "daily-cn-2026-12-03-rev.epochpack", DAY, [
      { symbol: "600519.SH", close: 11.5 },
    ]);
    const forced = installPack(db, revised.path, { expectedSha256: revised.sha256 });
    expect(forced).toMatchObject({ rows: 1, inserted: 0, updated: 1, skipped: false });
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(1);
    expect(
      rows(
        db,
        `SELECT c.close FROM candles c JOIN instruments i ON i.id = c.instrument_id
         WHERE i.symbol = ? AND c.ts = ?`,
        "600519.SH",
        DAY_TS,
      )[0],
    ).toEqual({ close: 11.5 });

    const nextDay = "2026-12-04";
    const second = buildDailyPackFile(dir, "daily-cn-2026-12-04.epochpack", nextDay, [
      { symbol: "600519.SH", close: 12 },
    ]);
    const appended = installPack(db, second.path, { expectedSha256: second.sha256 });
    expect(appended).toMatchObject({ rows: 1, inserted: 1, updated: 0 });
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(2);
    expect(scalar(db, "SELECT count(*) FROM instruments")).toBe(1);
    // Three distinct content addresses were installed (day, revised day, next day).
    expect(scalar(db, "SELECT count(*) FROM local_packs")).toBe(3);
  });

  it("installs v1 and v2 packs side by side without interference", () => {
    const v1 = buildPackFile(dir, "base-600519.epochpack", [
      { symbol: "600519.SH", startIso: "2026-11-30", count: 3 },
      { symbol: "000001.SZ", startIso: "2026-11-30", count: 3 },
    ]);
    const v2 = buildDailyPackFile(
      dir,
      "daily-cn-2026-12-03.epochpack",
      DAY,
      [
        { symbol: "600519.SH", close: 20 },
        { symbol: "000001.SZ", close: 30 },
        { symbol: "300750.SZ", close: 40 },
      ],
      { market: "cn" },
    );

    const v1Result = installPack(db, v1.path, { expectedSha256: v1.sha256 });
    const v2Result = installPack(db, v2.path, { expectedSha256: v2.sha256 });

    expect(v1Result).toMatchObject({ rows: 6, inserted: 6, instrumentsCreated: 2 });
    expect(v2Result).toMatchObject({ rows: 3, inserted: 3, instrumentsCreated: 1 });
    // 6 v1 bars + 3 daily bars; the two shared symbols each get one extra day.
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(9);
    expect(scalar(db, "SELECT count(*) FROM instruments")).toBe(3);
    expect(scalar(db, "SELECT count(*) FROM local_packs")).toBe(2);
    expect(dbStats(db)).toMatchObject({ rows: 9, symbols: 3, packs: 2 });

    const perSymbol = rows(
      db,
      `SELECT i.symbol AS symbol, count(*) AS n
       FROM candles c JOIN instruments i ON i.id = c.instrument_id
       GROUP BY i.symbol ORDER BY i.symbol`,
    );
    expect(perSymbol).toEqual([
      { symbol: "000001.SZ", n: 4 },
      { symbol: "300750.SZ", n: 1 },
      { symbol: "600519.SH", n: 4 },
    ]);

    // Reinstalling the v1 pack still skips even though a v2 pack now exists.
    expect(installPack(db, v1.path, { expectedSha256: v1.sha256 }).skipped).toBe(true);
  });

  it("treats an unreadable magic as a format error, not a silent no-op", () => {
    const path = join(dir, "garbage.epochpack");
    writeFileSync(path, Buffer.from("NOTAPACK0123456789"));
    try {
      installPack(db, path, { allowUnverified: true });
      throw new Error("expected the garbage file to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(PackFormatError);
      expect((error as PackFormatError).code).toBe("ERR_PACK_BAD_MAGIC");
    }
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(0);
  });

  it("detects a corrupted v2 header structurally when no hash is available", () => {
    const pack = buildDailyPackFile(dir, "daily-bad-header.epochpack", DAY, [
      { symbol: "600519.SH", close: 10 },
    ]);
    // Offset 20 is inside the header JSON (preamble is 16 B): break its CRC.
    const tamperedPath = tamperPack(pack, dir, "daily-bad-header-copy.epochpack", 20);

    try {
      installPack(db, tamperedPath, { allowUnverified: true });
      throw new Error("expected the corrupted header to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(PackFormatError);
      expect((error as PackFormatError).code).toBe("ERR_PACK_CHECKSUM");
    }
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(0);
    expect(scalar(db, "SELECT count(*) FROM local_packs")).toBe(0);
  });

  it("rejects one tampered v2 payload byte via sha256 and writes nothing", () => {
    const pack = buildDailyPackFile(dir, "daily-tampered.epochpack", DAY, [
      { symbol: "600519.SH", close: 10 },
      { symbol: "000001.SZ", close: 20 },
    ]);
    const tamperedPath = tamperPack(pack, dir, "daily-tampered-bad.epochpack", -1);
    expectLocalDbError(
      () => installPack(db, tamperedPath, { expectedSha256: pack.sha256 }),
      "ERR_PACK_SHA_MISMATCH",
    );
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(0);
  });

  it("verifies a day pack against its .json sidecar and records its packId", () => {
    const pack = buildDailyPackFile(
      dir,
      "daily-cn-2026-12-03.epochpack",
      DAY,
      CN_SYMBOLS.slice(0, 3).map((symbol, index) => ({ symbol, close: 10 + index })),
      { asOf: DAY },
    );
    writeSidecar(pack.path, {
      packId: "daily-cn-2026-12-03",
      format: "epochpack-daily/1",
      formatVersion: 1,
      kind: "daily",
      sha256: pack.sha256,
      symbols: CN_SYMBOLS.slice(0, 3),
      asOf: `${DAY}T00:00:00.000Z`,
      rowCount: 3,
      bytes: pack.buffer.length,
    });

    const result = installPack(db, pack.path);
    expect(result).toMatchObject({
      packId: "daily-cn-2026-12-03",
      verified: true,
      rows: 3,
      asOf: `${DAY}T00:00:00.000Z`,
    });

    const stale = buildDailyPackFile(dir, "daily-stale.epochpack", DAY, [
      { symbol: "000001.SZ", close: 10 },
    ]);
    writeSidecar(stale.path, { rowCount: 2 });
    expectLocalDbError(
      () => installPack(db, stale.path, { allowUnverified: true }),
      "ERR_PACK_SIDECAR",
    );
  });

  it("installs prevClose-carrying packs (the column is not persisted, rows are)", () => {
    const pack = buildDailyPackFile(dir, "daily-prevclose.epochpack", DAY, [
      { symbol: "600519.SH", close: 10, prevClose: 9.5 },
      { symbol: "000001.SZ", close: 20 },
    ]);
    const result = installPack(db, pack.path, { expectedSha256: pack.sha256 });
    expect(result.rows).toBe(2);
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(2);
  });
});
