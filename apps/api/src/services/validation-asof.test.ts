import {
  createDatabase,
  createSnapshot,
  type DatabaseHandle,
  insertCandles,
  upsertInstrument,
} from "@epoch/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ValidationRequestSchema } from "../contracts/research";
import { HttpError } from "../lib/errors";
import { executeValidation, resolveDataQuality, type ValidationRequest } from "./validation";

/**
 * Point-in-time validation mode (`asOf`) against real stored history.
 *
 * The fixture is split on purpose:
 *
 * - `600519.SH` was fully ingested *before* every as-of cut-off below, so it can
 *   be point-in-time when a snapshot exists.
 * - `000001.SZ` has an identical series plus one bar whose market date is inside
 *   the window but which arrived in 2026 — the "back-filled after the fact" row
 *   an as-of read must exclude and a PIT verdict must refuse to bless.
 *
 * The snapshot is registered for 2025-02-28 only, so the same symbol proves both
 * directions: snapshot + clean arrivals ⇒ PIT true, no snapshot ⇒ PIT false.
 */

const DAY_MS = 86_400_000;
const START = Date.UTC(2024, 0, 2);
const BAR_COUNT = 400;
const EARLY_INGEST = new Date(Date.UTC(2024, 0, 1));
const LATE_INGEST = new Date("2026-12-01T00:00:00.000Z");
/** The day a snapshot was frozen for; 400 bars end on 2025-02-04. */
const SNAPSHOT_AS_OF = "2025-02-28";
/** A later day with the same clean history but no registered snapshot. */
const UNSNAPSHOTTED_AS_OF = "2025-03-31";

function barSeries(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const close = Math.round((100 + index * 0.06 + 5 * Math.sin(index / 8)) * 100) / 100;
    return {
      ts: new Date(START + index * DAY_MS),
      open: close,
      high: close,
      low: close,
      close,
      volume: 200_000 + (index % 5) * 1_000,
    };
  });
}

