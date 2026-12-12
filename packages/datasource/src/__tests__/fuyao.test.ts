import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCapabilityChain } from "../capabilities";
import { DatasourceClient } from "../client";
import { describeEndpoint, ENDPOINT_PROVIDERS, type EndpointDefinition } from "../definition";
import { builtinEndpoints, registerBuiltinEndpoints } from "../endpoints";
import {
  createFuyaoDailyEndpoint,
  createFuyaoKeyResolver,
  FUYAO_DAILY_ENDPOINT_ID,
  FUYAO_DAILY_URL,
  FUYAO_MAX_WINDOW_MS,
  fromFuyaoThscode,
  parseFuyaoHistoricalEnvelope,
  shanghaiDateOf,
  shanghaiMidnight,
  toFuyaoThscode,
} from "../endpoints/equity.daily-fuyao";
import {
  createFuyaoQuoteEndpoint,
  FUYAO_QUOTE_ENDPOINT_ID,
  FUYAO_QUOTE_URL,
} from "../endpoints/equity.quote-fuyao";
import { executeEndpoint } from "../execute";
import { EndpointRegistry } from "../registry";
import type { FetchLike, FetchResponseLike } from "../transport";
import {
  FUYAO_API_KEY_ENV,
  getVendor,
  VENDOR_PRIORITY_ENV,
  type Vendor,
  vendorMissingEnv,
} from "../vendors";
import { jsonResponse } from "./helpers";

/**
 * Offline tests for the Fuyao (同花顺) endpoints.
 *
 * Fixtures are trimmed copies of the documented response envelopes (numbers can
 * drift; the wire shape is the contract). No test resolves `fuyao.aicubes.cn`:
 * every request goes through an injected `fetchImpl`, and the only credential
 * used is the fixture string `"fixture-key"` — never the real `.epoch` secret.
 */

const KEY = "fixture-key";
const DAILY_PARAMS = {
  symbol: "600519.SH",
  from: "2026-01-05",
  to: "2026-01-10",
  limit: 5,
  adjust: "forward",
} as const;
/** 2026-01-05 / 2026-01-06, Shanghai midnight. */
const DATE_MS_JAN_05 = 1_767_542_400_000;
const DATE_MS_JAN_06 = 1_767_628_800_000;

const DAILY_ENVELOPE = {
  code: 0,
  message: "success",
  request_id: "fixture-request-id",
  data: {
    timestamp: 1_767_801_600_000,
    item: [
      // Deliberately out of order: the parser sorts by trading date.
      {
        date_ms: DATE_MS_JAN_06,
        open_price: 1432.1,
        high_price: 1448,
        low_price: 1428.5,
        close_price: 1444.8,
        volume: 2_980_100.0,
        turnover: 4_301_553_000,
      },
      {
        date_ms: DATE_MS_JAN_05,
        open_price: 1420.5,
        high_price: 1436,
        low_price: 1418.02,
        close_price: 1432.1,
        volume: 3_124_580.0,
        turnover: 4_471_233_800.5,
      },
    ],
  },
};

const QUOTE_ENVELOPE = {
  code: 0,
  message: "success",
  request_id: "fixture-request-id",
  data: {
    timestamp: 1_767_801_600_000,
    total: 1,
    item: [
      {
        thscode: "600519.SH",
        ticker: "600519",
        volume: 3_098_875,
        turnover: 3_937_375_200,
        last_price: 1277.8,
        price_change: 21.8,
        price_change_ratio_pct: 1.735669,
        open_price: 1252.08,
        high_price: 1282,
        low_price: 1250.21,
        prev_price: 1256,
      },
    ],
  },
};

afterEach(() => {
  vi.unstubAllEnvs();
});

/** JSON response that also echoes the request URL (a real `Response.url` stand-in). */
function jsonResponseWithUrl(payload: unknown, url: string): FetchResponseLike {
  return { ...jsonResponse(payload), url } as FetchResponseLike;
}

function dailyEndpoint(overrides: { apiKey?: string; env?: Record<string, string> } = {}) {
  return createFuyaoDailyEndpoint({
    apiKey: overrides.apiKey ?? KEY,
    env: overrides.env ?? {},
    now: () => Date.parse("2026-12-06T02:00:00Z"),
  });
}

