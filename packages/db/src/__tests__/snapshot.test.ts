import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import {
  countDailyBarsUpTo,
  countLateIngestedCandles,
  getCandles,
  insertCandles,
  resolveAsOfBoundary,
  resolveUniverse,
} from "../repositories/candles";
import { upsertInstrument } from "../repositories/instruments";
import {
  createSnapshot,
  getSnapshotByAsOf,
  hashUniverse,
  listSnapshots,
  normalizeUniverse,
} from "../repositories/snapshot";
import { candles } from "../schema/candles";
import type { InstrumentRow } from "../schema/instruments";
import { writeBars } from "../scripts/ingest";

/**
 * Point-in-time data tests against a real migrated in-memory SQLite database.
 *
 * Two mechanisms are covered together because neither is PIT on its own:
 * `ingestedAt` says *when the store learned a row*, a snapshot says *what
 * universe was frozen on a day*. The as-of read keeps only rows that were both
 * printed and ingested by the cut-off, which is what the tests below pin down.
 */

const DAY_MS = 86_400_000;
/** First synthetic bar date: 2024-01-02 (UTC midnight). */
const START = Date.UTC(2024, 0, 2);
/** 400 daily bars end on 2025-02-04. */
const BAR_COUNT = 400;
/** Every bar was "known to the store" from 2024-01-01 on. */
const EARLY_INGEST = new Date(Date.UTC(2024, 0, 1));
/** A back-filled row: market date inside the window, arrival time much later. */
const LATE_INGEST = new Date("2026-12-01T00:00:00.000Z");

interface Bar {
  ts: Date;
  close: number;
}

function barSeries(count: number): Bar[] {
  return Array.from({ length: count }, (_, index) => ({
    ts: new Date(START + index * DAY_MS),
    close: Math.round((100 + index * 0.06 + 5 * Math.sin(index / 8)) * 100) / 100,
  }));
}

async function upsertCnInstrument(handle: DatabaseHandle, symbol: string): Promise<InstrumentRow> {
  return upsertInstrument(handle.db, {
    symbol,
    name: symbol,
    market: "cn",
    exchange: symbol.endsWith(".SH") ? "SSE" : "SZSE",
    board: "主板",
    currency: "CNY",
    assetClass: "equity",
    country: "CN",
    lotSize: 100,
    priceLimitPct: 0.1,
  });
}

async function rowsOf(handle: DatabaseHandle, instrumentId: string) {
  return handle.db
    .select()
    .from(candles)
    .where(and(eq(candles.instrumentId, instrumentId), eq(candles.interval, "1d")))
    .orderBy(candles.ts);
}

describe("as-of boundaries", () => {
  it("resolves a trading day to its inclusive UTC close", () => {
    expect(resolveAsOfBoundary("2026-12-03").toISOString()).toBe("2026-12-03T23:59:59.999Z");
    expect(resolveAsOfBoundary(" 2024-02-29 ").toISOString()).toBe("2024-02-29T23:59:59.999Z");
  });

  it("rejects non-dates and impossible calendar dates", () => {
    expect(() => resolveAsOfBoundary("2026-12-03T00:00:00Z")).toThrow(/YYYY-MM-DD/);
    expect(() => resolveAsOfBoundary("2026-02-31")).toThrow(/not a calendar date/);
    expect(() => resolveAsOfBoundary("2026-13-01")).toThrow(/not a calendar date/);
  });
});

describe("ingestedAt write path", () => {
  let handle: DatabaseHandle;

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("stamps the insert instant on new rows", async () => {
    const instrument = await upsertCnInstrument(handle, "600000.SH");
    await insertCandles(handle.db, [
      {
        instrumentId: instrument.id,
        interval: "1d",
        ts: new Date("2025-01-02T00:00:00.000Z"),
        open: 10,
        high: 11,
        low: 9,
        close: 10.5,
        volume: 1_000,
      },
    ]);

    const [row] = await rowsOf(handle, instrument.id);
    expect(row?.ingestedAt).toBeInstanceOf(Date);
    expect(Math.abs(Date.now() - (row?.ingestedAt.getTime() ?? 0))).toBeLessThan(60_000);
  });

  it("refreshes the arrival clock when a bar is re-ingested (a revision is not old news)", async () => {
    const instrument = await upsertCnInstrument(handle, "600001.SH");
    const ts = new Date("2025-01-03T00:00:00.000Z");
    await insertCandles(handle.db, [
      {
        instrumentId: instrument.id,
        interval: "1d",
        ts,
        open: 10,
        high: 11,
        low: 9,
        close: 10.5,
        volume: 1_000,
        // Pretend this row arrived long ago, then re-ingest it today.
        ingestedAt: EARLY_INGEST,
      },
    ]);

    await writeBars(
      handle.db,
      [
        {
          instrumentId: instrument.id,
          interval: "1d",
          ts,
          open: 10,
          high: 12,
          low: 9,
          close: 11.5,
          volume: 2_000,
        },
      ],
      () => {},
    );

    const [row] = await rowsOf(handle, instrument.id);
    expect(row?.close).toBe(11.5);
    // The upsert takes the arrival instant of the *new* values, not the old one.
    expect(row?.ingestedAt.getTime()).toBeGreaterThan(EARLY_INGEST.getTime() + DAY_MS);
    expect(Math.abs(Date.now() - (row?.ingestedAt.getTime() ?? 0))).toBeLessThan(60_000);
  });
});

