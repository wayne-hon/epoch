import { describe, expect, it } from "vitest";
import { TtlCache } from "../cache";
import {
  capabilityEndpoints,
  capabilityOfEndpoint,
  listCapabilities,
  resolveCapabilityChain,
} from "../capabilities";
import { DatasourceClient } from "../client";
import type { EndpointDefinition, EndpointDefinitionInput } from "../definition";
import { registerBuiltinEndpoints } from "../endpoints";
import { createTushareDailyEndpoint, TUSHARE_DAILY_URL } from "../endpoints/equity.daily-tushare";
import { DatasourceError } from "../errors";
import { buildFallbackPlan } from "../execute";
import { EndpointRegistry } from "../registry";
import type { FetchInit, FetchLike } from "../transport";
import {
  BUILTIN_VENDORS,
  TUSHARE_TOKEN_ENV,
  VENDOR_DISABLE_ENV,
  VENDOR_PRIORITY_ENV,
  type Vendor,
  type VendorEnv,
} from "../vendors";
import { dailyEndpoint, fakeClock, jsonResponse, SAMPLE_DAILY_PAYLOAD } from "./helpers";

/**
 * Capability resolution + client capability execution.
 *
 * All transports are fixtures; the Tushare placeholder is exercised through its
 * fake `fetchImpl` only (no test ever resolves api.tushare.pro).
 */

const DAILY = "equity.daily.cn";
const UNIVERSE = "equity.universe.cn";
const DAILY_EAST = "cn.equity.daily";
const DAILY_TX = "cn.equity.daily_tx";
const DAILY_SINA = "cn.equity.kline_sina";
const DAILY_TUSHARE = "cn.equity.daily_tushare";
const UNIVERSE_EAST = "cn.equity.universe";
const UNIVERSE_SINA = "cn.equity.universe_sina";

/** Daily endpoint fixture with the real ids so vendor annotations line up. */
function sourceEndpoint(
  id: string,
  overrides: Partial<EndpointDefinitionInput> = {},
): EndpointDefinition {
  return dailyEndpoint({
    id,
    tier: "certified",
    capability: DAILY,
    vendor: "tencent",
    buildRequest: (params) => ({
      url: `https://example.test/${id}?symbol=${String(params.symbol)}`,
    }),
    ...overrides,
  });
}

function tushareEndpoint(token?: string): EndpointDefinition {
  return createTushareDailyEndpoint(token === undefined ? { env: {} } : { token });
}

/** Registry shaped like the real equity.daily.cn capability. */
function dailyRegistry(token = "test-token"): EndpointRegistry {
  return new EndpointRegistry([
    sourceEndpoint(DAILY_EAST, {
      vendor: "eastmoney",
      tier: "blocked",
      fallbacks: [DAILY_TX],
    }),
    sourceEndpoint(DAILY_TX, { vendor: "tencent", fallbacks: [DAILY_SINA] }),
    sourceEndpoint(DAILY_SINA, { vendor: "sina" }),
    ...(token === "" ? [tushareEndpoint()] : [createTushareDailyEndpoint({ token })]),
  ]);
}

const TUSHARE_ENVELOPE = {
  code: 0,
  msg: "",
  data: {
    fields: ["ts_code", "trade_date", "open", "high", "low", "close", "vol"],
    items: [
      ["600519.SH", "20241226", 1500, 1520, 1490, 1510, 32156],
      ["600519.SH", "20241225", 1490, 1505, 1480, 1500, 28000],
    ],
  },
};

interface Harness {
  client: DatasourceClient;
  registry: EndpointRegistry;
  calls: Array<{ url: string; init?: FetchInit }>;
  clock: ReturnType<typeof fakeClock>;
}

