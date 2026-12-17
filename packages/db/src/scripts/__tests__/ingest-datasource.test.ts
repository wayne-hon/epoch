import type { DatasourceClient, EndpointRun, ExecutionAttempt } from "@epoch/datasource";
import { describe, expect, it } from "vitest";
import {
  canonicalSymbol,
  coversWindow,
  DAILY_ENDPOINT,
  DAILY_RAW_ENDPOINT,
  DAILY_WINDOW_ENDPOINT,
  type DatasourceBar,
  estimateLimit,
  fetchDailyBarsViaDatasource,
  listUniverseViaDatasource,
  mapBars,
  planWindows,
  roundPrice,
  UNIVERSE_ENDPOINT,
} from "../ingest-datasource";

/**
 * Offline tests for the interface-layer ingest adapter.
 *
 * The real fallback behaviour is exercised against live vendors by the ingests
 * themselves; here a fake `DatasourceClient` is injected so the *adapter policy*
 * is pinned down without network: window planning, the tail-payload escalation,
 * rounding, and the universe page walk.
 */

interface RunCall {
  id: string;
  params: Record<string, unknown>;
}

function createFakeClient(handler: (id: string, params: Record<string, unknown>) => EndpointRun) {
  const calls: RunCall[] = [];
  const client = {
    resolveCapability: () => ({ primary: DAILY_WINDOW_ENDPOINT }),
    run: async (id: string, params: Record<string, unknown> = {}) => {
      calls.push({ id, params });
      return handler(id, params);
    },
  } as unknown as DatasourceClient;
  return { client, calls };
}

function runResult(
  id: string,
  payload: unknown,
  options: {
    usedId?: string;
    attempts?: ExecutionAttempt[];
    cached?: boolean;
    notice?: string;
  } = {},
): EndpointRun {
  const usedId = options.usedId ?? id;
  return {
    id,
    usedId,
    degraded: usedId !== id,
    tier: "certified",
    probation: false,
    ...(options.notice === undefined ? {} : { notice: options.notice }),
    attempts: options.attempts ?? [],
    data: payload,
    httpStatus: 200,
    latencyMs: 1,
    source: options.cached === true ? "cache" : "upstream",
    cached: options.cached === true,
    checkedAt: "2026-12-03T00:00:00.000Z",
  };
}

function bar(date: string, price = 100): DatasourceBar {
  return {
    date,
    open: price,
    high: price + 1,
    low: price - 1,
    close: price,
    volume: 1_234,
  };
}

function barsPayload(
  bars: DatasourceBar[],
  symbol = "600519.SH",
): { symbol: string; bars: DatasourceBar[] } {
  return { symbol, bars };
}

/** Consecutive calendar days from `start` (inclusive) for `days` days. */
function dailyBars(start: string, days: number): DatasourceBar[] {
  const startMs = Date.parse(`${start}T00:00:00.000Z`);
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(startMs + index * 86_400_000).toISOString().slice(0, 10);
    return bar(date, 100 + index * 0.001);
  });
}

const FROM_2024 = new Date(Date.UTC(2024, 0, 1));
const TO_2024 = new Date(Date.UTC(2024, 11, 31));

