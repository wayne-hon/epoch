import { DatasourceError, EndpointChainError } from "@epoch/datasource";
import {
  createDatabase,
  createSnapshot,
  type DatabaseHandle,
  insertCandles,
  upsertInstrument,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { ValidationRequestSchema } from "../contracts/research";
import { type DailyBarsClient, mapDailyBars } from "../datasource/daily";
import { TtlCache } from "../lib/cache";
import { HttpError } from "../lib/errors";
import {
  executeValidation,
  resolveDataQuality,
  resolveDatasourceQuality,
  type ValidationRequest,
} from "./validation";

const logger = pino({ level: "silent" });

/** Simplified-Chinese characters: an English response must contain none of them. */
const CJK = /[\u4e00-\u9fff]/;

/**
 * Unit + service tests for the validation data-source modes.
 *
 * The interface-layer client is injected everywhere, so `datasource` mode is
 * covered without touching the network; the one DB fixture proves that stored
 * history keeps working and is never shadowed by the interface layer.
 */

const DAY_MS = 86_400_000;
const START = Date.UTC(2024, 0, 2);

interface Bar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Deterministic daily bars: a slow trend plus a sine wave, prices in CNY. */
function barSeries(count: number, volume = 200_000): Bar[] {
  return Array.from({ length: count }, (_, index) => {
    const close = 100 + index * 0.06 + 5 * Math.sin(index / 8);
    const round = (value: number) => Math.round(value * 100) / 100;
    return {
      date: new Date(START + index * DAY_MS).toISOString().slice(0, 10),
      open: round(close * 0.998),
      high: round(close * 1.012),
      low: round(close * 0.988),
      close: round(close),
      volume: volume + (index % 5) * 1_000,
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

interface FakeCall {
  id: string;
  params: Record<string, unknown>;
}

/** Fake client that serves `bars` from the declared fallback (Eastmoney today). */
function fakeClient(
  bars: Bar[],
  overrides: {
    usedId?: string;
    degraded?: boolean;
    notice?: string;
    attempts?: { id: string; errorCode: string }[];
  } = {},
): { client: DailyBarsClient; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const client: DailyBarsClient = {
    async run(id, params = {}) {
      calls.push({ id, params });
      return {
        usedId: overrides.usedId ?? "cn.equity.daily_tx",
        degraded: overrides.degraded ?? true,
        notice:
          overrides.notice ??
          'Endpoint "cn.equity.daily" failed with blocked_endpoint; the fallback "cn.equity.daily_tx" served this request.',
        attempts: overrides.attempts ?? [{ id: "cn.equity.daily", errorCode: "blocked_endpoint" }],
        data: { symbol: params.symbol, bars },
      };
    },
  };
  return { client, calls };
}

function failingClient(error: unknown): DailyBarsClient {
  return {
    async run() {
      throw error;
    },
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

describe("resolveDataQuality", () => {
  it("declares the synthetic feed as point-in-time", () => {
    expect(resolveDataQuality("synthetic")).toEqual({
      source: "synthetic",
      pointInTime: true,
      delayMinutes: 0,
    });
  });

  it("declares the tushare feed as non-PIT with a publishing delay", () => {
    expect(resolveDataQuality("tushare")).toEqual({
      source: "tushare",
      pointInTime: false,
      delayMinutes: 15,
    });
  });

  it("declares the eastmoney feed as non-PIT with no delay", () => {
    expect(resolveDataQuality("eastmoney")).toEqual({
      source: "eastmoney",
      pointInTime: false,
      delayMinutes: 0,
    });
  });

  it("normalises case and surrounding whitespace", () => {
    expect(resolveDataQuality("  TUSHARE ").source).toBe("tushare");
  });

  it("fails closed for an unknown provider and explains why", () => {
    const quality = resolveDataQuality("no-such-vendor");
    expect(quality.source).toBe("no-such-vendor");
    expect(quality.pointInTime).toBe(false);
    expect(quality.warnings?.join(" ")).toContain("未知数据源");
    expect(quality.warnings?.join(" ")).toContain("fail-closed");
  });

  it("fails closed for an empty provider name", () => {
    const quality = resolveDataQuality("   ");
    expect(quality.source).toBe("unknown");
    expect(quality.pointInTime).toBe(false);
    expect(quality.warnings).toHaveLength(1);
  });

  it("localizes the fail-closed warning when locale is en", () => {
    const quality = resolveDataQuality("no-such-vendor", "en");
    const warnings = quality.warnings?.join(" ") ?? "";
    expect(warnings).toContain("Unknown data provider");
    expect(warnings).toContain("fail-closed");
    expect(warnings).not.toMatch(CJK);
  });
});

describe("resolveDatasourceQuality", () => {
  it.each(["cn.equity.daily_tushare", "cn.equity.kline_sina"])(
    "does not label raw %s as adjusted",
    (usedId) => {
      expect(resolveDatasourceQuality({ usedId, degraded: true }).warnings?.join(" ")).toContain(
        "不复权",
      );
    },
  );
  it("names the endpoint that actually served the bars and stays non-PIT", () => {
    const quality = resolveDatasourceQuality({
      usedId: "cn.equity.daily_tx",
      degraded: true,
      notice: 'Endpoint "cn.equity.daily" failed with blocked_endpoint.',
    });

    expect(quality.source).toBe("cn.equity.daily_tx");
    expect(quality.pointInTime).toBe(false);
    expect(quality.delayMinutes).toBe(0);
    const warnings = quality.warnings?.join(" ") ?? "";
    expect(warnings).toContain("接口层");
    expect(warnings).toContain("非 PIT");
    expect(warnings).toContain("降级");
    expect(warnings).toContain("blocked_endpoint");
  });

  it("explains dropped bars and inferred frictions when applicable", () => {
    const quality = resolveDatasourceQuality({
      usedId: "cn.equity.daily_tx",
      degraded: false,
      dropped: 3,
      assumedFrictions: true,
    });
    const warnings = quality.warnings?.join(" ") ?? "";
    expect(warnings).toContain("3 根");
    expect(warnings).toContain("A 股默认值");
    // Not degraded: no fallback claim.
    expect(warnings).not.toContain("降级到");
  });

  it("renders the interface-layer warnings in English when locale is en", () => {
    const quality = resolveDatasourceQuality(
      {
        usedId: "cn.equity.daily_tx",
        degraded: true,
        notice: "Endpoint blocked.",
        dropped: 2,
        assumedFrictions: true,
      },
      "en",
    );
    const warnings = quality.warnings?.join(" ") ?? "";
    expect(warnings).toContain("interface-layer endpoint cn.equity.daily_tx");
    expect(warnings).toContain("Primary source");
    expect(warnings).toContain("2 daily bars");
    expect(warnings).toContain("A-share defaults");
    // The upstream notice is data and is passed through verbatim.
    expect(warnings).toContain("Endpoint blocked.");
    expect(warnings).not.toMatch(CJK);
  });
});

describe("mapDailyBars", () => {
  it("stamps UTC-midnight ISO times and converts 手 → 股 for Eastmoney", () => {
    const { candles, dropped } = mapDailyBars(
      {
        symbol: "600519.SH",
        bars: [
          { date: "2024-01-03", open: 10, high: 11, low: 9, close: 10.5, volume: 1_234 },
          { date: "2024-01-02", open: 9, high: 10, low: 8, close: 9.5, volume: 2_000 },
        ],
      },
      "cn.equity.daily",
    );

    expect(dropped).toBe(0);
    expect(candles.map((candle) => candle.time)).toEqual([
      "2024-01-02T00:00:00.000Z",
      "2024-01-03T00:00:00.000Z",
    ]);
    // Eastmoney reports volume in 手; the engine's notional is in shares.
    expect(candles[0]?.volume).toBe(200_000);
    expect(candles[1]?.volume).toBe(123_400);
    expect(candles[1]?.close).toBe(10.5);
  });

  it("keeps 股 volume for the Tencent/Sina fallbacks and drops unusable rows", () => {
    const { candles, dropped } = mapDailyBars(
      {
        symbol: "600519.SH",
        bars: [
          { date: "2024-01-04", open: 10, high: 11, low: 9, close: 10.5, volume: 88_800 },
          { date: "2024-01-03", open: 10, high: 11, low: 9, close: -1, volume: 1_000 },
          { date: "2024-01-02", open: 10, high: 11, low: 9, close: 10.5, volume: 88_800 },
          { date: "2024-01-02", open: 10, high: 11, low: 9, close: 10.6, volume: 90_000 },
          { date: "not-a-date", open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
        ],
      },
      "cn.equity.daily_tx",
    );

    // One bad close, one duplicate date, one bad date.
    expect(dropped).toBe(3);
    expect(candles).toHaveLength(2);
    expect(candles[0]?.volume).toBe(90_000);
    expect(candles[1]?.close).toBe(10.5);
  });

  it("rejects a payload without a bars array", () => {
    expect(() => mapDailyBars({ symbol: "600519.SH" }, "cn.equity.daily_tx")).toThrow(/bars/);
  });
});

describe("ValidationRequestSchema · dataSource", () => {
  it("is optional, so existing callers keep the stored-history default", () => {
    const parsed = ValidationRequestSchema.parse({ symbol: "600519.SH" });
    expect(parsed.symbol).toBe("600519.SH");
    expect(parsed.dataSource).toBeUndefined();
  });

  it("accepts db and datasource and rejects anything else", () => {
    expect(
      ValidationRequestSchema.parse({ symbol: "600519.SH", dataSource: "db" }).dataSource,
    ).toBe("db");
    expect(
      ValidationRequestSchema.parse({ symbol: "600519.SH", dataSource: "datasource" }).dataSource,
    ).toBe("datasource");
    expect(
      ValidationRequestSchema.safeParse({ symbol: "600519.SH", dataSource: "vendor" }).success,
    ).toBe(false);
  });
});

describe("executeValidation · stored history (db) mode", () => {
  let handle: DatabaseHandle;
  let app: ReturnType<typeof createApp>;
  const symbol = "600519.SH";
  /** Date the fixture candles are observable from (used by the as-of tests). */
  const EARLY_INGEST = new Date(Date.UTC(2024, 0, 1));
  /** A registered snapshot that deliberately does not cover `symbol`. */
  const SNAPSHOT_AS_OF = "2025-01-31";

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    const instrument = await upsertInstrument(handle.db, {
      symbol,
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
    // A second instrument gives the snapshot a real, coverable universe while
    // leaving `symbol` uncovered — the minimal case that yields a service-owned
    // data-quality warning without flipping pointInTime to false (which would
    // make the quant engine append its own package-owned diagnostic copy).
    await upsertInstrument(handle.db, {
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
    await insertCandles(
      handle.db,
      barSeries(400).map((bar) => ({
        instrumentId: instrument.id,
        interval: "1d" as const,
        ts: new Date(`${bar.date}T00:00:00.000Z`),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        ingestedAt: EARLY_INGEST,
      })),
    );
    await createSnapshot(handle.db, {
      asOf: SNAPSHOT_AS_OF,
      symbols: ["000001.SZ"],
      note: "test freeze without 600519",
    });
    app = createApp({
      db: handle.db,
      cache: new TtlCache(),
      auth: null,
      config: {
        version: "test",
        apiUrl: "http://localhost:4000",
        webOrigin: "http://localhost:3000",
        trustedOrigins: ["http://localhost:3000"],
      },
      logger,
    });
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("keeps the default behaviour and never calls the datasource client", async () => {
    const { client, calls } = fakeClient(barSeries(400));

    const implicit = await executeValidation(handle.db, request({ symbol }), { client });
    const explicit = await executeValidation(handle.db, request({ symbol, dataSource: "db" }), {
      client,
    });

    expect(calls).toHaveLength(0);
    expect(implicit.window.bars).toBe(400);
    expect(explicit.window.bars).toBe(400);
    // Capability declaration still comes from DATA_PROVIDER, not the interface layer.
    expect(explicit.dataQuality.source).toBe(resolveDataQuality().source);
    expect(explicit.gates[0]?.id).toBe("code");
  });

  it("still 404s for an instrument that was never ingested", async () => {
    const error = await rejectionOf(
      executeValidation(handle.db, request({ symbol: "999999.SH" }), {
        client: fakeClient([]).client,
      }),
    );
    expect(error.status).toBe(404);
    expect(error.message).toContain("999999.SH");
  });

  it("renders as-of data-quality warnings in English when locale is en", async () => {
    // The day's snapshot exists but does not cover the symbol, so the run keeps
    // its measured PIT flag and only the service-owned uncovered warning fires.
    const report = await executeValidation(
      handle.db,
      request({ symbol, asOf: SNAPSHOT_AS_OF }),
      {},
      "en",
    );
    expect(report.dataQuality.pointInTime).toBe(true);
    const warnings = report.dataQuality.warnings.join(" ");
    expect(warnings).toContain("does not cover 600519.SH");
    expect(warnings).not.toMatch(CJK);
  });

  it("returns English data-quality warnings over HTTP for ?lang=en", async () => {
    const response = await app.request("/api/v1/research/validate?lang=en", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol, asOf: SNAPSHOT_AS_OF }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      report: { dataQuality: { warnings: string[] } };
    };
    const warnings = body.report.dataQuality.warnings.join(" ");
    expect(warnings).toContain("does not cover 600519.SH");
    expect(warnings).not.toMatch(CJK);
  });
});

describe("executeValidation · datasource mode", () => {
  let handle: DatabaseHandle;

  beforeAll(async () => {
    // Only 600519.SH has a row: the other datasource tests read 000001.SZ, which
    // proves the mode does not depend on the local database having the symbol.
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    await upsertInstrument(handle.db, {
      symbol: "600519.SH",
      name: "贵州茅台",
      market: "cn",
      exchange: "SSE",
      board: "主板",
      currency: "CNY",
      assetClass: "equity",
      country: "CN",
      lotSize: 10,
      priceLimitPct: 0.2,
    });
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  const now = () => new Date("2026-12-03T08:00:00.000Z");

  it("runs on interface-layer bars with no stored instrument and labels the report", async () => {
    const bars = barSeries(400);
    const { client, calls } = fakeClient(bars);

    const report = await executeValidation(
      handle.db,
      request({ symbol: "000001.SZ", dataSource: "datasource" }),
      { client, now },
    );

    // One request through the whitelisted chain, bounded to the primary's limit.
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.id).toBe("equity.daily.cn");
    expect(call.params.symbol).toBe("000001.SZ");
    expect(call.params.limit).toBe(500);
    expect(call.params.to).toBe("2026-12-03");
    expect(call.params.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(String(call.params.from) < "2026-12-03").toBe(true);

    // The engine saw the interface-layer series, not stored rows.
    expect(report.window.bars).toBe(400);
    expect(report.window.from).toBe(bars[0]!.date);
    expect(report.window.to).toBe(bars.at(-1)!.date);

    // Provenance: the endpoint that actually served the bars, marked non-PIT.
    expect(report.dataQuality.source).toBe("cn.equity.daily_tx");
    expect(report.dataQuality.pointInTime).toBe(false);
    expect(report.dataQuality.delayMinutes).toBe(0);
    expect(report.dataQuality.degraded).toBe(true);
    const warnings = report.dataQuality.warnings.join(" ");
    expect(warnings).toContain("非 PIT");
    expect(warnings).toContain("降级");
    // No stored instrument for 000001.SZ → the inferred frictions are disclosed.
    expect(warnings).toContain("A 股默认值");
    expect(report.notes.join(" ")).toContain("非 PIT");

    // GATE 01 must fail on the data-PIT check even though statistics may pass.
    const gate01 = report.gates.find((gate) => gate.id === "code");
    expect(gate01?.status).toBe("failed");
    expect(gate01?.reason).toContain("非 PIT");
    const pitCheck = gate01?.checks.find((check) => check.label === "数据 PIT");
    expect(pitCheck?.passed).toBe(false);
  });

  it("uses the stored instrument's frictions and skips the inferred-defaults warning", async () => {
    const bars = barSeries(400);
    const { client } = fakeClient(bars, { degraded: true });

    const report = await executeValidation(
      handle.db,
      request({ symbol: "600519.SH", dataSource: "datasource" }),
      { client, now },
    );

    expect(report.dataQuality.warnings.join(" ")).not.toContain("A 股默认值");
    expect(report.dataQuality.source).toBe("cn.equity.daily_tx");
  });

  it("renders interface-layer data-quality warnings in English when locale is en", async () => {
    const { client } = fakeClient(barSeries(400));

    const report = await executeValidation(
      handle.db,
      request({ symbol: "000001.SZ", dataSource: "datasource" }),
      { client, now },
      "en",
    );

    const warnings = report.dataQuality.warnings.join(" ");
    expect(report.dataQuality.source).toBe("cn.equity.daily_tx");
    expect(warnings).toContain("interface-layer endpoint cn.equity.daily_tx");
    expect(warnings).toContain("degraded");
    expect(warnings).toContain("A-share defaults");
    expect(warnings).not.toMatch(CJK);
  });

  it("maps a 422 with readable context when the interface layer fails", async () => {
    const error = await rejectionOf(
      executeValidation(handle.db, request({ symbol: "600519.SH", dataSource: "datasource" }), {
        client: failingClient(
          new DatasourceError(
            "network_error",
            'Endpoint "cn.equity.daily" transport failed: fetch failed',
          ),
        ),
        now,
      }),
    );

    expect(error.status).toBe(422);
    expect(error.code).toBe("UNPROCESSABLE_ENTITY");
    expect(error.message).toContain("接口层取数失败");
    expect(error.message).toContain("network_error");
  });

  it("keeps the fallback attempt trail on a chain failure", async () => {
    const error = await rejectionOf(
      executeValidation(handle.db, request({ symbol: "600519.SH", dataSource: "datasource" }), {
        client: failingClient(
          new EndpointChainError(
            new DatasourceError("blocked_endpoint", 'Endpoint "cn.equity.daily" is blocked'),
            [
              { id: "cn.equity.daily", errorCode: "blocked_endpoint", latencyMs: 0 },
              { id: "cn.equity.daily_tx", errorCode: "network_error", latencyMs: 12 },
            ],
          ),
        ),
        now,
      }),
    );

    expect(error.status).toBe(422);
    expect(error.details).toEqual({
      attempts: [
        { id: "cn.equity.daily", errorCode: "blocked_endpoint", latencyMs: 0 },
        { id: "cn.equity.daily_tx", errorCode: "network_error", latencyMs: 12 },
      ],
    });
  });

  it("rejects too few interface-layer bars with a 422 that names the source", async () => {
    const { client } = fakeClient(barSeries(120));

    const error = await rejectionOf(
      executeValidation(handle.db, request({ symbol: "600519.SH", dataSource: "datasource" }), {
        client,
        now,
      }),
    );

    expect(error.status).toBe(422);
    expect(error.message).toContain("260");
    expect(error.message).toContain("cn.equity.daily_tx");
    expect(error.details).toMatchObject({ usedId: "cn.equity.daily_tx" });
  });
});
