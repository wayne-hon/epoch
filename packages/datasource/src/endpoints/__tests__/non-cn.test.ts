import { describe, expect, it } from "vitest";
import { jsonResponse } from "../../__tests__/helpers";
import type { EndpointDefinition } from "../../definition";
import { executeEndpoint } from "../../execute";
import { hostOf, resolveHostPolicy } from "../../host-policy";
import type { FetchLike, FetchResponseLike } from "../../transport";
import { builtinEndpoints } from "..";
import { hkStockCode, hkTicker, usSinaQuoteCode, usTicker } from "../shared";

/**
 * Offline contract tests for the sixth batch (2026-12-05): the non-CN markets.
 *
 * Fixtures are trimmed copies of the responses captured while probing, so the
 * traps the live feeds showed are pinned here: Sina's US daily body is a *bare
 * array* of single-letter keys that always carries the full history (`limit` is
 * a local tail slice), Tencent's HK `qfqday` rows are **open-close-high-low** and
 * may carry a dividend object after volume, and both `hq.sinajs.cn` feeds are
 * GBK JavaScript assignments that answer an empty string for unknown codes.
 */

/* ------------------------------------------------------------------ */
/* Endpoint lookup + transport doubles                                 */
/* ------------------------------------------------------------------ */

function endpointOf(id: string): EndpointDefinition {
  const definition = builtinEndpoints.find((candidate) => candidate.id === id);
  if (!definition) throw new Error(`missing built-in endpoint ${id}`);
  return definition;
}

async function run(id: string, fetchImpl: FetchLike, params?: Record<string, unknown>) {
  const definition = endpointOf(id);
  return executeEndpoint(definition, params ?? definition.sampleParams, { fetchImpl });
}

/** JSON body that also exposes the request URL, like a real `Response.url`. */
function jsonFetch(payload: unknown, url: string): FetchLike {
  return async () => ({ ...jsonResponse(payload), url }) as FetchResponseLike;
}

