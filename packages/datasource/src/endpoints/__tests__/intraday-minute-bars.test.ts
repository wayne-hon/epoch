import { describe, expect, it } from "vitest";
import { jsonResponse } from "../../__tests__/helpers";
import type { EndpointDefinition } from "../../definition";
import { executeEndpoint, executeEndpointWithFallbacks } from "../../execute";
import type { FetchLike, FetchResponseLike } from "../../transport";
import { capabilityOf, ENDPOINT_ANNOTATIONS, vendorIdOf } from "../../vendors";
import { builtinEndpoints } from "..";

/**
 * Offline contract tests for the fifth batch (2026-12-04): today's intraday
 * series (`cn.equity.intraday_today` with its Tencent spare
 * `cn.equity.intraday_today_tx`) and minute bars (`cn.equity.minute_bars`).
 *
 * Fixtures are trimmed copies of the real responses captured while probing, so
 * the three traps the live feed showed are pinned here: the Eastmoney `trends`
 * rows are comma-separated strings whose column order is set by `fields2`
 * (f56 is 手, ×100 → 股), the Tencent minute rows carry *cumulative* volume and
 * turnover (per-minute values are deltas), and both feeds print rows outside
 * the continuous auctions (09:25 / 15:06+) that must be skipped.
 */

/* ------------------------------------------------------------------ */
/* Fixtures and transport doubles                                      */
/* ------------------------------------------------------------------ */

function endpointOf(id: string): EndpointDefinition {
  const definition = builtinEndpoints.find((candidate) => candidate.id === id);
  if (!definition) throw new Error(`missing built-in endpoint ${id}`);
  return definition;
}

function resolveEndpoint(id: string): EndpointDefinition | undefined {
  return builtinEndpoints.find((candidate) => candidate.id === id);
}

async function run(id: string, fetchImpl: FetchLike) {
  const definition = endpointOf(id);
  return executeEndpoint(definition, definition.sampleParams, { fetchImpl });
}

/** JSON response that also exposes the request URL (`Response.url` stand-in). */
function jsonResponseWithUrl(payload: unknown, url: string): FetchResponseLike {
  return { ...jsonResponse(payload), url } as FetchResponseLike;
}

/** Real-shaped Eastmoney `trends2` body, trimmed to a handful of minutes. */
const EM_TRENDS = {
  rc: 0,
  data: {
    code: "600519",
    market: 1,
    name: "贵州茅台",
    decimal: 2,
    preClose: 1481.78,
    trends: [
      // 09:25 call-auction print — outside the continuous session, skipped.
      "2026-12-03 09:25,1480.00,1480.00,1480.00,1480.00,500,74000000.00,1480.000",
      "2026-12-03 09:30,1477.02,1477.02,1477.02,1477.02,163,24075426.00,1477.020",
      "2026-12-03 09:31,1477.88,1478.42,1481.78,1476.30,673,99528308.00,1478.036",
      // Unordered row: the parser must sort ascending.
      "2026-12-03 13:01,1470.00,1472.00,1473.00,1469.00,100,14720000.00,1470.500",
      // Duplicate clock: the later occurrence wins.
      "2026-12-03 09:31,1478.00,1480.00,1480.00,1477.00,10,1480000.00,1478.100",
      // After-hours repeat — skipped (values no longer move on the real feed).
      "2026-12-03 15:06,1485.00,1485.00,1485.00,1485.00,0,0.00,1476.140",
      // Broken cells: too few fields, malformed stamp, zero price.
      "2026-12-03 09:32,1480.00,1481.00",
      "not-a-stamp,1480.00,1480.00,1480.00,1480.00,10,100.00,1480.000",
      "2026-12-03 09:33,0,0,0,0,100,100.00,0.000",
    ],
  },
};

/** Real-shaped Tencent minute body: cumulative 手/元 counters plus quote cells. */
const TX_MINUTE = {
  code: 0,
  msg: "",
  data: {
    sh600519: {
      data: {
        date: "20261203",
        data: [
          // Call auction and after-hours rows are skipped by the parser.
          "0925 1480.00 0 0.00",
          "0930 1477.02 163 24075426.00",
          "0931 1478.42 836 123563827.02",
          // Lunch break: cumulative counters keep rising across it.
          "1300 1470.00 1000 147000000.00",
          "1500 1470.00 1200 176400000.00",
          "1506 1470.00 1200 176400000.00",
        ],
      },
      qt: {
        // The real feed ships this empty array first; name/prevClose live in the
        // security-keyed array that follows.
        v_ff_sh600519: [] as unknown[],
        sh600519: [
          "1",
          "贵州茅台",
          "600519",
          "1485.00",
          "1481.78",
          "1477.02",
          "29834",
          "16197",
          "13638",
        ],
      },
    },
  },
};

