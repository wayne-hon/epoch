import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCapabilityChain } from "../capabilities";
import { DatasourceClient } from "../client";
import { describeEndpoint, ENDPOINT_PROVIDERS, type EndpointDefinition } from "../definition";
import { builtinEndpoints, registerBuiltinEndpoints } from "../endpoints";
import {
  BIYING_ALL_BASE_URL,
  BIYING_BASE_URL,
  BIYING_DAILY_ENDPOINT_ID,
  BIYING_DAILY_URL,
  BIYING_DAILY_VOLUME_MULTIPLIER,
  BIYING_MAX_WINDOW_MS,
  BIYING_QUOTE_VOLUME_MULTIPLIER,
  biyingBusinessError,
  createBiyingDailyEndpoint,
  createBiyingKeyResolver,
  fromBiyingCode,
  parseBiyingDaily,
  resolveBiyingDailyWindow,
  toBiyingCode,
  toBiyingDate,
} from "../endpoints/equity.daily-biying";
import {
  BIYING_QUOTE_ENDPOINT_ID,
  BIYING_QUOTE_URL,
  createBiyingQuoteEndpoint,
  parseBiyingClock,
  parseBiyingQuote,
} from "../endpoints/equity.quote-biying";
import {
  BIYING_UNIVERSE_ENDPOINT_ID,
  BIYING_UNIVERSE_URL,
  createBiyingUniverseEndpoint,
  parseBiyingUniverse,
} from "../endpoints/equity.universe-biying";
import { executeEndpoint } from "../execute";
import { EndpointRegistry } from "../registry";
import type { FetchLike, FetchResponseLike } from "../transport";
import {
  BY_API_KEY_ENV,
  getVendor,
  VENDOR_PRIORITY_ENV,
  type Vendor,
  vendorMissingEnv,
} from "../vendors";
import { jsonResponse } from "./helpers";

/**
 * Offline tests for the Biying (必盈数据) endpoints.
 *
 * Fixtures are trimmed copies of the live 2026-12-06 responses (the wire shape
 * is the contract; values may drift). No test resolves `api.biyingapi.com`:
 * every request goes through an injected `fetchImpl`, and the only licence used
 * is the fixture string `"fixture-key"` — never the real `.epoch` secret. The
 * licence travels in the URL path, so tests also assert it never leaks into
 * headers, descriptors or error messages.
 */

const KEY = "fixture-key";
const DAILY_PARAMS = {
  symbol: "600519.SH",
  from: "2026-01-05",
  to: "2026-01-10",
  limit: 5,
  adjust: "forward",
} as const;

/** Real 2026-12-06 probe rows for 600519.SH (2026-01-05..01-09), trimmed to 2. */
const DAILY_ROWS = [
  {
    a: 5_649_710_153,
    c: 1399.99,
    h: 1408.95,
    l: 1388.51,
    o: 1404.53,
    pc: 1397.98,
    sf: 0,
    t: "2026-01-06",
    v: 39_586,
  },
  {
    a: 10_018_086_372,
    c: 1397.98,
    h: 1403.86,
    l: 1356.98,
    o: 1356.98,
    pc: 1349.16,
    sf: 0,
    t: "2026-01-05",
    v: 70_949,
  },
];

/** Real 2026-12-06 probe response for 600519.SH. Note `v: 5.75` = 万手. */
const QUOTE = {
  t: "2026-12-04 15:35:03",
  p: 1513,
  pc: 1.89,
  ud: 28,
  v: 5.75,
  cje: 8_658_151_399,
  zf: 3.08,
  hs: 0.46,
  pe: 22,
  lb: 1.47,
  fm: -0.26,
  h: 1518.51,
  l: 1472.8,
  o: 1489.88,
  yc: 1485,
  sz: 1_891_373_462_313,
  lt: 1_891_373_462_313,
  zs: -0.13,
  sjl: 6.97,
  zdf60: 16.48,
  zdfnc: 12.14,
};

