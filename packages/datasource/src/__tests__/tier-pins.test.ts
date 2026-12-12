import { describe, expect, it } from "vitest";
import type { TierPin } from "../definition";
// Public barrel imports on purpose: the API wires pins from `@epoch/datasource`,
// so a missing re-export must fail here instead of at startup.
import { applyTierPins, EndpointRegistry, loadTierPins, parseTierPins } from "../index";
import { dailyEndpoint } from "./helpers";

/**
 * Offline tests for manual tier pins.
 *
 * Pins are the operator's "must stay conservative" statement: they are applied
 * before probe overrides and make `applyTierOverrides` skip the pinned id. The
 * loader is as forgiving as the override loader — a broken pin file must not
 * stop the API from starting, and a hand-edited duplicate keeps the last line.
 */

const A = "test.equity.alpha";
const B = "test.equity.beta";
const GAMMA = "test.equity.gamma";

function registryWithEndpoints(): EndpointRegistry {
  return new EndpointRegistry([
    dailyEndpoint({ id: A, tier: "probation" }),
    dailyEndpoint({ id: B, tier: "certified" }),
  ]);
}

describe("parseTierPins", () => {
  it("reads the documented `pins` shape and skips invalid entries", () => {
    const pins = parseTierPins({
      pins: [
        { id: A, tier: "blocked", reason: "WAF 封禁", pinnedAt: "2026-12-03T00:00:00.000Z" },
        { id: B, tier: "probation" },
        { id: GAMMA, tier: "bogus" },
        { tier: "blocked" },
        null,
        "not-an-object",
      ],
    });

    expect(pins).toEqual([
      { id: A, tier: "blocked", reason: "WAF 封禁", pinnedAt: "2026-12-03T00:00:00.000Z" },
      { id: B, tier: "probation" },
    ]);
  });

  it("accepts a bare array and `recommendedTier` as a `tier` alias", () => {
    expect(parseTierPins([{ id: A, recommendedTier: "certified" }])).toEqual([
      { id: A, tier: "certified" },
    ]);
  });

  it("lets a later pin for the same id win", () => {
    expect(
      parseTierPins({
        pins: [
          { id: A, tier: "blocked", reason: "临时封禁" },
          { id: A, tier: "probation", reason: "已恢复，保守观察" },
        ],
      }),
    ).toEqual([{ id: A, tier: "probation", reason: "已恢复，保守观察" }]);
  });

  it("returns an empty list for non-pin values instead of throwing", () => {
    expect(parseTierPins(null)).toEqual([]);
    expect(parseTierPins(undefined)).toEqual([]);
    expect(parseTierPins(42)).toEqual([]);
    expect(parseTierPins("nope")).toEqual([]);
    expect(parseTierPins({})).toEqual([]);
    expect(parseTierPins({ pins: "not-an-array" })).toEqual([]);
  });
});

describe("loadTierPins", () => {
  it("reads a pin file through the injected reader", async () => {
    const pins = await loadTierPins("ignored.json", {
      readFile: async () =>
        JSON.stringify({ pins: [{ id: A, tier: "blocked", reason: "manual" }] }),
    });
    expect(pins).toEqual([{ id: A, tier: "blocked", reason: "manual" }]);
  });

  it("treats a missing/unreadable file as no pins", async () => {
    expect(
      await loadTierPins("nope.json", {
        readFile: async () => {
          throw new Error("ENOENT");
        },
      }),
    ).toEqual([]);
  });

  it("treats invalid JSON as no pins", async () => {
    expect(await loadTierPins("broken.json", { readFile: async () => "{not json" })).toEqual([]);
  });

  it("treats a JSON file without a `pins` array as no pins", async () => {
    expect(
      await loadTierPins("report.json", {
        readFile: async () => JSON.stringify({ tiers: [{ id: A, recommendedTier: "blocked" }] }),
      }),
    ).toEqual([]);
  });
});

describe("applyTierPins", () => {
  it("writes the pinned tier and remembers the pin", () => {
    const registry = registryWithEndpoints();
    const result = applyTierPins(registry, [
      { id: A, tier: "blocked", reason: "上游改版" },
      { id: B, tier: "certified" },
    ]);

    expect(result.applied).toEqual([
      { id: A, from: "probation", to: "blocked", reason: "上游改版" },
      { id: B, from: "certified", to: "certified" },
    ]);
    expect(result.skipped).toEqual([]);
    expect(registry.require(A).tier).toBe("blocked");
    expect(registry.isPinned(A)).toBe(true);
    expect(registry.isPinned(B)).toBe(true);
    expect(registry.pinOf(A)?.reason).toBe("上游改版");
    expect(registry.listPins().map((pin) => pin.id)).toEqual([A, B]);
  });

  it("skips unknown ids and invalid entries without touching the registry", () => {
    const registry = registryWithEndpoints();
    const result = applyTierPins(registry, [
      { id: "test.equity.ghost", tier: "blocked" },
      { id: 42, tier: "blocked" },
      { id: A, tier: "bogus" },
    ] as unknown as TierPin[]);

    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual([
      { id: "test.equity.ghost", reason: "unknown_endpoint" },
      { id: "(unknown)", reason: "invalid_pin" },
      { id: A, reason: "invalid_pin" },
    ]);
    expect(registry.require(A).tier).toBe("probation");
    expect(registry.listPins()).toEqual([]);
  });

  it("applies only the last pin for a duplicated id", () => {
    const registry = registryWithEndpoints();
    const result = applyTierPins(registry, [
      { id: A, tier: "blocked" },
      { id: A, tier: "certified", reason: "已恢复" },
    ]);

    expect(result.applied).toEqual([
      { id: A, from: "probation", to: "certified", reason: "已恢复" },
    ]);
    expect(registry.require(A).tier).toBe("certified");
    expect(registry.pinOf(A)?.tier).toBe("certified");
  });

  it("is idempotent and supports clearing pins", () => {
    const registry = registryWithEndpoints();
    const pins: TierPin[] = [{ id: A, tier: "blocked", reason: "manual" }];

    applyTierPins(registry, pins);
    const second = applyTierPins(registry, pins);
    expect(second.applied).toEqual([{ id: A, from: "blocked", to: "blocked", reason: "manual" }]);
    expect(registry.listPins()).toHaveLength(1);

    expect(registry.clearPin(A)).toBe(true);
    expect(registry.clearPin(A)).toBe(false);
    expect(registry.isPinned(A)).toBe(false);

    applyTierPins(registry, pins);
    registry.clear();
    expect(registry.listPins()).toEqual([]);
  });
});