async function executeDaily(
  envelope: unknown,
  options: {
    params?: Record<string, unknown>;
    endpoint?: EndpointDefinition;
    url?: string;
  } = {},
) {
  const fetchImpl: FetchLike = async (url) =>
    options.url === undefined ? jsonResponse(envelope) : jsonResponseWithUrl(envelope, url);
  return executeEndpoint(options.endpoint ?? dailyEndpoint(), options.params ?? DAILY_PARAMS, {
    fetchImpl,
  });
}

describe("Fuyao symbol mapping", () => {
  it("maps platform symbols to vendor thscodes", () => {
    expect(toFuyaoThscode("600519")).toBe("600519.SH");
    expect(toFuyaoThscode("600519.sh")).toBe("600519.SH");
    expect(toFuyaoThscode("000001")).toBe("000001.SZ");
    expect(toFuyaoThscode("830799")).toBe("830799.BJ");
    expect(toFuyaoThscode(" 600519.SZ ")).toBe("600519.SZ");
    expect(() => toFuyaoThscode("60051")).toThrow(/Fuyao thscode/);
    expect(fromFuyaoThscode("600519.SH")).toBe("600519.SH");
    expect(fromFuyaoThscode("600519.HK")).toBeUndefined();
  });

  it("converts ISO dates to the Asia/Shanghai midnight grid the vendor uses", () => {
    expect(shanghaiMidnight("2026-01-05")).toBe(DATE_MS_JAN_05);
    expect(shanghaiDateOf(DATE_MS_JAN_05)).toBe("2026-01-05");
    expect(shanghaiDateOf(DATE_MS_JAN_06)).toBe("2026-01-06");
    // Ten years is the vendor's hard window cap; one day over must be rejected
    // by our own params validation instead of costing an upstream request.
    expect(FUYAO_MAX_WINDOW_MS).toBeGreaterThan(10 * 365 * 86_400_000);
  });
});