describe("roundPrice / mapBars", () => {
  it("rounds vendor prices to the A-share quote precision (2 decimals)", () => {
    expect(roundPrice(1580.661)).toBe(1580.66);
    expect(roundPrice(1543.761)).toBe(1543.76);
    expect(roundPrice(1509.651)).toBe(1509.65);
    expect(roundPrice(12)).toBe(12);
    expect(roundPrice(12.005)).toBe(12.01);
  });

  it("maps normalised bars to UTC-midnight candles, sorted and de-duplicated by date", () => {
    const mapped = mapBars(
      barsPayload([bar("2024-01-03", 20), bar("2024-01-02", 10)], "600519.SH"),
    );
    expect(mapped.bars).toHaveLength(2);
    expect(mapped.bars[0]).toMatchObject({
      time: "2024-01-02T00:00:00.000Z",
      open: 10,
      high: 11,
      low: 9,
      close: 10,
      volume: 1_234,
    });
    expect(mapped.bars[1]!.time).toBe("2024-01-03T00:00:00.000Z");
  });

  it("drops invalid rows instead of poisoning the series", () => {
    const mapped = mapBars({
      bars: [
        bar("2024-01-02"),
        { date: "not-a-date", open: 1, high: 1, low: 1, close: 1, volume: 1 },
        { date: "2024-01-03", open: 0, high: 1, low: 1, close: 1, volume: 1 },
        { date: "2024-01-04", open: 10, high: 5, low: 9, close: 10, volume: 1 },
        { date: "2024-01-05", open: "x", high: 1, low: 1, close: 1, volume: 1 },
      ],
    });
    expect(mapped.bars.map((candle) => candle.time)).toEqual(["2024-01-02T00:00:00.000Z"]);
  });

  it("rejects a payload without a bars array", () => {
    expect(() => mapBars({ symbol: "600519.SH" })).toThrow(/bars/);
  });
});

describe("window planning", () => {
  it("splits an inclusive range into contiguous, gap-free slices", () => {
    const from = new Date(Date.UTC(2022, 0, 1));
    const to = new Date(Date.UTC(2025, 11, 31));
    const windows = planWindows(from, to);
    expect(windows.length).toBeGreaterThan(1);
    expect(windows[0]!.from.toISOString().slice(0, 10)).toBe("2022-01-01");
    expect(windows.at(-1)!.to.toISOString().slice(0, 10)).toBe("2025-12-31");
    for (let index = 1; index < windows.length; index += 1) {
      const previousEnd = windows[index - 1]!.to.getTime();
      expect(windows[index]!.from.getTime()).toBe(previousEnd + 86_400_000);
    }
    // Every slice stays under the vendor's 640-bar cap at ~5/7 trading days.
    for (const window of windows) {
      const days = (window.to.getTime() - window.from.getTime()) / 86_400_000 + 1;
      expect(days).toBeLessThanOrEqual(800);
    }
  });

  it("estimates a limit that covers the slice and respects the cap", () => {
    expect(estimateLimit(FROM_2024, TO_2024, 500)).toBe(267);
    expect(estimateLimit(FROM_2024, TO_2024, 640)).toBe(267);
    expect(estimateLimit(FROM_2024, TO_2024, 100)).toBe(100);
    expect(estimateLimit(FROM_2024, FROM_2024, 500)).toBe(6);
  });

  it("detects whether a payload covers the window (slack for holidays)", () => {
    const full = mapBars(barsPayload(dailyBars("2024-01-02", 365))).bars;
    expect(coversWindow(full, FROM_2024, TO_2024)).toBe(true);
    const tail = mapBars(barsPayload(dailyBars("2026-05-01", 30))).bars;
    expect(coversWindow(tail, FROM_2024, TO_2024)).toBe(false);
    expect(coversWindow([], FROM_2024, TO_2024)).toBe(false);
  });
});

describe("canonicalSymbol", () => {
  it("keeps explicit suffixes and infers bare codes", () => {
    expect(canonicalSymbol("600519.SH")).toBe("600519.SH");
    expect(canonicalSymbol(" 000001.sz ")).toBe("000001.SZ");
    expect(canonicalSymbol("600519")).toBe("600519.SH");
    expect(canonicalSymbol("000001")).toBe("000001.SZ");
    expect(canonicalSymbol("830799")).toBe("830799.BJ");
    expect(() => canonicalSymbol("AAPL")).toThrow(/canonicalise/i);
  });
});

