/**
 * Mobile/WebView codec compatibility for the edge install path.
 *
 * `.epochpack` v1 can compress every column with `zstd`, `gzip` or `none`, and
 * `decodePack` dispatches on the per-column codec id recorded in the chunk table.
 * The edge must therefore accept all three variants of the same data and produce
 * identical rows — this suite proves that end to end:
 *
 * - build the same 2 × 250 bars with each codec;
 * - decode the container back (header records the codec, bars are identical);
 * - install each variant into its own edge database and compare row counts and
 *   the complete close series;
 * - install the gzip/zstd rebuilds over a `none` install (codec swap = update,
 *   not duplicate);
 * - install a day-major daily snapshot (one 1-row chunk per symbol).
 *
 * The size assertion (`gzip < none`) is the practical reason the codec knob
 * exists: zstd is unavailable in a mobile WebView, gzip is not.
 */

import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { decodePack, decodePackHeader } from "@epoch/core/data-packs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installPack } from "../install";
import { closeLocalDb, openLocalDb } from "../open";
import { dbStats } from "../stats";
import { buildPackFile, makeTempDir, type PackSymbolSpec, removeTempDir } from "./helpers";

/** Identical bars for every variant: 2 symbols × 250 rows = 500 bars. */
const SAMPLE: readonly PackSymbolSpec[] = [
  {
    symbol: "600519.SH",
    startIso: "2025-01-01",
    count: 250,
    price: (index) => 1500 + index * 0.25,
    volume: (index) => 1000 + index,
  },
  {
    symbol: "000001.SZ",
    startIso: "2025-01-01",
    count: 250,
    price: (index) => 12 + index / 100,
    volume: (index) => 5000 + index,
  },
];

const SAMPLE_ROWS = SAMPLE.reduce((sum, spec) => sum + spec.count, 0);
const CODECS = ["none", "gzip", "zstd"] as const;

function closesFor(db: DatabaseSync, symbol: string): number[] {
  return db
    .prepare(
      `SELECT c.close AS close FROM candles c JOIN instruments i ON i.id = c.instrument_id
       WHERE i.symbol = ? AND c.interval = '1d' ORDER BY c.ts`,
    )
    .all(symbol)
    .map((row) => Number((row as { close: number }).close));
}

function rowsFor(db: DatabaseSync, symbol: string): Array<{ close: number; volume: number }> {
  return db
    .prepare(
      `SELECT c.close AS close, c.volume AS volume FROM candles c
       JOIN instruments i ON i.id = c.instrument_id
       WHERE i.symbol = ? AND c.interval = '1d' ORDER BY c.ts`,
    )
    .all(symbol)
    .map((row) => ({
      close: Number((row as { close: number }).close),
      volume: Number((row as { volume: number }).volume),
    }));
}

