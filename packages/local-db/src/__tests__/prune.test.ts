import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LocalDbError } from "../errors";
import { installPack } from "../install";
import { closeLocalDb, openLocalDb } from "../open";
import { pruneHotWindow } from "../prune";
import { dbStats } from "../stats";
import { type BuiltPack, buildPackFile, dayToMs, makeTempDir, removeTempDir } from "./helpers";

const NOW = new Date("2026-12-03T12:00:00.000Z");
const MS_PER_DAY = 86_400_000;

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

function symbolCounts(db: DatabaseSync): Array<Record<string, unknown>> {
  return rows(
    db,
    `SELECT i.symbol AS symbol, count(*) AS n
     FROM candles c JOIN instruments i ON i.id = c.instrument_id
     GROUP BY i.symbol ORDER BY i.symbol`,
  );
}

function expectLocalDbError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(LocalDbError);
    expect((error as LocalDbError).code).toBe(code);
    return;
  }
  throw new Error(`expected LocalDbError(${code}) but nothing was thrown`);
}

describe("pruneHotWindow", () => {
  let dir: string;
  let db: DatabaseSync;
  let pack: BuiltPack;

  beforeEach(() => {
    dir = makeTempDir();
    db = openLocalDb();
    pack = buildPackFile(dir, "universe.epochpack", [
      { symbol: "OLD.SH", startIso: "2015-01-01", count: 300 },
      { symbol: "MID.SH", startIso: "2020-01-01", count: 300 },
      { symbol: "NEW.SH", startIso: "2026-01-01", count: 300 },
    ]);
    installPack(db, pack.path, { expectedSha256: pack.sha256 });
  });

  afterEach(() => {
    closeLocalDb(db);
    removeTempDir(dir);
  });

  it("reports footprint and coverage via dbStats", () => {
    const stats = dbStats(db);
    expect(stats.rows).toBe(900);
    expect(stats.symbols).toBe(3);
    expect(stats.packs).toBe(1);
    expect(stats.packBytes).toBe(pack.buffer.length);
    expect(stats.oldestTs).toBe(dayToMs("2015-01-01"));
    expect(stats.newestTs).toBe(dayToMs("2026-01-01") + 299 * MS_PER_DAY);
    expect(stats.pageSize).toBeGreaterThan(0);
    expect(stats.bytes).toBeGreaterThan(0);
    expect(stats.usedBytes).toBeLessThanOrEqual(stats.bytes);
    expect(stats.freeBytes).toBe(stats.bytes - stats.usedBytes);
  });

  it("deletes bars older than maxAgeDays and keeps newer history", () => {
    const maxAgeDays = 100;
    const cutoff = NOW.getTime() - maxAgeDays * MS_PER_DAY;
    const expectedExpired = Number(scalar(db, "SELECT count(*) FROM candles WHERE ts < ?", cutoff));
    expect(expectedExpired).toBeGreaterThan(0);

    const before = dbStats(db);
    const result = pruneHotWindow(db, { maxAgeDays, now: NOW });

    expect(result.cutoffTs).toBe(cutoff);
    expect(result.expiredRows).toBe(expectedExpired);
    expect(result.evictedRows).toBe(0);
    expect(result.deletedRows).toBe(expectedExpired);
    expect(result.evictedSymbols).toEqual([]);
    expect(result.maxAgeDays).toBe(maxAgeDays);
    expect(result.maxBytes).toBeNull();
    expect(result.prunedAt).toBe(NOW.getTime());

    const after = dbStats(db);
    expect(after.rows).toBe(before.rows - expectedExpired);
    // Every surviving bar is inside the window, and the newest bar was kept.
    expect(scalar(db, "SELECT count(*) FROM candles WHERE ts < ?", cutoff)).toBe(0);
    expect(after.newestTs).toBe(before.newestTs);
    // OLD/MID are fully outside a 100-day window; NEW keeps only recent bars.
    expect(symbolCounts(db)).toEqual([{ symbol: "NEW.SH", n: after.rows }]);
    expect(result.afterUsedBytes).toBeLessThanOrEqual(result.beforeUsedBytes);
    expect(result.freedPages).toBeGreaterThanOrEqual(0);
    expect(result.freedBytes).toBe(result.freedPages * after.pageSize);
  });

  it("evicts whole symbols, stalest first, when over the byte budget", () => {
    // 0.6 × live size: one eviction is not enough, two are (measured on SQLite
    // page accounting: OLD ≈ 25 %, MID ≈ 25 %, shared index pages the rest).
    const budget = Math.floor(dbStats(db).usedBytes * 0.6);
    const result = pruneHotWindow(db, { maxBytes: budget, now: NOW });

    // OLD is stalest, then MID; NEW (freshest) is never evicted.
    expect(result.evictedSymbols).toEqual(["OLD.SH", "MID.SH"]);
    expect(result.evictedRows).toBe(600);
    expect(result.deletedRows).toBe(600);
    expect(result.expiredRows).toBe(0);
    expect(result.overBudget).toBe(false);
    expect(symbolCounts(db)).toEqual([{ symbol: "NEW.SH", n: 300 }]);
    // No half-kept series: the surviving symbol still has every bar.
    expect(result.afterUsedBytes).toBeLessThanOrEqual(budget);
    expect(result.afterUsedBytes).toBeLessThan(result.beforeUsedBytes);
  });

  it("keeps the freshest symbol and flags overBudget when one symbol cannot fit", () => {
    const result = pruneHotWindow(db, { maxBytes: 1, now: NOW });

    expect(result.evictedSymbols).toEqual(["OLD.SH", "MID.SH"]);
    expect(result.overBudget).toBe(true);
    expect(symbolCounts(db)).toEqual([{ symbol: "NEW.SH", n: 300 }]);
    expect(result.afterUsedBytes).toBeGreaterThan(1);
  });

  it("honours maxAgeDays and maxBytes together", () => {
    const result = pruneHotWindow(db, { maxAgeDays: 1000, maxBytes: 1, now: NOW });

    // MID (2020) is older than 1000 days, OLD is far older; NEW survives.
    expect(result.expiredRows).toBe(600);
    expect(result.deletedRows).toBeGreaterThanOrEqual(result.expiredRows);
    expect(result.cutoffTs).toBe(NOW.getTime() - 1000 * MS_PER_DAY);
    expect(symbolCounts(db)).toEqual([{ symbol: "NEW.SH", n: 300 }]);
  });

  it("is a no-op when no rule is requested", () => {
    const before = dbStats(db);
    const result = pruneHotWindow(db, { now: NOW });

    expect(result).toMatchObject({
      cutoffTs: null,
      expiredRows: 0,
      evictedRows: 0,
      deletedRows: 0,
      evictedSymbols: [],
      overBudget: false,
      maxAgeDays: null,
      maxBytes: null,
    });
    expect(dbStats(db)).toMatchObject({
      rows: before.rows,
      symbols: before.symbols,
      oldestTs: before.oldestTs,
      newestTs: before.newestTs,
    });
  });

  it("drops the installed-pack record when pruning invalidates its coverage", () => {
    const pruned = pruneHotWindow(db, { maxBytes: 1, now: NOW });
    expect(pruned.droppedPacks).toHaveLength(1);
    expect(dbStats(db).rows).toBe(300);

    // The record is gone, so a plain reinstall repairs the evicted rows instead
    // of being skipped as "already installed".
    const repaired = installPack(db, pack.path, { expectedSha256: pack.sha256 });
    expect(repaired.skipped).toBe(false);
    expect(repaired.rows).toBe(900);
    expect(scalar(db, "SELECT count(*) FROM candles")).toBe(900);
    expect(symbolCounts(db)).toEqual([
      { symbol: "MID.SH", n: 300 },
      { symbol: "NEW.SH", n: 300 },
      { symbol: "OLD.SH", n: 300 },
    ]);
  });

  it("supports repairing an evicted pack with installPack(force: true)", () => {
    pruneHotWindow(db, { maxBytes: 1, now: NOW });
    expect(dbStats(db).rows).toBe(300);
    const repaired = installPack(db, pack.path, { expectedSha256: pack.sha256, force: true });
    expect(repaired.skipped).toBe(false);
    expect(repaired.rows).toBe(900);
  });

  it("rejects invalid budgets", () => {
    expectLocalDbError(() => pruneHotWindow(db, { maxAgeDays: -1 }), "ERR_LOCAL_INPUT");
    expectLocalDbError(() => pruneHotWindow(db, { maxBytes: Number.NaN }), "ERR_LOCAL_INPUT");
    expectLocalDbError(
      () => pruneHotWindow(db, { maxBytes: Number.POSITIVE_INFINITY }),
      "ERR_LOCAL_INPUT",
    );
    expectLocalDbError(
      () => pruneHotWindow(db, { maxAgeDays: 1, now: new Date(Number.NaN) }),
      "ERR_LOCAL_INPUT",
    );
  });
});