function harness(
  definitions: readonly EndpointDefinition[],
  options: {
    env?: VendorEnv;
    fail?: (url: string, init?: FetchInit) => boolean;
  } = {},
): Harness {
  const clock = fakeClock(1_000);
  const registry = new EndpointRegistry(definitions);
  const calls: Array<{ url: string; init?: FetchInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) });
    if (options.fail?.(url, init) === true) throw new Error("ECONNRESET from fixture");
    if (url === TUSHARE_DAILY_URL) return jsonResponse(TUSHARE_ENVELOPE);
    return jsonResponse(SAMPLE_DAILY_PAYLOAD);
  };
  const client = new DatasourceClient({
    registry,
    fetchImpl,
    now: clock.now,
    cache: new TtlCache({ now: clock.now }),
    governor: false,
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  return { client, registry, calls, clock };
}

describe("resolveCapabilityChain: free sources", () => {
  it("follows the declared fallback graph, blocked sources last as spares", () => {
    const registry = dailyRegistry("");
    const chain = resolveCapabilityChain(DAILY, { registry, env: {} });

    expect(chain.capability).toBe(DAILY);
    expect(chain.endpoints).toEqual([DAILY_TX, DAILY_SINA, DAILY_EAST]);
    expect(chain.primary).toBe(DAILY_TX);
    expect(chain.spares).toEqual([DAILY_EAST]);
    expect(chain.runnable).toBe(true);
    expect(chain.excluded).toEqual([
      { id: DAILY_TUSHARE, vendor: "tushare", reason: "vendor_unconfigured" },
    ]);
    // The resolved chain matches what the fallback executor would walk.
    expect(buildFallbackPlan(registry.require(DAILY_TX), (id) => registry.get(id))).toHaveLength(2);
  });

  it("returns an empty chain for an unknown capability", () => {
    const registry = dailyRegistry("");
    const chain = resolveCapabilityChain("no.such.capability", { registry, env: {} });
    expect(chain.endpoints).toEqual([]);
    expect(chain.runnable).toBe(false);
    expect(chain.primary).toBeUndefined();
  });

  it("reports a capability with only blocked endpoints as unrunnable", () => {
    const registry = new EndpointRegistry([sourceEndpoint(DAILY_EAST, { tier: "blocked" })]);
    const chain = resolveCapabilityChain(DAILY, { registry, env: {} });
    expect(chain.runnable).toBe(false);
    expect(chain.primary).toBeUndefined();
    expect(chain.endpoints).toEqual([DAILY_EAST]);
    expect(chain.spares).toEqual([DAILY_EAST]);
  });

  it("excludes a vendor disabled by VENDOR_DISABLE and keeps the chain usable", () => {
    const registry = dailyRegistry("");
    const chain = resolveCapabilityChain(DAILY, {
      registry,
      env: { [VENDOR_DISABLE_ENV]: "tencent" },
    });
    expect(chain.endpoints).toEqual([DAILY_SINA, DAILY_EAST]);
    expect(chain.excluded).toContainEqual({
      id: DAILY_TX,
      vendor: "tencent",
      reason: "vendor_disabled",
    });
  });

  it("lets VENDOR_PRIORITY override the declared fallback order", () => {
    const registry = dailyRegistry("");
    const chain = resolveCapabilityChain(DAILY, {
      registry,
      env: { [VENDOR_PRIORITY_ENV]: "sina,tencent" },
    });
    expect(chain.endpoints).toEqual([DAILY_SINA, DAILY_TX, DAILY_EAST]);
    expect(chain.primary).toBe(DAILY_SINA);
  });
});

describe("resolveCapabilityChain: paid sources", () => {
  it("prefers a configured paid vendor over the free sources", () => {
    const registry = dailyRegistry("test-token");
    const chain = resolveCapabilityChain(DAILY, {
      registry,
      env: { [TUSHARE_TOKEN_ENV]: "test-token" },
    });

    expect(chain.endpoints).toEqual([DAILY_TUSHARE, DAILY_TX, DAILY_SINA, DAILY_EAST]);
    expect(chain.primary).toBe(DAILY_TUSHARE);
    // The product default order leads with Biying/Fuyao even when this
    // capability has no Biying member; tushare is still the chain's primary.
    expect(chain.vendorOrder.slice(0, 2)).toEqual(["biying", "fuyao"]);
    expect(chain.excluded).toEqual([]);
  });

  it("keeps an unconfigured paid source out of the chain entirely", () => {
    const registry = dailyRegistry("test-token");
    const chain = resolveCapabilityChain(DAILY, { registry, env: {} });
    expect(chain.endpoints).not.toContain(DAILY_TUSHARE);
    expect(chain.excluded).toContainEqual({
      id: DAILY_TUSHARE,
      vendor: "tushare",
      reason: "vendor_unconfigured",
    });
  });

  it("orders a custom paid vendor by VENDOR_PRIORITY and its credentials", () => {
    const acme: Vendor = {
      id: "acme",
      name: "Acme Data",
      costTier: "paid",
      status: "configured",
      requiresEnv: ["ACME_KEY"],
      notes: "Test-only paid vendor",
    };
    const vendors = [...BUILTIN_VENDORS, acme];
    const registry = new EndpointRegistry([
      sourceEndpoint("test.cap.free", { vendor: "tencent" }),
      sourceEndpoint("test.cap.paid", { vendor: "acme", tier: "probation" }),
    ]);

    const withKey = resolveCapabilityChain(DAILY, {
      registry,
      vendors,
      env: { ACME_KEY: "secret" },
    });
    expect(withKey.primary).toBe("test.cap.paid");
    expect(withKey.endpoints).toEqual(["test.cap.paid", "test.cap.free"]);

    const withoutKey = resolveCapabilityChain(DAILY, { registry, vendors, env: {} });
    expect(withoutKey.primary).toBe("test.cap.free");
    expect(withoutKey.excluded).toEqual([
      { id: "test.cap.paid", vendor: "acme", reason: "vendor_unconfigured" },
    ]);
  });

  it("falls back to the annotations table when definitions were not annotated", () => {
    const registry = new EndpointRegistry([
      dailyEndpoint({ id: DAILY_TX, tier: "certified" }),
      dailyEndpoint({ id: DAILY_SINA, tier: "certified" }),
    ]);
    const chain = resolveCapabilityChain(DAILY, { registry, env: {} });
    expect(chain.endpoints).toEqual([DAILY_TX, DAILY_SINA]);
    expect(chain.primary).toBe(DAILY_TX);
  });
});

describe("resolveCapabilityChain: pins", () => {
  function universeRegistry(): EndpointRegistry {
    return new EndpointRegistry([
      sourceEndpoint(UNIVERSE_EAST, {
        vendor: "eastmoney",
        capability: UNIVERSE,
        fallbacks: [UNIVERSE_SINA],
      }),
      sourceEndpoint(UNIVERSE_SINA, { vendor: "sina", capability: UNIVERSE }),
    ]);
  }

  it("never makes a pinned-blocked endpoint the primary, but keeps it as a spare", () => {
    const registry = universeRegistry();
    registry.pin({ id: UNIVERSE_EAST, tier: "blocked", reason: "WAF ban" });

    const chain = resolveCapabilityChain(UNIVERSE, { registry, env: {} });
    expect(chain.primary).toBe(UNIVERSE_SINA);
    expect(chain.spares).toContain(UNIVERSE_EAST);
    // Pinned spares are placed last among the spares of the chain.
    expect(chain.endpoints.at(-1)).toBe(UNIVERSE_EAST);
    expect(chain.runnable).toBe(true);
  });

  it("applies the same rule when the pin also changed the tier", () => {
    const registry = universeRegistry();
    registry.setTier(UNIVERSE_EAST, "blocked");
    registry.pin({ id: UNIVERSE_EAST, tier: "blocked" });

    const chain = resolveCapabilityChain(UNIVERSE, { registry, env: {} });
    expect(chain.primary).toBe(UNIVERSE_SINA);
    expect(chain.endpoints).toEqual([UNIVERSE_SINA, UNIVERSE_EAST]);
  });
});

describe("capability catalog helpers", () => {
  it("lists capabilities with their endpoints and vendors", () => {
    const registry = dailyRegistry("");
    const registryWithPlain = new EndpointRegistry([
      ...dailyRegistry("").listDefinitions(),
      dailyEndpoint({ id: "test.plain.endpoint" }),
    ]);
    expect(registryWithPlain.size).toBe(registry.size + 1);

    const capabilities = listCapabilities({ registry: registryWithPlain, env: {} });
    const daily = capabilities.find((capability) => capability.id === DAILY);
    expect(daily).toBeDefined();
    expect(daily?.endpoints).toEqual([DAILY_EAST, DAILY_TX, DAILY_SINA, DAILY_TUSHARE]);
    expect(daily?.vendors).toEqual(["eastmoney", "tencent", "sina", "tushare"]);
    expect(daily?.runnable).toEqual([DAILY_TX, DAILY_SINA]);
    expect(daily?.available).toBe(true);

    // Unannotated endpoints are not invented into a capability.
    expect(capabilities.some((capability) => capability.id === "test.plain.endpoint")).toBe(false);
  });

  it("filters endpoints by capability and reports an endpoint's capability", () => {
    const registry = dailyRegistry("");
    expect(capabilityEndpoints(DAILY, { registry }).map((definition) => definition.id)).toEqual([
      DAILY_EAST,
      DAILY_TX,
      DAILY_SINA,
      DAILY_TUSHARE,
    ]);
    expect(capabilityEndpoints(UNIVERSE, { registry })).toEqual([]);

    expect(capabilityOfEndpoint(DAILY_TX, { registry })).toBe(DAILY);
    // Annotation fallback works for an id that is not registered in this registry.
    expect(capabilityOfEndpoint(UNIVERSE_EAST)).toBe(UNIVERSE);
    expect(capabilityOfEndpoint("test.unknown.endpoint")).toBeUndefined();
  });

  it("keeps every built-in endpoint capability-backed and registers the paid placeholder", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);

    const definitions = registry.listDefinitions();
    expect(definitions.length).toBeGreaterThanOrEqual(17);
    for (const definition of definitions) {
      expect(definition.capability, definition.id).toBeDefined();
      expect(definition.vendor, definition.id).toBeDefined();
    }

    expect(registry.has(DAILY_TUSHARE)).toBe(true);
    const token = process.env[TUSHARE_TOKEN_ENV]?.trim();
    expect(registry.get(DAILY_TUSHARE)?.tier).toBe(token ? "probation" : "blocked");

    // Resolution is deterministic under an explicit env regardless of the
    // environment the catalog was imported with.
    const chain = resolveCapabilityChain(DAILY, { registry, env: {} });
    expect(chain.endpoints).toContain(DAILY_TX);
    expect(chain.endpoints).not.toContain(DAILY_TUSHARE);
    expect(chain.primary).toBeDefined();
  });
});

