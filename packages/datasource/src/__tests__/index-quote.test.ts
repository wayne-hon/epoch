import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCapabilityChain } from "../capabilities";
import { DatasourceClient } from "../client";
import { describeEndpoint } from "../definition";
import { builtinEndpoints, registerBuiltinEndpoints } from "../endpoints";
import {
  BIYING_INDEX_QUOTE_ENDPOINT_ID,
  BIYING_INDEX_QUOTE_URL,
  BIYING_INDEX_QUOTE_VOLUME_MULTIPLIER,
  biyingIndexQuoteEndpoint,
  createBiyingIndexQuoteEndpoint,
  parseBiyingIndexQuote,
} from "../endpoints/index.quote-biying";
import { executeEndpoint } from "../execute";
import { EndpointRegistry } from "../registry";
import type { FetchLike, FetchResponseLike } from "../transport";
import { BY_API_KEY_ENV, VENDOR_PRIORITY_ENV } from "../vendors";
import { jsonResponse } from "./helpers";

/**
 * Offline tests for the twelfth batch (2026-12-06): the Biying realtime index
 * snapshot (`/hsindex/real/time`).
 *
 * The fixture is the trimmed live 2026-12-06 response for 000001.SH. No test
 * resolves `api.biyingapi.com`: every request goes through an injected
 * `fetchImpl`, and the only licence used is the fixture string `"fixture-key"` —
 * never the real `.epoch` secret. The licence travels in the URL path, so the
 * tests also assert it never leaks into headers, descriptors or error messages.
 */

const KEY = "fixture-key";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** JSON response that also echoes the request URL (a real `Response.url` stand-in). */
function jsonResponseWithUrl(payload: unknown, url: string): FetchResponseLike {
  return { ...jsonResponse(payload), url } as FetchResponseLike;
}

/** Live 2026-12-06 `/hsindex/real/time/000001.SH` body (`v`/`pv` in 手). */
const LIVE_QUOTE = {
  ud: -45.332,
  pc: -1.2372,
  zf: 2.1289,
  p: 3618.689,
  o: 3685.622,
  h: 3685.622,
  l: 3607.62,
  yc: 3664.021,
  cje: 934_160_268_200,
  v: 538_890_760,
  pv: 538_890_760,
  t: "2026-12-04 15:00:06",
};

function indexQuoteEndpoint() {
  return createBiyingIndexQuoteEndpoint({ apiKey: KEY, env: {} });
}

async function executeQuote(
  payload: unknown,
  options: { url?: string } = {},
): Promise<{ data: unknown; httpStatus: number; latencyMs: number }> {
  const fetchImpl: FetchLike = async (url) => jsonResponseWithUrl(payload, options.url ?? url);
  return executeEndpoint(indexQuoteEndpoint(), { symbol: "000001.SH" }, { fetchImpl });
}

/* ------------------------------------------------------------------ */
/* Request contract                                                    */
/* ------------------------------------------------------------------ */