function request(overrides: Partial<ValidationRequest> = {}): ValidationRequest {
  return {
    symbol: "600519.SH",
    fastPeriods: [10],
    slowPeriods: [30],
    folds: 6,
    capital: 1_000_000,
    calibrate: false,
    ...overrides,
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error("expected the validation to fail");
}

/** The GATE 01 data-PIT check, the only evidence bit the as-of mode changes. */
function pitCheck(report: Awaited<ReturnType<typeof executeValidation>>) {
  const gate = report.gates.find((entry) => entry.id === "code");
  return {
    gate,
    check: gate?.checks.find((check) => check.label === "数据 PIT"),
  };
}

describe("executeValidation · as-of (PIT) mode", () => {
  let handle: DatabaseHandle;
  let cleanSymbol: string;
  let backfilledSymbol: string;
  let snapshotHash: string;

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });

    const clean = await upsertInstrument(handle.db, {
      symbol: "600519.SH",
      name: "贵州茅台",
      market: "cn",
      exchange: "SSE",
      board: "主板",
      currency: "CNY",
      assetClass: "equity",
      country: "CN",
      lotSize: 100,
      priceLimitPct: 0.1,
    });
    const backfilled = await upsertInstrument(handle.db, {
      symbol: "000001.SZ",
      name: "平安银行",
      market: "cn",
      exchange: "SZSE",
      board: "主板",
      currency: "CNY",
      assetClass: "equity",
      country: "CN",
      lotSize: 100,
      priceLimitPct: 0.1,
    });
    cleanSymbol = clean.symbol;
    backfilledSymbol = backfilled.symbol;

    await insertCandles(
      handle.db,
      barSeries(BAR_COUNT).map((bar) => ({
        instrumentId: clean.id,
        interval: "1d" as const,
        ...bar,
        ingestedAt: EARLY_INGEST,
      })),
    );
    await insertCandles(handle.db, [
      ...barSeries(BAR_COUNT).map((bar) => ({
        instrumentId: backfilled.id,
        interval: "1d" as const,
        ...bar,
        ingestedAt: EARLY_INGEST,
      })),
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

    // Freeze the universe for the snapshot day only.
    const { snapshot } = await createSnapshot(handle.db, {
      asOf: SNAPSHOT_AS_OF,
      symbols: [cleanSymbol, backfilledSymbol],
      note: "test freeze",
    });
    snapshotHash = snapshot.universeHash;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("declares PIT true when a snapshot exists and every bar arrived before the cut-off", async () => {
    const report = await executeValidation(handle.db, {
      ...request({ symbol: cleanSymbol }),
      asOf: SNAPSHOT_AS_OF,
    });

    expect(report.dataQuality.pointInTime).toBe(true);
    expect(report.dataQuality.degraded).toBe(false);
    expect(report.dataQuality.asOf).toBe("2025-02-28T23:59:59.999Z");
    expect(report.snapshot).toEqual({
      asOf: SNAPSHOT_AS_OF,
      universeHash: snapshotHash,
      // Coverage as frozen at registration: 400 clean bars + the 401 that existed
      // for 000001.SZ on that day (the late bar's market date is inside the day).
      barCount: 801,
    });
    expect(report.window.bars).toBe(BAR_COUNT);

    const { gate, check } = pitCheck(report);
    expect(check?.passed).toBe(true);
    expect(check?.value).toBe(1);
    expect(gate?.reason).not.toContain("非 PIT");
  });

  it("declares PIT false with no snapshot, even when every bar arrived early", async () => {
    const report = await executeValidation(handle.db, {
      ...request({ symbol: cleanSymbol }),
      asOf: UNSNAPSHOTTED_AS_OF,
    });

    expect(report.dataQuality.pointInTime).toBe(false);
    expect(report.snapshot).toBeUndefined();
    expect(report.dataQuality.warnings.join(" ")).toContain(
      `无 ${UNSNAPSHOTTED_AS_OF} 的 as-of 快照`,
    );

    const { gate, check } = pitCheck(report);
    expect(check?.passed).toBe(false);
    expect(gate?.status).toBe("failed");
    expect(gate?.reason).toContain("非 PIT");
  });

  it("declares PIT false and excludes the row when a bar in the window arrived later", async () => {
    const report = await executeValidation(handle.db, {
      ...request({ symbol: backfilledSymbol }),
      asOf: SNAPSHOT_AS_OF,
    });

    // The snapshot exists, but the store only learned part of the window later.
    expect(report.dataQuality.pointInTime).toBe(false);
    expect(report.snapshot?.universeHash).toBe(snapshotHash);
    expect(report.dataQuality.warnings.join(" ")).toContain("事后摄入");
    // As-of read: 400 clean bars, the 2026-arrived bar is not observable then.
    expect(report.window.bars).toBe(BAR_COUNT);
    expect(report.window.to).toBe("2025-02-04");

    const { check } = pitCheck(report);
    expect(check?.passed).toBe(false);
  });

  it("keeps the no-asOf path byte for byte: capability declaration, no snapshot", async () => {
    const report = await executeValidation(handle.db, request({ symbol: cleanSymbol }));

    expect(report.snapshot).toBeUndefined();
    expect(report.dataQuality.asOf).toBeNull();
    expect(report.window.bars).toBe(BAR_COUNT);
    // Unpinned runs keep reading `DATA_PROVIDER`, never the store's arrival times.
    expect(report.dataQuality.source).toBe(resolveDataQuality().source);
  });

  it("rejects asOf with the datasource mode instead of inventing an arrival time", async () => {
    const error = await rejectionOf(
      executeValidation(handle.db, {
        ...request({ symbol: cleanSymbol, dataSource: "datasource" }),
        asOf: SNAPSHOT_AS_OF,
      }),
    );

    expect(error.status).toBe(422);
    expect(error.message).toContain("asOf");
    expect(error.message).toContain("db");
  });
});

describe("ValidationRequestSchema · asOf", () => {
  it("is optional and defaults to undefined (previous behaviour)", () => {
    expect(ValidationRequestSchema.parse({ symbol: "600519.SH" }).asOf).toBeUndefined();
  });

  it("accepts an ISO date and rejects anything else", () => {
    expect(ValidationRequestSchema.parse({ symbol: "600519.SH", asOf: "2025-02-28" }).asOf).toBe(
      "2025-02-28",
    );
    expect(
      ValidationRequestSchema.safeParse({ symbol: "600519.SH", asOf: "2025-2-8" }).success,
    ).toBe(false);
    expect(
      ValidationRequestSchema.safeParse({ symbol: "600519.SH", asOf: "2025-02-30" }).success,
    ).toBe(false);
    expect(
      ValidationRequestSchema.safeParse({ symbol: "600519.SH", asOf: "yesterday" }).success,
    ).toBe(false);
  });
});
