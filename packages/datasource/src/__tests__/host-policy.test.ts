import { describe, expect, it } from "vitest";
import { TtlCache } from "../cache";
import { DatasourceClient } from "../client";
import type { EndpointDefinition, EndpointDefinitionInput } from "../definition";
import { DatasourceError } from "../errors";
import { executeEndpoint, executeEndpointWithFallbacks } from "../execute";
import {
  createHostGovernor,
  DEFAULT_BREAKER_POLICY,
  DEFAULT_HOST_POLICY,
  DEFAULT_HOST_POLICY_RULES,
  HostGovernor,
  type HostGovernorOptions,
  type HostPolicyRule,
  hostOf,
  normalizeHost,
  resolveHostPolicy,
  resolveHostRule,
  UNKNOWN_HOST,
  utcDayOf,
} from "../host-policy";
import { EndpointRegistry } from "../registry";
import type { FetchLike } from "../transport";
import { dailyEndpoint, fakeClock, jsonResponse, SAMPLE_DAILY_PAYLOAD } from "./helpers";

/**
 * Offline tests for the host-level politeness layer.
 *
 * Nothing here waits or touches the network: the governor is built with a fake
 * clock, a fake sleep that advances that clock, and a deterministic jitter
 * source. `executeEndpoint`/`DatasourceClient` are exercised with a stub
 * transport so the wiring (acquire before fetch, record after) is covered end
 * to end without real time passing.
 */

const HOST = "push2.eastmoney.com";

interface GovernorHarness {
  clock: ReturnType<typeof fakeClock>;
  sleeps: number[];
  governor: HostGovernor;
}

/**
 * Governor with the unknown-host baseline overridden to a deterministic policy:
 * 0ms interval unless a test asks for pacing, no jitter, a small budget and a
 * short cooldown so breaker scenarios stay readable.
 */
function governorFor(options: HostGovernorOptions = {}): GovernorHarness {
  const clock = fakeClock(0);
  const sleeps: number[] = [];
  const governor = new HostGovernor({
    now: clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.advance(ms);
    },
    random: () => 0,
    rules: [],
    defaultPolicy: {
      minIntervalMs: 0,
      jitterMs: 0,
      dailyBudget: 100,
      breaker: { failureThreshold: 3, cooldownMs: 60_000 },
    },
    ...options,
  });
  return { clock, sleeps, governor };
}

/** Governor with pacing on: 1s between request starts, 300ms of jitter. */
function pacedGovernor(options: HostGovernorOptions = {}): GovernorHarness {
  return governorFor({
    defaultPolicy: {
      minIntervalMs: 1_000,
      jitterMs: 300,
      dailyBudget: 100,
      breaker: { failureThreshold: 3, cooldownMs: 60_000 },
    },
    ...options,
  });
}

/** Endpoint whose request URL names the upstream host (no real transport). */
function endpointOn(
  id: string,
  url: string,
  overrides: Partial<EndpointDefinitionInput> = {},
): EndpointDefinition {
  return dailyEndpoint({
    id,
    tier: "certified",
    buildRequest: () => ({ url }),
    ...overrides,
  });
}

it("applies per-vendor env overrides above the global budget", () => {
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const previousVendor = process.env.DATASOURCE_BIYING_DAILY_BUDGET;
  const previousGlobal = process.env.DATASOURCE_DAILY_BUDGET;
  try {
    process.env.DATASOURCE_BIYING_DAILY_BUDGET = "7500";
    process.env.DATASOURCE_BIYING_MIN_INTERVAL_MS = "700";
    process.env.DATASOURCE_DAILY_BUDGET = "9000";
    const policy = resolveHostPolicy("api.biyingapi.com");
    expect(policy.dailyBudget).toBe(7500);
    expect(policy.minIntervalMs).toBe(700);
    // A different host still follows the global override.
    expect(resolveHostPolicy("unknown.example.test").dailyBudget).toBe(9000);
  } finally {
    restore("DATASOURCE_BIYING_DAILY_BUDGET", previousVendor);
    restore("DATASOURCE_BIYING_MIN_INTERVAL_MS", undefined);
    restore("DATASOURCE_DAILY_BUDGET", previousGlobal);
  }
});

