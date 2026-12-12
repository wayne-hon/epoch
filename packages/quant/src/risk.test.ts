import { describe, expect, it } from "vitest";
import {
  checkRiskLimits,
  createKillSwitch,
  DEFAULT_RISK_LIMITS,
  evaluateCircuitBreakers,
  killSwitch,
} from "./risk";

const NAV = 1_000_000;

describe("checkRiskLimits (L4 hard constraints)", () => {
  it("ships the playbook defaults: 5% single name, 15% sector, 20% net exposure", () => {
    expect(DEFAULT_RISK_LIMITS.maxSingleNameWeight).toBe(0.05);
    expect(DEFAULT_RISK_LIMITS.maxSectorWeight).toBe(0.15);
    expect(DEFAULT_RISK_LIMITS.maxNetExposure).toBe(0.2);
  });

  it("passes a compliant book and reports the checked exposures", () => {
    const result = checkRiskLimits({
      nav: NAV,
      positions: [
        { symbol: "600519", sector: "consumer", marketValue: 30_000 },
        { symbol: "000001", sector: "bank", marketValue: 20_000 },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.netExposurePct).toBeCloseTo(0.05, 12);
    expect(result.sectorExposurePct).toEqual({ consumer: 0.03, bank: 0.02 });
  });

  it("flags a single name above 5% of NAV", () => {
    const result = checkRiskLimits({
      nav: NAV,
      positions: [{ symbol: "600519", sector: "consumer", marketValue: 60_000 }],
    });

    expect(result.ok).toBe(false);
    const violation = result.violations.find((entry) => entry.code === "single-name-limit");
    expect(violation?.symbol).toBe("600519");
    expect(violation?.value).toBeCloseTo(0.06, 12);
    expect(violation?.limit).toBe(0.05);
    expect(violation?.message).toContain("6.00%");
  });

  it("aggregates sector exposure from positions and flags 15% breaches", () => {
    const result = checkRiskLimits({
      nav: NAV,
      positions: [
        { symbol: "A", sector: "tech", marketValue: 40_000 },
        { symbol: "B", sector: "tech", marketValue: 40_000 },
        { symbol: "C", sector: "tech", marketValue: 40_000 },
        { symbol: "D", sector: "tech", marketValue: 40_000 },
      ],
    });

    // Each name is exactly 4% (under the single-name limit), the sector is 16%.
    expect(result.violations.map((entry) => entry.code)).toEqual(["sector-limit"]);
    expect(result.violations[0]?.sector).toBe("tech");
    expect(result.violations[0]?.value).toBeCloseTo(0.16, 12);
  });

  it("uses an explicit sector map as the authoritative exposure when supplied", () => {
    const result = checkRiskLimits({
      nav: NAV,
      positions: [{ symbol: "A", sector: "tech", marketValue: 10_000 }],
      sectorExposure: { tech: 0.16, bank: 0.02 },
    });

    expect(result.sectorExposurePct).toEqual({ tech: 0.16, bank: 0.02 });
    expect(result.violations.map((entry) => entry.code)).toEqual(["sector-limit"]);
  });

  it("flags net exposure on both sides of the book", () => {
    const long = checkRiskLimits({
      nav: NAV,
      positions: [{ symbol: "A", sector: "tech", marketValue: 10_000 }],
      netExposurePct: 0.25,
    });
    const short = checkRiskLimits({
      nav: NAV,
      positions: [{ symbol: "A", sector: "tech", marketValue: 10_000 }],
      netExposurePct: -0.25,
    });

    expect(long.violations.map((entry) => entry.code)).toEqual(["net-exposure-limit"]);
    expect(short.violations.map((entry) => entry.code)).toEqual(["net-exposure-limit"]);
    expect(short.violations[0]?.value).toBeCloseTo(0.25, 12);
  });

  it("accepts a book sitting exactly on the limits and rejects only breaches", () => {
    const atLimit = checkRiskLimits({
      nav: NAV,
      positions: [
        { symbol: "A", sector: "tech", marketValue: 50_000 },
        { symbol: "B", sector: "tech", marketValue: 50_000 },
        { symbol: "C", sector: "tech", marketValue: 50_000 },
      ],
    });
    expect(atLimit.ok).toBe(true);
    expect(atLimit.netExposurePct).toBeCloseTo(0.15, 12);

    const overNet = checkRiskLimits({
      nav: NAV,
      positions: [{ symbol: "A", sector: "tech", marketValue: 10_000 }],
      netExposurePct: 0.200_001,
    });
    expect(overNet.ok).toBe(false);
  });

  it("fails closed on a non-positive NAV instead of skipping the check", () => {
    const result = checkRiskLimits({
      nav: 0,
      positions: [{ symbol: "A", sector: "tech", marketValue: 10_000 }],
    });

    expect(result.ok).toBe(false);
    expect(result.violations.map((entry) => entry.code)).toEqual(["invalid-input"]);
    expect(result.netExposurePct).toBeNull();
    expect(result.sectorExposurePct).toEqual({});
  });
});

describe("evaluateCircuitBreakers", () => {
  it("stops new entries at a 2% daily loss and halts at 3%", () => {
    const stopNew = evaluateCircuitBreakers({ dailyPnlPct: -0.02, drawdownPct: 0 });
    expect(stopNew.actions).toEqual(["stop-new"]);
    expect(stopNew.halted).toBe(false);

    const halvedDaily = evaluateCircuitBreakers({ dailyPnlPct: -0.029, drawdownPct: 0 });
    expect(halvedDaily.actions).toEqual(["stop-new"]);
    expect(halvedDaily.halted).toBe(false);

    const halted = evaluateCircuitBreakers({ dailyPnlPct: -0.03, drawdownPct: 0 });
    expect(halted.actions).toEqual(["stop-new"]);
    expect(halted.halted).toBe(true);
    expect(halted.reasons.join(" ")).toContain("全停");
  });

  it("halves at 10% drawdown and liquidates at 20%", () => {
    const halve = evaluateCircuitBreakers({ dailyPnlPct: 0, drawdownPct: 0.1 });
    expect(halve.actions).toEqual(["halve"]);
    expect(halve.halted).toBe(false);

    const liquidate = evaluateCircuitBreakers({ dailyPnlPct: 0, drawdownPct: 0.2 });
    expect(liquidate.actions).toEqual(["liquidate"]);
    expect(liquidate.halted).toBe(true);
  });

  it("combines daily and drawdown triggers without adding the superseded action", () => {
    const combined = evaluateCircuitBreakers({ dailyPnlPct: -0.025, drawdownPct: 0.12 });
    expect(combined.actions).toEqual(["stop-new", "halve"]);

    const deep = evaluateCircuitBreakers({ dailyPnlPct: -0.04, drawdownPct: 0.25 });
    expect(deep.actions).toEqual(["stop-new", "liquidate"]);
    expect(deep.halted).toBe(true);
  });

  it("does nothing on a normal day", () => {
    const calm = evaluateCircuitBreakers({ dailyPnlPct: 0.01, drawdownPct: 0.02 });
    expect(calm.halted).toBe(false);
    expect(calm.actions).toEqual([]);
    expect(calm.reasons).toEqual([]);
  });

  it("throws on invalid inputs and inconsistent thresholds", () => {
    expect(() => evaluateCircuitBreakers({ dailyPnlPct: Number.NaN, drawdownPct: 0 })).toThrow(
      RangeError,
    );
    expect(() => evaluateCircuitBreakers({ dailyPnlPct: 0, drawdownPct: -0.01 })).toThrow(
      RangeError,
    );
    expect(() =>
      evaluateCircuitBreakers(
        { dailyPnlPct: -0.03, drawdownPct: 0 },
        { stopNewDailyLossPct: 0.04, haltDailyLossPct: 0.03 },
      ),
    ).toThrow(RangeError);
  });
});

describe("killSwitch (dual trigger, human-only reset)", () => {
  it("starts armed and freezes on either trigger", () => {
    const armed = createKillSwitch();
    expect(armed.state).toBe("armed");
    expect(armed.frozen).toBe(false);

    const manual = killSwitch({ manual: true });
    expect(manual.state).toBe("frozen");
    expect(manual.requiresManualReset).toBe(true);
    expect(manual.triggers[0]).toMatchObject({ source: "manual", code: "manual" });

    const auto = killSwitch({ autoTriggers: ["data-gap", { code: "drawdown-20" }] });
    expect(auto.state).toBe("frozen");
    expect(auto.triggers.map((trigger) => trigger.code)).toEqual(["data-gap", "drawdown-20"]);
  });

  it("stays frozen when the triggers clear, until an explicit human reset", () => {
    const frozen = killSwitch({ state: "frozen" });
    expect(frozen.state).toBe("frozen");
    expect(frozen.changed).toBe(false);
    expect(frozen.reasons.join(" ")).toContain("人工");

    const reset = killSwitch({ state: "frozen", reset: { by: "ops.liu" } });
    expect(reset.state).toBe("armed");
    expect(reset.resetBy).toBe("ops.liu");
    expect(reset.changed).toBe(true);
  });

  it("refuses a reset from an agent identity or while a trigger is still active", () => {
    const agent = killSwitch({ state: "frozen", reset: { by: "agent" } });
    expect(agent.state).toBe("frozen");
    expect(agent.reasons.join(" ")).toContain("人类操作员");

    const stillTriggered = killSwitch({
      state: "frozen",
      autoTriggers: ["nav-mismatch"],
      reset: { by: "ops.liu" },
    });
    expect(stillTriggered.state).toBe("frozen");
    expect(stillTriggered.reasons.join(" ")).toContain("禁止复位");
  });

  it("reports a no-op reset when the switch is already armed", () => {
    const armed = killSwitch({ state: "armed", reset: { by: "ops.liu" } });
    expect(armed.state).toBe("armed");
    expect(armed.changed).toBe(false);
    expect(armed.reasons.join(" ")).toContain("未冻结");
  });
});