describe("Tushare paid placeholder", () => {
  it("is registered blocked without a token and refuses to build a request", () => {
    const endpoint = tushareEndpoint();
    expect(endpoint.tier).toBe("blocked");
    expect(endpoint.authRequired).toBe(true);
    expect(endpoint.provider).toBe("tushare");
    expect(endpoint.capability).toBe(DAILY);
    expect(endpoint.vendor).toBe("tushare");
    expect(() => endpoint.buildRequest({ symbol: "600519.SH" })).toThrow(/TUSHARE_TOKEN/);
  });

  it("is probation and builds the documented Tushare POST when configured", () => {
    const endpoint = createTushareDailyEndpoint({ token: "test-token" });
    expect(endpoint.tier).toBe("probation");

    const request = endpoint.buildRequest({
      symbol: "600519.SH",
      from: "2024-12-20",
      to: "2024-12-27",
      limit: 5,
    });
    expect(request.url).toBe(TUSHARE_DAILY_URL);
    expect(request.method).toBe("POST");
    expect(request.headers?.["Content-Type"]).toBe("application/json");
    const body = JSON.parse(request.body as string) as {
      api_name: string;
      token: string;
      params: { ts_code: string; start_date?: string; end_date?: string };
      fields: string;
    };
    expect(body.api_name).toBe("daily");
    expect(body.token).toBe("test-token");
    expect(body.params).toEqual({
      ts_code: "600519.SH",
      start_date: "20241220",
      end_date: "20241227",
    });
    expect(body.fields).toContain("trade_date");
    expect(body.fields).toContain("vol");
  });

  it("normalises the envelope into sorted bars with lots→shares volume", () => {
    const endpoint = createTushareDailyEndpoint({ token: "test-token" });
    const parsed = endpoint.parse?.(TUSHARE_ENVELOPE) as {
      symbol?: string;
      bars: Array<{ date: string; close: number; volume: number }>;
    };
    expect(parsed.symbol).toBe("600519.SH");
    expect(parsed.bars.map((bar) => bar.date)).toEqual(["2024-12-25", "2024-12-26"]);
    expect(parsed.bars[1]?.close).toBe(1510);
    expect(parsed.bars[1]?.volume).toBe(3_215_600);
  });

  it("surfaces an upstream error envelope instead of an empty series", () => {
    const endpoint = createTushareDailyEndpoint({ token: "test-token" });
    expect(() => endpoint.parse?.({ code: -2001, msg: "token invalid", data: null })).toThrow(
      /Tushare API error -2001: token invalid/,
    );
  });
});