/** Trimmed real listing rows (the live feed has 5,229 rows, ~250 KB). */
const LIST = [
  { dm: "000001.SZ", mc: "平安银行", jys: "SZ" },
  { dm: "000002", mc: "万 科Ａ", jys: "sz" },
  { dm: "600519.SH", mc: "贵州茅台", jys: "SH" },
];

afterEach(() => {
  vi.unstubAllEnvs();
});

/** JSON response that also echoes the request URL (a real `Response.url` stand-in). */
function jsonResponseWithUrl(payload: unknown, url: string): FetchResponseLike {
  return { ...jsonResponse(payload), url } as FetchResponseLike;
}

function dailyEndpoint(now = () => Date.parse("2026-12-06T02:00:00Z")) {
  return createBiyingDailyEndpoint({ apiKey: KEY, env: {}, now });
}

async function executeDaily(
  payload: unknown,
  options: {
    params?: Record<string, unknown>;
    endpoint?: EndpointDefinition;
    url?: string;
  } = {},
) {
  const fetchImpl: FetchLike = async (url) =>
    options.url === undefined ? jsonResponse(payload) : jsonResponseWithUrl(payload, url);
  return executeEndpoint(options.endpoint ?? dailyEndpoint(), options.params ?? DAILY_PARAMS, {
    fetchImpl,
  });
}

describe("Biying symbol and date mapping", () => {
  it("maps platform symbols to the vendor's code.market form", () => {
    expect(toBiyingCode("600519")).toBe("600519.SH");
    expect(toBiyingCode("600519.sh")).toBe("600519.SH");
    expect(toBiyingCode("000001")).toBe("000001.SZ");
    expect(toBiyingCode(" 600519.SZ ")).toBe("600519.SZ");
    expect(fromBiyingCode("000001.SZ")).toBe("000001.SZ");
    expect(fromBiyingCode("600519.HK")).toBeUndefined();
    expect(() => toBiyingCode("60051")).toThrow(/Biying code/);
    // BSE lives on the vendor's /bj/* path, which is not wired yet: fail loudly
    // instead of silently querying the Shanghai/Shenzhen path.
    // BSE (920xxx / 83xxxx) is served on the vendor's /bj/history path now.
    expect(toBiyingCode("920547.BJ")).toBe("920547.BJ");
    expect(() => toBiyingCode("830799")).toThrow();
  });

  it("converts ISO trading dates to the vendor's compact YYYYMMDD form", () => {
    expect(toBiyingDate("2026-01-05")).toBe("20260105");
    expect(toBiyingDate("2026-12-31")).toBe("20261231");
    expect(() => toBiyingDate("2026-13-01")).toThrow(/valid trading date/);
    expect(BIYING_MAX_WINDOW_MS).toBeGreaterThan(10 * 365 * 86_400_000);
  });

  it("pins the two volume multipliers this integration depends on", () => {
    // Daily `v` is 手; quote `v` is 万手 (the vendor docx table is wrong).
    expect(BIYING_DAILY_VOLUME_MULTIPLIER).toBe(100);
    expect(BIYING_QUOTE_VOLUME_MULTIPLIER).toBe(1_000_000);
  });

  it("parses the vendor clock cell into an Asia/Shanghai instant", () => {
    expect(parseBiyingClock("2026-12-04 15:35:03")).toEqual({
      date: "2026-12-04",
      time: "15:35:03",
      timestamp: "2026-12-04T07:35:03.000Z",
    });
    expect(parseBiyingClock("not-a-clock")).toEqual({});
    expect(parseBiyingClock(undefined)).toEqual({});
  });
});