describe("hostOf / normalizeHost", () => {
  it("extracts the hostname of a request URL (lower-case, port dropped)", () => {
    expect(hostOf("https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.600519")).toBe(
      "push2his.eastmoney.com",
    );
    expect(hostOf("http://user:secret@WWW.SZSE.CN:8080/api/report")).toBe("www.szse.cn");
    expect(hostOf("https://oss-ch.csindex.com.cn/static/file.xls")).toBe("oss-ch.csindex.com.cn");
  });

  it("tolerates a URL without a scheme and rejects garbage", () => {
    expect(hostOf("example.test/daily?symbol=600519.SH")).toBe("example.test");
    expect(hostOf("")).toBe(UNKNOWN_HOST);
    expect(hostOf("   ")).toBe(UNKNOWN_HOST);
    expect(hostOf("https://")).toBe(UNKNOWN_HOST);
  });

  it("normalises host keys and keeps IPv6 literals readable", () => {
    expect(normalizeHost("  Push2His.Eastmoney.COM:443 ")).toBe("push2his.eastmoney.com");
    expect(normalizeHost("[::1]:8080")).toBe("::1");
    expect(normalizeHost("")).toBe(UNKNOWN_HOST);
  });

  it("buckets timestamps into UTC days", () => {
    expect(utcDayOf(0)).toBe(0);
    expect(utcDayOf(86_400_000 - 1)).toBe(0);
    expect(utcDayOf(86_400_000)).toBe(1);
  });
});

describe("default host policy table", () => {
  it("declares the conservative cadence and budget of every known host", () => {
    const expectations: Array<[string, { minIntervalMs: number; dailyBudget: number }]> = [
      ["push2.eastmoney.com", { minIntervalMs: 3_000, dailyBudget: 500 }],
      ["push2his.eastmoney.com", { minIntervalMs: 3_000, dailyBudget: 500 }],
      ["datacenter-web.eastmoney.com", { minIntervalMs: 800, dailyBudget: 2_000 }],
      ["www.szse.cn", { minIntervalMs: 600, dailyBudget: 2_000 }],
      ["query.sse.com.cn", { minIntervalMs: 600, dailyBudget: 2_000 }],
      ["web.ifzq.gtimg.cn", { minIntervalMs: 1_500, dailyBudget: 2_000 }],
      ["qt.gtimg.cn", { minIntervalMs: 1_500, dailyBudget: 2_000 }],
      ["money.finance.sina.com.cn", { minIntervalMs: 1_000, dailyBudget: 2_000 }],
      ["hq.sinajs.cn", { minIntervalMs: 1_000, dailyBudget: 2_000 }],
      ["www.cninfo.com.cn", { minIntervalMs: 1_000, dailyBudget: 1_000 }],
      ["oss-ch.csindex.com.cn", { minIntervalMs: 2_000, dailyBudget: 300 }],
      ["unknown.example.test", { minIntervalMs: 1_000, dailyBudget: 1_000 }],
    ];
    for (const [host, expected] of expectations) {
      const policy = resolveHostPolicy(host);
      expect(policy.minIntervalMs, host).toBe(expected.minIntervalMs);
      expect(policy.dailyBudget, host).toBe(expected.dailyBudget);
      // Every host is serialised and jittered the same way by default.
      expect(policy.maxConcurrent, host).toBe(1);
      expect(policy.jitterMs, host).toBe(300);
      expect(policy.breaker, host).toEqual({ failureThreshold: 3, cooldownMs: 15 * 60_000 });
    }
  });

  it("matches a hostname suffix, not an unrelated string", () => {
    expect(resolveHostRule("www.szse.cn")?.host).toBe("szse.cn");
    expect(resolveHostRule("szse.cn")?.host).toBe("szse.cn");
    expect(resolveHostRule("notszse.cn")).toBeUndefined();
    expect(resolveHostRule("szse.cn.evil.test")).toBeUndefined();
    expect(resolveHostRule("example.test")).toBeUndefined();
  });

  it("lets the most specific rule win and allows explicit overrides", () => {
    const rules: HostPolicyRule[] = [
      { host: "eastmoney.com", minIntervalMs: 5_000, dailyBudget: 10 },
      { host: "push2.eastmoney.com", minIntervalMs: 20, dailyBudget: 20 },
    ];
    expect(resolveHostRule("push2.eastmoney.com", rules)?.host).toBe("push2.eastmoney.com");
    const specific = resolveHostPolicy("push2.eastmoney.com", { rules });
    expect(specific.minIntervalMs).toBe(20);
    expect(specific.dailyBudget).toBe(20);
    // A sibling subdomain only matches the broader rule.
    expect(resolveHostPolicy("quote.eastmoney.com", { rules }).minIntervalMs).toBe(5_000);

    const overridden = resolveHostPolicy("push2.eastmoney.com", {
      rules,
      overrides: { "push2.eastmoney.com": { minIntervalMs: 123 } },
    });
    expect(overridden.minIntervalMs).toBe(123);
    expect(overridden.dailyBudget).toBe(20);
  });

  it("exposes the baseline used for unknown hosts", () => {
    expect(DEFAULT_HOST_POLICY_RULES.length).toBe(13);
    expect(DEFAULT_HOST_POLICY.maxConcurrent).toBe(1);
    expect(DEFAULT_HOST_POLICY.jitterMs).toBe(300);
    expect(DEFAULT_HOST_POLICY.breaker.failureThreshold).toBe(3);
    expect(DEFAULT_HOST_POLICY.breaker.cooldownMs).toBe(900_000);
  });

  it("paces the Fuyao host serially at 400ms with a 2000/day budget", () => {
    const policy = resolveHostPolicy("fuyao.aicubes.cn");
    expect(policy.minIntervalMs).toBe(400);
    expect(policy.dailyBudget).toBe(2_000);
    expect(policy.maxConcurrent).toBe(1);
    expect(policy.breaker).toEqual(DEFAULT_BREAKER_POLICY);
    // Subdomains of the vendor share the rule, unrelated hosts do not.
    expect(resolveHostRule("api.fuyao.aicubes.cn")?.host).toBe("fuyao.aicubes.cn");
    expect(resolveHostRule("notfuyao.aicubes.cn")).toBeUndefined();
  });

  it("paces bulk separately from ordinary Biying requests", () => {
    for (const host of ["api.biyingapi.com", "vip.biyingapi.com"]) {
      const policy = resolveHostPolicy(host);
      expect(policy.minIntervalMs, host).toBe(host.startsWith("vip.") ? 21000 : 500);
      expect(policy.dailyBudget, host).toBe(5_000);
      expect(policy.maxConcurrent, host).toBe(1);
      expect(policy.breaker, host).toEqual(DEFAULT_BREAKER_POLICY);
    }
    // The licence host is matched exactly; look-alike domains are not.
    expect(resolveHostRule("api.biyingapi.com")?.host).toBe("api.biyingapi.com");
    expect(resolveHostRule("not-biyingapi.com")).toBeUndefined();
  });

  it("is constructible through the factory helper", () => {
    expect(createHostGovernor()).toBeInstanceOf(HostGovernor);
  });
});

