import { describe, expect, it } from "vitest";
import { zh } from "@/lib/i18n/dictionaries/zh";
import type { PaperAccount, PaperGateResult } from "@/lib/queries";
import {
  applyGateErrorKey,
  checkLabelKey,
  checkValueText,
  deriveErrorKey,
  gateChecksSummary,
  gateModeKey,
  gateQuestionKey,
  gateStatusKey,
  gateTone,
  isIsoDate,
  isUuid,
  lineCoordinates,
  moneyOrDash,
  numberOrDash,
  percentOrDash,
  pnlTone,
  pnlToneClass,
  sideKey,
  sideTone,
  signedPercent,
  strategyStateKey,
  sumPortfolioWeights,
  toLocalIsoDate,
  topPortfolioPositions,
  tradingDayInstant,
  trendTone,
  trendToneClass,
  valueToY,
  weightBarPct,
} from "./format";
import { parseStoredAccounts, upsertAccount } from "./registry";

const STATUSES: Array<PaperGateResult["status"]> = ["passed", "failed", "pending"];
const MODES: Array<PaperGateResult["gate"]> = ["paper", "small_capital"];

const ACCOUNT: PaperAccount = {
  id: "3f1c5f8e-1f2a-4c3d-9e4f-5a6b7c8d9e0f",
  strategyId: "sma-cross-600519",
  name: "600519 paper book",
  initialCapital: 1_000_000,
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("paper presentation helpers", () => {
  it("uses the A-share red-up / green-down tone for returns and fills", () => {
    expect(pnlTone(0.02)).toBe("down");
    expect(pnlTone(0)).toBe("flat");
    expect(pnlTone(-0.01)).toBe("up");
    expect(pnlToneClass(0.02)).toBe("text-down");
    expect(pnlToneClass(-0.02)).toBe("text-up");
    expect(pnlToneClass(0)).toBe("text-muted");
    expect(sideTone("buy")).toBe("down");
    expect(sideTone("sell")).toBe("up");
  });

  it("maps gate status onto badge tones with pending as neutral", () => {
    expect(gateTone("passed")).toBe("up");
    expect(gateTone("failed")).toBe("down");
    expect(gateTone("pending")).toBe("outline");
  });

  it("resolves every dynamic key to copy that exists in the dictionary", () => {
    const labelKeys = ["模拟盘交易日", "累计收益", "最大回撤", "成交记录"].map(checkLabelKey);
    for (const key of labelKeys) expect(key).not.toBeNull();
    const resolvedLabelKeys = labelKeys.filter(
      (key): key is NonNullable<typeof key> => key !== null,
    );

    const keys = [
      ...STATUSES.map(gateStatusKey),
      ...MODES.map(gateModeKey),
      ...MODES.map(gateQuestionKey),
      ...resolvedLabelKeys,
      sideKey("buy"),
      sideKey("sell"),
    ];
    for (const key of keys) {
      expect(key in zh, key).toBe(true);
    }
    // Unknown API labels fall back to the raw string, never to a missing key.
    expect(checkLabelKey("something else")).toBeNull();
  });

  it("formats ratios, signed returns and CNY amounts without inventing values", () => {
    expect(percentOrDash(0.1234)).toBe("12.3%");
    expect(percentOrDash(0.2, 0)).toBe("20%");
    expect(percentOrDash(null)).toBe("—");
    expect(percentOrDash(Number.NaN)).toBe("—");

    expect(signedPercent(0.05)).toBe("+5.0%");
    expect(signedPercent(-0.032, 2)).toBe("-3.20%");
    expect(signedPercent(0)).toBe("0.0%");
    expect(signedPercent(null)).toBe("—");

    expect(numberOrDash(60)).toBe("60");
    expect(numberOrDash(1.2345, 2)).toBe("1.23");
    expect(numberOrDash(undefined)).toBe("—");

    expect(moneyOrDash(1_000_000)).toBe("¥1,000,000.00");
    expect(moneyOrDash(null)).toBe("—");
  });

  it("prints check values and thresholds on the same unit scale", () => {
    expect(checkValueText(60, "days")).toBe("60");
    expect(checkValueText(0.2, "percent")).toBe("20%");
    expect(checkValueText(0.15, "percent")).toBe("15%");
    expect(checkValueText(0.155, "percent")).toBe("15.5%");
    expect(checkValueText(1.5, "ratio")).toBe("1.50");
    expect(checkValueText(3, "count")).toBe("3");
  });

  it("derives the chart direction from the series endpoints", () => {
    expect(trendTone([])).toBe("flat");
    expect(trendTone([1])).toBe("flat");
    expect(trendTone([1, 2, 3])).toBe("up");
    expect(trendTone([3, 2, 1])).toBe("down");
    expect(trendTone([1, 1, 1])).toBe("flat");
    expect(trendToneClass([1, 2])).toBe("text-down");
    expect(trendToneClass([2, 1])).toBe("text-up");
    expect(trendToneClass([2, 2])).toBe("text-muted");
  });

  it("maps a NAV series onto the SVG viewBox", () => {
    expect(lineCoordinates([])).toEqual([]);
    // A flat series sits on the centre line instead of dividing by zero range.
    expect(lineCoordinates([5, 5, 5], 100, 100, 3).map((point) => point.y)).toEqual([50, 50, 50]);
    // A rising series goes from the bottom-left to the top-right (y shrinks).
    const rising = lineCoordinates([1, 2, 3], 100, 100, 3);
    expect(rising[0]?.x).toBe(3);
    expect(rising[2]?.x).toBe(97);
    expect(rising[0]?.y).toBe(97);
    expect(rising[1]?.y).toBe(50);
    expect(rising[2]?.y).toBe(3);
    expect(lineCoordinates([7], 100, 100, 3)).toEqual([{ x: 50, y: 50 }]);

    expect(valueToY(1, [1, 3])).toBe(97);
    expect(valueToY(2, [1, 3])).toBe(50);
    expect(valueToY(3, [1, 3])).toBe(3);
    expect(valueToY(9, [2, 2])).toBe(50);
    expect(valueToY(1, [])).toBeNull();
  });

  it("validates account ids and trading days before calling the API", () => {
    expect(isUuid(ACCOUNT.id)).toBe(true);
    expect(isUuid(`  ${ACCOUNT.id.toUpperCase()}  `)).toBe(true);
    expect(isUuid("paper-123")).toBe(false);
    expect(isUuid("")).toBe(false);

    expect(isIsoDate("2026-01-31")).toBe(true);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("2026-1-1")).toBe(false);
    expect(isIsoDate("")).toBe(false);

    expect(toLocalIsoDate(new Date(2026, 0, 5, 23, 30))).toBe("2026-01-05");
  });
});

