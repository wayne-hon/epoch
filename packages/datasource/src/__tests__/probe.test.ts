import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROBE_COOLDOWN_MS, probeAll, probeEndpoint, summariseProbes } from "../probe";
import {
  dailyEndpoint,
  fakeClock,
  jsonResponse,
  probeSample,
  SAMPLE_DAILY_PAYLOAD,
} from "./helpers";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("probeEndpoint", () => {
  it("reports an ok probe with latency, status, rows and checkedAt", async () => {
    const clock = fakeClock(0);
    const result = await probeEndpoint(dailyEndpoint(), {
      now: clock.now,
      fetchImpl: async () => {
        clock.advance(25);
        return jsonResponse(SAMPLE_DAILY_PAYLOAD);
      },
    });

    expect(result).toEqual({
      id: "test.equity.daily",
      status: "ok",
      latencyMs: 25,
      httpStatus: 200,
      schemaOk: true,
      rows: 2,
      checkedAt: "1970-01-01T00:00:00.025Z",
    });
  });

  it("marks a slow success as degraded", async () => {
    const clock = fakeClock(0);
    const result = await probeEndpoint(dailyEndpoint(), {
      now: clock.now,
      slowLatencyMs: 1_000,
      fetchImpl: async () => {
        clock.advance(2_000);
        return jsonResponse(SAMPLE_DAILY_PAYLOAD);
      },
    });
    expect(result.status).toBe("degraded");
    expect(result.schemaOk).toBe(true);
    expect(result.rows).toBe(2);
    expect(result.error).toBeUndefined();
  });

  it("reports an HTTP failure as failed with the upstream status", async () => {
    const clock = fakeClock(0);
    const result = await probeEndpoint(dailyEndpoint(), {
      now: clock.now,
      fetchImpl: async () => {
        clock.advance(30);
        return jsonResponse({}, { status: 500 });
      },
    });
    expect(result.status).toBe("failed");
    expect(result.httpStatus).toBe(500);
    expect(result.schemaOk).toBe(true);
    expect(result.rows).toBe(0);
    expect(result.errorCode).toBe("http_error");
    expect(result.latencyMs).toBe(30);
  });

  it("reports schema drift as failed with schemaOk=false", async () => {
    const result = await probeEndpoint(dailyEndpoint(), {
      now: fakeClock(0).now,
      fetchImpl: async () => jsonResponse({ symbol: "600519.SH", bars: "nope" }),
    });
    expect(result.status).toBe("failed");
    expect(result.httpStatus).toBe(200);
    expect(result.schemaOk).toBe(false);
    expect(result.errorCode).toBe("schema_error");
    expect(result.error).toContain("schema");
  });

  it("reports bad probe params as failed without calling the transport", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(SAMPLE_DAILY_PAYLOAD));
    const result = await probeEndpoint(dailyEndpoint(), {
      now: fakeClock(0).now,
      params: { symbol: "" },
      fetchImpl,
    });
    expect(result.status).toBe("failed");
    expect(result.errorCode).toBe("invalid_params");
    expect(result.httpStatus).toBeNull();
    expect(result.rows).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a missing transport as failed rather than throwing", async () => {
    vi.stubGlobal("fetch", undefined);
    const result = await probeEndpoint(dailyEndpoint(), { now: fakeClock(0).now });
    vi.unstubAllGlobals();
    expect(result.status).toBe("failed");
    expect(result.errorCode).toBe("no_transport");
  });

  it("uses the definition's own row counter when provided", async () => {
    const definition = dailyEndpoint({
      rows: (data) => (data as { bars: unknown[] }).bars.length * 10,
    });
    const result = await probeEndpoint(definition, {
      now: fakeClock(0).now,
      fetchImpl: async () => jsonResponse(SAMPLE_DAILY_PAYLOAD),
    });
    expect(result.rows).toBe(20);
  });
});

