import { describe, expect, it } from "vitest";
import { endpointCacheKey, TtlCache } from "../cache";
import { fakeClock } from "./helpers";

describe("TtlCache", () => {
  it("returns values until their TTL expires", () => {
    const clock = fakeClock(1_000);
    const cache = new TtlCache({ now: clock.now });
    cache.set("k", "v", 500);
    expect(cache.get("k")).toBe("v");
    clock.advance(499);
    expect(cache.get("k")).toBe("v");
    clock.advance(1);
    expect(cache.get("k")).toBeUndefined();
    expect(cache.has("k")).toBe(false);
  });

  it("treats a cached undefined as present", () => {
    const cache = new TtlCache({ now: fakeClock().now });
    cache.set("k", undefined, 1_000);
    expect(cache.has("k")).toBe(true);
    expect(cache.get("k")).toBeUndefined();
  });

  it("does not store anything for a non-positive TTL", () => {
    const cache = new TtlCache({ now: fakeClock().now });
    cache.set("k", "v", 0);
    expect(cache.has("k")).toBe(false);
    expect(cache.size).toBe(0);
  });

  it("invalidates by prefix and clears everything", () => {
    const cache = new TtlCache({ now: fakeClock().now });
    cache.set("cn.equity:1", "a", 1_000);
    cache.set("cn.equity:2", "b", 1_000);
    cache.set("cn.index:1", "c", 1_000);
    cache.invalidate("cn.equity:");
    expect(cache.has("cn.equity:1")).toBe(false);
    expect(cache.has("cn.index:1")).toBe(true);
    cache.invalidate();
    expect(cache.size).toBe(0);
  });

  it("evicts the oldest entries beyond maxEntries", () => {
    const cache = new TtlCache({ now: fakeClock().now, maxEntries: 2 });
    cache.set("a", 1, 1_000);
    cache.set("b", 2, 1_000);
    cache.set("c", 3, 1_000);
    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe(2);
    expect(cache.get("c")).toBe(3);
  });

  it("does not count expired entries in size", () => {
    const clock = fakeClock(0);
    const cache = new TtlCache({ now: clock.now });
    cache.set("a", 1, 100);
    cache.set("b", 2, 1_000);
    clock.advance(500);
    expect(cache.size).toBe(1);
  });
});

describe("TtlCache.fetch", () => {
  it("calls the loader once and serves the cached value afterwards", async () => {
    const cache = new TtlCache({ now: fakeClock().now });
    let loads = 0;
    const loader = async (): Promise<string> => {
      loads += 1;
      return "payload";
    };

    const first = await cache.fetch("k", 1_000, loader);
    expect(first).toEqual({ value: "payload", source: "upstream" });
    const second = await cache.fetch("k", 1_000, loader);
    expect(second).toEqual({ value: "payload", source: "cache" });
    expect(loads).toBe(1);
  });

  it("serves a cached undefined without reloading", async () => {
    const cache = new TtlCache({ now: fakeClock().now });
    let loads = 0;
    const loader = async (): Promise<undefined> => {
      loads += 1;
      return undefined;
    };

    expect((await cache.fetch("k", 1_000, loader)).source).toBe("upstream");
    const second = await cache.fetch("k", 1_000, loader);
    expect(second).toEqual({ value: undefined, source: "cache" });
    expect(loads).toBe(1);
  });

  it("coalesces concurrent loads of the same key", async () => {
    const cache = new TtlCache({ now: fakeClock().now });
    let loads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loader = async (): Promise<string> => {
      loads += 1;
      await gate;
      return "shared";
    };

    const first = cache.fetch("k", 1_000, loader);
    const second = cache.fetch("k", 1_000, loader);
    expect(loads).toBe(1);

    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ value: "shared", source: "upstream" });
    expect(b).toEqual({ value: "shared", source: "inflight" });
    expect(loads).toBe(1);
  });

  it("does not cache rejections and lets the next caller retry", async () => {
    const cache = new TtlCache({ now: fakeClock().now });
    let loads = 0;
    const failing = async (): Promise<string> => {
      loads += 1;
      throw new Error("upstream exploded");
    };

    await expect(cache.fetch("k", 1_000, failing)).rejects.toThrow("upstream exploded");
    await expect(cache.fetch("k", 1_000, failing)).rejects.toThrow("upstream exploded");
    expect(loads).toBe(2);
    expect(cache.has("k")).toBe(false);

    const recovered = await cache.fetch("k", 1_000, async () => "ok");
    expect(recovered.source).toBe("upstream");
    expect(recovered.value).toBe("ok");
  });

  it("skips caching and coalescing when the TTL is zero", async () => {
    const cache = new TtlCache({ now: fakeClock().now });
    let loads = 0;
    const loader = async (): Promise<number> => {
      loads += 1;
      return loads;
    };

    await cache.fetch("k", 0, loader);
    const second = await cache.fetch("k", 0, loader);
    expect(second.source).toBe("upstream");
    expect(loads).toBe(2);
  });

  it("does not leak a pending promise after a rejection", async () => {
    const cache = new TtlCache({ now: fakeClock().now });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const failing = async (): Promise<string> => {
      await gate;
      throw new Error("late failure");
    };

    const first = cache.fetch("k", 1_000, failing);
    release();
    await expect(first).rejects.toThrow("late failure");
    // The in-flight slot must be free again, so a fresh loader runs.
    const retry = await cache.fetch("k", 1_000, async () => "recovered");
    expect(retry).toEqual({ value: "recovered", source: "upstream" });
  });
});

describe("endpointCacheKey", () => {
  it("ignores object key order but preserves array order", () => {
    expect(endpointCacheKey("cn.equity.daily", { b: 1, a: { d: 2, c: 3 } })).toBe(
      endpointCacheKey("cn.equity.daily", { a: { c: 3, d: 2 }, b: 1 }),
    );
    expect(endpointCacheKey("x", [1, 2])).not.toBe(endpointCacheKey("x", [2, 1]));
    expect(endpointCacheKey("x", { symbol: "600519.SH" })).toBe('x:{"symbol":"600519.SH"}');
    expect(endpointCacheKey("a", {})).toBe("a:{}");
  });
});