describe("DatasourceClient.run(capability)", () => {
  it("runs the free chain and labels the result with capability and vendor", async () => {
    const { client, calls } = harness(dailyRegistry("").listDefinitions(), { env: {} });
    const run = await client.run(DAILY, { symbol: "600519.SH" });

    expect(run.id).toBe(DAILY_TX);
    expect(run.usedId).toBe(DAILY_TX);
    expect(run.capability).toBe(DAILY);
    expect(run.vendor).toBe("tencent");
    expect(run.degraded).toBe(false);
    expect(run.data).toEqual(SAMPLE_DAILY_PAYLOAD);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain(DAILY_TX);
  });

  it("makes the configured paid vendor the primary source and sends its POST", async () => {
    const env = { [TUSHARE_TOKEN_ENV]: "test-token" };
    const { client, calls } = harness(dailyRegistry("test-token").listDefinitions(), { env });
    const run = await client.run(DAILY, { symbol: "600519.SH" });

    expect(run.id).toBe(DAILY_TUSHARE);
    expect(run.usedId).toBe(DAILY_TUSHARE);
    expect(run.vendor).toBe("tushare");
    expect(run.capability).toBe(DAILY);
    expect(run.degraded).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(TUSHARE_DAILY_URL);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.body).toContain('"api_name":"daily"');
  });

  it("degrades to the free chain when the paid vendor fails", async () => {
    const env = { [TUSHARE_TOKEN_ENV]: "test-token" };
    const { client, calls } = harness(dailyRegistry("test-token").listDefinitions(), {
      env,
      fail: (url) => url === TUSHARE_DAILY_URL,
    });
    const run = await client.run(DAILY, { symbol: "600519.SH" });

    expect(run.usedId).toBe(DAILY_TX);
    expect(run.degraded).toBe(true);
    expect(run.vendor).toBe("tencent");
    expect(run.attempts.map((attempt) => attempt.id)).toEqual([DAILY_TUSHARE]);
    expect(run.notice).toContain("fallback");
    expect(calls.map((call) => call.url)).toEqual([
      TUSHARE_DAILY_URL,
      expect.stringContaining(DAILY_TX),
    ]);
  });

  it("never calls an unconfigured paid vendor", async () => {
    const { client, calls } = harness(dailyRegistry("test-token").listDefinitions(), { env: {} });
    const run = await client.run(DAILY, { symbol: "600519.SH" });

    expect(run.usedId).toBe(DAILY_TX);
    expect(calls.some((call) => call.url === TUSHARE_DAILY_URL)).toBe(false);
  });

  it("honours VENDOR_DISABLE for capability runs", async () => {
    const { client } = harness(dailyRegistry("").listDefinitions(), {
      env: { [VENDOR_DISABLE_ENV]: "tencent" },
    });
    const run = await client.run(DAILY, { symbol: "600519.SH" });
    expect(run.usedId).toBe(DAILY_SINA);
    expect(run.vendor).toBe("sina");
  });

  it("caches capability runs under a capability-scoped key", async () => {
    const { client, calls } = harness(dailyRegistry("").listDefinitions(), { env: {} });
    const first = await client.run(DAILY, { symbol: "600519.SH" });
    const second = await client.run(DAILY, { symbol: "600519.SH" });

    expect(first.source).toBe("upstream");
    expect(second.source).toBe("cache");
    expect(second.usedId).toBe(DAILY_TX);
    expect(calls).toHaveLength(1);
  });
  it("does not reuse cached results across a vendor priority change", async () => {
    const env: Record<string, string> = { [VENDOR_PRIORITY_ENV]: "tencent,sina" };
    const { client, calls } = harness(dailyRegistry("").listDefinitions(), { env });
    expect((await client.run(DAILY, { symbol: "600519.SH" })).usedId).toBe(DAILY_TX);
    env[VENDOR_PRIORITY_ENV] = "sina,tencent";
    expect((await client.run(DAILY, { symbol: "600519.SH" })).usedId).toBe(DAILY_SINA);
    expect(calls).toHaveLength(2);
  });

  it("refuses a capability with no runnable source", async () => {
    const { client } = harness([sourceEndpoint(DAILY_EAST, { tier: "blocked" })], { env: {} });
    const failure = await client.run(DAILY, { symbol: "600519.SH" }).catch((error) => error);
    expect(failure).toBeInstanceOf(DatasourceError);
    expect((failure as DatasourceError).code).toBe("blocked_endpoint");
    expect((failure as Error).message).toContain(DAILY);
  });

  it("still reports unknown_endpoint for a name that is neither id nor capability", async () => {
    const { client } = harness(dailyRegistry("").listDefinitions(), { env: {} });
    await expect(client.run("no.such.thing", {})).rejects.toMatchObject({
      code: "unknown_endpoint",
    });
  });
});