describe("paper portfolio presentation helpers", () => {
  const POSITIONS = [
    { symbol: "600519.SH", weight: 0.2 },
    { symbol: "000001.SZ", weight: 0.35 },
    { symbol: "300750.SZ" },
    { symbol: "601318.SH", weight: 0.1 },
    { symbol: "600036.SH", weight: 0.15 },
    { symbol: "000858.SZ", weight: 0.05 },
    { symbol: "601888.SH", weight: 0.02 },
  ];

  it("orders positions by weight, keeps the top five and never mutates the input", () => {
    const top = topPortfolioPositions(POSITIONS, 5);
    expect(top.map((row) => row.symbol)).toEqual([
      "000001.SZ",
      "600519.SH",
      "600036.SH",
      "601318.SH",
      "000858.SZ",
    ]);
    // A position without a recorded weight is not "0%": it sorts last.
    expect(topPortfolioPositions(POSITIONS, 10).at(-1)).toEqual({
      symbol: "300750.SZ",
      weight: null,
    });
    expect(POSITIONS[0]).toEqual({ symbol: "600519.SH", weight: 0.2 });
  });

  it("keeps ties stable and handles degenerate inputs", () => {
    expect(
      topPortfolioPositions([
        { symbol: "A", weight: 0.1 },
        { symbol: "B", weight: 0.1 },
        { symbol: "C" },
      ]).map((row) => row.symbol),
    ).toEqual(["A", "B", "C"]);
    expect(topPortfolioPositions(POSITIONS, 0)).toEqual([]);
    expect(topPortfolioPositions(POSITIONS, -2)).toEqual([]);
    expect(topPortfolioPositions([])).toEqual([]);
    expect(topPortfolioPositions([{ symbol: "N", weight: Number.NaN }])).toEqual([
      { symbol: "N", weight: null },
    ]);
  });

  it("sums the known weights without inventing a cash sleeve", () => {
    expect(sumPortfolioWeights(POSITIONS)).toBeCloseTo(0.87, 10);
    expect(sumPortfolioWeights([])).toBeNull();
    expect(sumPortfolioWeights([{ weight: undefined }])).toBeNull();
    expect(sumPortfolioWeights([{ weight: Number.NaN }])).toBeNull();
  });

  it("turns a weight into a clamped bar width", () => {
    expect(weightBarPct(0.35)).toBe(35);
    expect(weightBarPct(1.2)).toBe(100);
    expect(weightBarPct(-0.1)).toBe(0);
    expect(weightBarPct(null)).toBe(0);
    expect(weightBarPct(Number.NaN)).toBe(0);
  });

  it("normalises a trading day and classifies derive failures by status", () => {
    expect(tradingDayInstant("2026-01-05")).toBe("2026-01-05T00:00:00Z");
    expect(tradingDayInstant("2026-01-05T09:30:00+08:00")).toBe("2026-01-05T09:30:00+08:00");

    expect(deriveErrorKey(401)).toBe("paper.portfolio.derive.error.unauthorized");
    expect(deriveErrorKey(400)).toBe("paper.portfolio.derive.error.invalid");
    expect(deriveErrorKey(404)).toBe("paper.portfolio.derive.error.unavailable");
    expect(deriveErrorKey(500)).toBe("paper.portfolio.derive.error.generic");
    expect(deriveErrorKey(null)).toBe("paper.portfolio.derive.error.generic");
    // Every classified copy exists in the dictionary (the locale test covers en).
    for (const status of [401, 400, 404, 500, null]) {
      expect(deriveErrorKey(status) in zh).toBe(true);
    }
  });

  it("counts the passed checks of a persisted gate record", () => {
    expect(gateChecksSummary([{ passed: true }, { passed: false }, { passed: true }])).toEqual({
      passed: 2,
      total: 3,
    });
    expect(gateChecksSummary([])).toEqual({ passed: 0, total: 0 });
  });

  it("translates the strategy lifecycle states a promotion reports", () => {
    for (const state of ["draft", "probation", "active", "weighted", "retired"]) {
      const key = strategyStateKey(state);
      expect(key, state).not.toBeNull();
      expect(key! in zh, state).toBe(true);
    }
    // An unknown state falls back to the raw value at the call site.
    expect(strategyStateKey("archived")).toBeNull();
  });

  it("classifies apply-gate failures, keeping 403/422/423 distinct", () => {
    expect(applyGateErrorKey(401)).toBe("paper.gateRecords.needSignIn");
    expect(applyGateErrorKey(403)).toBe("paper.gateRecords.needRole");
    expect(applyGateErrorKey(422)).toBe("paper.gateRecords.conflict");
    expect(applyGateErrorKey(423)).toBe("paper.gateRecords.locked");
    expect(applyGateErrorKey(400)).toBe("paper.gateRecords.invalid");
    expect(applyGateErrorKey(404)).toBe("paper.gateRecords.unavailable");
    expect(applyGateErrorKey(500)).toBe("paper.gateRecords.generic");
    expect(applyGateErrorKey(null)).toBe("paper.gateRecords.generic");
    for (const status of [400, 401, 403, 404, 422, 423, 500, null]) {
      expect(applyGateErrorKey(status) in zh).toBe(true);
    }
  });
});