/** Real-shaped Sina minute-kline rows (numeric strings, bar end clock). */
const SINA_MINUTE_ROWS = [
  {
    day: "2026-12-03 09:35:00",
    open: "1477.020",
    high: "1478.000",
    low: "1476.500",
    close: "1477.500",
    volume: "104850",
    amount: "150627346.0625",
  },
  {
    day: "2026-12-03 09:30:00",
    open: "1477.020",
    high: "1477.020",
    low: "1476.000",
    close: "1477.020",
    volume: "16300",
    amount: "24075426.0000",
  },
  {
    day: "2026-12-03 09:40:00",
    open: "1477.500",
    high: "1479.000",
    low: "1477.000",
    close: "1478.800",
    volume: "82900",
    amount: "122400000.2500",
  },
];

const SINA_MINUTE_URL =
  "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=sh600519&scale=5&ma=no&datalen=48";

/* ------------------------------------------------------------------ */
/* Catalog contract                                                    */
/* ------------------------------------------------------------------ */

describe("fifth batch catalog contract", () => {
  it("registers the three intraday endpoints with their measured tiers", () => {
    const intraday = endpointOf("cn.equity.intraday_today");
    expect(intraday.provider).toBe("eastmoney");
    expect(intraday.category).toBe("equity");
    expect(intraday.rateLimitClass).toBe("eastmoney_push2");
    expect(intraday.cacheTtlSec).toBe(5);
    expect(intraday.tier).toBe("probation");
    expect(intraday.fallbacks).toEqual(["cn.equity.intraday_today_tx"]);

    const tx = endpointOf("cn.equity.intraday_today_tx");
    expect(tx.provider).toBe("tencent");
    expect(tx.rateLimitClass).toBe("none");
    expect(tx.tier).toBe("certified");

    const minute = endpointOf("cn.equity.minute_bars");
    expect(minute.provider).toBe("sina");
    expect(minute.rateLimitClass).toBe("none");
    expect(minute.cacheTtlSec).toBe(30);
    expect(minute.tier).toBe("certified");
  });

  it("annotates vendor/capability centrally (no per-file metadata)", () => {
    expect(ENDPOINT_ANNOTATIONS["cn.equity.intraday_today"]).toEqual({
      vendor: "eastmoney",
      capability: "equity.intraday.cn",
    });
    expect(capabilityOf("cn.equity.intraday_today")).toBe("equity.intraday.cn");
    expect(capabilityOf("cn.equity.intraday_today_tx")).toBe("equity.intraday.cn");
    expect(capabilityOf("cn.equity.minute_bars")).toBe("equity.minute_bars.cn");
    expect(vendorIdOf("cn.equity.intraday_today_tx")).toBe("tencent");
    expect(vendorIdOf("cn.equity.minute_bars")).toBe("sina");
  });
});

/* ------------------------------------------------------------------ */
/* cn.equity.intraday_today — Eastmoney trends2                        */
/* ------------------------------------------------------------------ */