describe("fetchDailyBarsViaDatasource", () => {
  it("uses the chain payload when it covers the window (no extra request)", async () => {
    const bars = dailyBars("2024-01-02", 365);
    const { client, calls } = createFakeClient((id) =>
      runResult(id, barsPayload(bars), {
        usedId: DAILY_WINDOW_ENDPOINT,
        attempts: [{ id: DAILY_ENDPOINT, errorCode: "blocked_endpoint", latencyMs: 0 }],
      }),
    );

    const fetched = await fetchDailyBarsViaDatasource("600519.SH", FROM_2024, TO_2024, { client });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.id).toBe(DAILY_ENDPOINT);
    expect(calls[0]!.params).toMatchObject({
      symbol: "600519.SH",
      from: "2024-01-01",
      to: "2024-12-31",
      limit: 267,
    });
    expect(fetched.usedId).toBe(DAILY_WINDOW_ENDPOINT);
    expect(fetched.usedIds).toEqual([DAILY_WINDOW_ENDPOINT]);
    expect(fetched.degraded).toBe(true);
    expect(fetched.adjustment).toBe("qfq");
    expect(fetched.bars).toHaveLength(365);
    expect(fetched.attempts).toEqual([
      { id: DAILY_ENDPOINT, errorCode: "blocked_endpoint", latencyMs: 0 },
    ]);
    expect(fetched.notices).toEqual([]);
  });

  it("escalates to the window-capable fallback when the tail payload misses the window", async () => {
    const tail = dailyBars("2026-05-01", 20); // latest bars only, outside the 2024 window
    const windowBars = dailyBars("2024-01-02", 365);
    const { client, calls } = createFakeClient((id, _params) => {
      if (id === DAILY_ENDPOINT) {
        return runResult(id, barsPayload(tail), { usedId: DAILY_WINDOW_ENDPOINT });
      }
      if (id === DAILY_WINDOW_ENDPOINT) {
        return runResult(id, barsPayload(windowBars), { usedId: DAILY_WINDOW_ENDPOINT });
      }
      throw new Error(`unexpected endpoint ${id}`);
    });

    const fetched = await fetchDailyBarsViaDatasource("600519", FROM_2024, TO_2024, { client });

    expect(calls.map((call) => call.id)).toEqual([DAILY_ENDPOINT, DAILY_WINDOW_ENDPOINT]);
    expect(calls[1]!.params).toMatchObject({
      symbol: "600519.SH",
      from: "2024-01-01",
      to: "2024-12-31",
    });
    expect(calls[1]!.params.limit).toBeLessThanOrEqual(640);
    expect(fetched.bars).toHaveLength(365);
    expect(fetched.usedId).toBe(DAILY_WINDOW_ENDPOINT);
    expect(fetched.degraded).toBe(true);
    expect(fetched.incompleteSlices).toBe(0);
  });

  it("marks a serving primary as not degraded", async () => {
    const bars = dailyBars("2024-01-02", 365);
    const { client } = createFakeClient((id) => runResult(id, barsPayload(bars)));

    const fetched = await fetchDailyBarsViaDatasource("600519.SH", FROM_2024, TO_2024, { client });

    expect(fetched.usedId).toBe(DAILY_ENDPOINT);
    expect(fetched.usedIds).toEqual([DAILY_ENDPOINT]);
    expect(fetched.degraded).toBe(false);
  });

  it("reports unadjusted bars instead of hiding the adjustment mismatch", async () => {
    const rawBars = dailyBars("2024-01-02", 365);
    const { client } = createFakeClient((id) => {
      if (id === DAILY_ENDPOINT) {
        return runResult(id, barsPayload(rawBars), { usedId: DAILY_RAW_ENDPOINT });
      }
      throw new Error(`endpoint ${id} unavailable`);
    });

    const fetched = await fetchDailyBarsViaDatasource("600519.SH", FROM_2024, TO_2024, { client });

    expect(fetched.adjustment).toBe("none");
    expect(fetched.usedId).toBe(DAILY_RAW_ENDPOINT);
    expect(fetched.degraded).toBe(true);
  });

  it("escapes to the raw spare tyre when the window fallback fails, still reporting 'none'", async () => {
    const rawBars = dailyBars("2024-01-02", 365);
    const { client, calls } = createFakeClient((id) => {
      if (id === DAILY_ENDPOINT) return runResult(id, barsPayload([]), {});
      if (id === DAILY_WINDOW_ENDPOINT) throw new Error("tencent down");
      if (id === DAILY_RAW_ENDPOINT) return runResult(id, barsPayload(rawBars), {});
      throw new Error(`unexpected endpoint ${id}`);
    });

    const fetched = await fetchDailyBarsViaDatasource("600519.SH", FROM_2024, TO_2024, { client });

    expect(calls.map((call) => call.id)).toEqual([
      DAILY_ENDPOINT,
      DAILY_WINDOW_ENDPOINT,
      DAILY_RAW_ENDPOINT,
    ]);
    expect(fetched.adjustment).toBe("none");
    expect(fetched.bars).toHaveLength(365);
  });

  it("throws when no source returns a bar", async () => {
    const { client } = createFakeClient((id) => runResult(id, barsPayload([])));
    await expect(
      fetchDailyBarsViaDatasource("600519.SH", FROM_2024, TO_2024, { client }),
    ).rejects.toThrow(/no daily bars/i);
  });

  it("uses BY for Beijing without asking mainland spares to fill gaps", async () => {
    const { client, calls } = createFakeClient(() =>
      runResult("cn.equity.daily_biying", barsPayload(dailyBars("2024-12-01", 2))),
    );
    Object.assign(client, { resolveCapability: () => ({ primary: "cn.equity.daily_biying" }) });
    const result = await fetchDailyBarsViaDatasource("920000.BJ", FROM_2024, TO_2024, { client });
    expect(calls.map((c) => c.id)).toEqual(["equity.daily.cn"]);
    expect(result).toMatchObject({
      degraded: false,
      incompleteSlices: 1,
      usedId: "cn.equity.daily_biying",
    });
  });

  it("refuses 北交所 symbols up front (the daily fallbacks cannot serve them)", async () => {
    const { client, calls } = createFakeClient((id) => runResult(id, barsPayload([])));
    await expect(
      fetchDailyBarsViaDatasource("920000.BJ", FROM_2024, TO_2024, { client }),
    ).rejects.toThrow(/北交所/);
    expect(calls).toHaveLength(0);
  });

  it("only asks the chain once, then keeps using the window fallback for later slices", async () => {
    const from = new Date(Date.UTC(2022, 0, 1));
    const to = new Date(Date.UTC(2025, 11, 31));
    const { client, calls } = createFakeClient((id, params) => {
      if (id === DAILY_ENDPOINT) {
        return runResult(id, barsPayload(dailyBars("2026-05-01", 10)), {
          usedId: DAILY_WINDOW_ENDPOINT,
        });
      }
      if (id === DAILY_WINDOW_ENDPOINT) {
        // Echo a two-bar payload that covers the requested slice.
        const start = String(params.from);
        const end = String(params.to);
        const startMs = Date.parse(`${start}T00:00:00.000Z`);
        const endMs = Date.parse(`${end}T00:00:00.000Z`);
        const bars = [
          bar(new Date(startMs + 86_400_000).toISOString().slice(0, 10)),
          bar(
            new Date(Math.max(startMs + 86_400_000, endMs - 86_400_000)).toISOString().slice(0, 10),
          ),
        ];
        return runResult(id, barsPayload(bars), { usedId: DAILY_WINDOW_ENDPOINT });
      }
      throw new Error(`unexpected endpoint ${id}`);
    });

    const fetched = await fetchDailyBarsViaDatasource("600519.SH", from, to, { client });

    const chains = calls.filter((call) => call.id === DAILY_ENDPOINT);
    const windows = calls.filter((call) => call.id === DAILY_WINDOW_ENDPOINT);
    expect(chains).toHaveLength(1);
    expect(windows).toHaveLength(planWindows(from, to).length);
    expect(fetched.slices).toBe(windows.length);
    expect(fetched.bars.length).toBeGreaterThanOrEqual(2);
  });
});