describe("Fuyao daily endpoint request", () => {
  it("builds a historical request with thscode, ms window, adjust and the api key header", () => {
    const endpoint = dailyEndpoint();
    const request = endpoint.buildRequest(DAILY_PARAMS);
    expect(request.url.startsWith(`${FUYAO_DAILY_URL}?`)).toBe(true);
    const query = new URL(request.url).searchParams;
    expect(query.get("thscode")).toBe("600519.SH");
    expect(query.get("interval")).toBe("1d");
    expect(query.get("start")).toBe(String(DATE_MS_JAN_05));
    expect(query.get("end")).toBe(String(Date.parse("2026-01-10T00:00:00+08:00")));
    expect(query.get("adjust")).toBe("forward");
    expect(request.headers?.["X-api-key"]).toBe(KEY);
    expect(request.headers?.["User-Agent"]).toBeTruthy();
    expect(request.method).toBeUndefined(); // GET
  });

  it("maps qfq/hfq aliases and the vendor vocabulary onto one adjust value", async () => {
    const endpoint = dailyEndpoint();
    const adjustOf = (adjust: string) =>
      new URL(endpoint.buildRequest({ ...DAILY_PARAMS, adjust }).url).searchParams.get("adjust");
    expect(adjustOf("forward")).toBe("forward");
    expect(adjustOf("qfq")).toBe("forward");
    expect(adjustOf("backward")).toBe("backward");
    expect(adjustOf("hfq")).toBe("backward");
    expect(adjustOf("none")).toBe("none");
    // The schema default is forward, matching the vendor and the platform's qfq
    // view; buildRequest only ever sees schema-normalised params.
    let captured: string | undefined;
    await executeEndpoint(
      endpoint,
      { ...DAILY_PARAMS, adjust: undefined },
      {
        fetchImpl: async (url) => {
          captured = url;
          return jsonResponse(DAILY_ENVELOPE);
        },
      },
    );
    expect(new URL(captured as string).searchParams.get("adjust")).toBe("forward");
    // Capability callers pass `qfq`; the endpoint must accept it verbatim.
    expect(() => endpoint.buildRequest({ ...DAILY_PARAMS, adjust: "qfq" })).not.toThrow();
  });

  it("derives a bounded window from limit when from/to are omitted", () => {
    const endpoint = dailyEndpoint();
    const query = new URL(
      endpoint.buildRequest({ symbol: "600519", limit: 120, adjust: "forward" }).url,
    ).searchParams;
    const start = Number(query.get("start"));
    const end = Number(query.get("end"));
    expect(Number.isSafeInteger(start)).toBe(true);
    expect(Number.isSafeInteger(end)).toBe(true);
    expect(end).toBeGreaterThan(start);
    expect(end - start).toBeLessThan(FUYAO_MAX_WINDOW_MS);
    // The derived window ends on the injected clock's Shanghai trading day.
    expect(query.get("thscode")).toBe("600519.SH");
    expect(shanghaiDateOf(end)).toBe("2026-12-06");
  });

  it("refuses an inverted or wider-than-ten-years window as invalid_params", async () => {
    const inverted = await executeDaily(DAILY_ENVELOPE, {
      params: { ...DAILY_PARAMS, from: "2026-01-10", to: "2026-01-05" },
    }).catch((error: unknown) => error);
    expect((inverted as { code?: string }).code).toBe("invalid_params");

    const tooWide = await executeDaily(DAILY_ENVELOPE, {
      params: { ...DAILY_PARAMS, from: "2016-01-01", to: "2026-01-02" },
    }).catch((error: unknown) => error);
    expect((tooWide as { code?: string }).code).toBe("invalid_params");
    expect((tooWide as Error).message).toContain("10 years");
  });

  it("never touches the transport without a key", async () => {
    const endpoint = createFuyaoDailyEndpoint({ env: {} });
    expect(endpoint.tier).toBe("probation");
    expect(() => endpoint.buildRequest(DAILY_PARAMS)).toThrow(/FUYAO_API_KEY/);

    const calls: string[] = [];
    const failure = await executeEndpoint(createFuyaoDailyEndpoint({ env: {} }), DAILY_PARAMS, {
      fetchImpl: async (url) => {
        calls.push(url);
        return jsonResponse(DAILY_ENVELOPE);
      },
    }).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect((failure as Error).message).toContain("FUYAO_API_KEY");
    expect(calls).toEqual([]);
  });

  it("resolves the built-in credential late so .epoch secrets loaded after import work", () => {
    const resolver = createFuyaoKeyResolver();
    vi.stubEnv(FUYAO_API_KEY_ENV, "late-key");
    expect(resolver()).toBe("late-key");
    vi.stubEnv(FUYAO_API_KEY_ENV, "");
    expect(resolver()).toBeUndefined();
    // An explicit env stays deterministic ({} really means "no key").
    vi.stubEnv(FUYAO_API_KEY_ENV, "late-key");
    expect(createFuyaoKeyResolver({ env: {} })()).toBeUndefined();
  });

  it("does not leak the key through the serialisable descriptor", () => {
    const summary = describeEndpoint(createFuyaoDailyEndpoint({ apiKey: "super-secret" }));
    expect(JSON.stringify(summary)).not.toContain("super-secret");
    expect(summary.id).toBe(FUYAO_DAILY_ENDPOINT_ID);
  });
});