describe("HostGovernor pacing", () => {
  it("lets the first request start immediately and spaces the next ones", async () => {
    const { governor, sleeps, clock } = pacedGovernor();

    const first = await governor.acquire(HOST);
    expect(sleeps).toEqual([]);
    expect(governor.state(HOST).lastStartedAt).toBe(0);
    expect(governor.state(HOST).nextAllowedAt).toBe(1_000);
    first.release();

    const second = await governor.acquire(HOST);
    expect(sleeps).toEqual([1_000]);
    expect(clock.now()).toBe(1_000);
    expect(governor.state(HOST).lastStartedAt).toBe(1_000);
    expect(governor.state(HOST).nextAllowedAt).toBe(2_000);
    second.release();

    const third = await governor.acquire(HOST);
    expect(sleeps).toEqual([1_000, 1_000]);
    expect(governor.state(HOST).lastStartedAt).toBe(2_000);
    third.release();

    expect(governor.state(HOST)).toMatchObject({
      totalRequests: 3,
      budgetUsed: 3,
      inFlight: 0,
      consecutiveFailures: 0,
      breaker: "closed",
    });
  });

  it("applies jitter on top of the interval and keeps it in range", async () => {
    const values = [0, 0.5, 0.999_999];
    let index = 0;
    const { governor } = pacedGovernor({ random: () => values[index++] ?? 0 });

    for (const expectedJitter of [0, 150, 300]) {
      const lease = await governor.acquire(HOST);
      lease.release();
      const state = governor.state(HOST);
      const jitter = state.nextAllowedAt - (state.lastStartedAt ?? 0) - 1_000;
      expect(jitter).toBe(expectedJitter);
      expect(jitter).toBeGreaterThanOrEqual(0);
      expect(jitter).toBeLessThanOrEqual(300);
    }
  });

  it("never exceeds maxConcurrent and queues instead of dropping", async () => {
    const { governor, sleeps } = governorFor({
      defaultPolicy: { minIntervalMs: 0, maxConcurrent: 2, jitterMs: 0, dailyBudget: 10 },
    });

    const pending1 = governor.acquire(HOST);
    const pending2 = governor.acquire(HOST);
    const pending3 = governor.acquire(HOST);
    // Slots are reserved synchronously, so the ceiling holds even before the
    // waiters resume.
    expect(governor.state(HOST).inFlight).toBe(2);

    const [lease1, lease2] = await Promise.all([pending1, pending2]);
    expect(governor.state(HOST).inFlight).toBe(2);

    lease1.release();
    const lease3 = await pending3;
    expect(governor.state(HOST).inFlight).toBe(2);
    expect(sleeps).toEqual([]);

    lease2.release();
    lease3.release();
    expect(governor.state(HOST).inFlight).toBe(0);
    expect(governor.state(HOST).totalRequests).toBe(3);
  });

  it("makes release idempotent so a double finally cannot corrupt the slot count", async () => {
    const { governor } = governorFor();
    const lease = await governor.acquire(HOST);
    lease.release();
    lease.release();
    expect(governor.state(HOST).inFlight).toBe(0);
  });

  it("keeps separate counters per host", async () => {
    const { governor } = governorFor();
    const a = await governor.acquire("push2.eastmoney.com");
    const b = await governor.acquire("www.szse.cn");
    a.release();
    b.release();
    expect(governor.hostStates().map((state) => state.host)).toEqual([
      "push2.eastmoney.com",
      "www.szse.cn",
    ]);
    expect(governor.state("push2.eastmoney.com").totalRequests).toBe(1);
    expect(governor.state("www.szse.cn").totalRequests).toBe(1);
  });
});