describe("cn.equity.intraday_today", () => {
  it("builds the trends2 request with the exact fields2 column order", () => {
    const request = endpointOf("cn.equity.intraday_today").buildRequest({ symbol: "600519.SH" });
    const url = new URL(request.url);
    expect(url.pathname).toBe("/api/qt/stock/trends2/get");
    expect(url.searchParams.get("secid")).toBe("1.600519");
    expect(url.searchParams.get("fields1")).toBe("f1,f2,f3,f4,f5,f6,f7,f8");
    expect(url.searchParams.get("fields2")).toBe("f51,f52,f53,f54,f55,f56,f57,f58");
    expect(url.searchParams.get("ndays")).toBe("1");
    expect(url.searchParams.get("iscr")).toBe("0");
    expect(request.headers?.Referer).toBe("https://quote.eastmoney.com/");
  });

  it("maps Shenzhen symbols to market 0 and rejects Beijing listings", () => {
    const request = endpointOf("cn.equity.intraday_today").buildRequest({ symbol: "000001.SZ" });
    expect(new URL(request.url).searchParams.get("secid")).toBe("0.000001");
    expect(() =>
      endpointOf("cn.equity.intraday_today").buildRequest({ symbol: "920000.BJ" }),
    ).toThrow(/Beijing/);
  });

  it("normalises minute rows: HH:MM clock, 手→股 volume, price = minute close", async () => {
    const execution = await run("cn.equity.intraday_today", async () => jsonResponse(EM_TRENDS));
    expect(execution.httpStatus).toBe(200);
    const data = execution.data as {
      symbol: string;
      name: string;
      date: string;
      prevClose: number;
      points: Array<{
        time: string;
        price: number;
        avgPrice?: number;
        volume: number;
        amount?: number;
      }>;
      skipped: number;
    };
    expect(data.symbol).toBe("600519.SH");
    expect(data.name).toBe("贵州茅台");
    expect(data.date).toBe("2026-12-03");
    expect(data.prevClose).toBe(1481.78);
    // Ascending by minute; duplicate 09:31 keeps the later occurrence.
    expect(data.points.map((point) => point.time)).toEqual(["09:30", "09:31", "13:01"]);
    expect(data.points[0]).toEqual({
      time: "09:30",
      price: 1477.02,
      avgPrice: 1477.02,
      volume: 16300,
      amount: 24075426,
    });
    // f53 (close) is the plotted price, not f52 (open) and not f54 (high).
    expect(data.points[1]).toMatchObject({ price: 1480, volume: 1000, amount: 1480000 });
    expect(data.points[2]).toMatchObject({ price: 1472, volume: 10000, amount: 14720000 });
    // 09:25 auction, 15:06 after-hours and the three broken rows are counted.
    expect(data.skipped).toBe(5);
  });

  it("returns decode_error when the upstream has no data (unknown symbol)", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({ rc: 0, data: null });
    const execution = run("cn.equity.intraday_today", fetchImpl);
    await expect(execution).rejects.toMatchObject({ code: "decode_error" });
  });

  it("returns decode_error when every row is unusable instead of an empty chart", async () => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse({
        data: {
          code: "600519",
          preClose: 1481.78,
          trends: ["2026-12-03 15:06,1485,1485,1485,1485,0,0.00,1476.14", "garbage"],
        },
      });
    await expect(run("cn.equity.intraday_today", fetchImpl)).rejects.toMatchObject({
      code: "decode_error",
    });
  });
});

/* ------------------------------------------------------------------ */
/* cn.equity.intraday_today_tx — Tencent minute feed                    */
/* ------------------------------------------------------------------ */

