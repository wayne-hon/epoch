import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import {
  readDailySummaryRows,
  rebuildDailyReadModel,
  refreshDailyReadModel,
} from "../repositories/daily-read-model";
import { listInstrumentSummaries } from "../repositories/market";
import { candles } from "../schema/candles";
import { instruments } from "../schema/instruments";

/**
 * The read-model fast path for instrument summaries.
 *
 * Regression: `readDailySummaryRows` used to select only the 14 instrument
 * columns plus the sparkline, while `buildSummary` reads the bar columns from
 * positions 14–20. The mismatch silently produced `price: 0` for every
 * instrument (and a breadth of "all unchanged") as soon as the read model was
 * fresh — the SQL path only worked because the model was usually stale.
 * This test pins the column contract: 21 columns, indices 14–20 are the newest
 * bar, previous close and the sparkline.
 */

const DAY_MS = 24 * 60 * 60 * 1_000;
const BASE_TS = Date.UTC(2026, 11, 1); // 2026-12-01

async function seedInstrument(handle: DatabaseHandle, suffix: string, closes: number[]) {
  const [instrument] = await handle.db
    .insert(instruments)
    .values({
      symbol: `60000${suffix}.SH`,
      name: `样本 ${suffix}`,
      market: "cn",
      exchange: "SSE",
      currency: "CNY",
      assetClass: "equity",
      lotSize: 100,
    })
    .returning();
  if (instrument === undefined) throw new Error("instrument insert failed");

  await handle.db.insert(candles).values(
    closes.map((close, index) => ({
      instrumentId: instrument.id,
      interval: "1d" as const,
      ts: new Date(BASE_TS + index * DAY_MS),
      open: close - 0.5,
      high: close + 1,
      low: close - 1,
      close,
      volume: 1_000_000 + index,
    })),
  );
  return instrument;
}

describe("daily read model summary columns", () => {
  let handle: DatabaseHandle;

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    await seedInstrument(handle, "1", [10, 11, 12.5]);
    await seedInstrument(handle, "2", [20, 19.5, 21]);
    await rebuildDailyReadModel(handle.db);
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("selects every column buildSummary needs, in order", async () => {
    const rows = await readDailySummaryRows(handle.db, "cn");
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row).toHaveLength(21);
      // 14 = latest ts, 15/16 = high/low, 17 = close, 18 = volume, 19 = prev close, 20 = sparkline.
      expect(Number(row[14])).toBe(BASE_TS + 2 * DAY_MS);
      expect(Number(row[17])).toBeGreaterThan(0);
      expect(Number(row[19])).toBeGreaterThan(0);
      expect(typeof row[20]).toBe("string");
      expect(JSON.parse(String(row[20]))).toHaveLength(3);
    }
  });

  it("returns non-zero quotes when the read model is fresh", async () => {
    const summaries = await listInstrumentSummaries(handle.db, "cn");
    const bySymbol = new Map(summaries.map((summary) => [summary.symbol, summary]));
    const first = bySymbol.get("600001.SH");
    expect(first).toBeDefined();
    expect(first?.quote.price).toBe(12.5);
    expect(first?.quote.previousClose).toBe(11);
    expect(first?.quote.change).toBeCloseTo(1.5, 6);
    expect(first?.quote.changePercent).toBeCloseTo(1.5 / 11, 6);
    // Sparkline is the trailing closes, not a single zero placeholder.
    expect(first?.sparkline).toEqual([10, 11, 12.5]);
  });

  it("keeps the model fresh after an incremental refresh", async () => {
    const instrument = await seedInstrument(handle, "3", [30]);
    await refreshDailyReadModel(handle.db, [instrument.id]);
    const rows = await readDailySummaryRows(handle.db, "cn");
    const row = rows.find((candidate) => String(candidate[1]) === "600003.SH");
    expect(row).toBeDefined();
    expect(Number(row?.[17])).toBe(30);
    // A single bar means no previous close; it must stay null rather than be faked.
    expect(row?.[19]).toBeNull();
  });
});