describe("DatasourceClient legacy compatibility", () => {
  it("runs a legacy endpoint id exactly as before, with additive labels", async () => {
    const { client, calls } = harness(dailyRegistry("").listDefinitions(), { env: {} });
    const run = await client.run(DAILY_TX, { symbol: "600519.SH" });

    expect(run.id).toBe(DAILY_TX);
    expect(run.usedId).toBe(DAILY_TX);
    // Additive metadata: id calls now also expose the capability/vendor.
    expect(run.capability).toBe(DAILY);
    expect(run.vendor).toBe("tencent");
    expect(run.degraded).toBe(false);
    expect(run.source).toBe("upstream");
    expect(calls).toHaveLength(1);
  });

  it("keeps the legacy blocked-id refusal for an endpoint without a fallback", async () => {
    const { client } = harness([sourceEndpoint(DAILY_EAST, { tier: "blocked", fallbacks: [] })], {
      env: {},
    });
    await expect(client.run(DAILY_EAST, { symbol: "600519.SH" })).rejects.toMatchObject({
      code: "blocked_endpoint",
    });
  });

  it("exposes capabilities through the client", () => {
    const { client } = harness(dailyRegistry("").listDefinitions(), { env: {} });
    expect(client.capabilityOf(DAILY_TX)).toBe(DAILY);
    expect(client.resolveCapability(DAILY).primary).toBe(DAILY_TX);
    expect(client.listCapabilities().map((capability) => capability.id)).toContain(DAILY);
  });
});
