import type {
  TeamFindingCategory,
  TeamFindingSeverity,
  TeamRunStatus,
  TeamStage,
  TeamVerdict,
} from "@epoch/core";
import { describe, expect, it } from "vitest";
import { zh } from "@/lib/i18n/dictionaries/zh";
import {
  categoryKey,
  decimalOrDash,
  gateKey,
  isUuid,
  percentOrDash,
  questionSummary,
  severityKey,
  severityTone,
  stageKey,
  statusKey,
  statusTone,
  verdictKey,
  verdictTone,
} from "./format";

const STATUSES: TeamRunStatus[] = ["completed", "halted", "failed"];
const VERDICTS: TeamVerdict[] = ["pass", "reject", "no_trade"];
const STAGES: TeamStage[] = [
  "proposer",
  "implementer",
  "critic",
  "replicator",
  "hypothesis_gate",
  "final_gate",
  "aggregation",
];
const SEVERITIES: TeamFindingSeverity[] = ["low", "medium", "high"];
const CATEGORIES: TeamFindingCategory[] = [
  "lookahead",
  "overfitting",
  "cost",
  "capacity",
  "regime",
  "data",
];

describe("team presentation helpers", () => {
  it("maps run status and verdict onto badge tones", () => {
    expect(statusTone("completed")).toBe("up");
    expect(statusTone("halted")).toBe("accent");
    expect(statusTone("failed")).toBe("down");
    expect(verdictTone("pass")).toBe("up");
    expect(verdictTone("reject")).toBe("down");
    expect(verdictTone("no_trade")).toBe("outline");
    expect(severityTone("high")).toBe("down");
    expect(severityTone("medium")).toBe("accent");
    expect(severityTone("low")).toBe("neutral");
  });

  it("resolves every dynamic key to copy that exists in both dictionaries", () => {
    const keys = [
      ...STATUSES.map(statusKey),
      ...VERDICTS.map(verdictKey),
      ...STAGES.map(stageKey),
      ...SEVERITIES.map(severityKey),
      ...CATEGORIES.map(categoryKey),
      gateKey("hypothesis"),
      gateKey("final"),
    ];
    for (const key of keys) {
      expect(key in zh, key).toBe(true);
    }
  });

  it("collapses whitespace and clips long questions for the list", () => {
    expect(questionSummary("  does\n the  cross\twork?  ")).toBe("does the cross work?");
    expect(questionSummary("abcdefghij", 5)).toBe("abcd…");
    expect(questionSummary("short", 96)).toBe("short");
  });

  it("validates optional hypothesis ids against the API UUID contract", () => {
    expect(isUuid("3f1c5f8e-1f2a-4c3d-9e4f-5a6b7c8d9e0f")).toBe(true);
    expect(isUuid("  3F1C5F8E-1F2A-4C3D-9E4F-5A6B7C8D9E0F  ")).toBe(true);
    expect(isUuid("team-123")).toBe(false);
    expect(isUuid("")).toBe(false);
  });

  it("formats replication metrics without inventing values", () => {
    expect(decimalOrDash(1.234, 2)).toBe("1.23");
    expect(decimalOrDash(0, 0)).toBe("0");
    expect(decimalOrDash(null)).toBe("—");
    expect(decimalOrDash(undefined)).toBe("—");
    expect(percentOrDash(0.1234, 2)).toBe("12.34%");
    expect(percentOrDash(null)).toBe("—");
  });
});