describe("getCandles as-of reads", () => {
  let handle: DatabaseHandle;
  let clean: InstrumentRow;
  let backfilled: InstrumentRow;

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    clean = await upsertCnInstrument(handle, "600519.SH");
    backfilled = await upsertCnInstrument(handle, "000001.SZ");

    await insertCandles(
      handle.db,
      barSeries(BAR_COUNT).map((bar) => ({
        instrumentId: clean.id,
        interval: "1d" as const,
        ts: bar.ts,
        open: bar.close,
        high: bar.close,
        low: bar.close,
        close: bar.close,
        volume: 1_000,
        ingestedAt: EARLY_INGEST,
      })),
    );

    await insertCandles(handle.db, [
      ...barSeries(BAR_COUNT).map((bar) => ({
        instrumentId: backfilled.id,
        interval: "1d" as const,
        ts: bar.ts,
        open: bar.close,
        high: bar.close,
        low: bar.close,
        close: bar.close,
        volume: 1_000,
        ingestedAt: EARLY_INGEST,
      })),
      // Market date inside the window, arrival long after the cut-off: the row
      // an as-of read must not treat as observable on 2025-02-28.
      {
        instrumentId: backfilled.id,
        interval: "1d" as const,
        ts: new Date("2025-02-05T00:00:00.000Z"),
        open: 10,
        high: 10,
        low: 10,
        close: 10,
        volume: 1_000,
        ingestedAt: LATE_INGEST,
      },
    ]);
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("returns everything when no asOf is given (behaviour unchanged)", async () => {
    const rows = await getCandles(handle.db, {
      instrumentId: backfilled.id,
      interval: "1d",
      limit: 1_000,
    });
    expect(rows).toHaveLength(BAR_COUNT + 1);
  });

  it("caps ts at the as-of close", async () => {
    const rows = await getCandles(handle.db, {
      instrumentId: clean.id,
      interval: "1d",
      asOf: "2024-06-30",
    });
    // 2024-01-02 .. 2024-06-30 inclusive = 181 daily bars.
    expect(rows).toHaveLength(181);
    expect(rows.at(-1)?.time).toBe("2024-06-30T00:00:00.000Z");
  });

  it("excludes rows whose ts fits the window but whose ingestedAt is later", async () => {
    const asOfRows = await getCandles(handle.db, {
      instrumentId: backfilled.id,
      interval: "1d",
      asOf: "2025-02-28",
      limit: 1_000,
    });
    expect(asOfRows).toHaveLength(BAR_COUNT);
    expect(asOfRows.at(-1)?.time).toBe("2025-02-04T00:00:00.000Z");

    const late = await countLateIngestedCandles(handle.db, {
      instrumentId: backfilled.id,
      interval: "1d",
      asOf: "2025-02-28",
    });
    expect(late).toBe(1);
  });

  it("reports no late bars for a symbol that was ingested before the cut-off", async () => {
    await expect(
      countLateIngestedCandles(handle.db, {
        instrumentId: clean.id,
        interval: "1d",
        asOf: "2025-02-28",
      }),
    ).resolves.toBe(0);
  });

  it("counts daily coverage for a universe up to the cut-off", async () => {
    await expect(
      countDailyBarsUpTo(handle.db, [clean.id, backfilled.id], "2025-02-28"),
    ).resolves.toBe(BAR_COUNT * 2 + 1);
    await expect(countDailyBarsUpTo(handle.db, [], "2025-02-28")).resolves.toBe(0);
    await expect(countDailyBarsUpTo(handle.db, [clean.id], "2024-06-30")).resolves.toBe(181);
  });
});

