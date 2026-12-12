import { afterEach, describe, expect, it, vi } from "vitest";
import { TtlCache } from "../cache";
import { resolveCapabilityChain } from "../capabilities";
import { createDatasourceClient } from "../client";
import { describeEndpoint } from "../definition";
import { builtinEndpoints, registerBuiltinEndpoints } from "../endpoints";
import {
  BIYING_BATCH_QUOTE_ENDPOINT_ID,
  BIYING_BATCH_QUOTE_MAX_SYMBOLS,
  createBiyingBatchQuoteEndpoint,
  parseBiyingBatchQuoteRow,
  parseBiyingBatchQuotes,
  toBiyingBatchCode,
  toBiyingBatchCodes,
} from "../endpoints/quote.batch-biying";
import { executeEndpoint } from "../execute";
import { EndpointRegistry } from "../registry";
import { BY_API_KEY_ENV } from "../vendors";
import { fakeClock, jsonResponse } from "./helpers";

/**
 * Offline tests for the eleventh batch (2026-12-06): the Biying **multi-symbol**
 * real-time snapshot (`/hsrl/ssjy_more`, capability `quote.batch.cn`).
 *
 * Fixtures are trimmed copies of the live 2026-12-06 responses (three codes sent
 * in one request: 600519 + 000001 + 000300). They pin the two measured contract
 * facts the endpoint exists for:
 *
 * 1. `stock_codes` takes **bare** six-digit codes — the mixed probe
 *    `600519.SH,000001` returned an `{ error }` row for the suffixed code and
 *    data for the bare one;
 * 2. `pv` is the **exact share count** (600519: 5,751,546) while `v` is 手
 *    (57,515), so volume prefers `pv` and falls back to `v × 100`.
 *
 * No test reaches `api.biyingapi.com`: every request runs through an injected
 * `fetchImpl`, and the only licence is the fixture string `"fixture-key"` —
 * never the real `.epoch` secret. Because the licence travels in the URL path,
 * the tests also assert it never leaks through headers, descriptors or errors.
 */

const KEY = "fixture-key";

afterEach(() => {
  vi.unstubAllEnvs();
});

/* ------------------------------------------------------------------ */
/* Fixtures (trimmed real responses)                                   */
/* ------------------------------------------------------------------ */

/** Real row for 600519 from the 2026-12-04 15:30:10 batch. */
const ROW_600519 = {
  zf: 3.0781,
  dm: "600519",
  pe: 21.6,
  t: "2026-12-04 15:30:10",
  pc: 1.8855,
  tr: 0.24,
  pb_ratio: 6.84,
  o: 1489.88,
  h: 1518.51,
  l: 1472.8,
  yc: 1485,
  cje: 8_658_151_400,
  v: 57_515,
  pv: 5_751_546,
  tv: 0,
  p: 1513,
  ud: 28,
};

/** Real row for 000001 from the same batch (pv = v × 100 rounded to lots). */
const ROW_000001 = {
  zf: 2.314,
  dm: "000001",
  pe: 4.49,
  t: "2026-12-04 15:30:00",
  pc: 0.7438,
  tr: 0.5,
  pb_ratio: 0.49,
  o: 12.09,
  h: 12.2,
  l: 11.92,
  yc: 12.1,
  cje: 1_849_947_000,
  v: 1_533_255,
  pv: 153_325_541,
  tv: 0,
  p: 12.19,
  ud: 0.09,
};

/**
 * Real per-symbol error row: `000300` is an index, not a stock, and the vendor
 * answers it *inside* the array instead of failing the whole batch.
 */
const ERROR_ROW_000300 = {
  error: "不存在 000300的数据，请检查股票代码是否正确",
};

function batchEndpoint() {
  return createBiyingBatchQuoteEndpoint({ apiKey: KEY, env: {} });
}

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

