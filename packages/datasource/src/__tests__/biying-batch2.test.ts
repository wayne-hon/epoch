import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCapabilityChain } from "../capabilities";
import { DatasourceClient } from "../client";
import { describeEndpoint } from "../definition";
import { builtinEndpoints, registerBuiltinEndpoints } from "../endpoints";
import { BIYING_DAILY_URL, createBiyingDailyEndpoint } from "../endpoints/equity.daily-biying";
import {
  BIYING_DEPTH_ENDPOINT_ID,
  BIYING_DEPTH_LEVELS,
  BIYING_DEPTH_URL,
  BIYING_DEPTH_VOLUME_MULTIPLIER,
  biyingDepthEndpoint,
  createBiyingDepthEndpoint,
  parseBiyingDepth,
  parseBiyingDepthTime,
  toBiyingDepthCode,
} from "../endpoints/equity.depth-biying";
import {
  BIYING_MINUTE_BARS_ENDPOINT_ID,
  BIYING_MINUTE_BARS_URL,
  BIYING_MINUTE_LEVELS,
  BIYING_MINUTE_MAX_WINDOW_MS,
  BIYING_MINUTE_VOLUME_MULTIPLIER,
  biyingMinuteIntervalFromResponseUrl,
  createBiyingMinuteBarsEndpoint,
  parseBiyingMinuteBars,
  resolveBiyingMinuteWindow,
  toBiyingExchangeIso,
} from "../endpoints/equity.minute-bars-biying";
import {
  BIYING_INDEX_DAILY_ENDPOINT_ID,
  BIYING_INDEX_HISTORY_URL,
  BIYING_INDEX_VOLUME_MULTIPLIER,
  biyingIndexDailyEndpoint,
  createBiyingIndexDailyEndpoint,
  parseBiyingIndexDaily,
  toBiyingIndexCode,
} from "../endpoints/index.daily-biying";
import { executeEndpoint } from "../execute";
import { EndpointRegistry } from "../registry";
import type { FetchLike, FetchResponseLike } from "../transport";
import { BY_API_KEY_ENV, VENDOR_PRIORITY_ENV } from "../vendors";
import { jsonResponse } from "./helpers";

/**
 * Offline tests for the ninth batch (2026-12-06): the second Biying batch —
 * minute bars, the five-level order book and index daily history.
 *
 * Fixtures are trimmed copies of the live 2026-12-06 responses; the wire shape
 * is the contract and the unit multipliers pinned here were cross-checked with
 * an independent source at probe time. No test resolves `api.biyingapi.com`:
 * every request goes through an injected `fetchImpl`, and the only licence used
 * is the fixture string `"fixture-key"` — never the real `.epoch` secret. The
 * licence travels in the URL path, so tests also assert it never leaks into
 * headers, descriptors or error messages.
 */

const KEY = "fixture-key";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** JSON response that also echoes the request URL (a real `Response.url` stand-in). */
function jsonResponseWithUrl(payload: unknown, url: string): FetchResponseLike {
  return { ...jsonResponse(payload), url } as FetchResponseLike;
}

/* ------------------------------------------------------------------ */
/* Fixtures (trimmed real responses)                                   */
/* ------------------------------------------------------------------ */

/** Real 5m rows for 600519.SH (2026-12-04), trimmed to 3 bars; `v` is 手. */
const MINUTE_ROWS = [
  {
    a: 394_756_563,
    c: 1513.12,
    h: 1513.85,
    l: 1511.01,
    o: 1512.45,
    pc: 1512.24,
    sf: 0,
    t: "2026-12-04 14:50:00",
    v: 2_610,
  },
  {
    a: 855_333_608,
    c: 1517,
    h: 1518,
    l: 1512.87,
    o: 1512.89,
    pc: 1513.12,
    sf: 0,
    t: "2026-12-04 14:55:00",
    v: 5_644,
  },
  {
    a: 453_276_032,
    c: 1513,
    h: 1518.51,
    l: 1513,
    o: 1518,
    pc: 1517,
    sf: 0,
    t: "2026-12-04 15:00:00",
    v: 2_990,
  },
];

/** Real 2026-12-06 `/hsstock/real/five/600519` body (sizes in 手). */
const DEPTH_BODY = {
  ps: [1513.66, 1513.96, 1514.7, 1514.77, 1514.88],
  pb: [1513, 1512.44, 1512.28, 1512.25, 1512.12],
  vs: [1, 1, 4, 1, 1],
  vb: [5, 2, 1, 2, 1],
  t: "2026-12-04 15:30:10",
};