describe("probeAll", () => {
  it("probes sequentially, preserving input order, with push2 cooldowns", async () => {
    const defs = [
      dailyEndpoint({ id: "cn.equity.daily" }),
      dailyEndpoint({
        id: "cn.calendar.trade_dates",
        category: "market",
        provider: "szse",
        rateLimitClass: "none",
      }),
      dailyEndpoint({ id: "cn.equity.universe" }),
    ];
    const sleeps: number[] = [];
    const seen: string[] = [];

    const results = await probeAll(defs, {
      now: fakeClock(0).now,
      fetchImpl: async () => jsonResponse(SAMPLE_DAILY_PAYLOAD),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onResult: (result) => {
        seen.push(result.id);
      },
    });

    expect(results.map((result) => result.id)).toEqual([
      "cn.equity.daily",
      "cn.calendar.trade_dates",
      "cn.equity.universe",
    ]);
    expect(seen).toEqual(results.map((result) => result.id));
    // push2 → push2 cooldown, then none → no wait before the last probe.
    expect(sleeps).toEqual([DEFAULT_PROBE_COOLDOWN_MS.eastmoney_push2]);
  });

  it("accepts per-class cooldown overrides and skips the trailing wait", async () => {
    const sleeps: number[] = [];
    await probeAll([dailyEndpoint({ id: "a.b" }), dailyEndpoint({ id: "c.d" })], {
      now: fakeClock(0).now,
      fetchImpl: async () => jsonResponse(SAMPLE_DAILY_PAYLOAD),
      cooldownMs: { eastmoney_push2: 50 },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([50]);
  });

  it("returns an empty list for an empty catalog", async () => {
    expect(await probeAll([])).toEqual([]);
  });
});

describe("summariseProbes", () => {
  it("computes success rate, latency percentiles and recommended tiers", () => {
    const results = [
      probeSample("a.equity", "ok", 100),
      probeSample("a.equity", "ok", 200),
      probeSample("a.equity", "ok", 300),
      probeSample("a.equity", "ok", 400),
      probeSample("b.blocked", "failed", 50),
      probeSample("b.blocked", "failed", 60),
      probeSample("c.probation", "ok", 120),
      probeSample("c.probation", "failed", 90),
      probeSample("d.slow", "degraded", 3_000),
    ];

    const summary = summariseProbes(results);
    const byId = new Map(summary.rows.map((row) => [row.id, row]));

    expect(summary.rows.map((row) => row.id)).toEqual([
      "a.equity",
      "b.blocked",
      "c.probation",
      "d.slow",
    ]);
    expect(summary.totals).toEqual({
      endpoints: 4,
      samples: 9,
      ok: 5,
      degraded: 1,
      failed: 3,
    });

    expect(byId.get("a.equity")).toMatchObject({
      samples: 4,
      ok: 4,
      failed: 0,
      successRate: 1,
      p50LatencyMs: 200,
      p95LatencyMs: 400,
      lastStatus: "ok",
      recommendedTier: "certified",
    });
    expect(byId.get("b.blocked")).toMatchObject({
      successRate: 0,
      recommendedTier: "blocked",
    });
    expect(byId.get("c.probation")).toMatchObject({
      successRate: 0.5,
      lastStatus: "failed",
      recommendedTier: "probation",
    });
    expect(byId.get("d.slow")).toMatchObject({
      degraded: 1,
      recommendedTier: "probation",
      p95LatencyMs: 3_000,
    });
  });

  it("honours custom certification thresholds", () => {
    const summary = summariseProbes([probeSample("d.slow", "degraded", 3_000)], {
      certifiedP95LatencyMs: 5_000,
    });
    expect(summary.rows[0]?.recommendedTier).toBe("certified");
  });

  it("returns empty rows for no probes", () => {
    expect(summariseProbes([])).toEqual({
      rows: [],
      totals: { endpoints: 0, samples: 0, ok: 0, degraded: 0, failed: 0 },
    });
  });

  it("keeps the last observed status per endpoint in input order", () => {
    const summary = summariseProbes([
      probeSample("x.endpoint", "failed", 10),
      probeSample("x.endpoint", "ok", 20),
    ]);
    expect(summary.rows[0]?.lastStatus).toBe("ok");
  });
});
