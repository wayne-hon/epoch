import { describe, expect, it } from "vitest";
import { zh } from "@/lib/i18n/dictionaries/zh";
import type { RiskCheckResult, RiskViolation } from "@/lib/queries";
import {
  absCapText,
  actionKey,
  actionTone,
  checkTone,
  killSwitchErrorKey,
  killSwitchKey,
  killSwitchTone,
  parsePercent,
  parsePositive,
  percentOrDash,
  ratioPercentText,
  toleranceText,
  violationKey,
  violationMeasures,
  violationTone,
} from "./format";

const VIOLATION_CODES: Array<RiskViolation["code"]> = [
  "invalid-input",
  "single-name-limit",
  "sector-limit",
  "net-exposure-limit",
];

const ACTIONS: RiskCheckResult["actions"] = ["stop-new", "halve", "liquidate"];

describe("risk presentation helpers", () => {
  it("paints the kill switch as a stop when frozen and normal when armed", () => {
    expect(killSwitchTone(true)).toBe("down");
    expect(killSwitchTone(false)).toBe("up");
    expect(killSwitchKey(true)).toBe("risk.killSwitch.frozen");
    expect(killSwitchKey(false)).toBe("risk.killSwitch.armed");
  });

  it("classifies freeze/reset failures, with 403 as the approver gap", () => {
    expect(killSwitchErrorKey(401)).toBe("risk.killSwitch.needSignIn");
    expect(killSwitchErrorKey(403)).toBe("risk.killSwitch.needApprover");
    expect(killSwitchErrorKey(400)).toBe("risk.killSwitch.invalid");
    expect(killSwitchErrorKey(500)).toBe("risk.killSwitch.generic");
    expect(killSwitchErrorKey(null)).toBe("risk.killSwitch.generic");
    for (const status of [400, 401, 403, 500, null]) {
      expect(killSwitchErrorKey(status) in zh).toBe(true);
    }
  });

  it("maps every violation code to a translated label and a tone", () => {
    for (const code of VIOLATION_CODES) {
      const key = violationKey(code);
      expect(key, code).not.toBeNull();
      expect(key! in zh, code).toBe(true);
    }
    // Unknown codes are surfaced with the API's own message, not a wrong label.
    expect(violationKey("something-new")).toBeNull();
    // A malformed input is "cannot judge", not a limit breach.
    expect(violationTone("invalid-input")).toBe("outline");
    expect(violationTone("single-name-limit")).toBe("down");
    expect(violationTone("sector-limit")).toBe("down");
    expect(violationTone("net-exposure-limit")).toBe("down");
  });

  it("keeps the circuit-breaker escalation ordered and translated", () => {
    const tones = ACTIONS.map(actionTone);
    expect(tones).toEqual(["outline", "down", "down"]);
    for (const action of ACTIONS) {
      expect(actionKey(action) in zh, action).toBe(true);
    }
  });

  it("derives the overall check tone from the API verdict", () => {
    expect(checkTone({ ok: true })).toBe("up");
    expect(checkTone({ ok: false })).toBe("down");
  });

  it("only prints a measured value when the API reported a limit too", () => {
    expect(
      violationMeasures({ code: "single-name-limit", message: "m", value: 0.08, limit: 0.05 }),
    ).toEqual({ value: 0.08, limit: 0.05 });
    expect(violationMeasures({ code: "invalid-input", message: "m" })).toBeNull();
    expect(violationMeasures({ code: "sector-limit", message: "m", value: 0.2 })).toBeNull();
  });

  it("formats decimal-fraction limits without inventing precision", () => {
    expect(ratioPercentText(0.05)).toBe("5%");
    expect(ratioPercentText(0.15)).toBe("15%");
    expect(ratioPercentText(0.2)).toBe("20%");
    expect(ratioPercentText(0.125)).toBe("12.5%");
    expect(ratioPercentText(null)).toBe("—");
    expect(absCapText(0.2)).toBe("±20%");
    expect(absCapText(null)).toBe("—");
    // The default tolerance (1e-9) must not collapse to "0%".
    expect(toleranceText(1e-9)).toBe("1e-9");
    expect(toleranceText(0)).toBe("0");
    expect(toleranceText(0.0005)).toBe("0.0005");
    expect(percentOrDash(0.1234)).toBe("12.3%");
    expect(percentOrDash(null)).toBe("—");
  });

  it("parses percentages into fractions and keeps empty distinct from invalid", () => {
    expect(parsePercent("5")).toEqual({ kind: "value", value: 0.05 });
    expect(parsePercent(" -2.5 ")).toEqual({ kind: "value", value: -0.025 });
    expect(parsePercent("")).toEqual({ kind: "empty" });
    expect(parsePercent("   ")).toEqual({ kind: "empty" });
    expect(parsePercent("abc")).toEqual({ kind: "invalid" });
    expect(parsePercent("1e999")).toEqual({ kind: "invalid" });
  });

  it("accepts only positive quantities/prices/NAV in the check form", () => {
    expect(parsePositive("100")).toBe(100);
    expect(parsePositive("0")).toBeNull();
    expect(parsePositive("-3")).toBeNull();
    expect(parsePositive("")).toBeNull();
    expect(parsePositive("abc")).toBeNull();
  });
});