/** Real 2026-12-06 `/hsindex/history/000300.SH/d` rows (v in 手). */
const INDEX_ROWS = [
  {
    a: 482_426_181_904,
    c: 4076.09,
    h: 4093.55,
    l: 4053.87,
    o: 4080.88,
    pc: 4082.27,
    sf: 0,
    t: "2026-12-02",
    v: 183_203_426,
  },
  {
    a: 703_119_399_465,
    c: 4114.32,
    h: 4119.38,
    l: 4026.77,
    o: 4051.88,
    pc: 4063.06,
    sf: 0,
    t: "2026-11-30",
    v: 273_424_267,
  },
];

function minuteEndpoint(now = () => Date.parse("2026-12-06T02:00:00Z")) {
  return createBiyingMinuteBarsEndpoint({ apiKey: KEY, env: {}, now });
}

function depthEndpoint() {
  return createBiyingDepthEndpoint({ apiKey: KEY, env: {} });
}

function indexEndpoint(now = () => Date.parse("2026-12-06T02:00:00Z")) {
  return createBiyingIndexDailyEndpoint({ apiKey: KEY, env: {}, now });
}

/* ------------------------------------------------------------------ */
/* Unit multipliers and symbol/clock mapping                           */
/* ------------------------------------------------------------------ */