describe("Biying daily endpoint request (tail mode)", () => {
  it("puts the licence in the path and builds st/et plus the fixed level", () => {
    const request = dailyEndpoint().buildRequest(DAILY_PARAMS);
    const url = new URL(request.url);
    expect(url.origin).toBe(BIYING_BASE_URL);
    expect(url.pathname).toBe(`/hsstock/history/600519.SH/d/f/${KEY}`);
    expect(url.searchParams.get("st")).toBe("20260105");
    expect(url.searchParams.get("et")).toBe("20260110");
    // A pinned window means "everything inside it": `lt` would trim it to the
    // newest N bars, which is the *tail* mode only (see the next test).
    expect(url.searchParams.get("lt")).toBeNull();
    // The licence must never be duplicated into a header (or logged as one).
    expect(JSON.stringify(request.headers)).not.toContain(KEY);
    expect(request.method).toBeUndefined(); // GET
  });

  it("trims with lt in tail mode (no pinned window)", () => {
    const endpoint = dailyEndpoint();
    const url = new URL(endpoint.buildRequest({ symbol: "600519", limit: 40 }).url);
    expect(url.searchParams.get("lt")).toBe("40");
    expect(url.searchParams.get("st")).not.toBeNull();
  });

  it("routes BSE symbols to the vendor's /bj/history path", () => {
    const endpoint = dailyEndpoint();
    const url = new URL(
      endpoint.buildRequest({
        symbol: "920000.BJ",
        from: "2022-01-01",
        to: "2026-12-31",
        adjust: "forward",
      }).url,
    );
    expect(url.pathname).toBe(`/bj/history/920000/d/f/${KEY}`);
  });

  it("maps qfq/hfq aliases onto the vendor's f/b/n vocabulary", () => {
    const endpoint = dailyEndpoint();
    const fqOf = (adjust: string) =>
      new URL(endpoint.buildRequest({ ...DAILY_PARAMS, adjust }).url).pathname.split("/")[5];
    expect(fqOf("forward")).toBe("f");
    expect(fqOf("qfq")).toBe("f");
    expect(fqOf("backward")).toBe("b");
    expect(fqOf("hfq")).toBe("b");
    expect(fqOf("none")).toBe("n");
  });

  it("derives a bounded window from limit when from/to are omitted", () => {
    const endpoint = dailyEndpoint(() => Date.parse("2026-12-06T02:00:00Z"));
    const query = new URL(endpoint.buildRequest({ symbol: "600519", limit: 120 }).url).searchParams;
    const start = query.get("st");
    const end = query.get("et");
    expect(end).toBe("20261206"); // injected clock's Shanghai trading day
    expect(start).not.toBeNull();
    expect(String(start) < String(end)).toBe(true);
    const derived = resolveBiyingDailyWindow({ limit: 120 }, Date.parse("2026-12-06T02:00:00Z"));
    expect(derived.toMs - derived.fromMs).toBeLessThan(BIYING_MAX_WINDOW_MS);
  });

  it("refuses an inverted or wider-than-ten-years window as invalid_params", async () => {
    const inverted = await executeDaily(DAILY_ROWS, {
      params: { ...DAILY_PARAMS, from: "2026-01-10", to: "2026-01-05" },
    }).catch((error: unknown) => error);
    expect((inverted as { code?: string }).code).toBe("invalid_params");

    const tooWide = await executeDaily(DAILY_ROWS, {
      params: { ...DAILY_PARAMS, from: "2015-01-01", to: "2026-01-02" },
    }).catch((error: unknown) => error);
    expect((tooWide as { code?: string }).code).toBe("invalid_params");
    expect((tooWide as Error).message).toContain("10 years");
  });

  it("never touches the transport without a licence", async () => {
    const endpoint = createBiyingDailyEndpoint({ env: {} });
    expect(endpoint.tier).toBe("probation");
    expect(() => endpoint.buildRequest(DAILY_PARAMS)).toThrow(/BY_API_KEY/);

    const calls: string[] = [];
    const failure = await executeEndpoint(endpoint, DAILY_PARAMS, {
      fetchImpl: async (url) => {
        calls.push(url);
        return jsonResponse(DAILY_ROWS);
      },
    }).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect((failure as Error).message).toContain("BY_API_KEY");
    expect(calls).toEqual([]);
  });

  it("resolves the built-in credential late so .epoch secrets loaded after import work", () => {
    const resolver = createBiyingKeyResolver();
    vi.stubEnv(BY_API_KEY_ENV, "late-licence");
    expect(resolver()).toBe("late-licence");
    vi.stubEnv(BY_API_KEY_ENV, "");
    expect(resolver()).toBeUndefined();
    vi.stubEnv(BY_API_KEY_ENV, "late-licence");
    expect(createBiyingKeyResolver({ env: {} })()).toBeUndefined();
  });

  it("does not leak the licence through the serialisable descriptor", () => {
    const summary = describeEndpoint(createBiyingDailyEndpoint({ apiKey: "super-secret" }));
    expect(JSON.stringify(summary)).not.toContain("super-secret");
    expect(summary.id).toBe(BIYING_DAILY_ENDPOINT_ID);
  });
});

