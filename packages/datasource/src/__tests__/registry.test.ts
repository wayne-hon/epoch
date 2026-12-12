import { afterEach, describe, expect, it } from "vitest";
import { DatasourceError } from "../errors";
import {
  assertRunnable,
  EndpointRegistry,
  endpointRegistry,
  getEndpoint,
  listEndpoints,
  registerEndpoint,
  registerEndpoints,
  setEndpointTier,
} from "../registry";
import { dailyEndpoint, expectDatasourceError } from "./helpers";

function fixture(): EndpointRegistry {
  return new EndpointRegistry([
    dailyEndpoint({
      id: "cn.equity.daily",
      title: "A股日线",
      category: "equity",
      provider: "eastmoney",
      tier: "certified",
      notes: "前复权口径，除权后追溯重算，非 PIT。",
    }),
    dailyEndpoint({
      id: "cn.index.daily",
      title: "指数日线",
      category: "index",
      provider: "csi",
      tier: "probation",
      notes: "收盘后更新，历史点位非 PIT。",
    }),
    dailyEndpoint({
      id: "cn.macro.cpi",
      title: "CPI 月度",
      category: "macro",
      provider: "sse",
      tier: "blocked",
      notes: "上游改版，等待重新探针。",
    }),
  ]);
}

afterEach(() => {
  endpointRegistry.clear();
});

describe("EndpointRegistry registration", () => {
  it("registers, looks up and counts endpoints", () => {
    const registry = fixture();
    expect(registry.size).toBe(3);
    expect(registry.ids()).toEqual(["cn.equity.daily", "cn.index.daily", "cn.macro.cpi"]);
    expect(registry.has("cn.equity.daily")).toBe(true);
    expect(registry.has("cn.equity.weekly")).toBe(false);
    expect(registry.get("cn.index.daily")?.title).toBe("指数日线");
    expect(registry.get("missing.endpoint")).toBeUndefined();
  });

  it("refuses a duplicate id", () => {
    const registry = fixture();
    const failure = expectDatasourceError(
      () => registry.register(dailyEndpoint({ id: "cn.equity.daily" })),
      "duplicate_endpoint",
    );
    expect(failure.message).toContain("cn.equity.daily");
    expect(registry.size).toBe(3);
  });

  it("validates a batch before committing any of it", () => {
    const registry = new EndpointRegistry();
    const failure = expectDatasourceError(
      () =>
        registry.registerAll([
          dailyEndpoint({ id: "cn.a.one" }),
          dailyEndpoint({ id: "cn.a.one" }),
        ]),
      "duplicate_endpoint",
    );
    expect(failure.message).toContain("cn.a.one");
    expect(registry.size).toBe(0);
  });

  it("rejects an invalid definition at registration time", () => {
    const registry = new EndpointRegistry();
    expectDatasourceError(
      () => registry.register(dailyEndpoint({ id: "NO_DOTS" })),
      "invalid_definition",
    );
    expect(registry.size).toBe(0);
  });

  it("throws unknown_endpoint with a close-name suggestion", () => {
    const registry = fixture();
    const failure = expectDatasourceError(
      () => registry.require("cn.equity.dail"),
      "unknown_endpoint",
    );
    expect(failure.message).toContain("Did you mean");
    expect(failure.message).toContain("cn.equity.daily");
    expect(failure.issues).toContain("cn.equity.daily");
  });
});