describe("Biying batch-2 unit multipliers", () => {
  it("pins the 手→股 multipliers this integration depends on", () => {
    // All three new feeds print 手 like the equity history endpoint.
    expect(BIYING_MINUTE_VOLUME_MULTIPLIER).toBe(100);
    expect(BIYING_DEPTH_VOLUME_MULTIPLIER).toBe(100);
    expect(BIYING_INDEX_VOLUME_MULTIPLIER).toBe(100);
  });

  it("maps the platform intervals onto the vendor's numeric levels", () => {
    expect(BIYING_MINUTE_LEVELS).toEqual({ "5m": 5, "15m": 15, "30m": 30, "60m": 60 });
    expect(BIYING_DEPTH_LEVELS).toBe(5);
  });

  it("maps depth codes without a market suffix and refuses Beijing listings", () => {
    expect(toBiyingDepthCode("600519")).toBe("600519");
    expect(toBiyingDepthCode("600519.SH")).toBe("600519");
    expect(toBiyingDepthCode(" 000001.sz ")).toBe("000001");
    expect(() => toBiyingDepthCode("920547.BJ")).toThrow(/\/bj\//);
    expect(() => toBiyingDepthCode("AAPL")).toThrow(/five-level code/);
  });

  it("requires an exchange for index symbols instead of guessing", () => {
    expect(toBiyingIndexCode("000300.SH")).toBe("000300.SH");
    expect(toBiyingIndexCode("399001.sz")).toBe("399001.SZ");
    expect(() => toBiyingIndexCode("000300")).toThrow(/exchange suffix/);
    expect(() => toBiyingIndexCode("899050.BJ")).toThrow(/\/bj\//);
    expect(() => toBiyingIndexCode("000300.HK")).toThrow(/Biying index code/);
  });

  it("normalises vendor clock cells into exchange-offset ISO instants", () => {
    expect(toBiyingExchangeIso("2026-12-04 14:50:00")).toBe("2026-12-04T14:50:00+08:00");
    expect(toBiyingExchangeIso("2026-12-04 14:50")).toBe("2026-12-04T14:50:00+08:00");
    expect(toBiyingExchangeIso("not-a-clock")).toBeUndefined();
    expect(toBiyingExchangeIso(undefined)).toBeUndefined();
    expect(parseBiyingDepthTime("2026-12-04 15:30:10")).toBe("2026-12-04T15:30:10+08:00");
    expect(parseBiyingDepthTime("2026-12-04")).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* cn.equity.minute_bars_biying                                        */
/* ------------------------------------------------------------------ */

describe("cn.equity.minute_bars_biying request", () => {
  it("builds the history path with the numeric level, fixed n and the licence", () => {
    const endpoint = minuteEndpoint();
    const request = endpoint.buildRequest({ symbol: "600519.SH", interval: "5m", limit: 10 });
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe(`${BIYING_MINUTE_BARS_URL}/600519.SH/5/n/${KEY}`);
    expect(url.searchParams.get("st")).toMatch(/^\d{8}$/);
    expect(url.searchParams.get("et")).toMatch(/^\d{8}$/);
    expect(url.searchParams.get("lt")).toBe("10");
    // The licence must never be duplicated into a header (or logged as one).
    expect(JSON.stringify(request.headers)).not.toContain(KEY);
  });

  it("maps 15m/30m/60m onto levels 15/30/60 and defaults to 5m", () => {
    const endpoint = minuteEndpoint();
    const levelOf = (interval?: string) => {
      const params: Record<string, unknown> = { symbol: "600519.SH" };
      if (interval !== undefined) params.interval = interval;
      return new URL(endpoint.buildRequest(params).url).pathname.split("/")[4];
    };
    expect(levelOf("15m")).toBe("15");
    expect(levelOf("30m")).toBe("30");
    expect(levelOf("60m")).toBe("60");
    expect(levelOf()).toBe("5");
  });

  it("derives a bounded window from limit and the interval's bar density", () => {
    const now = Date.parse("2026-12-06T02:00:00Z");
    const five = resolveBiyingMinuteWindow({ interval: "5m", limit: 240 }, now);
    const sixty = resolveBiyingMinuteWindow({ interval: "60m", limit: 240 }, now);
    const fiveDays = (five.toMs - five.fromMs) / 86_400_000;
    const sixtyDays = (sixty.toMs - sixty.fromMs) / 86_400_000;
    expect(fiveDays).toBeGreaterThanOrEqual(10);
    expect(fiveDays).toBeLessThan(30);
    expect(sixtyDays).toBeGreaterThan(fiveDays);
    expect(sixty.toMs - sixty.fromMs).toBeLessThan(BIYING_MINUTE_MAX_WINDOW_MS);
  });

  it("sends an explicit from/to window as compact vendor dates", () => {
    const url = new URL(
      minuteEndpoint().buildRequest({
        symbol: "600519.SH",
        from: "2026-12-01",
        to: "2026-12-04",
        limit: 3,
      }).url,
    );
    expect(url.searchParams.get("st")).toBe("20261201");
    expect(url.searchParams.get("et")).toBe("20261204");
    expect(url.searchParams.get("lt")).toBe("3");
  });

  it("rejects an over-limit tail, an inverted window and a >2y window as params errors", () => {
    const endpoint = minuteEndpoint();
    expect(endpoint.params.safeParse({ symbol: "600519.SH", limit: 1000 }).success).toBe(true);
    expect(endpoint.params.safeParse({ symbol: "600519.SH", limit: 1001 }).success).toBe(false);
    const year = resolveBiyingMinuteWindow(
      { interval: "60m", limit: 1000 },
      Date.parse("2026-12-15T08:00:00Z"),
    );
    expect(year.toMs - year.fromMs).toBeGreaterThan(365 * 86400000);
    expect(
      endpoint.params.safeParse({ symbol: "600519.SH", from: "2026-12-04", to: "2026-12-01" })
        .success,
    ).toBe(false);
    expect(
      endpoint.params.safeParse({ symbol: "600519.SH", from: "2015-01-01", to: "2026-12-01" })
        .success,
    ).toBe(false);
  });

  it("never touches the transport without a licence", async () => {
    const endpoint = createBiyingMinuteBarsEndpoint({ env: {} });
    expect(() => endpoint.buildRequest({ symbol: "600519.SH" })).toThrow(/BY_API_KEY/);

    const calls: string[] = [];
    const failure = await executeEndpoint(
      endpoint,
      { symbol: "600519.SH", interval: "5m", limit: 3 },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(MINUTE_ROWS);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect((failure as Error).message).toContain("BY_API_KEY");
    expect(calls).toEqual([]);
  });
});

describe("cn.equity.minute_bars_biying parsing", () => {
  it("normalises rows: +08:00 clocks ascending, 手→股 volume and amount", async () => {
    const execution = await executeEndpoint(
      minuteEndpoint(),
      { symbol: "600519.SH", interval: "5m", limit: 3 },
      { fetchImpl: async (url) => jsonResponseWithUrl(MINUTE_ROWS, url) },
    );
    expect(execution.data).toEqual({
      symbol: "600519.SH",
      interval: "5m",
      bars: [
        {
          time: "2026-12-04T14:50:00+08:00",
          open: 1512.45,
          high: 1513.85,
          low: 1511.01,
          close: 1513.12,
          volume: 261_000,
          amount: 394_756_563,
        },
        {
          time: "2026-12-04T14:55:00+08:00",
          open: 1512.89,
          high: 1518,
          low: 1512.87,
          close: 1517,
          volume: 564_400,
          amount: 855_333_608,
        },
        {
          time: "2026-12-04T15:00:00+08:00",
          open: 1518,
          high: 1518.51,
          low: 1513,
          close: 1513,
          volume: 299_000,
          amount: 453_276_032,
        },
      ],
    });
  });

  it("uses the Beijing history family for BJ bars and restores the suffix", async () => {
    const out = await executeEndpoint(
      minuteEndpoint(),
      { symbol: "920547.BJ", interval: "5m" },
      {
        fetchImpl: async (url) => {
          expect(new URL(url).pathname).toContain("/bj/history/920547/5/n/");
          return jsonResponseWithUrl(MINUTE_ROWS, url);
        },
      },
    );
    expect(out.data).toMatchObject({ symbol: "920547.BJ", interval: "5m" });
  });

  it("recovers the interval from the request URL and rejects an unsupported level", async () => {
    const five = await executeEndpoint(
      minuteEndpoint(),
      { symbol: "600519.SH", interval: "5m", limit: 1 },
      { fetchImpl: async (url) => jsonResponseWithUrl(MINUTE_ROWS, url) },
    );
    expect((five.data as { interval: string }).interval).toBe("5m");

    const unsupported = await executeEndpoint(
      minuteEndpoint(),
      { symbol: "600519.SH", interval: "5m", limit: 1 },
      {
        fetchImpl: async () =>
          jsonResponseWithUrl(MINUTE_ROWS, `${BIYING_MINUTE_BARS_URL}/600519.SH/7/n/${KEY}`),
      },
    ).catch((error: unknown) => error);
    expect((unsupported as { code?: string }).code).toBe("decode_error");
  });

  it("refuses to guess the interval when the transport exposes no URL", async () => {
    const failure = await executeEndpoint(
      minuteEndpoint(),
      { symbol: "600519.SH", interval: "5m", limit: 1 },
      { fetchImpl: async () => jsonResponse(MINUTE_ROWS) },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("decode_error");
  });

  it("drops bad rows and lets a later row win for the same clock", () => {
    const rows = [
      ...MINUTE_ROWS,
      // Duplicate 14:55 with a later close — the later occurrence must win.
      { ...MINUTE_ROWS[1], c: 1517.5, v: 5_645 },
      // high < low.
      { a: 1, c: 10, h: 9, l: 11, o: 10, pc: 10, sf: 0, t: "2026-12-04 14:56:00", v: 100 },
      // non-numeric close.
      { a: 1, c: "n/a", h: 11, l: 9, o: 10, pc: 10, sf: 0, t: "2026-12-04 14:57:00", v: 100 },
      // negative volume.
      { a: 1, c: 10, h: 11, l: 9, o: 10, pc: 10, sf: 0, t: "2026-12-04 14:58:00", v: -1 },
      // unusable clock.
      { a: 1, c: 10, h: 11, l: 9, o: 10, pc: 10, sf: 0, t: "not-a-clock", v: 100 },
      "not a row",
    ];
    const parsed = parseBiyingMinuteBars({ rows, interval: "5m", symbol: "600519.SH" });
    expect(parsed.bars).toHaveLength(3);
    expect(parsed.bars.find((bar) => bar.time === "2026-12-04T14:55:00+08:00")?.close).toBe(1517.5);
    expect(parsed.skipped).toBe(5);
  });

  it("keeps a suspended bar (sf=1) as a real zero-volume row", () => {
    const parsed = parseBiyingMinuteBars({
      rows: [{ a: 0, c: 12, h: 12, l: 12, o: 12, pc: 12, sf: 1, t: "2026-12-04 09:30:00", v: 0 }],
      interval: "5m",
    });
    expect(parsed.bars).toEqual([
      {
        time: "2026-12-04T09:30:00+08:00",
        open: 12,
        high: 12,
        low: 12,
        close: 12,
        volume: 0,
        amount: 0,
      },
    ]);
  });

  it("treats an empty array as a valid empty window but all-bad rows as decode_error", async () => {
    const empty = await executeEndpoint(
      minuteEndpoint(),
      { symbol: "600519.SH", interval: "5m", limit: 1 },
      { fetchImpl: async (url) => jsonResponseWithUrl([], url) },
    );
    expect(empty.data).toEqual({ symbol: "600519.SH", interval: "5m", bars: [] });

    const allBad = await executeEndpoint(
      minuteEndpoint(),
      { symbol: "600519.SH", interval: "5m", limit: 1 },
      {
        fetchImpl: async (url) =>
          jsonResponseWithUrl(
            [{ a: 1, c: 0, h: 0, l: 0, o: 0, pc: 0, sf: 0, t: "2026-12-04 09:30:00", v: 1 }],
            url,
          ),
      },
    ).catch((error: unknown) => error);
    expect((allBad as { code?: string }).code).toBe("decode_error");
  });

  it("maps a body-level error object without echoing the licence", async () => {
    const failure = await executeEndpoint(
      minuteEndpoint(),
      { symbol: "600519.SH", interval: "5m", limit: 1 },
      {
        fetchImpl: async (url) =>
          jsonResponseWithUrl({ code: 404, message: "Licence证书不存在", licence: KEY }, url),
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("upstream_blocked");
    expect((failure as Error).message).not.toContain(KEY);
  });

  it("recovers the interval helper from pathnames and ignores malformed URLs", () => {
    const url = `${BIYING_MINUTE_BARS_URL}/600519.SH/15/n/${KEY}?st=20261201&et=20261206&lt=2`;
    expect(biyingMinuteIntervalFromResponseUrl({ url } as unknown as FetchResponseLike)).toBe(
      "15m",
    );
    expect(
      biyingMinuteIntervalFromResponseUrl({ url: "not-a-url" } as unknown as FetchResponseLike),
    ).toBe(undefined);
    expect(biyingMinuteIntervalFromResponseUrl({} as unknown as FetchResponseLike)).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* cn.equity.depth_biying                                              */
/* ------------------------------------------------------------------ */

describe("cn.equity.depth_biying request", () => {
  it("builds the market-less five path with the licence", () => {
    const request = depthEndpoint().buildRequest({ symbol: "600519.SH" });
    expect(request.url).toBe(`${BIYING_DEPTH_URL}/600519/${KEY}`);
    expect(JSON.stringify(request.headers)).not.toContain(KEY);
    expect(BIYING_DEPTH_URL).toBe("https://api.biyingapi.com/hsstock/real/five");
  });

  it("never touches the transport without a licence", async () => {
    const endpoint = createBiyingDepthEndpoint({ env: {} });
    expect(() => endpoint.buildRequest({ symbol: "600519.SH" })).toThrow(/BY_API_KEY/);

    const calls: string[] = [];
    const failure = await executeEndpoint(
      endpoint,
      { symbol: "600519.SH" },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(DEPTH_BODY);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

describe("cn.equity.depth_biying parsing", () => {
  it("normalises the book: asks ascending, bids descending, 手→股 sizes and clock", async () => {
    const execution = await executeEndpoint(
      depthEndpoint(),
      { symbol: "600519.SH" },
      {
        fetchImpl: async () => jsonResponse(DEPTH_BODY),
      },
    );
    expect(execution.data).toEqual({
      asks: [
        { price: 1513.66, volume: 100 },
        { price: 1513.96, volume: 100 },
        { price: 1514.7, volume: 400 },
        { price: 1514.77, volume: 100 },
        { price: 1514.88, volume: 100 },
      ],
      bids: [
        { price: 1513, volume: 500 },
        { price: 1512.44, volume: 200 },
        { price: 1512.28, volume: 100 },
        { price: 1512.25, volume: 200 },
        { price: 1512.12, volume: 100 },
      ],
      time: "2026-12-04T15:30:10+08:00",
    });
  });

  it("sorts a vendor-ordered book and drops a bad level while counting it", () => {
    const parsed = parseBiyingDepth({
      // Vendor order is reversed here on purpose; index pairs are price→size.
      ps: [1514.88, 1514.7, 0, 1513.66],
      vs: [1, 4, 9, 1],
      pb: [1512.12, 1512.44, 1513],
      vb: [1, 2, -5],
      t: "2026-12-04 15:30:10",
    });
    expect(parsed.asks).toEqual([
      { price: 1513.66, volume: 100 },
      { price: 1514.7, volume: 400 },
      { price: 1514.88, volume: 100 },
    ]);
    // The -5 size drops the 1513 bid; the rest stays descending.
    expect(parsed.bids).toEqual([
      { price: 1512.44, volume: 200 },
      { price: 1512.12, volume: 100 },
    ]);
    expect(parsed.skipped).toBe(2);
  });

  it("allows one empty side (limit-up book) but rejects a book with no levels", () => {
    const limitUp = parseBiyingDepth({
      ps: [],
      vs: [],
      pb: [10.1, 10],
      vb: [3, 4],
      t: "2026-12-04 15:30:10",
    });
    expect(limitUp.asks).toEqual([]);
    expect(limitUp.bids).toEqual([
      { price: 10.1, volume: 300 },
      { price: 10, volume: 400 },
    ]);

    expect(() =>
      parseBiyingDepth({ ps: [], vs: [], pb: [], vb: [], t: "2026-12-04 15:30:10" }),
    ).toThrow(/no usable order-book levels/);
  });

  it("fails as decode_error when the snapshot clock is missing or unusable", () => {
    expect(() => parseBiyingDepth({ ...DEPTH_BODY, t: "not-a-clock" })).toThrow(/clock cell/);
    const withoutClock: Record<string, unknown> = { ...DEPTH_BODY };
    delete withoutClock.t;
    expect(() => parseBiyingDepth(withoutClock)).toThrow(/clock cell/);
  });

  it("maps a body-level error and keeps HTTP 429/403 classified", async () => {
    const blocked = await executeEndpoint(
      depthEndpoint(),
      { symbol: "600519.SH" },
      {
        fetchImpl: async () => jsonResponse({ code: 403, message: "无权限" }),
      },
    ).catch((error: unknown) => error);
    expect((blocked as { code?: string }).code).toBe("upstream_blocked");
    expect((blocked as Error).message).not.toContain(KEY);

    const rateLimited = await executeEndpoint(
      depthEndpoint(),
      { symbol: "600519.SH" },
      {
        fetchImpl: async () => jsonResponse({}, { status: 429 }),
      },
    ).catch((error: unknown) => error);
    expect((rateLimited as { code?: string }).code).toBe("rate_limited");
  });

  it("rejects non-A-share symbols at the params layer", async () => {
    const failure = await executeEndpoint(
      depthEndpoint(),
      { symbol: "AAPL" },
      {
        fetchImpl: async () => jsonResponse(DEPTH_BODY),
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_params");
  });
});

/* ------------------------------------------------------------------ */
/* cn.index.daily_biying                                               */
/* ------------------------------------------------------------------ */

describe("cn.index.daily_biying request", () => {
  it("builds the hsindex history path without an adjustment segment", () => {
    const endpoint = indexEndpoint();
    const request = endpoint.buildRequest({
      symbol: "000300.SH",
      from: "2026-11-20",
      to: "2026-12-04",
      limit: 5,
    });
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe(`${BIYING_INDEX_HISTORY_URL}/000300.SH/d/${KEY}`);
    expect(url.searchParams.get("st")).toBe("20261120");
    expect(url.searchParams.get("et")).toBe("20261204");
    expect(url.searchParams.get("lt")).toBe("5");
    expect(JSON.stringify(request.headers)).not.toContain(KEY);
  });

  it("derives a bounded window when from/to are omitted", () => {
    const url = new URL(indexEndpoint().buildRequest({ symbol: "000300.SH", limit: 120 }).url);
    const st = String(url.searchParams.get("st"));
    const et = String(url.searchParams.get("et"));
    expect(et).toBe("20261206");
    expect(st < et).toBe(true);
  });

  it("never touches the transport without a licence", async () => {
    const endpoint = createBiyingIndexDailyEndpoint({ env: {} });
    expect(() => endpoint.buildRequest({ symbol: "000300.SH" })).toThrow(/BY_API_KEY/);

    const calls: string[] = [];
    const failure = await executeEndpoint(
      endpoint,
      { symbol: "000300.SH" },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(INDEX_ROWS);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

describe("cn.index.daily_biying parsing", () => {
  it("normalises bars: dates ascending, 手→股 volume and amount", async () => {
    const execution = await executeEndpoint(
      indexEndpoint(),
      { symbol: "000300.SH", limit: 5 },
      {
        fetchImpl: async (url) => jsonResponseWithUrl(INDEX_ROWS, url),
      },
    );
    expect(execution.data).toEqual({
      symbol: "000300.SH",
      bars: [
        {
          date: "2026-11-30",
          open: 4051.88,
          high: 4119.38,
          low: 4026.77,
          close: 4114.32,
          volume: 27_342_426_700,
          amount: 703_119_399_465,
        },
        {
          date: "2026-12-02",
          open: 4080.88,
          high: 4093.55,
          low: 4053.87,
          close: 4076.09,
          volume: 18_320_342_600,
          amount: 482_426_181_904,
        },
      ],
    });
  });

  it("drops bad rows, collapses duplicate dates and keeps an empty window valid", () => {
    const parsed = parseBiyingIndexDaily([
      ...INDEX_ROWS,
      // duplicate date: last row wins.
      { ...INDEX_ROWS[0], c: 4076.5, v: 1 },
      // high < low.
      { a: 1, c: 10, h: 9, l: 11, o: 10, pc: 10, sf: 0, t: "2026-12-03", v: 100 },
      // negative volume.
      { a: 1, c: 10, h: 11, l: 9, o: 10, pc: 10, sf: 0, t: "2026-12-04", v: -1 },
      // unusable date.
      { a: 1, c: 10, h: 11, l: 9, o: 10, pc: 10, sf: 0, t: "n/a", v: 100 },
      "not a row",
    ]);
    expect(parsed.bars.map((bar) => bar.date)).toEqual(["2026-11-30", "2026-12-02"]);
    const dec2 = parsed.bars.find((bar) => bar.date === "2026-12-02");
    expect(dec2?.close).toBe(4076.5);
    expect(dec2?.volume).toBe(100);

    expect(parseBiyingIndexDaily([])).toEqual({ bars: [] });
  });

  it("fails as decode_error when every returned row is unusable", () => {
    expect(() =>
      parseBiyingIndexDaily([
        { a: 0, c: 0, h: 0, l: 0, o: 0, pc: 0, sf: 0, t: "2026-12-02", v: 0 },
      ]),
    ).toThrow(/none were usable/);
  });

  it("maps a body-level error object without echoing the licence", async () => {
    const failure = await executeEndpoint(
      indexEndpoint(),
      { symbol: "000300.SH", limit: 1 },
      {
        fetchImpl: async (url) =>
          jsonResponseWithUrl({ code: 404, message: "Licence证书不存在", licence: KEY }, url),
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("upstream_blocked");
    expect((failure as Error).message).not.toContain(KEY);
  });

  it("omits the symbol when the transport cannot expose the URL", async () => {
    const execution = await executeEndpoint(
      indexEndpoint(),
      { symbol: "000300.SH", limit: 1 },
      {
        fetchImpl: async () => jsonResponse(INDEX_ROWS),
      },
    );
    expect((execution.data as { symbol?: string }).symbol).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* Catalog, capability chains and descriptors                          */
/* ------------------------------------------------------------------ */

describe("Biying batch-2 catalog wiring", () => {
  const credentialEnv = { [BY_API_KEY_ENV]: KEY };

  it("registers the three endpoints as probation, annotated capability members", () => {
    const ids = builtinEndpoints.map((definition) => definition.id);
    const expected: Array<[string, string]> = [
      [BIYING_MINUTE_BARS_ENDPOINT_ID, "equity.minute_bars.cn"],
      [BIYING_DEPTH_ENDPOINT_ID, "quote.depth.cn"],
      [BIYING_INDEX_DAILY_ENDPOINT_ID, "index.daily.cn"],
    ];
    for (const [id, capability] of expected) {
      expect(ids).toContain(id);
      const definition = builtinEndpoints.find((candidate) => candidate.id === id);
      expect(definition).toMatchObject({ tier: "probation", vendor: "biying", provider: "biying" });
      expect(definition?.capability).toBe(capability);
    }
    // The minute bars declare the certified Sina feed as their spare.
    expect(
      builtinEndpoints.find((definition) => definition.id === BIYING_MINUTE_BARS_ENDPOINT_ID)
        ?.fallbacks,
    ).toEqual(["cn.equity.minute_bars"]);
    // Depth and index history have no second source: no invented fallback.
    expect(biyingDepthEndpoint.fallbacks).toEqual([]);
    expect(biyingIndexDailyEndpoint.fallbacks).toEqual([]);
  });

  it("switches equity.minute_bars.cn to Biying only when a licence is configured", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);

    const unconfigured = resolveCapabilityChain("equity.minute_bars.cn", { registry, env: {} });
    expect(unconfigured.primary).toBe("cn.equity.minute_bars");
    expect(unconfigured.endpoints).not.toContain(BIYING_MINUTE_BARS_ENDPOINT_ID);
    expect(unconfigured.excluded).toContainEqual({
      id: BIYING_MINUTE_BARS_ENDPOINT_ID,
      vendor: "biying",
      reason: "vendor_unconfigured",
    });

    const configured = resolveCapabilityChain("equity.minute_bars.cn", {
      registry,
      env: credentialEnv,
    });
    expect(configured.primary).toBe(BIYING_MINUTE_BARS_ENDPOINT_ID);
    // Sina stays in the chain as the declared fallback.
    expect(configured.endpoints).toContain("cn.equity.minute_bars");
    // Since the 2026-12-07 policy Biying is the intended primary vendor, so the
    // configured licence does head the order — the free line is the declared spare.
    expect(configured.vendorOrder[0]).toBe("biying");

    const prioritized = resolveCapabilityChain("equity.minute_bars.cn", {
      registry,
      env: { ...credentialEnv, [VENDOR_PRIORITY_ENV]: "biying" },
    });
    expect(prioritized.primary).toBe(BIYING_MINUTE_BARS_ENDPOINT_ID);
    expect(prioritized.vendorOrder[0]).toBe("biying");
  });

  it("resolves quote.depth.cn and index.daily.cn only with a licence", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);

    for (const [capability, id] of [
      ["quote.depth.cn", BIYING_DEPTH_ENDPOINT_ID],
      ["index.daily.cn", BIYING_INDEX_DAILY_ENDPOINT_ID],
    ] as const) {
      const off = resolveCapabilityChain(capability, { registry, env: {} });
      expect(off.runnable).toBe(false);
      expect(off.endpoints).not.toContain(id);
      expect(off.excluded).toContainEqual({ id, vendor: "biying", reason: "vendor_unconfigured" });

      const on = resolveCapabilityChain(capability, { registry, env: credentialEnv });
      expect(on.runnable).toBe(true);
      expect(on.primary).toBe(id);
    }
  });

  it("falls back from Biying minute bars to Sina when the primary fails", async () => {
    vi.stubEnv(BY_API_KEY_ENV, KEY);
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);
    const sinaRows = [
      {
        day: "2026-12-04 15:00:00",
        open: "1518.00",
        high: "1518.51",
        low: "1513.00",
        close: "1513.00",
        volume: "299000",
        amount: "453276032",
      },
    ];
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.includes("/hsstock/history/")) throw new TypeError("socket hang up");
      return jsonResponseWithUrl(sinaRows, url);
    };
    const client = new DatasourceClient({
      registry,
      env: credentialEnv,
      fetchImpl,
      governor: false,
    });

    const run = await client.run(
      "equity.minute_bars.cn",
      { symbol: "600519.SH", interval: "5m", limit: 1 },
      { cache: false },
    );
    expect(run.usedId).toBe("cn.equity.minute_bars");
    expect(run.capability).toBe("equity.minute_bars.cn");
    expect(run.degraded).toBe(true);
    expect(run.attempts[0]).toMatchObject({
      id: BIYING_MINUTE_BARS_ENDPOINT_ID,
      errorCode: "network_error",
    });
    expect(calls).toHaveLength(2);
    // The licence never travels in a header; it is only in the failed URL path.
    expect(calls[0]).toContain(KEY);
    expect(calls[1]).not.toContain(KEY);
  });

  it("serves the three capabilities through the client with VENDOR_PRIORITY=biying", async () => {
    vi.stubEnv(BY_API_KEY_ENV, KEY);
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);
    const fetchImpl: FetchLike = async (url) => {
      if (/\/hsstock\/history\/[^/]+\/(?:5|15|30|60)\/n\//.test(url)) {
        return jsonResponseWithUrl(MINUTE_ROWS, url);
      }
      if (url.includes("/hsstock/real/five/")) return jsonResponse(DEPTH_BODY);
      if (url.includes("/hsindex/history/")) return jsonResponseWithUrl(INDEX_ROWS, url);
      throw new Error(`unexpected upstream URL in biying batch-2 test: ${url}`);
    };
    const client = new DatasourceClient({
      registry,
      env: { ...credentialEnv, [VENDOR_PRIORITY_ENV]: "biying" },
      fetchImpl,
      governor: false,
    });

    const minute = await client.run(
      "equity.minute_bars.cn",
      { symbol: "600519.SH", interval: "5m", limit: 3 },
      { cache: false },
    );
    expect(minute.usedId).toBe(BIYING_MINUTE_BARS_ENDPOINT_ID);
    expect(minute.vendor).toBe("biying");
    expect((minute.data as { bars: unknown[] }).bars).toHaveLength(3);

    const depth = await client.run("quote.depth.cn", { symbol: "600519.SH" }, { cache: false });
    expect(depth.usedId).toBe(BIYING_DEPTH_ENDPOINT_ID);
    expect((depth.data as { asks: unknown[] }).asks).toHaveLength(5);

    const index = await client.run(
      "index.daily.cn",
      { symbol: "000300.SH", limit: 5 },
      { cache: false },
    );
    expect(index.usedId).toBe(BIYING_INDEX_DAILY_ENDPOINT_ID);
    expect((index.data as { bars: unknown[] }).bars).toHaveLength(2);
  });

  it("does not leak the licence through the serialisable descriptors", () => {
    for (const endpoint of [
      createBiyingMinuteBarsEndpoint({ apiKey: "super-secret" }),
      createBiyingDepthEndpoint({ apiKey: "super-secret" }),
      createBiyingIndexDailyEndpoint({ apiKey: "super-secret" }),
    ]) {
      const summary = describeEndpoint(endpoint);
      expect(JSON.stringify(summary)).not.toContain("super-secret");
      expect(summary.tier).toBe("probation");
      expect(summary.authRequired).toBe(true);
    }
  });

  it("keeps the equity daily endpoint's exported helpers usable by the new files", () => {
    // The shared symbol/URL helpers live in the daily module; a rename there
    // would silently break the new endpoints, so pin the contract once.
    expect(BIYING_DAILY_URL).toBe("https://api.biyingapi.com/hsstock/history");
    expect(createBiyingDailyEndpoint({ apiKey: KEY }).buildRequest).toBeTypeOf("function");
  });
});