describe("pack codec compatibility on the edge", () => {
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

  it("encodes the same rows under every codec and records it in the header", () => {
    const barsByCodec = new Map<string, Array<Record<string, unknown>>>();

    for (const codec of CODECS) {
      const pack = buildPackFile(dir, `header-${codec}.epochpack`, SAMPLE, {
        codec,
        asOf: "2026-12-03",
      });
      const index = decodePackHeader(pack.buffer);
      expect(index.header.codec).toBe(codec);
      expect(index.header.rowCount).toBe(SAMPLE_ROWS);
      expect(index.header.asOf).toBe("2026-12-03T00:00:00.000Z");

      const decoded = decodePack(pack.buffer);
      expect(decoded.codec).toBe(codec);
      const bars = decoded.readAllBars().map((bar) => ({
        symbol: bar.symbol,
        date: bar.date,
        close: bar.close,
        volume: bar.volume,
      }));
      expect(bars).toHaveLength(SAMPLE_ROWS);
      barsByCodec.set(codec, bars);
    }

    expect(barsByCodec.get("gzip")).toEqual(barsByCodec.get("none"));
    expect(barsByCodec.get("zstd")).toEqual(barsByCodec.get("none"));
  });

  it("installs identical rows and closes from none, gzip and zstd packs", () => {
    const perCodec = new Map<
      string,
      { rows: number; symbols: number; closes: Record<string, number[]> }
    >();

    for (const codec of CODECS) {
      const pack = buildPackFile(dir, `install-${codec}.epochpack`, SAMPLE, { codec });
      const edge = openLocalDb(join(dir, `edge-${codec}.sqlite`));
      try {
        const result = installPack(edge, pack.path, { expectedSha256: pack.sha256 });
        expect(result).toMatchObject({
          rows: SAMPLE_ROWS,
          inserted: SAMPLE_ROWS,
          updated: 0,
          skipped: false,
          verified: true,
          symbols: ["600519.SH", "000001.SZ"],
        });
        const stats = dbStats(edge);
        expect(stats.rows).toBe(SAMPLE_ROWS);
        expect(stats.symbols).toBe(2);
        expect(stats.packs).toBe(1);

        perCodec.set(codec, {
          rows: stats.rows,
          symbols: stats.symbols,
          closes: {
            "600519.SH": closesFor(edge, "600519.SH"),
            "000001.SZ": closesFor(edge, "000001.SZ"),
          },
        });
      } finally {
        closeLocalDb(edge);
      }
    }

    expect(perCodec.get("gzip")).toEqual(perCodec.get("none"));
    expect(perCodec.get("zstd")).toEqual(perCodec.get("none"));

    // The series is the encoded one, not merely self-consistent.
    const closes = perCodec.get("none")?.closes["600519.SH"] ?? [];
    expect(closes).toHaveLength(250);
    expect(closes[0]).toBeCloseTo(1500, 2);
    expect(closes[249]).toBeCloseTo(1562.25, 2);
  });

  it("gzip packs are smaller than none packs (zstd smaller still)", () => {
    const none = buildPackFile(dir, "size-none.epochpack", SAMPLE, { codec: "none" });
    const gzip = buildPackFile(dir, "size-gzip.epochpack", SAMPLE, { codec: "gzip" });
    const zstd = buildPackFile(dir, "size-zstd.epochpack", SAMPLE, { codec: "zstd" });

    // 500 bars × 24 B of raw columns, so `none` cannot be smaller than that.
    expect(none.buffer.length).toBeGreaterThan(SAMPLE_ROWS * 24);
    expect(gzip.buffer.length).toBeLessThan(none.buffer.length);
    expect(zstd.buffer.length).toBeLessThan(none.buffer.length);
  });

  it("switching codec on a rebuild updates rows instead of duplicating them", () => {
    const none = buildPackFile(dir, "rebuild-none.epochpack", SAMPLE, { codec: "none" });
    installPack(db, none.path, { expectedSha256: none.sha256 });

    for (const codec of ["gzip", "zstd"] as const) {
      const pack = buildPackFile(dir, `rebuild-${codec}.epochpack`, SAMPLE, { codec });
      const result = installPack(db, pack.path, { expectedSha256: pack.sha256 });
      expect(result).toMatchObject({
        rows: SAMPLE_ROWS,
        inserted: 0,
        updated: SAMPLE_ROWS,
        skipped: false,
      });
    }

    // One row per content address (three packs), still one bar per (symbol, day).
    expect(dbStats(db)).toMatchObject({ rows: SAMPLE_ROWS, symbols: 2, packs: 3 });
    expect(closesFor(db, "000001.SZ")).toHaveLength(250);
  });

  it("installs a day-major daily snapshot: one 1-row chunk per symbol", () => {
    const day = "2026-12-03";
    const snapshot: PackSymbolSpec[] = [
      "600519.SH",
      "000001.SZ",
      "300750.SZ",
      "510300.SH",
      "688111.SH",
    ].map((symbol, index) => ({
      symbol,
      startIso: day,
      count: 1,
      price: () => 10 + index,
      volume: () => 100 + index,
    }));
    const pack = buildPackFile(dir, "daily-cn-2026-12-03.epochpack", snapshot, {
      codec: "gzip",
      asOf: "2026-12-03T23:59:59.999Z",
    });

    const index = decodePackHeader(pack.buffer);
    expect(index.header.chunks.map((chunk) => chunk.rowCount)).toEqual([1, 1, 1, 1, 1]);
    expect(decodePack(pack.buffer).readAllBars()).toHaveLength(5);

    const result = installPack(db, pack.path, { expectedSha256: pack.sha256 });
    expect(result).toMatchObject({
      rows: 5,
      inserted: 5,
      updated: 0,
      verified: true,
      asOf: "2026-12-03T23:59:59.999Z",
    });
    expect(dbStats(db)).toMatchObject({ rows: 5, symbols: 5, packs: 1 });

    // Every symbol carries exactly the one bar from the snapshot day.
    for (const [symbolIndex, spec] of snapshot.entries()) {
      const bars = rowsFor(db, spec.symbol);
      expect(bars).toHaveLength(1);
      expect(bars[0]?.close).toBeCloseTo(10 + symbolIndex, 2);
      // Pack volume is lots (手); candles.volume is shares (× lot size 100).
      expect(bars[0]?.volume).toBe((100 + symbolIndex) * 100);
    }
  });
});
