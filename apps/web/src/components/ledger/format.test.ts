import { describe, expect, it } from "vitest";
import { zh } from "@/lib/i18n/dictionaries/zh";
import {
  entityFilterParam,
  formatTimestamp,
  graveyardReasonKey,
  hasNextPage,
  pageOffset,
  prettyJson,
  shortHash,
  shortId,
  strategyStateKey,
  strategyStateTone,
  trimmedParam,
} from "./format";

const HASH = "a3f1c0d2e4b5a697887766554433221100ffeeddccbbaa998877665544332211";

const STATES = ["draft", "probation", "active", "weighted", "retired"] as const;
const REASONS = ["data", "logic", "cost", "luck"] as const;

describe("ledger presentation helpers", () => {
  it("clips a sha256 to a short display hash without losing the input semantics", () => {
    expect(HASH).toHaveLength(64);
    expect(shortHash(HASH)).toBe("a3f1c0d2");
    expect(shortHash(HASH, 12)).toBe("a3f1c0d2e4b5");
    expect(shortHash("  abcdef  ")).toBe("abcdef");
    expect(shortHash("short")).toBe("short");
    expect(shortHash("")).toBe("");
  });

  it("clips nullable ids for table cells and keeps nulls empty", () => {
    expect(shortId("3f1c5f8e-1f2a-4c3d-9e4f-5a6b7c8d9e0f")).toBe("3f1c5f8e");
    expect(shortId(null)).toBe("");
    expect(shortId(undefined)).toBe("");
    expect(shortId("team-1", 10)).toBe("team-1");
  });

  it("normalises free-text filters into optional API parameters", () => {
    expect(trimmedParam("  experiment  ", 80)).toBe("experiment");
    expect(trimmedParam("   ", 80)).toBeUndefined();
    expect(trimmedParam("", 80)).toBeUndefined();
    expect(trimmedParam("x".repeat(120), 80)).toHaveLength(80);
    expect(entityFilterParam(" strategy ")).toBe("strategy");
    expect(entityFilterParam("")).toBeUndefined();
  });

  it("converts page indexes into offsets defensively", () => {
    expect(pageOffset(0, 25)).toBe(0);
    expect(pageOffset(2, 25)).toBe(50);
    expect(pageOffset(-3, 25)).toBe(0);
    expect(pageOffset(Number.NaN, 25)).toBe(0);
    expect(pageOffset(1.9, 25)).toBe(25);
    expect(pageOffset(2, 0)).toBe(0);
  });

  it("only asks for another page when the current page is full", () => {
    expect(hasNextPage(25, 25)).toBe(true);
    expect(hasNextPage(24, 25)).toBe(false);
    expect(hasNextPage(0, 0)).toBe(false);
    expect(hasNextPage(30, 30)).toBe(true);
  });

  it("pretty-prints JSON columns and never throws on missing values", () => {
    expect(prettyJson({ seed: 0, folds: 6 })).toBe('{\n  "seed": 0,\n  "folds": 6\n}');
    expect(prettyJson(null)).toBe("null");
    expect(prettyJson(undefined)).toBe("null");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(prettyJson(circular)).toBe("null");
  });

  it("formats ISO timestamps per locale and passes invalid values through", () => {
    expect(formatTimestamp("2026-12-04T03:04:05.000Z", "en")).toMatch(/2026/);
    expect(formatTimestamp("2026-12-04T03:04:05.000Z", "zh")).toMatch(/2026/);
    expect(formatTimestamp("not-a-date", "zh")).toBe("not-a-date");
    expect(formatTimestamp("", "en")).toBe("");
  });

  it("resolves every dynamic lifecycle/cause key to copy that exists", () => {
    for (const state of STATES) {
      const key = strategyStateKey(state);
      expect(key, state).not.toBe("ledger.strategy.card.state");
      expect(key in zh, state).toBe(true);
    }
    for (const reason of REASONS) {
      const key = graveyardReasonKey(reason);
      expect(key, reason).not.toBe("ledger.strategy.graveyard.columns.reasonCode");
      expect(key in zh, reason).toBe(true);
    }
    expect(strategyStateKey("unknown")).toBe("ledger.strategy.card.state");
    expect(graveyardReasonKey("unknown")).toBe("ledger.strategy.graveyard.columns.reasonCode");
  });

  it("maps lifecycle states onto badge tones", () => {
    expect(strategyStateTone("draft")).toBe("outline");
    expect(strategyStateTone("probation")).toBe("accent");
    expect(strategyStateTone("active")).toBe("up");
    expect(strategyStateTone("weighted")).toBe("accent");
    expect(strategyStateTone("retired")).toBe("down");
    expect(strategyStateTone("unknown")).toBe("neutral");
  });
});
