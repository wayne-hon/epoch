import { describe, expect, it } from "vitest";
import { TtlCache } from "../cache";
import { createDatasourceClient, DatasourceClient } from "../client";
import { EndpointRegistry } from "../registry";
import type { FetchLike } from "../transport";
import { dailyEndpoint, fakeClock, jsonResponse, SAMPLE_DAILY_PAYLOAD } from "./helpers";

function setup(options: { tier?: "certified" | "probation" | "blocked" } = {}): {
  client: DatasourceClient;
  registry: EndpointRegistry;
  fetchImpl: FetchLike;
  calls: string[];
  clock: ReturnType<typeof fakeClock>;
} {
  const clock = fakeClock(1_000);
  const registry = new EndpointRegistry([
    dailyEndpoint({
      id: "cn.equity.daily",
      tier: options.tier ?? "certified",
    }),
  ]);
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return jsonResponse(SAMPLE_DAILY_PAYLOAD);
  };
  const client = new DatasourceClient({
    registry,
    fetchImpl,
    now: clock.now,
    cache: new TtlCache({ now: clock.now }),
    // These tests are about caching/labelling, not cadence: the host governor
    // would insert real waits between the two calls of a cache-miss test without
    // adding coverage (host-policy.test.ts covers pacing with an injected sleep).
    governor: false,
  });
  return { client, registry, fetchImpl, calls, clock };
}

describe("DatasourceClient.run", () => {
  it("executes a registered endpoint and labels the result", async () => {
    const { client, calls, clock } = setup();
    const run = await client.run("cn.equity.daily", { symbol: "600519.SH" });

    expect(run.id).toBe("cn.equity.daily");
    expect(run.tier).toBe("certified");
    expect(run.probation).toBe(false);
    expect(run.notice).toBeUndefined();
    expect(run.data).toEqual(SAMPLE_DAILY_PAYLOAD);
    expect(run.httpStatus).toBe(200);
    expect(run.source).toBe("upstream");
    expect(run.cached).toBe(false);
    expect(run.latencyMs).toBe(0);
    expect(run.checkedAt).toBe(new Date(clock.now()).toISOString());
    expect(calls).toEqual(["https://example.test/daily?symbol=600519.SH&limit=2"]);
  });

  it("serves a second call from the TTL cache", async () => {
    const { client, calls } = setup();
    await client.run("cn.equity.daily", { symbol: "600519.SH" });
    const second = await client.run("cn.equity.daily", { symbol: "600519.SH" });

    expect(second.source).toBe("cache");
    expect(second.cached).toBe(true);
    expect(second.latencyMs).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("expires cached data after cacheTtlSec", async () => {
    const { client, calls, clock } = setup();
    await client.run("cn.equity.daily", { symbol: "600519.SH" });
    clock.advance(30_001);
    const second = await client.run("cn.equity.daily", { symbol: "600519.SH" });
    expect(second.source).toBe("upstream");
    expect(calls).toHaveLength(2);
  });

  it("coalesces identical concurrent calls into one upstream request", async () => {
    const clock = fakeClock(0);
    const registry = new EndpointRegistry([dailyEndpoint({ id: "cn.equity.daily" })]);
    let upstreamCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = new DatasourceClient({
      registry,
      now: clock.now,
      fetchImpl: async () => {
        upstreamCalls += 1;
        await gate;
        return jsonResponse(SAMPLE_DAILY_PAYLOAD);
      },
    });

    const first = client.run("cn.equity.daily", { symbol: "600519.SH" });
    const second = client.run("cn.equity.daily", { symbol: "600519.SH" });
    expect(upstreamCalls).toBe(1);
    release();

    const [a, b] = await Promise.all([first, second]);
    expect(a.source).toBe("upstream");
    expect(b.source).toBe("inflight");
    expect(upstreamCalls).toBe(1);
    expect(b.cached).toBe(true);
  });

  it("bypasses the cache when cache=false", async () => {
    const { client, calls } = setup();
    await client.run("cn.equity.daily", { symbol: "600519.SH" }, { cache: false });
    const second = await client.run("cn.equity.daily", { symbol: "600519.SH" }, { cache: false });
    expect(second.source).toBe("upstream");
    expect(calls).toHaveLength(2);
  });

  it("refuses blocked endpoints without touching the transport", async () => {
    const { client, calls } = setup({ tier: "blocked" });
    await expect(client.run("cn.equity.daily", { symbol: "600519.SH" })).rejects.toMatchObject({
      code: "blocked_endpoint",
    });
    expect(calls).toHaveLength(0);
  });

  it("refuses unknown endpoints", async () => {
    const { client } = setup();
    await expect(client.run("cn.missing.endpoint")).rejects.toMatchObject({
      code: "unknown_endpoint",
    });
  });

  it("rejects invalid params as invalid_params", async () => {
    const { client, calls } = setup();
    await expect(client.run("cn.equity.daily", { symbol: "" })).rejects.toMatchObject({
      code: "invalid_params",
    });
    expect(calls).toHaveLength(0);
  });

  it("marks probation results with a notice", async () => {
    const { client } = setup({ tier: "probation" });
    const run = await client.run("cn.equity.daily", { symbol: "600519.SH" });
    expect(run.tier).toBe("probation");
    expect(run.probation).toBe(true);
    expect(run.notice).toContain("probation");
  });

  it("exposes catalog reads through the client", () => {
    const { client } = setup();
    expect(client.list({ q: "daily" }).map((summary) => summary.id)).toEqual(["cn.equity.daily"]);
    expect(client.get("cn.equity.daily")?.title).toBe("Test daily bars");
    expect(client.get("cn.missing.endpoint")).toBeUndefined();
    expect(client.assertRunnable("cn.equity.daily").tier).toBe("certified");
  });

  it("is constructible through the factory helper", () => {
    const registry = new EndpointRegistry([dailyEndpoint()]);
    const client = createDatasourceClient({
      registry,
      fetchImpl: async () => jsonResponse(SAMPLE_DAILY_PAYLOAD),
    });
    expect(client).toBeInstanceOf(DatasourceClient);
    expect(client.list()).toHaveLength(1);
  });
});