describe("listUniverseViaDatasource", () => {
  it("pages until an empty page and applies the shared A-share filters", async () => {
    const pageOne = [
      { symbol: "600519.SH", name: "贵州茅台", price: 1500 },
      { symbol: "000001.SZ", name: "平安银行", price: 10 },
      { symbol: "200002.SZ", name: "B股示例", price: 1 },
      { symbol: "600000.SH", name: "*ST示例", price: 5 },
      { symbol: "600001.SH", name: "停牌示例", price: null },
      { symbol: "920000.BJ", name: "北交所示例", price: 10 },
    ];
    const { client, calls } = createFakeClient((id, params) => {
      const page = Number(params.page);
      if (id !== UNIVERSE_ENDPOINT) throw new Error(`unexpected endpoint ${id}`);
      return runResult(id, page === 1 ? { symbols: pageOne } : { symbols: [] }, {
        usedId: "cn.equity.universe_sina",
        attempts: [{ id: UNIVERSE_ENDPOINT, errorCode: "blocked_endpoint", latencyMs: 0 }],
      });
    });

    const listed = await listUniverseViaDatasource({ client, pageSize: 100, sleepMs: 0 });

    expect(calls.map((call) => Number(call.params.page))).toEqual([1, 2]);
    expect(listed.usedId).toBe("cn.equity.universe_sina");
    expect(listed.usedIds).toEqual(["cn.equity.universe_sina"]);
    expect(listed.degraded).toBe(true);
    expect(listed.hasMarketCap).toBe(false);
    expect(listed.universe.rowsFetched).toBe(6);
    expect(listed.universe.total).toBe(6);
    expect(listed.universe.pagesFetched).toBe(2);
    expect(listed.universe.filtered).toMatchObject({ bShare: 1, st: 1, noPrice: 1 });
    // 9xxxxx Beijing codes keep the vendor's `bj` exchange prefix.
    expect(listed.universe.symbols.map((entry) => entry.symbol).sort()).toEqual([
      "000001.SZ",
      "600519.SH",
      "920000.BJ",
    ]);
  });

  it("stops early once the symbol target is met when the source has no market cap", async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({
      symbol: `${String(600000 + index).padStart(6, "0")}.SH`,
      name: `样本${index}`,
      price: 10 + index,
    }));
    const { client, calls } = createFakeClient((id) =>
      runResult(id, { symbols: page }, { usedId: "cn.equity.universe_sina" }),
    );

    const listed = await listUniverseViaDatasource({
      client,
      pageSize: 100,
      sleepMs: 0,
      targetSymbolCount: 10,
    });

    expect(calls).toHaveLength(1);
    expect(listed.universe.truncated).toBe(true);
    expect(listed.universe.pagesFetched).toBe(1);
  });

  it("counts only the target-filtered symbols towards the paging target", async () => {
    const bjPage = Array.from({ length: 100 }, (_, index) => ({
      symbol: `${String(920000 + index).padStart(6, "0")}.BJ`,
      name: `北交所${index}`,
      price: 10,
    }));
    const shPage = Array.from({ length: 100 }, (_, index) => ({
      symbol: `${String(600000 + index).padStart(6, "0")}.SH`,
      name: `沪市${index}`,
      price: 10,
    }));
    const { client, calls } = createFakeClient((id, params) =>
      runResult(
        id,
        { symbols: Number(params.page) === 1 ? bjPage : shPage },
        { usedId: "cn.equity.universe_sina" },
      ),
    );

    const listed = await listUniverseViaDatasource({
      client,
      pageSize: 100,
      sleepMs: 0,
      targetSymbolCount: 10,
      targetSymbolFilter: (symbol) => /\.(SH|SZ)$/.test(symbol),
    });

    // Page 1 is all 北交所 (unservable), so the target is only met on page 2.
    expect(calls).toHaveLength(2);
    expect(listed.universe.symbols.length).toBe(200);
    expect(listed.universe.truncated).toBe(true);
  });
});