describe("cn.index.quote_biying request", () => {
  it("pins the vendor path, endpoint id and 手→股 multiplier", () => {
    expect(BIYING_INDEX_QUOTE_URL).toBe("https://api.biyingapi.com/hsindex/real/time");
    expect(BIYING_INDEX_QUOTE_ENDPOINT_ID).toBe("cn.index.quote_biying");
    // `v` is 手; the multiplier applies when `pv` is not already 股 (SZSE shape).
    expect(BIYING_INDEX_QUOTE_VOLUME_MULTIPLIER).toBe(100);
  });

  it("builds the realtime path with the exchange-qualified code and the licence", () => {
    const request = indexQuoteEndpoint().buildRequest({ symbol: "000001.SH" });
    expect(request.url).toBe(`${BIYING_INDEX_QUOTE_URL}/000001.SH/${KEY}`);
    // The licence is a path segment, never a header.
    expect(JSON.stringify(request.headers ?? {})).not.toContain(KEY);
    expect(request.url).not.toContain("sh000001");
  });

  it("never touches the transport without a licence", async () => {
    const calls: string[] = [];
    const endpoint = createBiyingIndexQuoteEndpoint({ env: {} });
    expect(() => endpoint.buildRequest({ symbol: "000001.SH" })).toThrow(/BY_API_KEY/);

    const failure = await executeEndpoint(
      endpoint,
      { symbol: "000001.SH" },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(LIVE_QUOTE);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect((failure as Error).message).toContain("BY_API_KEY");
    expect(calls).toEqual([]);
  });

  it("rejects a bare index code instead of guessing its exchange", async () => {
    const calls: string[] = [];
    const failure = await executeEndpoint(
      indexQuoteEndpoint(),
      { symbol: "000001" },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponseWithUrl(LIVE_QUOTE, url);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_params");
    expect(calls).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

describe("cn.index.quote_biying parsing", () => {
  it("normalises a live snapshot: prices, ratio change, clock and 股 volume", async () => {
    const execution = await executeQuote(LIVE_QUOTE);
    expect(execution.httpStatus).toBe(200);
    const data = execution.data as {
      symbol: string;
      price: number;
      prevClose: number;
      change: number;
      changePercent: number;
      open: number;
      high: number;
      low: number;
      volume: number;
      amount: number;
      time: string;
    };
    // Recovered from the request URL (the payload carries no symbol).
    expect(data.symbol).toBe("000001.SH");
    expect(data.price).toBe(3618.689);
    expect(data.prevClose).toBe(3664.021);
    expect(data.change).toBe(-45.332);
    // Vendor pc is a percentage; the platform stores the ratio.
    expect(data.changePercent).toBeCloseTo(-0.012372, 12);
    expect(data.open).toBe(3685.622);
    expect(data.high).toBe(3685.622);
    expect(data.low).toBe(3607.62);
    // 538,890,760 手 × 100 = 53,889,076,000 股.
    expect(data.volume).toBe(53_889_076_000);
    expect(data.amount).toBe(934_160_268_200);
    expect(data.time).toBe("2026-12-04T15:00:06+08:00");
  });

  it("uses pv only when it is a share count, else v × 100 (mixed vendor units)", () => {
    const base = { p: 10, yc: 9, t: "2026-12-04 15:00:00" };
    // SZSE shape: pv ≈ v × 100 (pv is 股) → trust pv.
    expect(parseBiyingIndexQuote({ ...base, v: 710_847_894, pv: 71_084_789_361 }).volume).toBe(
      71_084_789_361,
    );
    // SSE shape: pv == v (both 手) → v × 100.
    expect(parseBiyingIndexQuote({ ...base, v: 538_890_760, pv: 538_890_760 }).volume).toBe(
      53_889_076_000,
    );
    // v only → 手 × 100.
    expect(parseBiyingIndexQuote({ ...base, v: 999 }).volume).toBe(99_900);
    // pv only → the stock-feed convention: pv is 股.
    expect(parseBiyingIndexQuote({ ...base, pv: 12_345 }).volume).toBe(12_345);
    // Neither cell → omitted rather than zero-filled.
    expect(parseBiyingIndexQuote(base).volume).toBeUndefined();
  });

  it("derives change and changePercent when ud/pc are absent", () => {
    const quote = parseBiyingIndexQuote({ p: 110, yc: 100, t: "2026-12-04 15:00:00" });
    expect(quote.change).toBe(10);
    expect(quote.changePercent).toBeCloseTo(0.1, 12);
  });

  it("omits unusable optional cells instead of zero-filling them", () => {
    const quote = parseBiyingIndexQuote({ p: 10, yc: 9, t: "2026-12-04 15:00:00" });
    expect(quote).toEqual({
      price: 10,
      prevClose: 9,
      change: 1,
      changePercent: 1 / 9,
      time: "2026-12-04T15:00:00+08:00",
    });
    expect(quote.open).toBeUndefined();
    expect(quote.volume).toBeUndefined();
  });

  it("fails as decode_error when the print clock is missing or malformed", async () => {
    for (const payload of [
      { p: 10, yc: 9 },
      { p: 10, yc: 9, t: "2026-12-04" },
      { p: 10, yc: 9, t: "not-a-clock" },
    ]) {
      const failure = await executeQuote(payload).catch((error: unknown) => error);
      expect((failure as { code?: string }).code).toBe("decode_error");
      expect((failure as Error).message).toContain("clock");
    }
  });

  it("fails as decode_error when the price cells are not numeric", async () => {
    const failure = await executeQuote({ p: "n/a", yc: 9, t: "2026-12-04 15:00:00" }).catch(
      (error: unknown) => error,
    );
    expect((failure as { code?: string }).code).toBe("decode_error");
    expect((failure as Error).message).toContain("price");

    const second = await executeQuote({ p: 10, yc: null, t: "2026-12-04 15:00:00" }).catch(
      (error: unknown) => error,
    );
    expect((second as { code?: string }).code).toBe("decode_error");
    expect((second as Error).message).toContain("previous close");
  });

  it("maps a body-level vendor error without echoing the licence", async () => {
    // The real 404 body echoes the licence in a *separate* `licence` field; the
    // shared classifier must keep the code/message semantics and drop that field.
    const failure = await executeQuote({
      code: 429,
      message: "request limit exceeded",
      licence: KEY,
    }).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("rate_limited");
    expect((failure as Error).message).not.toContain(KEY);

    const denied = await executeQuote({ code: 403, message: "no permission" }).catch(
      (error: unknown) => error,
    );
    expect((denied as { code?: string }).code).toBe("upstream_blocked");
  });

  it("recovers the symbol from the request URL and omits it when the transport hides it", async () => {
    const wrapped = await executeEndpoint(
      indexQuoteEndpoint(),
      { symbol: "000300.SH" },
      { fetchImpl: async (url) => jsonResponseWithUrl(LIVE_QUOTE, url) },
    );
    expect((wrapped.data as { symbol?: string }).symbol).toBe("000300.SH");

    const bare = parseBiyingIndexQuote(LIVE_QUOTE);
    expect(bare.symbol).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* Catalog wiring and capability chain                                 */
/* ------------------------------------------------------------------ */

describe("Biying realtime index capability wiring", () => {
  const credentialEnv = { [BY_API_KEY_ENV]: KEY };

  it("registers the endpoint as a probation member of index.quote.cn", () => {
    const definition = builtinEndpoints.find(
      (candidate) => candidate.id === BIYING_INDEX_QUOTE_ENDPOINT_ID,
    );
    expect(definition).toBeDefined();
    expect(definition).toMatchObject({
      tier: "probation",
      vendor: "biying",
      provider: "biying",
      capability: "index.quote.cn",
      cacheTtlSec: 2,
      authRequired: true,
    });
    // The certified Tencent line is the declared spare, which is also what makes
    // this endpoint the chain's primary when the vendor is configured.
    expect(definition?.fallbacks).toEqual(["cn.index.quote.tencent"]);
  });

  it("heads index.quote.cn only when a licence is configured", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);

    const unconfigured = resolveCapabilityChain("index.quote.cn", { registry, env: {} });
    expect(unconfigured.primary).toBe("cn.index.quote.tencent");
    expect(unconfigured.endpoints).toEqual(["cn.index.quote.tencent"]);
    expect(unconfigured.excluded).toContainEqual({
      id: BIYING_INDEX_QUOTE_ENDPOINT_ID,
      vendor: "biying",
      reason: "vendor_unconfigured",
    });

    const configured = resolveCapabilityChain("index.quote.cn", {
      registry,
      env: credentialEnv,
    });
    expect(configured.primary).toBe(BIYING_INDEX_QUOTE_ENDPOINT_ID);
    // The certified free line stays in the chain as the declared fallback.
    expect(configured.endpoints).toEqual([
      BIYING_INDEX_QUOTE_ENDPOINT_ID,
      "cn.index.quote.tencent",
    ]);
    // Since the 2026-12-07 policy the configured Biying licence leads the order.
    expect(configured.vendorOrder[0]).toBe("biying");

    const prioritized = resolveCapabilityChain("index.quote.cn", {
      registry,
      env: { ...credentialEnv, [VENDOR_PRIORITY_ENV]: "biying" },
    });
    expect(prioritized.primary).toBe(BIYING_INDEX_QUOTE_ENDPOINT_ID);
    expect(prioritized.vendorOrder[0]).toBe("biying");
  });

  it("serves index.quote.cn through the client and degrades to Tencent on failure", async () => {
    vi.stubEnv(BY_API_KEY_ENV, KEY);
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.includes("/hsindex/real/time/")) throw new TypeError("socket hang up");
      // Tencent's GBK line feed; `readCharsetText` falls back to `text()` here.
      return {
        ok: true,
        status: 200,
        headers: { get: () => "text/html; charset=GBK" },
        json: async () => null,
        text: async () =>
          'v_sh000001="1~上证指数~000001~3618.69~3664.02~3685.62~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~3685.62~3607.62";',
      } as FetchResponseLike;
    };
    const client = new DatasourceClient({
      registry,
      env: credentialEnv,
      fetchImpl,
      governor: false,
    });

    const run = await client.run("index.quote.cn", { symbol: "000001.SH" }, { cache: false });
    expect(run.usedId).toBe("cn.index.quote.tencent");
    expect(run.degraded).toBe(true);
    expect(run.attempts[0]).toMatchObject({
      id: BIYING_INDEX_QUOTE_ENDPOINT_ID,
      errorCode: "network_error",
    });
    // Two requests: the failed licensed call then the declared spare.
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("/hsindex/real/time/");
    expect(calls[1]).toContain("qt.gtimg.cn");
    expect((run.data as { price: number }).price).toBe(3618.69);
  });

  it("does not leak the licence through the serialisable descriptor", () => {
    const summary = describeEndpoint(createBiyingIndexQuoteEndpoint({ apiKey: "super-secret" }));
    expect(JSON.stringify(summary)).not.toContain("super-secret");
    expect(summary.id).toBe(BIYING_INDEX_QUOTE_ENDPOINT_ID);
    expect(summary.tier).toBe("probation");
    expect(summary.authRequired).toBe(true);
    expect(describeEndpoint(biyingIndexQuoteEndpoint).id).toBe(BIYING_INDEX_QUOTE_ENDPOINT_ID);
  });
});
