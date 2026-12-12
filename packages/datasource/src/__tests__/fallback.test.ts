import { describe, expect, it } from "vitest";
import { TtlCache } from "../cache";
import { DatasourceClient } from "../client";
import {
  defineEndpoint,
  describeEndpoint,
  type EndpointDefinition,
  type EndpointDefinitionInput,
} from "../definition";
import { DatasourceError } from "../errors";
import { buildFallbackPlan, EndpointChainError, executeEndpointWithFallbacks } from "../execute";
import { EndpointRegistry } from "../registry";
import type { FetchLike } from "../transport";
import {
  dailyEndpoint,
  expectDatasourceError,
  fakeClock,
  jsonResponse,
  SAMPLE_DAILY_PAYLOAD,
} from "./helpers";

/**
 * Offline tests for the "primary + alternative" execution chain.
 *
 * No test touches the network: failures are injected by the fixture transport
 * (a thrown error, a 5xx response, an aborted signal), and the fake clock makes
 * per-attempt latency deterministic.
 */

const PRIMARY = "test.equity.daily";
const BACKUP = "test.equity.daily_tx";
const THIRD = "test.equity.daily_backup2";

/** A valid endpoint whose request URL names the source, so calls are traceable. */
function sourceEndpoint(
  id: string,
  overrides: Partial<EndpointDefinitionInput> = {},
): EndpointDefinition {
  return dailyEndpoint({
    id,
    tier: "certified",
    buildRequest: (params) => ({
      url: `https://example.test/${id}?symbol=${String(params.symbol)}&limit=${String(params.limit ?? "")}`,
    }),
    ...overrides,
  });
}

interface Harness {
  client: DatasourceClient;
  registry: EndpointRegistry;
  calls: string[];
  clock: ReturnType<typeof fakeClock>;
}

/**
 * Transport routed by endpoint id in the URL. `failing` ids throw a transport
 * error, `httpError` ids answer 503, everything else succeeds.
 */
function harness(
  inputs: readonly EndpointDefinitionInput[],
  behaviour: { failing?: readonly string[]; httpError?: readonly string[] } = {},
): Harness {
  const clock = fakeClock(1_000);
  const registry = new EndpointRegistry(inputs);
  const calls: string[] = [];
  const failing = new Set(behaviour.failing ?? []);
  const httpError = new Set(behaviour.httpError ?? []);
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    clock.advance(10);
    const path = new URL(url).pathname;
    const matched = [...failing, ...httpError].find((id) => path === `/${id}`);
    if (matched && failing.has(matched)) throw new Error(`ECONNRESET for ${matched}`);
    if (matched) return jsonResponse({}, { status: 503 });
    return jsonResponse(SAMPLE_DAILY_PAYLOAD);
  };
  const client = new DatasourceClient({
    registry,
    fetchImpl,
    now: clock.now,
    cache: new TtlCache({ now: clock.now }),
    // The chain tests deliberately hit the same fake host several times in a
    // row; real politeness waits would slow them down without covering anything
    // (host-policy.test.ts exercises pacing/breaker with an injected sleep).
    governor: false,
  });
  return { client, registry, calls, clock };
}

describe("defineEndpoint fallbacks", () => {
  it("defaults to an empty list and keeps the field optional for callers", () => {
    expect(dailyEndpoint().fallbacks).toEqual([]);
    expect(dailyEndpoint({ fallbacks: [BACKUP] }).fallbacks).toEqual([BACKUP]);
    // The serialisable summary omits an empty list, so the wire shape of every
    // existing endpoint is unchanged.
    expect("fallbacks" in describeEndpoint(dailyEndpoint())).toBe(false);
    expect(describeEndpoint(dailyEndpoint({ fallbacks: [BACKUP] }))).toMatchObject({
      fallbacks: [BACKUP],
    });
  });

  it("rejects a self-reference instead of building a trivial cycle", () => {
    const failure = expectDatasourceError(
      () => dailyEndpoint({ fallbacks: [dailyEndpoint().id] }),
      "invalid_definition",
    );
    expect(failure.message).toContain("itself");
  });

  it("rejects malformed ids and duplicate entries at definition time", () => {
    const malformed = expectDatasourceError(
      () => dailyEndpoint({ fallbacks: ["Bad Id"] }),
      "invalid_definition",
    );
    expect(malformed.issues?.some((issue) => issue.startsWith("fallbacks.0"))).toBe(true);
    const duplicate = expectDatasourceError(
      () => dailyEndpoint({ fallbacks: [BACKUP, BACKUP] }),
      "invalid_definition",
    );
    expect(duplicate.message).toContain("more than once");
  });

  it("keeps the executable definition immutable data once validated", () => {
    const definition = defineEndpoint({
      ...dailyEndpoint(),
      id: "test.equity.fallback_meta",
      fallbacks: [BACKUP],
    });
    expect(definition.fallbacks).toEqual([BACKUP]);
    expect(typeof definition.buildRequest).toBe("function");
  });
});