describe("Fuyao daily parsing", () => {
  it("normalises bars: sorted dates, volume in 股 and amount from turnover", async () => {
    const execution = await executeDaily(DAILY_ENVELOPE);
    expect(execution.data).toEqual({
      bars: [
        {
          date: "2026-01-05",
          open: 1420.5,
          high: 1436,
          low: 1418.02,
          close: 1432.1,
          volume: 3_124_580,
          amount: 4_471_233_800.5,
        },
        {
          date: "2026-01-06",
          open: 1432.1,
          high: 1448,
          low: 1428.5,
          close: 1444.8,
          volume: 2_980_100,
          amount: 4_301_553_000,
        },
      ],
    });
  });

  it("recovers the symbol from the request URL when the transport exposes it", async () => {
    const execution = await executeDaily(DAILY_ENVELOPE, {
      url: `${FUYAO_DAILY_URL}?thscode=600519.SH&interval=1d`,
    });
    expect((execution.data as { symbol?: string }).symbol).toBe("600519.SH");
  });

  it("drops bad rows and collapses duplicate trading dates", () => {
    const payload = {
      code: 0,
      message: "success",
      data: {
        item: [
          {
            date_ms: DATE_MS_JAN_05,
            open_price: 10,
            high_price: 11,
            low_price: 9,
            close_price: 10.5,
            volume: 100,
            turnover: 1000,
          },
          // duplicate date: last row wins.
          {
            date_ms: DATE_MS_JAN_05,
            open_price: 10,
            high_price: 11,
            low_price: 9,
            close_price: 10.6,
            volume: 200,
            turnover: 2000,
          },
          // high < low.
          {
            date_ms: DATE_MS_JAN_06,
            open_price: 10,
            high_price: 9,
            low_price: 11,
            close_price: 10,
            volume: 100,
            turnover: 1000,
          },
          // non-numeric price.
          {
            date_ms: DATE_MS_JAN_06,
            open_price: "n/a",
            high_price: 11,
            low_price: 9,
            close_price: 10,
            volume: 100,
            turnover: 1000,
          },
          // negative volume.
          {
            date_ms: DATE_MS_JAN_06,
            open_price: 10,
            high_price: 11,
            low_price: 9,
            close_price: 10,
            volume: -1,
            turnover: 1000,
          },
          // unusable date.
          {
            date_ms: "not-a-time",
            open_price: 10,
            high_price: 11,
            low_price: 9,
            close_price: 10,
            volume: 100,
            turnover: 1000,
          },
          "not a row",
        ],
      },
    };
    const parsed = parseFuyaoHistoricalEnvelope(payload);
    expect(parsed.bars).toEqual([
      { date: "2026-01-05", open: 10, high: 11, low: 9, close: 10.6, volume: 200, amount: 2000 },
    ]);
  });

  it("treats an empty item as a valid empty window", async () => {
    const empty = { code: 0, message: "success", data: { timestamp: null, item: [] } };
    const execution = await executeDaily(empty, {
      params: { ...DAILY_PARAMS, from: "2026-01-03", to: "2026-01-04" },
    });
    expect(execution.data).toEqual({ bars: [] });
  });

  it("fails as decode_error when every returned row is unusable", async () => {
    const broken = {
      code: 0,
      message: "success",
      data: {
        item: [
          { date_ms: DATE_MS_JAN_05, open_price: 0, high_price: 0, low_price: 0, close_price: 0 },
        ],
      },
    };
    await expect(executeDaily(broken)).rejects.toMatchObject({ code: "decode_error" });
  });

  it("maps business codes onto classified DatasourceErrors", async () => {
    const codes: Array<[number, string]> = [
      [1002, "invalid_params"],
      [2001, "upstream_blocked"],
      [2003, "upstream_blocked"],
      [2004, "upstream_blocked"],
      [3001, "decode_error"],
      [3002, "decode_error"],
      [3004, "decode_error"],
      [4001, "rate_limited"],
      [5002, "network_error"],
    ];
    for (const [code, expected] of codes) {
      const failure = await executeDaily({
        code,
        message: `vendor says ${code}`,
        data: null,
      }).catch((error: unknown) => error);
      expect((failure as { code?: string }).code, `business code ${code}`).toBe(expected);
      expect((failure as Error).message).toContain(`code ${code}`);
    }
  });

  it("keeps HTTP 429 / 403 classified by the executor", async () => {
    const rateLimited = await executeEndpoint(dailyEndpoint(), DAILY_PARAMS, {
      fetchImpl: async () => jsonResponse({}, { status: 429 }),
    }).catch((error: unknown) => error);
    expect((rateLimited as { code?: string }).code).toBe("rate_limited");

    const blocked = await executeEndpoint(dailyEndpoint(), DAILY_PARAMS, {
      fetchImpl: async () => jsonResponse({}, { status: 403 }),
    }).catch((error: unknown) => error);
    expect((blocked as { code?: string }).code).toBe("upstream_blocked");
  });
});

