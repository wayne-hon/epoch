import { DEFAULT_CIRCUIT_BREAKER_RULES } from "@epoch/quant";
import { describe, expect, it } from "vitest";
import { CIRCUIT_BREAKER_THRESHOLDS } from "./circuit-breakers";

/**
 * The risk page displays the breaker thresholds next to the check result.
 *
 * Those numbers are copied (not imported) so the client bundle does not depend
 * on the engine's transpilation, which makes this guard the only thing standing
 * between a threshold change in `@epoch/quant` and a stale table on `/risk`.
 * If this fails, update `circuit-breakers.ts` — never this expectation.
 */
describe("displayed circuit-breaker thresholds", () => {
  it("mirrors the engine defaults exactly", () => {
    expect(CIRCUIT_BREAKER_THRESHOLDS.stopNewDailyLossPct).toBe(
      DEFAULT_CIRCUIT_BREAKER_RULES.stopNewDailyLossPct,
    );
    expect(CIRCUIT_BREAKER_THRESHOLDS.haltDailyLossPct).toBe(
      DEFAULT_CIRCUIT_BREAKER_RULES.haltDailyLossPct,
    );
    expect(CIRCUIT_BREAKER_THRESHOLDS.halveDrawdownPct).toBe(
      DEFAULT_CIRCUIT_BREAKER_RULES.halveDrawdownPct,
    );
    expect(CIRCUIT_BREAKER_THRESHOLDS.liquidateDrawdownPct).toBe(
      DEFAULT_CIRCUIT_BREAKER_RULES.liquidateDrawdownPct,
    );
  });

  it("keeps the escalation monotonic", () => {
    const rules = CIRCUIT_BREAKER_THRESHOLDS;
    expect(rules.haltDailyLossPct).toBeGreaterThan(rules.stopNewDailyLossPct);
    expect(rules.liquidateDrawdownPct).toBeGreaterThan(rules.halveDrawdownPct);
  });
});