describe("EndpointRegistry.list", () => {
  it("sorts by id without a query and filters by taxonomy", () => {
    const registry = fixture();
    expect(registry.list().map((summary) => summary.id)).toEqual([
      "cn.equity.daily",
      "cn.index.daily",
      "cn.macro.cpi",
    ]);
    expect(registry.list({ category: "index" }).map((summary) => summary.id)).toEqual([
      "cn.index.daily",
    ]);
    expect(registry.list({ provider: "sse" }).map((summary) => summary.id)).toEqual([
      "cn.macro.cpi",
    ]);
    expect(registry.list({ tier: "certified" }).map((summary) => summary.id)).toEqual([
      "cn.equity.daily",
    ]);
  });

  it("searches id, title and notes case-insensitively", () => {
    const registry = fixture();
    expect(registry.list({ q: "日线" }).map((summary) => summary.id)).toEqual([
      "cn.equity.daily",
      "cn.index.daily",
    ]);
    expect(registry.list({ q: "CPI" }).map((summary) => summary.id)).toEqual(["cn.macro.cpi"]);
    // Notes are searchable: "除权" only appears in the equity notes.
    expect(registry.list({ q: "除权" }).map((summary) => summary.id)).toEqual(["cn.equity.daily"]);
    // Every whitespace-separated term must match.
    expect(registry.list({ q: "index 交易日" })).toEqual([]);
    expect(registry.list({ q: "index 点位" }).map((summary) => summary.id)).toEqual([
      "cn.index.daily",
    ]);
    expect(registry.list({ q: "nothing-matches" })).toEqual([]);
  });

  it("ranks id hits above notes hits and honours the limit", () => {
    const registry = fixture();
    const ranked = registry.list({ q: "cpi" });
    expect(ranked[0]?.id).toBe("cn.macro.cpi");
    expect(registry.list({ limit: 1 })).toHaveLength(1);
  });

  it("returns summaries without functions or schemas", () => {
    const [summary] = fixture().list();
    expect(summary).toBeDefined();
    expect(summary && "buildRequest" in summary).toBe(false);
    expect(summary && "params" in summary).toBe(false);
  });
});

describe("EndpointRegistry tier gate", () => {
  it("allows certified endpoints without a notice", () => {
    const runnable = fixture().assertRunnable("cn.equity.daily");
    expect(runnable.tier).toBe("certified");
    expect(runnable.probation).toBe(false);
    expect(runnable.notice).toBeUndefined();
  });

  it("allows probation endpoints but marks them", () => {
    const runnable = fixture().assertRunnable("cn.index.daily");
    expect(runnable.tier).toBe("probation");
    expect(runnable.probation).toBe(true);
    expect(runnable.notice).toContain("probation");
  });

  it("refuses blocked endpoints and keeps the recorded reason", () => {
    const failure = expectDatasourceError(
      () => fixture().assertRunnable("cn.macro.cpi"),
      "blocked_endpoint",
    );
    expect(failure.message).toContain("blocked");
    expect(failure.message).toContain("上游改版");
  });

  it("refuses unknown endpoints", () => {
    expectDatasourceError(() => fixture().assertRunnable("cn.foo.bar"), "unknown_endpoint");
  });

  it("can promote or block a registered endpoint", () => {
    const registry = fixture();
    expect(registry.setTier("cn.index.daily", "certified").tier).toBe("certified");
    expect(registry.assertRunnable("cn.index.daily").probation).toBe(false);
    expect(registry.setTier("cn.equity.daily", "blocked").tier).toBe("blocked");
    expectDatasourceError(() => registry.assertRunnable("cn.equity.daily"), "blocked_endpoint");
    expectDatasourceError(
      () => registry.setTier("cn.missing.endpoint", "certified"),
      "unknown_endpoint",
    );
  });
});

describe("process-wide registry helpers", () => {
  it("delegates register/get/list/assert/tier to one registry", () => {
    const definition = registerEndpoint(dailyEndpoint({ id: "cn.test.global" }));
    expect(definition.id).toBe("cn.test.global");
    expect(getEndpoint("cn.test.global")?.title).toBe("Test daily bars");
    expect(listEndpoints({ q: "global" }).map((summary) => summary.id)).toEqual(["cn.test.global"]);
    expect(assertRunnable("cn.test.global").tier).toBe("probation");
    expect(setEndpointTier("cn.test.global", "certified").tier).toBe("certified");
    expect(() => registerEndpoint(dailyEndpoint({ id: "cn.test.global" }))).toThrow(
      DatasourceError,
    );
  });

  it("registers batches atomically through the helper", () => {
    const registered = registerEndpoints([
      dailyEndpoint({ id: "cn.test.one" }),
      dailyEndpoint({ id: "cn.test.two" }),
    ]);
    expect(registered.map((definition) => definition.id)).toEqual(["cn.test.one", "cn.test.two"]);
    expect(listEndpoints({ category: "equity" })).toHaveLength(2);
  });
});
