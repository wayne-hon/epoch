import { describe, expect, it } from "vitest";
import { zh } from "@/lib/i18n/dictionaries/zh";
import type { AlphaDecayReport } from "@/lib/queries";
import {
  analyticsErrorKey,
  attributionStatusKey,
  attributionStatusTone,
  decayActionKey,
  decayActionTone,
  decayStatusKey,
  decayTone,
  effectBarClass,
  effectBarPct,
  effectsTotal,
  isValidWindow,
  numberOrDash,
  percentOrDash,
  pnlToneClass,
  residualKey,
  residualTone,
  signedPercent,
} from "./format";

const DECAY_STATUSES: Array<AlphaDecayReport["decayStatus"]> = ["ok", "decay", "halt"];
const DECAY_ACTIONS: Array<AlphaDecayReport["action"]> = ["keep", "deweight", "downgrade"];

describe("analytics presentation helpers", () => {
  it("maps envelope status onto badge tone and copy", () => {
    expect(attributionStatusTone("ok")).toBe("up");
    expect(attributionStatusTone("unavailable")).toBe("outline");
    expect(attributionStatusKey("ok")).toBe("analytics.attribution.status.ok");
    expect(attributionStatusKey("unavailable")).toBe("analytics.attribution.status.unavailable");
    for (const status of ["ok", "unavailable"] as const) {
      expect(attributionStatusKey(status) in zh).toBe(true);
    }
  });

  it("maps the Alpha-decay verdict and suggested action, escalating", () => {
    expect(DECAY_STATUSES.map(decayTone)).toEqual(["up", "down", "down"]);
    expect(DECAY_ACTIONS.map(decayActionTone)).toEqual(["up", "down", "down"]);
    for (const status of DECAY_STATUSES) {
      expect(decayStatusKey(status) in zh, status).toBe(true);
    }
    for (const action of DECAY_ACTIONS) {
      expect(decayActionKey(action) in zh, action).toBe(true);
    }
  });

  it("distinguishes 'cannot reconcile' from 'reconciles badly'", () => {
    expect(residualKey(true)).toBe("analytics.attribution.consistent");
    expect(residualKey(false)).toBe("analytics.attribution.inconsistent");
    expect(residualKey(null)).toBe("analytics.attribution.consistentUnknown");
    expect(residualTone(true)).toBe("up");
    expect(residualTone(false)).toBe("down");
    expect(residualTone(null)).toBe("outline");
    for (const consistent of [true, false, null]) {
      expect(residualKey(consistent) in zh).toBe(true);
    }
  });

  it("scales the three effect bars on one comparable scale", () => {
    const effects = [-0.02, 0.01, 0.005];
    expect(effectBarPct(-0.02, effects)).toBe(100);
    expect(effectBarPct(0.01, effects)).toBe(50);
    expect(effectBarPct(0.005, effects)).toBe(25);
    // Degenerate inputs never divide by zero.
    expect(effectBarPct(0, [0, 0, 0])).toBe(0);
    expect(effectBarPct(Number.NaN, effects)).toBe(0);
    expect(effectBarPct(0.05, [])).toBe(0);

    expect(effectsTotal({ allocation: 0.01, selection: 0.02, interaction: -0.005 })).toBeCloseTo(
      0.025,
      10,
    );
  });

  it("classifies analytics read failures, keeping 401/404/400 distinct", () => {
    expect(analyticsErrorKey(401)).toBe("analytics.error.unauthorized");
    expect(analyticsErrorKey(404)).toBe("analytics.error.notFound");
    expect(analyticsErrorKey(400)).toBe("analytics.error.invalid");
    expect(analyticsErrorKey(500)).toBe("analytics.error.generic");
    expect(analyticsErrorKey(null)).toBe("analytics.error.generic");
    for (const status of [400, 401, 404, 500, null]) {
      expect(analyticsErrorKey(status) in zh).toBe(true);
    }
  });

  it("formats decimal fractions without inventing zeros", () => {
    expect(percentOrDash(0.1234)).toBe("12.3%");
    expect(percentOrDash(null)).toBe("—");
    expect(signedPercent(0.1234)).toBe("+12.3%");
    expect(signedPercent(-0.05)).toBe("-5.0%");
    expect(signedPercent(null)).toBe("—");
    expect(numberOrDash(1.23456)).toBe("1.23");
    expect(numberOrDash(null)).toBe("—");
    expect(pnlToneClass(0.01)).toBe("text-down");
    expect(pnlToneClass(-0.01)).toBe("text-up");
    expect(pnlToneClass(0)).toBe("text-muted");
    expect(pnlToneClass(null)).toBe("text-muted");
    expect(effectBarClass(0.01)).toBe("bg-down/70");
    expect(effectBarClass(-0.01)).toBe("bg-up/70");
    expect(effectBarClass(0)).toBe("bg-border");
  });

  it("accepts only windows inside the 20..250 contract", () => {
    expect(isValidWindow(20)).toBe(true);
    expect(isValidWindow(60)).toBe(true);
    expect(isValidWindow(250)).toBe(true);
    expect(isValidWindow(19)).toBe(false);
    expect(isValidWindow(251)).toBe(false);
    expect(isValidWindow(60.5)).toBe(false);
  });
});