describe("HostGovernor daily budget", () => {
  it("refuses once the budget is spent and does not count the refusal", async () => {
    const { governor } = governorFor({
      defaultPolicy: { minIntervalMs: 0, dailyBudget: 2, jitterMs: 0 },
    });

    const first = await governor.acquire(HOST);
    first.release();
    const second = await governor.acquire(HOST);
    second.release();

    await expect(governor.acquire(HOST)).rejects.toMatchObject({ code: "rate_limited" });
    const state = governor.state(HOST);
    expect(state.budgetUsed).toBe(2);
    expect(state.totalRequests).toBe(2);
    expect(state.blockedRequests).toBe(1);
  });

  it("rolls the budget over on the next UTC day", async () => {
    const { governor, clock } = governorFor({
      defaultPolicy: { minIntervalMs: 0, dailyBudget: 1, jitterMs: 0 },
    });
    const first = await governor.acquire(HOST);
    first.release();
    await expect(governor.acquire(HOST)).rejects.toMatchObject({ code: "rate_limited" });

    clock.advance(86_400_000);
    const nextDay = await governor.acquire(HOST);
    nextDay.release();
    const state = governor.state(HOST);
    expect(state.budgetUsed).toBe(1);
    expect(state.budgetDay).toBe(1);
  });
});