describe("cn.quote.batch_biying parsing", () => {
  it("normalises a live two-symbol batch into the shared quote shape", () => {
    const parsed = parseBiyingBatchQuotes([ROW_600519, ROW_000001]);
    expect(parsed.skipped).toBeUndefined();
    expect(parsed.quotes).toHaveLength(2);

    const [first] = parsed.quotes;
    expect(first).toMatchObject({
      symbol: "600519.SH",
      price: 1513,
      prevClose: 1485,
      change: 28,
      open: 1489.88,
      high: 1518.51,
      low: 1472.8,
      volume: 5_751_546,
      amount: 8_658_151_400,
      time: "2026-12-04T15:30:10+08:00",
    });
    // Vendor `pc` is a percentage (1.8855%); the platform contract is a ratio.
    expect(first?.changePercent).toBeCloseTo(0.018855, 8);

    expect(parsed.quotes[1]).toMatchObject({
      symbol: "000001.SZ",
      price: 12.19,
      prevClose: 12.1,
      change: 0.09,
      time: "2026-12-04T15:30:00+08:00",
    });
    expect(parsed.quotes[1]?.changePercent).toBeCloseTo(0.007438, 8);
  });

  it("prefers pv (exact shares) over v × 100 when both are printed", () => {
    const parsed = parseBiyingBatchQuotes([ROW_600519]);
    // pv = 5,751,546 shares; v = 57,515 手 → 5,751,500. The exact count wins.
    expect(parsed.quotes[0]?.volume).toBe(5_751_546);
    expect(parsed.quotes[0]?.volume).not.toBe(5_751_500);
  });

  it("falls back to v × 100 when pv is absent", () => {
    const parsed = parseBiyingBatchQuotes([{ ...ROW_600519, pv: undefined }]);
    expect(parsed.quotes[0]?.volume).toBe(57_515 * 100);
  });

  it("drops per-symbol vendor error rows and counts them", () => {
    const parsed = parseBiyingBatchQuotes([ROW_600519, ERROR_ROW_000300]);
    expect(parsed.quotes.map((row) => row.symbol)).toEqual(["600519.SH"]);
    expect(parsed.skipped).toBe(1);
  });

  it("drops malformed rows and counts every one of them", () => {
    const parsed = parseBiyingBatchQuotes([
      "not a row",
      { ...ROW_600519, p: 0 },
      { ...ROW_600519, dm: "n/a" },
      { ...ROW_600519, t: "n/a" },
      { ...ROW_600519, cje: null },
    ]);
    expect(parsed.quotes).toEqual([]);
    expect(parsed.skipped).toBe(5);
  });

  it("returns an empty quote list when every requested code is unusable", () => {
    // A partially usable batch is the normal case: the endpoint keeps the
    // evidence (`skipped`) instead of throwing the whole call away.
    const parsed = parseBiyingBatchQuotes([ERROR_ROW_000300]);
    expect(parsed.quotes).toEqual([]);
    expect(parsed.skipped).toBe(1);
  });

  it("derives change and changePercent when ud/pc are absent", () => {
    const [quote] = parseBiyingBatchQuotes([
      { ...ROW_600519, ud: undefined, pc: undefined },
    ]).quotes;
    expect(quote?.change).toBe(28);
    expect(quote?.changePercent).toBeCloseTo(28 / 1485, 10);
  });

  it("de-duplicates repeated symbols, keeping the last row", () => {
    const parsed = parseBiyingBatchQuotes([ROW_600519, { ...ROW_600519, p: 1514, ud: 29 }]);
    expect(parsed.quotes).toHaveLength(1);
    expect(parsed.quotes[0]?.price).toBe(1514);
  });

  it("tolerates a defensive { data: [...] } wrapper", () => {
    const parsed = parseBiyingBatchQuotes({ data: [ROW_600519, ROW_000001] });
    expect(parsed.quotes).toHaveLength(2);
  });

  it("maps a body-level error object without echoing the licence", async () => {
    const failure = await executeEndpoint(
      batchEndpoint(),
      { symbols: ["600519.SH"] },
      {
        fetchImpl: async () =>
          jsonResponse({ code: 404, message: "Licence证书不存在", licence: KEY }),
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("upstream_blocked");
    expect((failure as Error).message).not.toContain(KEY);
  });

  it("fails as decode_error when the body is neither an array nor an error object", async () => {
    const failure = await executeEndpoint(
      batchEndpoint(),
      { symbols: ["600519.SH"] },
      { fetchImpl: async () => jsonResponse({ unexpected: true }) },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("decode_error");
  });

  it("never turns a single bad row into a failed execution", async () => {
    // This is exactly the live three-code batch: 600519 + 000001 good, 000300
    // (an index) answered as an in-array error row.
    const execution = await executeEndpoint(
      batchEndpoint(),
      { symbols: ["600519.SH", "000001.SZ", "000300.SH"] },
      { fetchImpl: async () => jsonResponse([ROW_600519, ROW_000001, ERROR_ROW_000300]) },
    );
    const data = execution.data as { quotes: Array<{ symbol: string }>; skipped?: number };
    expect(data.quotes.map((row) => row.symbol)).toEqual(["600519.SH", "000001.SZ"]);
    expect(data.skipped).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Request contract                                                    */
/* ------------------------------------------------------------------ */

describe("cn.quote.batch_biying request contract", () => {
  it("maps platform symbols to bare vendor codes", () => {
    expect(toBiyingBatchCode("600519.SH")).toBe("600519");
    expect(toBiyingBatchCode("000001.SZ")).toBe("000001");
    expect(toBiyingBatchCode(" 600519 ")).toBe("600519");
    expect(() => toBiyingBatchCode("AAPL")).toThrow(/Cannot map/);
  });

  it("sends one request with a bare, comma-joined code list", () => {
    const request = batchEndpoint().buildRequest({
      symbols: ["600519.SH", "000001.SZ"],
    });
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe(`https://api.biyingapi.com/hsrl/ssjy_more/${KEY}`);
    expect(url.searchParams.get("stock_codes")).toBe("600519,000001");
    // The licence is a URL secret, never a header.
    expect(JSON.stringify(request.headers)).not.toContain(KEY);
  });

  it("de-duplicates duplicate symbols before the single upstream request", () => {
    expect(toBiyingBatchCodes(["600519.SH", "600519", "000001.SZ"])).toEqual(["600519", "000001"]);
    const request = batchEndpoint().buildRequest({
      symbols: ["600519.SH", "600519", "000001.SZ"],
    });
    expect(new URL(request.url).searchParams.get("stock_codes")).toBe("600519,000001");
  });

  it("makes exactly one transport call for a multi-symbol batch", async () => {
    const calls: string[] = [];
    const execution = await executeEndpoint(
      batchEndpoint(),
      { symbols: ["600519.SH", "000001.SZ", "000300.SH"] },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse([ROW_600519, ROW_000001, ERROR_ROW_000300]);
        },
      },
    );
    expect(calls).toHaveLength(1);
    expect((execution.data as { quotes: unknown[] }).quotes).toHaveLength(2);
  });

  it("accepts 1–20 symbols and rejects 0, 21 and non-A-share codes", () => {
    const params = batchEndpoint().params;
    expect(params.safeParse({ symbols: ["600519.SH"] }).success).toBe(true);
    expect(
      params.safeParse({
        symbols: Array.from(
          { length: BIYING_BATCH_QUOTE_MAX_SYMBOLS },
          (_value, index) => `6000${String(index).padStart(2, "0")}`,
        ),
      }).success,
    ).toBe(true);
    expect(
      params.safeParse({
        symbols: Array.from(
          { length: BIYING_BATCH_QUOTE_MAX_SYMBOLS + 1 },
          (_value, index) => `6000${String(index).padStart(2, "0")}`,
        ),
      }).success,
    ).toBe(false);
    expect(params.safeParse({ symbols: [] }).success).toBe(false);
    expect(params.safeParse({ symbols: ["AAPL"] }).success).toBe(false);
    expect(params.safeParse({ symbols: ["600519", "000001.SZ"] }).success).toBe(true);
  });

  it("never touches the transport without a licence", async () => {
    const endpoint = createBiyingBatchQuoteEndpoint({ env: {} });
    expect(() => endpoint.buildRequest({ symbols: ["600519.SH"] })).toThrow(/BY_API_KEY/);

    const calls: string[] = [];
    const failure = await executeEndpoint(
      endpoint,
      { symbols: ["600519.SH"] },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse([ROW_600519]);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* Catalog / cache / capability wiring                                 */
/* ------------------------------------------------------------------ */

describe("cn.quote.batch_biying catalog wiring", () => {
  it("declares probation, a 1s cache, the batch capability and no invented fallback", () => {
    const endpoint = builtinEndpoints.find(
      (definition) => definition.id === BIYING_BATCH_QUOTE_ENDPOINT_ID,
    );
    expect(endpoint).toMatchObject({
      provider: "biying",
      vendor: "biying",
      capability: "quote.batch.cn",
      category: "equity",
      tier: "probation",
      cacheTtlSec: 1,
      authRequired: true,
      rateLimitClass: "vendor",
    });
    expect(endpoint?.fallbacks).toEqual([]);
    expect(endpoint?.rows).toBeTypeOf("function");
    expect(endpoint?.rows?.({ quotes: [quotesFixture(), quotesFixture()] })).toBe(2);
  });

  it("never leaks the licence through the serialisable descriptor", () => {
    const serialised = JSON.stringify(describeEndpoint(batchEndpoint()));
    expect(serialised).not.toContain(KEY);
    expect(serialised).not.toContain("BY_API_KEY=");
  });

  it("serves identical batches from the 1s interface cache", async () => {
    // The built-in instance late-binds its licence from the process env, so the
    // test stubs the variable instead of writing a key into a fixture.
    vi.stubEnv(BY_API_KEY_ENV, KEY);
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);
    const clock = fakeClock(1_000);
    const calls: string[] = [];
    const client = createDatasourceClient({
      registry,
      cache: new TtlCache({ now: clock.now }),
      now: clock.now,
      governor: false,
      env: { [BY_API_KEY_ENV]: KEY },
      fetchImpl: async (url) => {
        calls.push(url);
        return jsonResponse([ROW_600519, ROW_000001]);
      },
    });

    const params = { symbols: ["600519.SH", "000001.SZ"] };
    const first = await client.run(BIYING_BATCH_QUOTE_ENDPOINT_ID, params);
    const second = await client.run(BIYING_BATCH_QUOTE_ENDPOINT_ID, params);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(calls).toHaveLength(1);

    // A realtime snapshot must not live longer than 1s in the cache.
    clock.advance(1_000);
    const third = await client.run(BIYING_BATCH_QUOTE_ENDPOINT_ID, params);
    expect(third.cached).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("keeps quote.batch.cn unavailable without a licence", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);
    const chain = resolveCapabilityChain("quote.batch.cn", { registry, env: {} });
    expect(chain.runnable).toBe(false);
    expect(chain.excluded.map((skip) => skip.reason)).toContain("vendor_unconfigured");
  });

  it("resolves the Biying endpoint as primary once a licence is configured", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);
    const chain = resolveCapabilityChain("quote.batch.cn", {
      registry,
      env: { [BY_API_KEY_ENV]: KEY },
    });
    expect(chain.primary).toBe(BIYING_BATCH_QUOTE_ENDPOINT_ID);
    expect(chain.spares).toEqual([]);
  });

  it("exposes parseBiyingBatchQuoteRow as the single-row contract", () => {
    expect(parseBiyingBatchQuoteRow(ROW_600519)?.symbol).toBe("600519.SH");
    expect(parseBiyingBatchQuoteRow(ERROR_ROW_000300)).toBeUndefined();
  });
});

/** One already-normalised quote, for row-count assertions. */
function quotesFixture() {
  return {
    symbol: "600519.SH",
    price: 1513,
    prevClose: 1485,
    change: 28,
    changePercent: 0.018855,
    volume: 5_751_546,
    amount: 8_658_151_400,
    time: "2026-12-04T15:30:10+08:00",
  };
}