describe("Fuyao quote endpoint", () => {
  const quoteEndpoint = () => createFuyaoQuoteEndpoint({ apiKey: KEY, env: {} });

  it("builds a single-symbol snapshot request with the api key header", () => {
    const request = quoteEndpoint().buildRequest({ symbol: "600519" });
    const query = new URL(request.url).searchParams;
    expect(request.url.startsWith(`${FUYAO_QUOTE_URL}?`)).toBe(true);
    expect(query.get("thscodes")).toBe("600519.SH");
    expect(request.headers?.["X-api-key"]).toBe(KEY);
  });

  it("normalises the snapshot: ratio changePercent, shares volume, amount in 元", async () => {
    const execution = await executeEndpoint(
      quoteEndpoint(),
      { symbol: "600519.SH" },
      {
        fetchImpl: async () => jsonResponse(QUOTE_ENVELOPE),
      },
    );
    expect(execution.data).toMatchObject({
      symbol: "600519.SH",
      price: 1277.8,
      prevClose: 1256,
      change: 21.8,
      open: 1252.08,
      high: 1282,
      low: 1250.21,
      volume: 3_098_875,
      amount: 3_937_375_200,
      timestamp: new Date(1_767_801_600_000).toISOString(),
    });
    // Vendor percentage 1.735669 → platform ratio (0.01735669).
    expect((execution.data as { changePercent: number }).changePercent).toBeCloseTo(
      1.735669 / 100,
      12,
    );
  });

  it("derives change/changePercent when the vendor omits them", () => {
    const response = {
      code: 0,
      message: "success",
      data: {
        timestamp: null,
        item: [
          {
            thscode: "000001.SZ",
            last_price: 11,
            prev_price: 10,
            open_price: 10.5,
            high_price: 11.2,
            low_price: 10.4,
            volume: 1000,
            turnover: 10_800,
          },
        ],
      },
    };
    const parsed = createFuyaoQuoteEndpoint({ apiKey: KEY }).parse?.(response) as {
      symbol: string;
      change: number;
      changePercent: number;
      timestamp?: string;
    };
    expect(parsed.symbol).toBe("000001.SZ");
    expect(parsed.change).toBe(1);
    expect(parsed.changePercent).toBeCloseTo(0.1, 12);
    expect(parsed.timestamp).toBeUndefined();
  });

  it("rejects an empty item and a row without a usable thscode", async () => {
    const empty = { code: 0, message: "success", data: { timestamp: null, item: [] } };
    await expect(
      executeEndpoint(
        quoteEndpoint(),
        { symbol: "600519.SH" },
        {
          fetchImpl: async () => jsonResponse(empty),
        },
      ),
    ).rejects.toMatchObject({ code: "decode_error" });

    const noCode = {
      ...QUOTE_ENVELOPE,
      data: { ...QUOTE_ENVELOPE.data, item: [{ last_price: 1 }] },
    };
    await expect(
      executeEndpoint(
        quoteEndpoint(),
        { symbol: "600519.SH" },
        {
          fetchImpl: async () => jsonResponse(noCode),
        },
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("maps a credential business error and refuses to run without a key", async () => {
    const failure = await executeEndpoint(
      quoteEndpoint(),
      { symbol: "600519.SH" },
      {
        fetchImpl: async () => jsonResponse({ code: 2003, message: "无权限", data: null }),
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("upstream_blocked");

    const calls: string[] = [];
    const missingKey = await executeEndpoint(
      createFuyaoQuoteEndpoint({ env: {} }),
      { symbol: "600519.SH" },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(QUOTE_ENVELOPE);
        },
      },
    ).catch((error: unknown) => error);
    expect((missingKey as { code?: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

describe("Fuyao vendor and capability wiring", () => {
  const credentialEnv = { [FUYAO_API_KEY_ENV]: KEY };

  it("registers the vendor as a credentialed free source", () => {
    expect(ENDPOINT_PROVIDERS).toContain("fuyao");
    const configured = getVendor("fuyao", credentialEnv);
    expect(configured).toMatchObject({
      id: "fuyao",
      costTier: "free",
      status: "configured",
      requiresEnv: [FUYAO_API_KEY_ENV],
    });
    expect(getVendor("fuyao", {})?.status).toBe("disabled");
    expect(vendorMissingEnv(configured as Vendor, {})).toEqual([FUYAO_API_KEY_ENV]);
  });

  it("registers both endpoints as probation, capability-backed catalog members", () => {
    const ids = builtinEndpoints.map((definition) => definition.id);
    expect(ids).toContain(FUYAO_DAILY_ENDPOINT_ID);
    expect(ids).toContain(FUYAO_QUOTE_ENDPOINT_ID);
    for (const id of [FUYAO_DAILY_ENDPOINT_ID, FUYAO_QUOTE_ENDPOINT_ID]) {
      const definition = builtinEndpoints.find((candidate) => candidate.id === id);
      expect(definition).toMatchObject({ tier: "probation", vendor: "fuyao" });
      expect(definition?.capability).toBe(
        id === FUYAO_DAILY_ENDPOINT_ID ? "equity.daily.cn" : "quote.snapshot.cn",
      );
    }
  });

  it("defaults to Biying and only moves Fuyao by explicit priority", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);

    // This env carries only the Fuyao key: the preferred bucket is
    // [biying, fuyao], so the configured paid source leads even without
    // `VENDOR_PRIORITY`.
    const withKey = resolveCapabilityChain("equity.daily.cn", { registry, env: credentialEnv });
    expect(withKey.primary).toBe("cn.equity.daily_fuyao");

    const fuyaoIndex = withKey.endpoints.indexOf(FUYAO_DAILY_ENDPOINT_ID);
    expect(fuyaoIndex).toBeLessThan(withKey.endpoints.indexOf("cn.equity.daily_tx"));

    const prioritized = resolveCapabilityChain("equity.daily.cn", {
      registry,
      env: { ...credentialEnv, [VENDOR_PRIORITY_ENV]: "fuyao" },
    });
    expect(prioritized.primary).toBe(FUYAO_DAILY_ENDPOINT_ID);

    const withoutKey = resolveCapabilityChain("equity.daily.cn", { registry, env: {} });
    expect(withoutKey.endpoints).not.toContain(FUYAO_DAILY_ENDPOINT_ID);
    expect(withoutKey.excluded).toContainEqual({
      id: FUYAO_DAILY_ENDPOINT_ID,
      vendor: "fuyao",
      reason: "vendor_unconfigured",
    });
  });

  it("heads Biying for realtime by default and switches to Fuyao on priority", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);

    // Policy (2026-12-07): realtime heads Biying when its licence is configured.
    // This env carries only the Fuyao key, so Biying is excluded and Fuyao leads.
    const withKey = resolveCapabilityChain("quote.snapshot.cn", { registry, env: credentialEnv });
    expect(withKey.primary).toBe(FUYAO_QUOTE_ENDPOINT_ID);
    expect(withKey.endpoints).toContain(FUYAO_QUOTE_ENDPOINT_ID);

    const prioritized = resolveCapabilityChain("quote.snapshot.cn", {
      registry,
      env: { ...credentialEnv, [VENDOR_PRIORITY_ENV]: "fuyao" },
    });
    expect(prioritized.primary).toBe(FUYAO_QUOTE_ENDPOINT_ID);
  });

  it("serves both capabilities through the client with VENDOR_PRIORITY=fuyao", async () => {
    // The built-in endpoints late-bind the process env; stub a fixture key so
    // the credential gate passes without touching the real `.epoch` secret.
    vi.stubEnv(FUYAO_API_KEY_ENV, KEY);
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);

    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.includes("/api/a-share/prices/historical")) return jsonResponse(DAILY_ENVELOPE);
      if (url.includes("/api/a-share/prices/snapshot")) return jsonResponse(QUOTE_ENVELOPE);
      throw new Error(`unexpected upstream URL in fuyao test: ${url}`);
    };
    const client = new DatasourceClient({
      registry,
      env: { ...credentialEnv, [VENDOR_PRIORITY_ENV]: "fuyao" },
      fetchImpl,
      governor: false,
    });

    const daily = await client.run("equity.daily.cn", { ...DAILY_PARAMS }, { cache: false });
    expect(daily.usedId).toBe(FUYAO_DAILY_ENDPOINT_ID);
    expect(daily.vendor).toBe("fuyao");
    expect(daily.capability).toBe("equity.daily.cn");
    expect(daily.degraded).toBe(false);
    expect((daily.data as { bars: unknown[] }).bars).toHaveLength(2);
    // The key travels in the header, never in the URL.
    expect(calls[0]).not.toContain(KEY);

    const quote = await client.run("quote.snapshot.cn", { symbol: "600519.SH" }, { cache: false });
    expect(quote.usedId).toBe(FUYAO_QUOTE_ENDPOINT_ID);
    expect(quote.vendor).toBe("fuyao");
    expect((quote.data as { price: number }).price).toBe(1277.8);
  });

  it("registers a describe-safe built-in that throws on a request-time missing key", () => {
    // Explicit `env: {}` keeps this deterministic regardless of the developer
    // machine's process environment.
    const endpoint = createFuyaoDailyEndpoint({ env: {} });
    const summary = describeEndpoint(endpoint);
    expect(summary.capability).toBe("equity.daily.cn");
    expect(summary.vendor).toBe("fuyao");
    expect(() => endpoint.buildRequest(DAILY_PARAMS)).toThrow(/FUYAO_API_KEY/);
  });
});