describe("HostGovernor circuit breaker", () => {
  it("opens after the configured number of consecutive blocking failures", async () => {
    const { governor, clock } = governorFor({
      defaultPolicy: {
        minIntervalMs: 0,
        jitterMs: 0,
        dailyBudget: 100,
        breaker: { failureThreshold: 3, cooldownMs: 60_000 },
      },
    });

    for (let index = 0; index < 3; index += 1) {
      const lease = await governor.acquire(HOST);
      lease.release();
      governor.record(HOST, { ok: false, httpStatus: 429 });
    }

    const state = governor.state(HOST);
    expect(state.breaker).toBe("open");
    expect(state.consecutiveFailures).toBe(3);
    expect(state.breakerOpenedAt).toBe(clock.now());
    expect(state.breakerOpenUntil).toBe(clock.now() + 60_000);

    // An open breaker refuses before any request is made.
    const refusal = await governor.acquire(HOST).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(DatasourceError);
    expect((refusal as DatasourceError).code).toBe("host_blocked");
    expect((refusal as Error).message).toContain("circuit-broken");
    expect((refusal as Error).message).toContain("not sent");
    expect(governor.state(HOST).blockedRequests).toBe(1);
  });

  it("counts 403/501/NetworkError/Timeout as blocking, not plain http_error", async () => {
    for (const result of [
      { ok: false, httpStatus: 403 },
      { ok: false, httpStatus: 501 },
      { ok: false, errorCode: "network_error" as const },
      { ok: false, errorCode: "timeout" as const },
    ]) {
      const { governor } = governorFor({
        defaultPolicy: {
          minIntervalMs: 0,
          jitterMs: 0,
          breaker: { failureThreshold: 1, cooldownMs: 1_000 },
        },
      });
      const lease = await governor.acquire(HOST);
      lease.release();
      governor.record(HOST, result);
      expect(governor.state(HOST).breaker, JSON.stringify(result)).toBe("open");
    }
  });

  it("does not open on non-blocking failures or caller cancellations", async () => {
    const { governor } = governorFor({
      defaultPolicy: {
        minIntervalMs: 0,
        jitterMs: 0,
        breaker: { failureThreshold: 2, cooldownMs: 1_000 },
      },
    });
    for (const result of [
      { ok: false, httpStatus: 500 },
      { ok: false, httpStatus: 503 },
      { ok: false, errorCode: "aborted" as const },
      { ok: false, errorCode: "decode_error" as const },
    ]) {
      const lease = await governor.acquire(HOST);
      lease.release();
      governor.record(HOST, result);
      expect(governor.state(HOST).breaker).toBe("closed");
      expect(governor.state(HOST).consecutiveFailures).toBe(0);
    }
  });

  it("resets the failure count on a success", async () => {
    const { governor } = governorFor({
      defaultPolicy: {
        minIntervalMs: 0,
        jitterMs: 0,
        breaker: { failureThreshold: 3, cooldownMs: 1_000 },
      },
    });
    for (let index = 0; index < 2; index += 1) {
      const lease = await governor.acquire(HOST);
      lease.release();
      governor.record(HOST, { ok: false, errorCode: "network_error" });
    }
    expect(governor.state(HOST).consecutiveFailures).toBe(2);

    const lease = await governor.acquire(HOST);
    lease.release();
    governor.record(HOST, { ok: true, httpStatus: 200 });
    expect(governor.state(HOST).consecutiveFailures).toBe(0);
    expect(governor.state(HOST).breaker).toBe("closed");
  });

  it("goes half-open after the cooldown and admits exactly one probe", async () => {
    const { governor, clock } = governorFor({
      defaultPolicy: {
        minIntervalMs: 0,
        jitterMs: 0,
        breaker: { failureThreshold: 2, cooldownMs: 60_000 },
      },
    });
    for (let index = 0; index < 2; index += 1) {
      const lease = await governor.acquire(HOST);
      lease.release();
      governor.record(HOST, { ok: false, httpStatus: 429 });
    }
    expect(governor.state(HOST).breaker).toBe("open");

    clock.advance(60_000);
    // Read-only state reports the effective state even before the next acquire.
    expect(governor.state(HOST).breaker).toBe("half-open");

    const probe = await governor.acquire(HOST);
    await expect(governor.acquire(HOST)).rejects.toMatchObject({ code: "rate_limited" });

    // A healthy probe closes the breaker and clears the failure history.
    governor.record(HOST, { ok: true, httpStatus: 200 });
    probe.release();
    const recovered = governor.state(HOST);
    expect(recovered.breaker).toBe("closed");
    expect(recovered.consecutiveFailures).toBe(0);
    expect(recovered.breakerOpenUntil).toBeUndefined();
  });

  it("re-opens immediately when the half-open probe is blocked again", async () => {
    const { governor, clock } = governorFor({
      defaultPolicy: {
        minIntervalMs: 0,
        jitterMs: 0,
        breaker: { failureThreshold: 1, cooldownMs: 30_000 },
      },
    });
    const first = await governor.acquire(HOST);
    first.release();
    governor.record(HOST, { ok: false, httpStatus: 429 });
    expect(governor.state(HOST).breaker).toBe("open");

    clock.advance(30_000);
    const probe = await governor.acquire(HOST);
    probe.release();
    governor.record(HOST, { ok: false, httpStatus: 501 });
    const state = governor.state(HOST);
    expect(state.breaker).toBe("open");
    expect(state.breakerOpenUntil).toBe(clock.now() + 30_000);
  });
});