describe("universe resolution and hashing", () => {
  let handle: DatabaseHandle;

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    await upsertCnInstrument(handle, "600519.SH");
    await upsertCnInstrument(handle, "000001.SZ");
    await upsertInstrument(handle.db, {
      symbol: "AAPL",
      name: "Apple",
      market: "us",
      exchange: "NASDAQ",
      currency: "USD",
      assetClass: "equity",
      lotSize: 1,
    });
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("defaults to every cn equity instrument, sorted by symbol", async () => {
    const { entries, unknown } = await resolveUniverse(handle.db);
    expect(unknown).toEqual([]);
    expect(entries.map((entry) => entry.symbol)).toEqual(["000001.SZ", "600519.SH"]);
  });

  it("normalises requested symbols and reports the unknown ones", async () => {
    const { entries, unknown } = await resolveUniverse(handle.db, [
      " 600519.sh ",
      "000001.SZ",
      "999999.SH",
    ]);
    expect(entries.map((entry) => entry.symbol).sort()).toEqual(["000001.SZ", "600519.SH"]);
    expect(unknown).toEqual(["999999.SH"]);
  });

  it("hashes the sorted, de-duplicated universe so callers cannot disagree", () => {
    expect(normalizeUniverse([" b ", "a", "A", "b"])).toEqual(["A", "B"]);
    const hash = hashUniverse(["600519.SH", "000001.SZ"]);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashUniverse(["000001.SZ", "600519.SH"])).toBe(hash);
    expect(hashUniverse(["600519.SH", "600519.SH", "000001.SZ"])).toBe(hash);
    expect(hashUniverse(["600519.SH"])).not.toBe(hash);
  });
});

describe("data snapshots", () => {
  let handle: DatabaseHandle;
  let clean: InstrumentRow;
  let other: InstrumentRow;
  const AS_OF = "2025-02-28";

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    clean = await upsertCnInstrument(handle, "600519.SH");
    other = await upsertCnInstrument(handle, "000001.SZ");
    await insertCandles(
      handle.db,
      barSeries(BAR_COUNT).map((bar) => ({
        instrumentId: clean.id,
        interval: "1d" as const,
        ts: bar.ts,
        open: bar.close,
        high: bar.close,
        low: bar.close,
        close: bar.close,
        volume: 1_000,
        ingestedAt: EARLY_INGEST,
      })),
    );
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("freezes the universe with a stable hash and coverage evidence", async () => {
    const { snapshot, created } = await createSnapshot(handle.db, {
      asOf: AS_OF,
      symbols: [clean.symbol, other.symbol],
      note: "  post-close freeze  ",
    });

    expect(created).toBe(true);
    expect(snapshot.asOf).toBe(AS_OF);
    expect(snapshot.symbols).toEqual(["000001.SZ", "600519.SH"]);
    expect(snapshot.symbolsCount).toBe(2);
    expect(snapshot.universeHash).toBe(hashUniverse([clean.symbol, other.symbol]));
    // Only the ingested instrument has bars up to the cut-off.
    expect(snapshot.barCount).toBe(BAR_COUNT);
    expect(snapshot.note).toBe("post-close freeze");
    expect(snapshot.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    await expect(getSnapshotByAsOf(handle.db, AS_OF)).resolves.toEqual(snapshot);
  });

  it("is idempotent on (asOf, universeHash): the original row wins", async () => {
    const first = await createSnapshot(handle.db, {
      asOf: AS_OF,
      symbols: ["600519.SH", "000001.SZ"],
    });
    const again = await createSnapshot(handle.db, {
      asOf: AS_OF,
      symbols: ["000001.SZ", "600519.SH"],
    });

    expect(again.created).toBe(false);
    expect(again.snapshot.id).toBe(first.snapshot.id);
    // A different day (or a different universe) is a different content address.
    const nextDay = await createSnapshot(handle.db, { asOf: "2025-03-31", symbols: ["600519.SH"] });
    expect(nextDay.created).toBe(true);
    expect(nextDay.snapshot.universeHash).not.toBe(again.snapshot.universeHash);
  });

  it("rejects an empty universe and unknown instruments", async () => {
    await expect(createSnapshot(handle.db, { asOf: AS_OF, symbols: [] })).rejects.toThrow(
      /at least one symbol/,
    );
    await expect(
      createSnapshot(handle.db, { asOf: AS_OF, symbols: ["999999.SH"] }),
    ).rejects.toThrow(/Unknown instruments/);
  });

  it("lists snapshots newest first, filtered by day and limited", async () => {
    const all = await listSnapshots(handle.db, { limit: 10 });
    expect(all).toHaveLength(2);
    const dates = all.map((snapshot) => snapshot.createdAt);
    expect([...dates].sort().reverse()).toEqual(dates);

    const only = await listSnapshots(handle.db, { asOf: AS_OF, limit: 10 });
    expect(only).toHaveLength(1);
    expect(only[0]?.asOf).toBe(AS_OF);

    const limited = await listSnapshots(handle.db, { limit: 1 });
    expect(limited).toHaveLength(1);
  });
});