/** GBK text body (the transport double has no `arrayBuffer`, so `text()` is used). */
function textFetch(body: string, url: string): FetchLike {
  return async () =>
    ({
      ok: true,
      status: 200,
      url,
      headers: { get: () => "text/plain; charset=GBK" },
      text: async () => body,
      json: async () => JSON.parse(body),
    }) as FetchResponseLike;
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

/** Real-shaped Sina US daily rows: numeric strings, single-letter keys. */
const US_DAILY_ROWS = [
  { d: "2022-01-04", o: "182.01", h: "182.88", l: "177.71", c: "179.70", v: "125000000", a: "0" },
  // Unordered row: the parser must sort ascending.
  { d: "2022-01-03", o: "181.00", h: "183.00", l: "180.00", c: "182.01", v: "110000000", a: "0" },
  // Duplicate date: the later occurrence wins.
  { d: "2022-01-04", o: "182.01", h: "182.90", l: "177.70", c: "179.75", v: "125100000", a: "0" },
  // Broken rows: missing volume, zero price, high < low.
  { d: "2022-01-05", o: "180.00", h: "181.00", l: "179.00", c: "180.50" },
  { d: "2022-01-06", o: "0", h: "0", l: "0", c: "0", v: "10" },
  { d: "2022-01-07", o: "180.00", h: "179.00", l: "181.00", c: "180.50", v: "10" },
  { d: "not-a-date", o: "180.00", h: "181.00", l: "179.00", c: "180.50", v: "10" },
];

/** Real-shaped Tencent HK `qfqday` block (callback body, dividend object inline). */
const HK_DAILY_BODY = {
  code: 0,
  msg: "",
  data: {
    hk00700: {
      qfqday: [
        // Vendor order is open-close-high-low, not OHLC.
        [
          "2026-09-10",
          "430.000",
          "425.600",
          "430.800",
          "425.000",
          "22333165.000",
          { cqr: "2026-09-10", FHcontent: "" },
          "0.250",
          "953318.920",
        ],
        ["2026-09-11", "419.400", "428.400", "430.800", "419.400", "15628379.000"],
        // Duplicate date: later row wins.
        ["2026-09-11", "419.400", "428.500", "430.800", "419.400", "15628380.000"],
        // Broken: too few columns / zero price.
        ["2026-09-12", "419.400"],
        ["2026-09-13", "0", "0", "0", "0", "10"],
      ],
    },
  },
};

/** Real-shaped Sina `gb_aapl` body captured on 2026-12-05. */
const US_QUOTE_TEXT =
  'var hq_str_gb_aapl="苹果,345.8700,-0.28,2026-12-05 09:16:07,-0.9800,349.7600,350.9199,344.2700,360.8300,242.3500,34402410,46220228,5026245788685,9.01,38.390000,0.00,0.00,0.00,0.00,14532182001,63,344.7500,-0.32,-1.12,Dec 04 07:59PM EST,Dec 04 04:00PM EST,346.8500,4750141,1,2026,11934238009.0000,346.9000,344.7500,1642829199.2392,345.7100,346.8500,,";\n';

/** Real-shaped Sina `hk00700` body captured on 2026-12-05. */
const HK_QUOTE_TEXT =
  'var hq_str_hk00700="TENCENT,腾讯控股,339.000,341.800,346.000,334.200,334.600,-7.200,-2.106,339.39999,339.39999,6066780415,17949068,0.000,0.000,631.641,333.000,2026/12/04,16:06";\n';

/* ------------------------------------------------------------------ */
/* Symbol mapping                                                      */
/* ------------------------------------------------------------------ */

describe("non-CN symbol mapping", () => {
  it("maps US tickers to the Sina daily and gb_ quote codes", () => {
    expect(usTicker(" aapl ")).toBe("AAPL");
    expect(usTicker("brk.b")).toBe("BRK.B");
    expect(usSinaQuoteCode("AAPL")).toBe("gb_aapl");
    expect(() => usTicker("600519.SH")).toThrow(/US ticker/);
    expect(() => usTicker("AAPL;DROP")).toThrow(/US ticker/);
  });

  it("zero-pads HK codes to the five-digit HKEX form", () => {
    expect(hkStockCode("00700")).toBe("00700");
    expect(hkStockCode("0700.HK")).toBe("00700");
    expect(hkStockCode("700")).toBe("00700");
    expect(hkTicker("0700.HK")).toBe("00700.HK");
    expect(() => hkStockCode("AAPL")).toThrow(/HK code/);
    expect(() => hkStockCode("123456")).toThrow(/HK code/);
  });

  it("serves the four new capabilities from the built-in catalog", () => {
    const expected: Record<string, { capability: string; vendor: string }> = {
      "us.equity.daily_sina": { capability: "us.equity.daily", vendor: "sina" },
      "hk.equity.daily_tx": { capability: "hk.equity.daily", vendor: "tencent" },
      "us.quote.sina": { capability: "us.quote", vendor: "sina" },
      "hk.quote.sina": { capability: "hk.quote", vendor: "sina" },
    };
    for (const [id, labels] of Object.entries(expected)) {
      const definition = endpointOf(id);
      expect(definition.capability).toBe(labels.capability);
      expect(definition.vendor).toBe(labels.vendor);
    }
  });

  it("keeps every new host inside the default politeness table", () => {
    for (const id of [
      "us.equity.daily_sina",
      "hk.equity.daily_tx",
      "us.quote.sina",
      "hk.quote.sina",
    ]) {
      const definition = endpointOf(id);
      const host = hostOf(definition.buildRequest(definition.sampleParams).url);
      expect(host).not.toBe("(unknown-host)");
      const policy = resolveHostPolicy(host);
      expect(policy.minIntervalMs).toBeGreaterThanOrEqual(600);
      expect(policy.dailyBudget).toBeGreaterThan(0);
    }
  });
});

/* ------------------------------------------------------------------ */
/* us.equity.daily_sina                                                */
/* ------------------------------------------------------------------ */

describe("us.equity.daily_sina (Sina US daily)", () => {
  it("sorts, de-duplicates, drops bad rows and slices the tail to `limit`", async () => {
    const execution = await run(
      "us.equity.daily_sina",
      jsonFetch(
        US_DAILY_ROWS,
        `https://stock.finance.sina.com.cn/usstock/api/json_v2.php/US_MinKService.getDailyK?symbol=AAPL&limit=2`,
      ),
      { symbol: "aapl", limit: 2 },
    );
    expect(execution.data).toEqual({
      symbol: "AAPL",
      currency: "USD",
      timezone: "America/New_York",
      // Last two usable days after the duplicate collapse (2022-01-04 revised).
      bars: [
        { date: "2022-01-03", open: 181, high: 183, low: 180, close: 182.01, volume: 110_000_000 },
        {
          date: "2022-01-04",
          open: 182.01,
          high: 182.9,
          low: 177.7,
          close: 179.75,
          volume: 125_100_000,
        },
      ],
      skipped: 4,
    });
  });

  it("returns the full usable history when `limit` exceeds it", async () => {
    const execution = await run(
      "us.equity.daily_sina",
      jsonFetch(
        US_DAILY_ROWS,
        "https://stock.finance.sina.com.cn/usstock/api/json_v2.php/US_MinKService.getDailyK?symbol=AAPL&limit=500",
      ),
      { symbol: "AAPL", limit: 500 },
    );
    expect((execution.data as { bars: unknown[] }).bars).toHaveLength(2);
  });

  it("builds a request with the upper-case ticker and the tail length", () => {
    const definition = endpointOf("us.equity.daily_sina");
    const request = definition.buildRequest({ symbol: "aapl", limit: 5 });
    expect(request.url).toContain("symbol=AAPL");
    expect(request.url).toContain("limit=5");
    expect(request.headers?.Referer).toBe("https://finance.sina.com.cn/");
  });

  it("fails as decode_error for an empty or fully-broken series", async () => {
    await expect(
      run(
        "us.equity.daily_sina",
        jsonFetch(
          [],
          "https://stock.finance.sina.com.cn/usstock/api/json_v2.php/US_MinKService.getDailyK?symbol=AAPL&limit=5",
        ),
        { symbol: "AAPL", limit: 5 },
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
    await expect(
      run(
        "us.equity.daily_sina",
        jsonFetch(
          [{ d: "2022-01-03" }],
          "https://stock.finance.sina.com.cn/usstock/api/json_v2.php/US_MinKService.getDailyK?symbol=AAPL&limit=5",
        ),
        { symbol: "AAPL", limit: 5 },
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("rejects a malformed ticker as invalid_params", async () => {
    const definition = endpointOf("us.equity.daily_sina");
    await expect(executeEndpoint(definition, { symbol: "AA PL", limit: 5 })).rejects.toMatchObject({
      code: "invalid_params",
    });
    await expect(
      executeEndpoint(definition, { symbol: "600519.SH", limit: 5 }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});

/* ------------------------------------------------------------------ */
/* hk.equity.daily_tx                                                  */
/* ------------------------------------------------------------------ */

describe("hk.equity.daily_tx (Tencent HK daily)", () => {
  it("maps open-close-high-low rows to OHLC and collapses duplicates", async () => {
    const execution = await run(
      "hk.equity.daily_tx",
      jsonFetch(
        HK_DAILY_BODY,
        "https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param=hk00700,day,2026-09-01,2026-09-30,60,qfq",
      ),
      { symbol: "0700.HK", from: "2026-09-01", to: "2026-09-30", limit: 60 },
    );
    expect(execution.data).toEqual({
      symbol: "00700.HK",
      currency: "HKD",
      timezone: "Asia/Hong_Kong",
      bars: [
        { date: "2026-09-10", open: 430, high: 430.8, low: 425, close: 425.6, volume: 22_333_165 },
        {
          date: "2026-09-11",
          open: 419.4,
          high: 430.8,
          low: 419.4,
          close: 428.5,
          volume: 15_628_380,
        },
      ],
      skipped: 2,
    });
  });

  it("accepts an empty window as an empty series", async () => {
    const execution = await run(
      "hk.equity.daily_tx",
      jsonFetch(
        { code: 0, data: { hk00700: { qfqday: [] } } },
        "https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param=hk00700,day,,,5,qfq",
      ),
    );
    expect(execution.data).toEqual({
      symbol: "00700.HK",
      currency: "HKD",
      timezone: "Asia/Hong_Kong",
      bars: [],
    });
  });

  it("fails as decode_error when the body identifies no stock or no rows array", async () => {
    await expect(
      run(
        "hk.equity.daily_tx",
        jsonFetch(
          { code: 0, data: {} },
          "https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param=hk00700,day,,,5,qfq",
        ),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
    await expect(
      run(
        "hk.equity.daily_tx",
        jsonFetch(
          { code: 0, data: { hk00700: { qt: {} } } },
          "https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param=hk00700,day,,,5,qfq",
        ),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("builds the vendor param with the padded code and honouring the window", () => {
    const definition = endpointOf("hk.equity.daily_tx");
    const bounded = decodeURIComponent(
      definition.buildRequest({ symbol: "0700.HK", from: "2024-01-01", to: "2024-12-31", limit: 5 })
        .url,
    );
    expect(bounded).toContain("param=hk00700,day,2024-01-01,2024-12-31,5,qfq");
    const unbounded = decodeURIComponent(definition.buildRequest({ symbol: "00700" }).url);
    expect(unbounded).toContain("param=hk00700,day,1990-01-01,2099-12-31,320,qfq");
  });

  it("rejects an inverted window as invalid_params", async () => {
    const definition = endpointOf("hk.equity.daily_tx");
    await expect(
      executeEndpoint(definition, { symbol: "00700", from: "2024-02-01", to: "2024-01-01" }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});

/* ------------------------------------------------------------------ */
/* us.quote.sina                                                       */
/* ------------------------------------------------------------------ */

describe("us.quote.sina (Sina US quote)", () => {
  it("parses the gb_ line into a normalised USD snapshot", async () => {
    const execution = await run(
      "us.quote.sina",
      textFetch(US_QUOTE_TEXT, "https://hq.sinajs.cn/list=gb_aapl"),
    );
    expect(execution.data).toEqual({
      symbol: "AAPL",
      name: "苹果",
      currency: "USD",
      timezone: "America/New_York",
      price: 345.87,
      change: -0.98,
      changePct: -0.28,
      prevClose: 346.85,
      open: 349.76,
      high: 350.9199,
      low: 344.27,
      high52w: 360.83,
      low52w: 242.35,
      volume: 34_402_410,
      avgVolume: 46_220_228,
      marketCap: 5_026_245_788_685,
      eps: 9.01,
      pe: 38.39,
      asOf: "2026-12-05 09:16:07",
      date: "2026-12-05",
      time: "09:16:07",
    });
  });

  it("fails as decode_error for an empty quote line or a non-assignment body", async () => {
    await expect(
      run(
        "us.quote.sina",
        textFetch('var hq_str_gb_aapl="";', "https://hq.sinajs.cn/list=gb_aapl"),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
    await expect(
      run("us.quote.sina", textFetch("<html>blocked</html>", "https://hq.sinajs.cn/list=gb_aapl")),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("builds the gb_ list request with the Sina referer", () => {
    const request = endpointOf("us.quote.sina").buildRequest({ symbol: "aapl" });
    expect(request.url).toBe("https://hq.sinajs.cn/list=gb_aapl");
    expect(request.headers?.Referer).toBe("https://finance.sina.com.cn");
  });
});

/* ------------------------------------------------------------------ */
/* hk.quote.sina                                                       */
/* ------------------------------------------------------------------ */

describe("hk.quote.sina (Sina HK quote)", () => {
  it("parses the hk line into a normalised HKD snapshot", async () => {
    const execution = await run(
      "hk.quote.sina",
      textFetch(HK_QUOTE_TEXT, "https://hq.sinajs.cn/list=hk00700"),
    );
    expect(execution.data).toEqual({
      symbol: "00700.HK",
      name: "腾讯控股",
      englishName: "TENCENT",
      currency: "HKD",
      timezone: "Asia/Hong_Kong",
      price: 334.6,
      change: -7.2,
      changePct: -2.106,
      prevClose: 341.8,
      open: 339,
      high: 346,
      low: 334.2,
      bid1: 339.39999,
      ask1: 339.39999,
      amount: 6_066_780_415,
      volume: 17_949_068,
      high52w: 631.641,
      low52w: 333,
      date: "2026-12-04",
      time: "16:06:00",
    });
  });

  it("fails as decode_error for an empty quote line", async () => {
    await expect(
      run(
        "hk.quote.sina",
        textFetch('var hq_str_hk00700="";', "https://hq.sinajs.cn/list=hk00700"),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("builds the hk list request with the padded vendor code", () => {
    const request = endpointOf("hk.quote.sina").buildRequest({ symbol: "0700.HK" });
    expect(request.url).toBe("https://hq.sinajs.cn/list=hk00700");
    expect(request.headers?.Referer).toBe("https://finance.sina.com.cn");
  });
});