describe("cn.equity.intraday_today_tx", () => {
  it("builds the Tencent minute URL and skips unmappable symbols", () => {
    const request = endpointOf("cn.equity.intraday_today_tx").buildRequest({ symbol: "600519.SH" });
    expect(request.url).toBe("https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=sh600519");
    expect(request.headers?.Referer).toBe("https://gu.qq.com/");
    expect(() =>
      endpointOf("cn.equity.intraday_today_tx").buildRequest({ symbol: "920000.BJ" }),
    ).toThrow(/Beijing/);
  });

  it("differences the cumulative counters into per-minute 股/元 and derives VWAP", async () => {
    const execution = await run("cn.equity.intraday_today_tx", async () => jsonResponse(TX_MINUTE));
    const data = execution.data as {
      symbol: string;
      name: string;
      date: string;
      prevClose: number;
      points: Array<{
        time: string;
        price: number;
        avgPrice?: number;
        volume: number;
        amount?: number;
      }>;
      skipped: number;
    };
    expect(data.symbol).toBe("600519.SH");
    expect(data.name).toBe("贵州茅台");
    expect(data.date).toBe("2026-12-03");
    expect(data.prevClose).toBe(1481.78);
    expect(data.points.map((point) => point.time)).toEqual(["09:30", "09:31", "13:00", "15:00"]);
    expect(data.points[0]).toEqual({
      time: "09:30",
      price: 1477.02,
      avgPrice: 1477.02,
      volume: 16300,
      amount: 24075426,
    });
    // 836−163 = 673 手 = 67,300 股; amount is the cumulative difference.
    expect(data.points[1]?.volume).toBe(67300);
    expect(data.points[1]?.amount).toBeCloseTo(99488401.02, 2);
    expect(data.points[1]?.avgPrice).toBeCloseTo(1478.036, 3);
    // 09:25 auction + 15:06 after-hours rows are skipped, never plotted.
    expect(data.skipped).toBe(2);
  });

  it("drops a row whose cumulative counter goes backwards", async () => {
    const body = {
      code: 0,
      data: {
        sh600519: {
          data: {
            date: "20261203",
            data: ["0930 1477.02 163 24075426.00", "0931 1478.42 100 12000000.00"],
          },
        },
      },
    };
    const execution = await run("cn.equity.intraday_today_tx", async () => jsonResponse(body));
    const data = execution.data as { points: Array<{ time: string }>; skipped: number };
    expect(data.points.map((point) => point.time)).toEqual(["09:30"]);
    expect(data.skipped).toBe(1);
  });

  it("fails as decode_error on upstream error codes, missing dates and empty series", async () => {
    const notFound: FetchLike = async () => jsonResponse({ code: 92, msg: "no data", data: {} });
    await expect(run("cn.equity.intraday_today_tx", notFound)).rejects.toMatchObject({
      code: "decode_error",
    });

    const noDate: FetchLike = async () =>
      jsonResponse({
        code: 0,
        data: { sh600519: { data: { data: ["0930 1477.02 163 24075426.00"] } } },
      });
    await expect(run("cn.equity.intraday_today_tx", noDate)).rejects.toMatchObject({
      code: "decode_error",
    });

    const empty: FetchLike = async () =>
      jsonResponse({ code: 0, data: { sh600519: { data: { date: "20261203", data: [] } } } });
    await expect(run("cn.equity.intraday_today_tx", empty)).rejects.toMatchObject({
      code: "decode_error",
    });
  });

  it("serves as the declared fallback when the Eastmoney host is reset", async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.includes("push2his.eastmoney.com")) throw new TypeError("socket hang up");
      return jsonResponse(TX_MINUTE);
    };
    const execution = await executeEndpointWithFallbacks(
      endpointOf("cn.equity.intraday_today"),
      { symbol: "600519.SH" },
      { fetchImpl, resolve: resolveEndpoint },
    );
    expect(execution.usedId).toBe("cn.equity.intraday_today_tx");
    expect(execution.attempts).toEqual([
      expect.objectContaining({ id: "cn.equity.intraday_today", errorCode: "network_error" }),
    ]);
    expect((execution.data as { points: unknown[] }).points).toHaveLength(4);
    expect(calls).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* cn.equity.minute_bars — Sina getKLineData with scale=5/15/30/60      */
/* ------------------------------------------------------------------ */

describe("cn.equity.minute_bars", () => {
  it("maps the platform interval to the vendor scale and caps datalen at 1000", () => {
    const definition = endpointOf("cn.equity.minute_bars");
    const five = new URL(
      definition.buildRequest({ symbol: "600519.SH", interval: "5m", limit: 48 }).url,
    );
    expect(five.searchParams.get("symbol")).toBe("sh600519");
    expect(five.searchParams.get("scale")).toBe("5");
    expect(five.searchParams.get("ma")).toBe("no");
    expect(five.searchParams.get("datalen")).toBe("48");
    expect(
      definition.buildRequest({ symbol: "600519.SH", interval: "60m", limit: 16 }).url,
    ).toContain("scale=60");
    expect(definition.buildRequest({ symbol: "600519.SH" }).url).toContain("datalen=240");
    // 1001 exceeds the measured upstream cap → invalid_params before any request.
    const invalid = definition.params.safeParse({ symbol: "600519.SH", limit: 1001 });
    expect(invalid.success).toBe(false);
  });

  it("recovers symbol/interval from the request URL and normalises bars ascending", async () => {
    const fetchImpl: FetchLike = async () => jsonResponseWithUrl(SINA_MINUTE_ROWS, SINA_MINUTE_URL);
    const execution = await run("cn.equity.minute_bars", fetchImpl);
    const data = execution.data as {
      symbol: string;
      interval: string;
      bars: Array<{ time: string; open: number; close: number; volume: number; amount?: number }>;
    };
    expect(data.symbol).toBe("600519.SH");
    expect(data.interval).toBe("5m");
    expect(data.bars.map((bar) => bar.time)).toEqual([
      "2026-12-03T09:30:00+08:00",
      "2026-12-03T09:35:00+08:00",
      "2026-12-03T09:40:00+08:00",
    ]);
    expect(data.bars[1]).toMatchObject({
      open: 1477.02,
      high: 1478,
      low: 1476.5,
      close: 1477.5,
      volume: 104850,
    });
    expect(data.bars[1]?.amount).toBeCloseTo(150627346.0625, 4);
  });

  it("honours the 15m/30m/60m scales from the response URL", async () => {
    for (const [scale, interval] of [
      [15, "15m"],
      [30, "30m"],
      [60, "60m"],
    ] as const) {
      const url = `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=sh600519&scale=${scale}&ma=no&datalen=48`;
      const fetchImpl: FetchLike = async () => jsonResponseWithUrl(SINA_MINUTE_ROWS, url);
      const execution = await run("cn.equity.minute_bars", fetchImpl);
      expect((execution.data as { interval: string }).interval).toBe(interval);
    }
  });

  it("drops malformed rows, de-duplicates clocks and counts the skips", async () => {
    const rows = [
      ...SINA_MINUTE_ROWS,
      // Duplicate 09:35 with a later close — the later occurrence must win.
      {
        day: "2026-12-03 09:35:00",
        open: "1477.020",
        high: "1478.000",
        low: "1476.500",
        close: "1478.000",
        volume: "104850",
      },
      { day: "2026-12-03 09:45:00", open: "1478.000", close: "1478.000" },
      {
        day: "2026-12-03 09:50:00",
        open: "1478.000",
        high: "1477.000",
        low: "1479.000",
        close: "1478.000",
        volume: "1000",
      },
      { day: "bad-clock", open: "1", high: "1", low: "1", close: "1", volume: "1" },
    ];
    const fetchImpl: FetchLike = async () => jsonResponseWithUrl(rows, SINA_MINUTE_URL);
    const execution = await run("cn.equity.minute_bars", fetchImpl);
    const data = execution.data as {
      bars: Array<{ time: string; close: number }>;
      skipped: number;
    };
    expect(data.bars).toHaveLength(3);
    expect(data.bars.find((bar) => bar.time === "2026-12-03T09:35:00+08:00")?.close).toBe(1478);
    expect(data.skipped).toBe(3);
  });

  it("treats an empty array as no bars but null as decode_error", async () => {
    const empty: FetchLike = async () => jsonResponseWithUrl([], SINA_MINUTE_URL);
    const emptyRun = await run("cn.equity.minute_bars", empty);
    expect(emptyRun.data).toEqual({ symbol: "600519.SH", interval: "5m", bars: [] });

    const nullBody: FetchLike = async () => jsonResponseWithUrl(null, SINA_MINUTE_URL);
    await expect(run("cn.equity.minute_bars", nullBody)).rejects.toMatchObject({
      code: "decode_error",
    });
  });

  it("refuses to guess the interval when the transport exposes no URL", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse(SINA_MINUTE_ROWS);
    const execution = run("cn.equity.minute_bars", fetchImpl);
    await expect(execution).rejects.toMatchObject({ code: "decode_error" });
  });

  it("rejects an unsupported scale instead of inventing an interval", async () => {
    const url =
      "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=sh600519&scale=7&ma=no&datalen=48";
    const fetchImpl: FetchLike = async () => jsonResponseWithUrl(SINA_MINUTE_ROWS, url);
    await expect(run("cn.equity.minute_bars", fetchImpl)).rejects.toMatchObject({
      code: "decode_error",
    });
  });
});

/* ------------------------------------------------------------------ */
/* Shared error contract                                               */
/* ------------------------------------------------------------------ */

describe("intraday error classification", () => {
  it("surfaces invalid params before building any request", async () => {
    const definition = endpointOf("cn.equity.intraday_today");
    const error = await Promise.resolve()
      .then(() =>
        executeEndpoint(
          definition,
          { symbol: "AAPL" },
          { fetchImpl: async () => jsonResponse({}) },
        ),
      )
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "invalid_params" });
  });
});