describe("paper account registry", () => {
  it("drops malformed and duplicate rows from persisted storage", () => {
    expect(parseStoredAccounts(null)).toEqual([]);
    expect(parseStoredAccounts("not json")).toEqual([]);
    expect(parseStoredAccounts(JSON.stringify({ id: ACCOUNT.id }))).toEqual([]);

    const restored = parseStoredAccounts(
      JSON.stringify([
        ACCOUNT,
        { ...ACCOUNT, name: "duplicate id loses" },
        { ...ACCOUNT, id: "not-a-uuid", name: "invalid id" },
        { ...ACCOUNT, name: "" },
        null,
      ]),
    );
    expect(restored).toEqual([ACCOUNT]);
  });

  it("inserts and updates accounts by id without changing order", () => {
    const second: PaperAccount = {
      ...ACCOUNT,
      id: "7c1f5f8e-1f2a-4c3d-9e4f-5a6b7c8d9e0f",
      name: "second",
    };
    const appended = upsertAccount([ACCOUNT], second);
    expect(appended.map((account) => account.id)).toEqual([ACCOUNT.id, second.id]);

    const updated = upsertAccount(appended, { ...ACCOUNT, name: "renamed" });
    expect(updated.map((account) => account.name)).toEqual(["renamed", "second"]);
    // An identical account returns the previous array (no render loop).
    expect(upsertAccount(updated, updated[0] as PaperAccount)).toBe(updated);
  });
});