describe("client.run with fallbacks", () => {
  it("happy path: the primary succeeds and no fallback is touched", async () => {
    const { client, calls } = harness([
      sourceEndpoint(PRIMARY, { fallbacks: [BACKUP] }),
      sourceEndpoint(BACKUP),
    ]);

    const run = await client.run(PRIMARY, { symbol: "600519.SH" });

    expect(run.id).toBe(PRIMARY);
    expect(run.usedId).toBe(PRIMARY);
    expect(run.degraded).toBe(false);
    expect(run.attempts).toEqual([]);
    expect(run.tier).toBe("certified");
    expect(run.notice).toBeUndefined();
    expect(run.data).toEqual(SAMPLE_DAILY_PAYLOAD);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(PRIMARY);
  });

  it("degrades to the fallback on a network failure and records the attempt", async () => {
    const { client, calls } = harness(
      [sourceEndpoint(PRIMARY, { fallbacks: [BACKUP] }), sourceEndpoint(BACKUP)],
      { failing: [PRIMARY] },
    );

    const run = await client.run(PRIMARY, { symbol: "600519.SH" });

    expect(run.usedId).toBe(BACKUP);
    expect(run.degraded).toBe(true);
    expect(run.tier).toBe("certified");
    expect(run.probation).toBe(false);
    expect(run.notice).toContain("fallback");
    expect(run.notice).toContain("network_error");
    expect(run.attempts).toEqual([{ id: PRIMARY, errorCode: "network_error", latencyMs: 10 }]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(PRIMARY);
    expect(calls[1]).toContain(BACKUP);
    expect(run.data).toEqual(SAMPLE_DAILY_PAYLOAD);
  });

  it("serves a blocked primary through its fallback without calling the blocked source", async () => {
    const { client, calls } = harness([
      sourceEndpoint(PRIMARY, { tier: "blocked", fallbacks: [BACKUP] }),
      sourceEndpoint(BACKUP),
    ]);

    const run = await client.run(PRIMARY, { symbol: "600519.SH" });

    expect(run.usedId).toBe(BACKUP);
    expect(run.degraded).toBe(true);
    expect(run.tier).toBe("certified");
    expect(run.attempts).toEqual([{ id: PRIMARY, errorCode: "blocked_endpoint", latencyMs: 0 }]);
    // The blocked primary must not be sent a request: one call, for the backup.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(BACKUP);
    expect(run.notice).toContain("blocked_endpoint");
  });

  it("still refuses a blocked primary that declares no fallback (legacy behaviour)", async () => {
    const { client, calls } = harness([sourceEndpoint(PRIMARY, { tier: "blocked" })]);

    const failure = await client.run(PRIMARY, { symbol: "600519.SH" }).catch((error) => error);

    expect(failure).toBeInstanceOf(DatasourceError);
    expect((failure as DatasourceError).code).toBe("blocked_endpoint");
    expect(calls).toHaveLength(0);
  });

  it("returns the primary error plus both attempts when the whole chain fails", async () => {
    const { client, registry } = harness(
      [sourceEndpoint(PRIMARY, { fallbacks: [BACKUP] }), sourceEndpoint(BACKUP)],
      { failing: [PRIMARY, BACKUP] },
    );

    const failure = (await client
      .run(PRIMARY, { symbol: "600519.SH" })
      .catch((error: unknown) => error)) as EndpointChainError;

    // The primary's classification is what callers see; the trail is additive.
    expect(failure).toBeInstanceOf(DatasourceError);
    expect(failure).toBeInstanceOf(EndpointChainError);
    expect(failure.code).toBe("network_error");
    expect(failure.message).toContain(PRIMARY);
    expect(failure.attempts.map((attempt) => attempt.id)).toEqual([PRIMARY, BACKUP]);
    expect(failure.attempts.map((attempt) => attempt.errorCode)).toEqual([
      "network_error",
      "network_error",
    ]);
    // Same error through the pure helper, which is what the client uses: an
    // empty JSON object is a schema failure for both sources.
    const direct = (await executeEndpointWithFallbacks(
      registry.require(PRIMARY),
      { symbol: "600519.SH" },
      { resolve: (id) => registry.get(id), fetchImpl: async () => jsonResponse({}) },
    ).catch((error: unknown) => error)) as DatasourceError;
    expect(direct.code).toBe("schema_error");
    expect((direct as EndpointChainError).attempts).toHaveLength(2);
    expect((direct as EndpointChainError).attempts.map((attempt) => attempt.errorCode)).toEqual([
      "schema_error",
      "schema_error",
    ]);
  });

  it("tries fallbacks depth-first: primary fails, first fallback 5xx, second succeeds", async () => {
    const { client, calls } = harness(
      [
        sourceEndpoint(PRIMARY, { fallbacks: [BACKUP, THIRD] }),
        sourceEndpoint(BACKUP, { fallbacks: [THIRD] }),
        sourceEndpoint(THIRD),
      ],
      { failing: [PRIMARY], httpError: [BACKUP] },
    );

    const run = await client.run(PRIMARY, { symbol: "600519.SH" });

    expect(run.usedId).toBe(THIRD);
    expect(run.degraded).toBe(true);
    expect(run.attempts).toEqual([
      { id: PRIMARY, errorCode: "network_error", latencyMs: 10 },
      { id: BACKUP, errorCode: "http_error", latencyMs: 10 },
    ]);
    // THIRD is declared by both the primary and BACKUP but only called once.
    expect(calls).toHaveLength(3);
  });

  it("serves from cache on the second call without re-running the fallback", async () => {
    const { client, calls } = harness(
      [sourceEndpoint(PRIMARY, { fallbacks: [BACKUP] }), sourceEndpoint(BACKUP)],
      { failing: [PRIMARY] },
    );

    const first = await client.run(PRIMARY, { symbol: "600519.SH" });
    const second = await client.run(PRIMARY, { symbol: "600519.SH" });

    expect(second.source).toBe("cache");
    expect(second.cached).toBe(true);
    expect(second.latencyMs).toBe(0);
    // The cache key is the primary id, so the degraded result is reused as-is.
    expect(second.id).toBe(PRIMARY);
    expect(second.usedId).toBe(BACKUP);
    expect(second.degraded).toBe(true);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(first.data)).toBe(JSON.stringify(second.data));
  });

  it("marks a result served by a blocked fallback as uncertified", async () => {
    const { client, calls } = harness(
      [
        sourceEndpoint(PRIMARY, { fallbacks: [BACKUP] }),
        sourceEndpoint(BACKUP, { tier: "blocked" }),
      ],
      { failing: [PRIMARY] },
    );

    const run = await client.run(PRIMARY, { symbol: "600519.SH" });

    // A blocked fallback is still attempted (it is the spare tyre), but the
    // result must be labelled: blocked is not certified.
    expect(run.usedId).toBe(BACKUP);
    expect(run.tier).toBe("blocked");
    expect(run.probation).toBe(true);
    expect(run.notice).toContain("spare source");
    expect(calls).toHaveLength(2);
  });

  it("does not retry on a non-degradable failure such as caller cancellation", async () => {
    const clock = fakeClock(0);
    const registry = new EndpointRegistry([
      sourceEndpoint(PRIMARY, { fallbacks: [BACKUP] }),
      sourceEndpoint(BACKUP),
    ]);
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      calls.push(String(_url));
      if (init?.signal?.aborted) throw new Error("aborted before send");
      throw new Error("should not be reached");
    };
    const client = new DatasourceClient({ registry, fetchImpl, now: clock.now });
    const controller = new AbortController();
    controller.abort();

    const failure = (await client
      .run(PRIMARY, { symbol: "600519.SH" }, { cache: false, signal: controller.signal })
      .catch((error: unknown) => error)) as EndpointChainError;

    expect(failure.code).toBe("aborted");
    expect(failure.attempts).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
});

describe("buildFallbackPlan", () => {
  it("detects a cycle instead of recursing forever", () => {
    const registry = new EndpointRegistry([
      sourceEndpoint(PRIMARY, { fallbacks: [BACKUP] }),
      sourceEndpoint(BACKUP, { fallbacks: [PRIMARY] }),
    ]);

    const failure = expectDatasourceError(
      () => buildFallbackPlan(registry.require(PRIMARY), (id) => registry.get(id)),
      "invalid_definition",
    );
    expect(failure.message).toContain("cycle");
    expect(failure.message).toContain(PRIMARY);
    expect(failure.message).toContain(BACKUP);
  });

  it("rejects a fallback id that is not registered", async () => {
    const registry = new EndpointRegistry([
      sourceEndpoint(PRIMARY, { fallbacks: ["test.nope.ghost"] }),
    ]);
    const client = new DatasourceClient({ registry, fetchImpl: async () => jsonResponse({}) });

    const failure = await client.run(PRIMARY, { symbol: "600519.SH" }).catch((error) => error);

    expect(failure).toBeInstanceOf(DatasourceError);
    expect((failure as DatasourceError).code).toBe("invalid_definition");
    expect((failure as Error).message).toContain("test.nope.ghost");
  });

  it("flattens the graph in declaration order and de-duplicates diamonds", () => {
    const registry = new EndpointRegistry([
      sourceEndpoint(PRIMARY, { fallbacks: [BACKUP, THIRD] }),
      sourceEndpoint(BACKUP, { fallbacks: [THIRD] }),
      sourceEndpoint(THIRD),
    ]);

    const plan = buildFallbackPlan(registry.require(PRIMARY), (id) => registry.get(id));

    expect(plan.map((definition) => definition.id)).toEqual([PRIMARY, BACKUP, THIRD]);
  });

  it("caps a chain that would hammer too many upstreams", () => {
    const registry = new EndpointRegistry([
      sourceEndpoint(PRIMARY, { fallbacks: [BACKUP] }),
      sourceEndpoint(BACKUP, { fallbacks: [THIRD] }),
      sourceEndpoint(THIRD),
    ]);

    const failure = expectDatasourceError(
      () => buildFallbackPlan(registry.require(PRIMARY), (id) => registry.get(id), 2),
      "invalid_definition",
    );
    expect(failure.message).toContain("exceeds 2");
  });
});