describe("executeEndpoint integrates the governor", () => {
  it("maps HTTP 429 to rate_limited and stops sending once the breaker opens", async () => {
    const { governor, clock } = governorFor({
      defaultPolicy: {
        minIntervalMs: 0,
        jitterMs: 0,
        breaker: { failureThreshold: 2, cooldownMs: 30_000 },
      },
    });
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      return jsonResponse({}, { status: 429 });
    };
    const endpoint = endpointOn("test.equity.daily", `https://${HOST}/api/qt/stock/kline/get`);
    const run = () =>
      executeEndpoint(endpoint, { symbol: "600519.SH" }, { fetchImpl, now: clock.now, governor });

    const first = await run().catch((error: unknown) => error);
    expect(first).toBeInstanceOf(DatasourceError);
    expect((first as DatasourceError).code).toBe("rate_limited");
    expect((first as DatasourceError).httpStatus).toBe(429);

    const second = await run().catch((error: unknown) => error);
    expect((second as DatasourceError).code).toBe("rate_limited");
    expect(governor.state(HOST).breaker).toBe("open");

    const third = await run().catch((error: unknown) => error);
    expect((third as DatasourceError).code).toBe("host_blocked");
    // The refused request never reached the transport.
    expect(calls).toHaveLength(2);
  });

  it("maps HTTP 403/501 to upstream_blocked and keeps 5xx as http_error", async () => {
    for (const [status, code] of [
      [403, "upstream_blocked"],
      [501, "upstream_blocked"],
      [429, "rate_limited"],
      [503, "http_error"],
      [500, "http_error"],
    ] as const) {
      const { governor, clock } = governorFor({
        defaultPolicy: { minIntervalMs: 0, jitterMs: 0, dailyBudget: 100 },
      });
      const endpoint = endpointOn(`test.equity.status_${status}`, `https://${HOST}/x`);
      const failure = await executeEndpoint(
        endpoint,
        { symbol: "600519.SH" },
        { fetchImpl: async () => jsonResponse({}, { status }), now: clock.now, governor },
      ).catch((error: unknown) => error);
      expect((failure as DatasourceError).code, `HTTP ${status}`).toBe(code);
      expect((failure as DatasourceError).httpStatus).toBe(status);
    }
  });

  it("records success and transport failures against the right host", async () => {
    const { governor, clock } = governorFor({
      defaultPolicy: {
        minIntervalMs: 0,
        jitterMs: 0,
        breaker: { failureThreshold: 2, cooldownMs: 30_000 },
      },
    });
    const ok = endpointOn("test.equity.ok", `https://www.szse.cn/api/report`);
    const execution = await executeEndpoint(
      ok,
      { symbol: "600519.SH" },
      { fetchImpl: async () => jsonResponse(SAMPLE_DAILY_PAYLOAD), now: clock.now, governor },
    );
    expect(execution.data).toEqual(SAMPLE_DAILY_PAYLOAD);
    expect(governor.state("www.szse.cn")).toMatchObject({
      totalRequests: 1,
      consecutiveFailures: 0,
      breaker: "closed",
    });

    const failing = endpointOn("test.equity.down", `https://www.szse.cn/api/report`);
    for (let index = 0; index < 2; index += 1) {
      await expect(
        executeEndpoint(
          failing,
          { symbol: "600519.SH" },
          {
            fetchImpl: async () => {
              throw new Error("ECONNRESET");
            },
            now: clock.now,
            governor,
          },
        ),
      ).rejects.toMatchObject({ code: "network_error" });
    }
    expect(governor.state("www.szse.cn").breaker).toBe("open");
  });

  it("falls back to another host when the primary host is circuit-broken", async () => {
    const { governor, clock } = governorFor({
      defaultPolicy: {
        minIntervalMs: 0,
        jitterMs: 0,
        breaker: { failureThreshold: 1, cooldownMs: 30_000 },
      },
    });
    const primary = endpointOn("test.equity.daily", `https://${HOST}/api/qt/stock/kline/get`, {
      fallbacks: ["test.equity.daily_tx"],
    });
    const backup = endpointOn(
      "test.equity.daily_tx",
      "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get",
    );
    const registry = new EndpointRegistry([primary, backup]);
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.includes("push2")) return jsonResponse({}, { status: 429 });
      return jsonResponse(SAMPLE_DAILY_PAYLOAD);
    };

    const run = (id: string) =>
      executeEndpointWithFallbacks(
        registry.require(id),
        { symbol: "600519.SH" },
        {
          fetchImpl,
          now: clock.now,
          governor,
          resolve: (fallbackId) => registry.get(fallbackId),
        },
      );

    // First call: the primary host answers 429 and its breaker (threshold 1)
    // opens, so the chain records `rate_limited` and the backup serves it.
    const first = await run("test.equity.daily");
    expect(first.usedId).toBe("test.equity.daily_tx");
    expect(first.attempts?.map((attempt) => attempt.errorCode)).toEqual(["rate_limited"]);
    expect(governor.state(HOST).breaker).toBe("open");

    // Second call: the primary is refused without a request and the declared
    // fallback on another host serves the payload again.
    const degraded = await run("test.equity.daily");
    expect(degraded.usedId).toBe("test.equity.daily_tx");
    expect(degraded.attempts?.map((attempt) => attempt.errorCode)).toEqual(["host_blocked"]);
    // push2 was called once (before the breaker opened); gtimg served both calls.
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("push2.eastmoney.com");
    expect(calls[1]).toContain("gtimg.cn");
    expect(calls[2]).toContain("gtimg.cn");
  });
});