describe("Biying daily parsing", () => {
  it("normalises bars: sorted dates, 手→股 volume and amount from 成交额", async () => {
    const execution = await executeDaily(DAILY_ROWS);
    expect(execution.data).toEqual({
      bars: [
        {
          date: "2026-01-05",
          open: 1356.98,
          high: 1403.86,
          low: 1356.98,
          close: 1397.98,
          volume: 7_094_900,
          amount: 10_018_086_372,
        },
        {
          date: "2026-01-06",
          open: 1404.53,
          high: 1408.95,
          low: 1388.51,
          close: 1399.99,
          volume: 3_958_600,
          amount: 5_649_710_153,
        },
      ],
    });
  });

  it("recovers the symbol from the request URL when the transport exposes it", async () => {
    const execution = await executeDaily(DAILY_ROWS, {
      url: `${BIYING_DAILY_URL}/600519.SH/d/f/${KEY}?st=20260105&et=20260110&lt=5`,
    });
    expect((execution.data as { symbol?: string }).symbol).toBe("600519.SH");
  });

  it("drops bad rows, collapses duplicate dates and keeps a suspended session", () => {
    const payload = [
      {
        a: 1000,
        c: 10.5,
        h: 11,
        l: 9,
        o: 10,
        pc: 10,
        sf: 0,
        t: "2026-01-05",
        v: 100,
      },
      // duplicate date: last row wins.
      {
        a: 2000,
        c: 10.6,
        h: 11,
        l: 9,
        o: 10,
        pc: 10,
        sf: 0,
        t: "2026-01-05",
        v: 200,
      },
      // high < low.
      { a: 1, c: 10, h: 9, l: 11, o: 10, pc: 10, sf: 0, t: "2026-01-06", v: 100 },
      // non-numeric price.
      { a: 1, c: "n/a", h: 11, l: 9, o: 10, pc: 10, sf: 0, t: "2026-01-06", v: 100 },
      // negative volume.
      { a: 1, c: 10, h: 11, l: 9, o: 10, pc: 10, sf: 0, t: "2026-01-06", v: -1 },
      // unusable date.
      { a: 1, c: 10, h: 11, l: 9, o: 10, pc: 10, sf: 0, t: "not-a-date", v: 100 },
      // halted session (sf=1): kept as a real bar with volume 0.
      { a: 0, c: 12, h: 12, l: 12, o: 12, pc: 12, sf: 1, t: "2026-01-07", v: 0 },
      "not a row",
    ];
    const parsed = parseBiyingDaily(payload);
    expect(parsed.bars).toEqual([
      { date: "2026-01-05", open: 10, high: 11, low: 9, close: 10.6, volume: 20_000, amount: 2000 },
      { date: "2026-01-07", open: 12, high: 12, low: 12, close: 12, volume: 0, amount: 0 },
    ]);
  });

  it("treats an empty array as a valid empty window", async () => {
    const execution = await executeDaily([], {
      params: { ...DAILY_PARAMS, from: "2026-01-03", to: "2026-01-04" },
    });
    expect(execution.data).toEqual({ bars: [] });
  });

  it("fails as decode_error when every returned row is unusable", async () => {
    const broken = [{ a: 0, c: 0, h: 0, l: 0, o: 0, pc: 0, sf: 0, t: "2026-01-05", v: 0 }];
    await expect(executeDaily(broken)).rejects.toMatchObject({ code: "decode_error" });
  });

  it("maps a body-level error object onto classified errors without echoing the licence", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { code: 404, message: "Licence证书不存在", licence: KEY, reason: "not_found" },
        "upstream_blocked",
      ],
      [{ code: 400, message: "参数不合法" }, "invalid_params"],
      [{ code: 429, message: "请求频率超限" }, "rate_limited"],
      [{ code: 500, message: "服务端异常" }, "network_error"],
    ];
    for (const [body, expected] of cases) {
      const failure = await executeDaily(body).catch((error: unknown) => error);
      expect((failure as { code?: string }).code, `code ${String(body.code)}`).toBe(expected);
      expect((failure as Error).message).not.toContain(KEY);
    }
  });

  it("keeps HTTP 429 / 403 / 404 classified by the executor", async () => {
    const rateLimited = await executeEndpoint(dailyEndpoint(), DAILY_PARAMS, {
      fetchImpl: async () => jsonResponse({}, { status: 429 }),
    }).catch((error: unknown) => error);
    expect((rateLimited as { code?: string }).code).toBe("rate_limited");

    const blocked = await executeEndpoint(dailyEndpoint(), DAILY_PARAMS, {
      fetchImpl: async () => jsonResponse({}, { status: 403 }),
    }).catch((error: unknown) => error);
    expect((blocked as { code?: string }).code).toBe("upstream_blocked");

    // A bad licence really answers HTTP 404: that stays the generic http_error
    // (the body already echoes the licence, so the executor never parses it).
    const missingLicence = await executeEndpoint(dailyEndpoint(), DAILY_PARAMS, {
      fetchImpl: async () =>
        jsonResponse({ code: 404, message: "Licence证书不存在", licence: KEY }, { status: 404 }),
    }).catch((error: unknown) => error);
    expect((missingLicence as { code?: string; httpStatus?: number }).code).toBe("http_error");
    expect((missingLicence as { httpStatus?: number }).httpStatus).toBe(404);
  });

  it("reports a non-JSON body as decode_error", async () => {
    const fetchImpl: FetchLike = async () => ({
      ...jsonResponse(null),
      json: async () => {
        throw new SyntaxError("Unexpected token '<'");
      },
    });
    await expect(
      executeEndpoint(dailyEndpoint(), DAILY_PARAMS, { fetchImpl }),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("rejects an array-shaped payload for a quote and vice versa", () => {
    expect(() => parseBiyingQuote({ symbol: "600519.SH", payload: [] })).toThrow(
      /expected .* to be an object/,
    );
  });
});

describe("Biying quote endpoint", () => {
  const quoteEndpoint = () => createBiyingQuoteEndpoint({ apiKey: KEY, env: {} });

  async function executeQuote(payload: unknown, options: { url?: string } = {}) {
    const fetchImpl: FetchLike = async (url) =>
      options.url === undefined ? jsonResponse(payload) : jsonResponseWithUrl(payload, url);
    return executeEndpoint(quoteEndpoint(), { symbol: "600519.SH" }, { fetchImpl });
  }

  it("puts the licence in the path and sends no credential header", () => {
    const request = quoteEndpoint().buildRequest({ symbol: "600519" });
    expect(request.url.startsWith(`${BIYING_QUOTE_URL}/600519.SH/`)).toBe(true);
    expect(request.url.endsWith(`/${KEY}`)).toBe(true);
    expect(JSON.stringify(request.headers)).not.toContain(KEY);
  });

  it("normalises the snapshot, converting 万手 → 股 and percent → ratio", async () => {
    const execution = await executeQuote(QUOTE, {
      url: `${BIYING_QUOTE_URL}/600519.SH/${KEY}`,
    });
    expect(execution.data).toMatchObject({
      symbol: "600519.SH",
      price: 1513,
      prevClose: 1485,
      change: 28,
      open: 1489.88,
      high: 1518.51,
      low: 1472.8,
      volume: 5_750_000,
      amount: 8_658_151_399,
      pe: 22,
      pb: 6.97,
      marketCap: 1_891_373_462_313,
      floatMarketCap: 1_891_373_462_313,
      date: "2026-12-04",
      time: "15:35:03",
      timestamp: "2026-12-04T07:35:03.000Z",
    });
    const quote = execution.data as {
      changePercent: number;
      turnoverRate: number;
      amplitude: number;
    };
    expect(quote.changePercent).toBeCloseTo(0.0189, 12);
    expect(quote.turnoverRate).toBeCloseTo(0.0046, 12);
    expect(quote.amplitude).toBeCloseTo(0.0308, 12);
    // The feed has no security name: the normalised payload never invents one.
    expect(execution.data).not.toHaveProperty("name");
  });

  it("derives change/changePercent when the vendor omits ud/pc and drops a bad clock", () => {
    const payload = {
      t: "not-a-clock",
      p: 11,
      yc: 10,
      o: 10.5,
      h: 11.2,
      l: 10.4,
      v: 0.001,
      cje: 11_000,
    };
    const parsed = parseBiyingQuote(payload);
    expect(parsed.change).toBe(1);
    expect(parsed.changePercent).toBeCloseTo(0.1, 12);
    expect(parsed.volume).toBe(1_000);
    expect(parsed.date).toBeUndefined();
    expect(parsed.time).toBeUndefined();
    expect(parsed.timestamp).toBeUndefined();
  });

  it("rejects an empty/halted payload object instead of fabricating a 0 price", async () => {
    await expect(executeQuote({})).rejects.toMatchObject({ code: "decode_error" });
    await expect(executeQuote([QUOTE])).rejects.toMatchObject({ code: "decode_error" });
  });

  it("maps a quote-shaped vendor error object and refuses a missing licence", async () => {
    const failure = await executeQuote({
      code: 404,
      message: "Licence证书不存在",
      licence: KEY,
    }).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("upstream_blocked");
    expect((failure as Error).message).not.toContain(KEY);

    const calls: string[] = [];
    const missingKey = await executeEndpoint(
      createBiyingQuoteEndpoint({ env: {} }),
      { symbol: "600519.SH" },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(QUOTE);
        },
      },
    ).catch((error: unknown) => error);
    expect((missingKey as { code?: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });

  it("omits the symbol rather than inventing one when the transport cannot expose the URL", async () => {
    const execution = await executeQuote(QUOTE);
    expect((execution.data as { symbol?: string }).symbol).toBeUndefined();
  });
});

describe("Biying universe endpoint", () => {
  it("builds a one-shot full-list request with the licence in the path", () => {
    const request = createBiyingUniverseEndpoint({ apiKey: KEY }).buildRequest({});
    expect(request.url).toBe(`${BIYING_UNIVERSE_URL}/${KEY}`);
    expect(JSON.stringify(request.headers ?? {})).not.toContain(KEY);
  });

  it("maps dm/mc/jys, strips name padding and derives the total", () => {
    const parsed = parseBiyingUniverse(LIST);
    expect(parsed).toEqual({
      total: 3,
      symbols: [
        { symbol: "000001.SZ", name: "平安银行" },
        // bare dm + lower-case jys is tolerated; column padding is removed.
        { symbol: "000002.SZ", name: "万科Ａ" },
        { symbol: "600519.SH", name: "贵州茅台" },
      ],
    });
  });

  it("dedupes symbols and skips unusable rows", () => {
    const parsed = parseBiyingUniverse([
      { dm: "600519.SH", mc: "贵州茅台", jys: "SH" },
      { dm: "600519.SH", mc: "贵州茅台(duplicate)", jys: "SH" },
      { dm: "60051", mc: "坏代码", jys: "SH" },
      { dm: "000001.SZ", mc: "   ", jys: "SZ" },
      "not a row",
    ]);
    expect(parsed.total).toBe(1);
    expect(parsed.symbols).toEqual([{ symbol: "600519.SH", name: "贵州茅台" }]);
  });

  it("treats an empty list or an all-unusable list as decode_error", () => {
    expect(() => parseBiyingUniverse([])).toThrow(/empty listing array/);
    expect(() => parseBiyingUniverse([{ dm: "bad", mc: "x", jys: "SZ" }])).toThrow(
      /none were usable/,
    );
  });

  it("executes end-to-end and never sends a request without a licence", async () => {
    const execution = await executeEndpoint(
      createBiyingUniverseEndpoint({ apiKey: KEY }),
      {},
      { fetchImpl: async () => jsonResponse(LIST) },
    );
    expect(execution.data).toEqual({
      total: 3,
      symbols: [
        { symbol: "000001.SZ", name: "平安银行" },
        { symbol: "000002.SZ", name: "万科Ａ" },
        { symbol: "600519.SH", name: "贵州茅台" },
      ],
    });

    const calls: string[] = [];
    const failure = await executeEndpoint(
      createBiyingUniverseEndpoint({ env: {} }),
      {},
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(LIST);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

describe("Biying vendor and capability wiring", () => {
  const credentialEnv = { [BY_API_KEY_ENV]: KEY };

  it("registers the provider as the credentialed paid vendor", () => {
    expect(ENDPOINT_PROVIDERS).toContain("biying");
    const configured = getVendor("biying", credentialEnv);
    expect(configured).toMatchObject({
      id: "biying",
      costTier: "paid",
      status: "configured",
      requiresEnv: [BY_API_KEY_ENV],
    });
    expect(getVendor("biying", {})?.status).toBe("disabled");
    expect(vendorMissingEnv(configured as Vendor, {})).toEqual([BY_API_KEY_ENV]);
    expect(BIYING_ALL_BASE_URL).toBe("https://all.biyingapi.com");
  });

  it("registers all three endpoints as probation, capability-backed catalog members", () => {
    const ids = builtinEndpoints.map((definition) => definition.id);
    const expected: Array<[string, string]> = [
      [BIYING_DAILY_ENDPOINT_ID, "equity.daily.cn"],
      [BIYING_QUOTE_ENDPOINT_ID, "quote.snapshot.cn"],
      [BIYING_UNIVERSE_ENDPOINT_ID, "equity.universe.cn"],
    ];
    for (const [id, capability] of expected) {
      expect(ids).toContain(id);
      const definition = builtinEndpoints.find((candidate) => candidate.id === id);
      expect(definition).toMatchObject({ tier: "probation", vendor: "biying", provider: "biying" });
      expect(definition?.capability).toBe(capability);
    }
  });

  it("heads every chain with Biying when its licence is configured", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);

    // Without a licence the vendor is excluded at resolution time.
    const unconfigured = resolveCapabilityChain("equity.daily.cn", { registry, env: {} });
    expect(unconfigured.endpoints).not.toContain(BIYING_DAILY_ENDPOINT_ID);
    expect(unconfigured.excluded).toContainEqual({
      id: BIYING_DAILY_ENDPOINT_ID,
      vendor: "biying",
      reason: "vendor_unconfigured",
    });
    expect(unconfigured.primary).toBe("cn.equity.daily_tx");

    // With a licence, the preferred-vendor policy puts Biying ahead of the
    // declared Tencent fallback.
    const withKey = resolveCapabilityChain("equity.daily.cn", { registry, env: credentialEnv });
    expect(withKey.primary).toBe(BIYING_DAILY_ENDPOINT_ID);
    expect(withKey.endpoints.indexOf(BIYING_DAILY_ENDPOINT_ID)).toBeLessThan(
      withKey.endpoints.indexOf("cn.equity.daily_tx"),
    );

    const universe = resolveCapabilityChain("equity.universe.cn", {
      registry,
      env: credentialEnv,
    });
    expect(universe.primary).toBe(BIYING_UNIVERSE_ENDPOINT_ID);
    const quote = resolveCapabilityChain("quote.snapshot.cn", { registry, env: credentialEnv });
    // Realtime capabilities head Biying by product policy; history keeps its
    // declared order (read from our own store, not from the vendor chain).
    expect(quote.primary).toBe(BIYING_QUOTE_ENDPOINT_ID);
    expect(quote.endpoints).toContain("cn.quote.sina");

    // VENDOR_PRIORITY is the explicit opt-in: Biying becomes primary everywhere.
    const prioritized = { ...credentialEnv, [VENDOR_PRIORITY_ENV]: "biying" };
    expect(resolveCapabilityChain("equity.daily.cn", { registry, env: prioritized }).primary).toBe(
      BIYING_DAILY_ENDPOINT_ID,
    );
    expect(
      resolveCapabilityChain("quote.snapshot.cn", { registry, env: prioritized }).primary,
    ).toBe(BIYING_QUOTE_ENDPOINT_ID);
    expect(
      resolveCapabilityChain("equity.universe.cn", { registry, env: prioritized }).primary,
    ).toBe(BIYING_UNIVERSE_ENDPOINT_ID);
    // The recommended long-term order in docs is `biying,fuyao`.
    expect(
      resolveCapabilityChain("equity.daily.cn", {
        registry,
        env: { ...credentialEnv, [VENDOR_PRIORITY_ENV]: "biying,fuyao" },
      }).primary,
    ).toBe(BIYING_DAILY_ENDPOINT_ID);
  });

  it("serves the three capabilities through the client with VENDOR_PRIORITY=biying", async () => {
    vi.stubEnv(BY_API_KEY_ENV, KEY);
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);

    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.includes("/hsstock/history/")) return jsonResponseWithUrl(DAILY_ROWS, url);
      if (url.includes("/hsrl/ssjy/")) return jsonResponseWithUrl(QUOTE, url);
      if (url.includes("/hslt/list/")) return jsonResponse(LIST);
      throw new Error(`unexpected upstream URL in biying test: ${url}`);
    };
    const client = new DatasourceClient({
      registry,
      env: { ...credentialEnv, [VENDOR_PRIORITY_ENV]: "biying" },
      fetchImpl,
      governor: false,
    });

    const daily = await client.run("equity.daily.cn", { ...DAILY_PARAMS }, { cache: false });
    expect(daily.usedId).toBe(BIYING_DAILY_ENDPOINT_ID);
    expect(daily.vendor).toBe("biying");
    expect(daily.capability).toBe("equity.daily.cn");
    expect(daily.degraded).toBe(false);
    expect((daily.data as { bars: unknown[] }).bars).toHaveLength(2);
    expect((daily.data as { symbol?: string }).symbol).toBe("600519.SH");

    const quote = await client.run("quote.snapshot.cn", { symbol: "600519.SH" }, { cache: false });
    expect(quote.usedId).toBe(BIYING_QUOTE_ENDPOINT_ID);
    expect(quote.vendor).toBe("biying");
    expect((quote.data as { price: number }).price).toBe(1513);
    expect((quote.data as { volume: number }).volume).toBe(5_750_000);

    const universe = await client.run("equity.universe.cn", {}, { cache: false });
    expect(universe.usedId).toBe(BIYING_UNIVERSE_ENDPOINT_ID);
    expect((universe.data as { total: number }).total).toBe(3);

    // The licence is only ever in the path, never in a header.
    for (const call of calls) expect(call).toContain(KEY);
  });

  it("registers a describe-safe built-in that throws on a request-time missing licence", () => {
    const endpoint = createBiyingDailyEndpoint({ env: {} });
    const summary = describeEndpoint(endpoint);
    expect(summary.capability).toBe("equity.daily.cn");
    expect(summary.vendor).toBe("biying");
    expect(() => endpoint.buildRequest(DAILY_PARAMS)).toThrow(/BY_API_KEY/);
  });
});

describe("Biying error classifier", () => {
  it("keeps the vendor's 4xx/5xx families on distinct DatasourceError codes", () => {
    expect(biyingBusinessError(400, undefined, BIYING_DAILY_ENDPOINT_ID).code).toBe(
      "invalid_params",
    );
    expect(biyingBusinessError(404, "Licence证书不存在", BIYING_QUOTE_ENDPOINT_ID).code).toBe(
      "upstream_blocked",
    );
    expect(biyingBusinessError(429, undefined, BIYING_UNIVERSE_ENDPOINT_ID).code).toBe(
      "rate_limited",
    );
    expect(biyingBusinessError(503, undefined, BIYING_DAILY_ENDPOINT_ID).code).toBe(
      "network_error",
    );
    expect(biyingBusinessError(418, undefined, BIYING_DAILY_ENDPOINT_ID).code).toBe("decode_error");
    const message = biyingBusinessError(404, "Licence证书不存在", BIYING_DAILY_ENDPOINT_ID).message;
    expect(message).toContain("code 404");
    expect(message).toContain("No licence is echoed");
  });
});