describe("DatasourceClient governor wiring", () => {
  function clientFor(
    options: { governor?: HostGovernor | false; now?: () => number; fetchImpl?: FetchLike } = {},
  ): { client: DatasourceClient; calls: string[]; clock: ReturnType<typeof fakeClock> } {
    const clock = fakeClock(1_000);
    const registry = new EndpointRegistry([dailyEndpoint({ id: "cn.equity.daily" })]);
    const calls: string[] = [];
    const fetchImpl: FetchLike =
      options.fetchImpl ??
      (async (url) => {
        calls.push(url);
        return jsonResponse(SAMPLE_DAILY_PAYLOAD);
      });
    const client = new DatasourceClient({
      registry,
      fetchImpl,
      now: options.now ?? clock.now,
      cache: new TtlCache({ now: clock.now }),
      ...(options.governor === undefined ? {} : { governor: options.governor }),
    });
    return { client, calls, clock };
  }

  it("creates a governor by default and tracks the host it talked to", async () => {
    const { client, calls } = clientFor();
    const run = await client.run("cn.equity.daily", { symbol: "600519.SH" });
    expect(run.source).toBe("upstream");
    expect(calls).toHaveLength(1);
    expect(client.hostStates().map((state) => state.host)).toEqual(["example.test"]);
    expect(client.hostStates()[0]?.totalRequests).toBe(1);
  });

  it("can be disabled explicitly (offline callers that pace themselves)", async () => {
    const { client } = clientFor({ governor: false });
    await client.run("cn.equity.daily", { symbol: "600519.SH" });
    expect(client.hostStates()).toEqual([]);
  });

  it("paces two cache-bypassing calls through the shared governor", async () => {
    const clock = fakeClock(0);
    const sleeps: number[] = [];
    const governor = new HostGovernor({
      now: clock.now,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.advance(ms);
      },
      random: () => 0,
      rules: [],
      defaultPolicy: { minIntervalMs: 1_000, jitterMs: 0, dailyBudget: 100 },
    });
    const { client, calls } = clientFor({ governor, now: clock.now });

    await client.run("cn.equity.daily", { symbol: "600519.SH" }, { cache: false });
    await client.run("cn.equity.daily", { symbol: "600519.SH" }, { cache: false });

    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([1_000]);
  });

  it("surfaces host_blocked from the governor and sends nothing", async () => {
    const clock = fakeClock(0);
    const governor = new HostGovernor({
      now: clock.now,
      sleep: async () => undefined,
      random: () => 0,
      rules: [],
      defaultPolicy: {
        minIntervalMs: 0,
        jitterMs: 0,
        breaker: { failureThreshold: 1, cooldownMs: 60_000 },
      },
    });
    const { client, calls } = clientFor({ governor, now: clock.now });
    await expect(
      client.run("cn.equity.daily", { symbol: "600519.SH" }, { cache: false }),
    ).resolves.toMatchObject({ source: "upstream" });
    // Simulate the upstream blocking the client after that one request.
    governor.record("example.test", { ok: false, httpStatus: 403 });

    await expect(
      client.run("cn.equity.daily", { symbol: "600519.SH" }, { cache: false }),
    ).rejects.toMatchObject({ code: "host_blocked" });
    // The first call still reached the transport; the refused one did not.
    expect(calls).toHaveLength(1);
  });
});
