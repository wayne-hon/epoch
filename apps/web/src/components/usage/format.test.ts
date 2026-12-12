import { describe, expect, it } from "vitest";
import { zh } from "@/lib/i18n/dictionaries/zh";
import { parseAgentBudget, parseAgentUsage } from "@/lib/queries";
import {
  budgetExhausted,
  budgetRatio,
  budgetTone,
  compactTokens,
  estimateKey,
  estimateTone,
  formatTokens,
  parseTimestamp,
  recentEvents,
  roleLabelKey,
  roleRows,
  sharePercent,
  usageBreakdown,
  usageErrorDetailKey,
  usageSourceKey,
} from "./format";

describe("usage presentation helpers", () => {
  it("maps known roles onto translated labels and leaves unknown roles raw", () => {
    expect(roleLabelKey("assistant")).toBe("usage.role.assistant");
    expect(roleLabelKey("proposer")).toBe("usage.role.proposer");
    expect(roleLabelKey("portfolioManager")).toBe("usage.role.portfolioManager");
    expect(roleLabelKey("some-new-role")).toBeNull();
    expect(roleLabelKey("")).toBeNull();
  });

  it("labels measurements and tones without pretending an estimate is measured", () => {
    expect(estimateKey(true)).toBe("usage.estimate.estimated");
    expect(estimateKey(false)).toBe("usage.estimate.measured");
    expect(estimateTone(false)).toBe("up");
    expect(estimateTone(true)).toBe("outline");
  });

  it("formats tokens, compact tokens and shares without inventing values", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(1_234_567)).toBe("1,234,567");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(null)).toBe("—");
    expect(formatTokens(Number.NaN)).toBe("—");
    expect(formatTokens(-1)).toBe("—");

    expect(compactTokens(999)).toBe("999");
    expect(compactTokens(1_234)).toBe("1.2K");
    expect(compactTokens(123_456)).toBe("123K");
    expect(compactTokens(1_234_567)).toBe("1.2M");
    expect(compactTokens(1_234_567_890)).toBe("1.2B");
    expect(compactTokens(undefined)).toBe("—");

    expect(sharePercent(0.1234)).toBe("12.3%");
    expect(sharePercent(0.2, 0)).toBe("20%");
    expect(sharePercent(1)).toBe("100.0%");
    expect(sharePercent(null)).toBe("—");
    expect(sharePercent(Number.NaN)).toBe("—");
  });

  it("parses timestamps defensively for the tables", () => {
    expect(parseTimestamp("2026-01-02T03:04:05.000Z")).toBe(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(parseTimestamp("not-a-date")).toBeNull();
    expect(parseTimestamp("")).toBeNull();
    expect(parseTimestamp(null)).toBeNull();
  });
});

describe("usage breakdown", () => {
  it("returns empty totals when there is no report", () => {
    expect(usageBreakdown(null)).toEqual({ total: 0, real: 0, estimated: 0, source: "sessions" });
  });

  it("prefers an explicit API split over every fallback", () => {
    const breakdown = usageBreakdown({
      sessions: [{ id: "s", title: "t", model: "m", used: 999, estimated: false, updatedAt: "" }],
      totals: { total: 100, estimated: false, real: 60, estimatedTokens: 40 },
      byRole: [{ role: "critic", calls: 1, tokens: 500, real: 300, estimated: 200 }],
      events: null,
    });
    expect(breakdown).toEqual({ total: 100, real: 60, estimated: 40, source: "api" });
  });

  it("falls back to role sums when the API totals carry no split", () => {
    const breakdown = usageBreakdown({
      sessions: [{ id: "s", title: "t", model: "m", used: 900, estimated: false, updatedAt: "" }],
      totals: { total: 900, estimated: false, real: null, estimatedTokens: null },
      byRole: [
        { role: "proposer", calls: 2, tokens: 600, real: 500, estimated: 100 },
        { role: "critic", calls: 1, tokens: 300, real: 0, estimated: 300 },
      ],
      events: null,
    });
    expect(breakdown).toEqual({ total: 900, real: 500, estimated: 400, source: "roles" });
  });

  it("ignores an empty role split and charges sessions by their estimated flag", () => {
    const breakdown = usageBreakdown({
      sessions: [
        { id: "a", title: "a", model: "m", used: 100, estimated: false, updatedAt: "" },
        { id: "b", title: "b", model: "m", used: 40, estimated: true, updatedAt: "" },
      ],
      totals: { total: 140, estimated: true, real: null, estimatedTokens: null },
      byRole: [],
      events: null,
    });
    expect(breakdown).toEqual({ total: 140, real: 100, estimated: 40, source: "sessions" });
  });

  it("uses role tokens when the API total is zero", () => {
    const breakdown = usageBreakdown({
      sessions: [],
      totals: { total: 0, estimated: false, real: null, estimatedTokens: null },
      byRole: [{ role: "critic", calls: 1, tokens: 30, real: 10, estimated: 20 }],
      events: null,
    });
    expect(breakdown).toEqual({ total: 30, real: 10, estimated: 20, source: "roles" });
  });

  it("never lets the session replay under-report attributed team spend", () => {
    const breakdown = usageBreakdown({
      sessions: [],
      totals: { total: 100, estimated: false, real: null, estimatedTokens: null },
      byRole: [
        { role: "proposer", calls: 1, tokens: 120, real: 100, estimated: 20 },
        { role: "critic", calls: 1, tokens: 180, real: 0, estimated: 180 },
      ],
      events: null,
    });
    expect(breakdown).toEqual({ total: 300, real: 100, estimated: 200, source: "roles" });
  });

  it("maps every provenance onto copy that exists", () => {
    for (const source of ["api", "roles", "sessions"] as const) {
      expect(usageSourceKey(source) in zh).toBe(true);
    }
  });
});

describe("usage role rows", () => {
  const REPORT = {
    sessions: [],
    totals: { total: 1000, estimated: false, real: null, estimatedTokens: null },
    byRole: [
      { role: "critic", calls: 1, tokens: 100, real: 40, estimated: 60 },
      { role: "proposer", calls: 3, tokens: 900, real: 800, estimated: 100 },
      { role: "empty", calls: 0, tokens: 0, real: 0, estimated: 0 },
    ],
    events: null,
  };

  it("returns null when the deployed API has no role attribution", () => {
    expect(roleRows({ ...REPORT, byRole: null })).toBeNull();
    expect(roleRows(null)).toBeNull();
  });

  it("sorts by spend, computes shares and keeps zero-token roles", () => {
    const rows = roleRows(REPORT) ?? [];
    expect(rows.map((row) => row.role)).toEqual(["proposer", "critic", "empty"]);
    expect(rows[0]?.tokenShare).toBeCloseTo(0.9, 10);
    expect(rows[0]?.estimatedShare).toBeCloseTo(1 / 9, 10);
    expect(rows[1]?.tokenShare).toBeCloseTo(0.1, 10);
    expect(rows[1]?.estimatedShare).toBeCloseTo(0.6, 10);
    expect(rows[2]).toMatchObject({ tokenShare: 0, estimatedShare: null });
  });

  it("returns an empty list (not null) for an empty attribution object", () => {
    expect(roleRows({ ...REPORT, byRole: [] })).toEqual([]);
  });

  it("maps every known role onto copy that exists", () => {
    for (const role of [
      "assistant",
      "user",
      "tool",
      "system",
      "proposer",
      "implementer",
      "critic",
      "replicator",
      "factChecker",
      "portfolioManager",
    ]) {
      const key = roleLabelKey(role);
      expect(key).not.toBeNull();
      expect(key && key in zh, role).toBe(true);
    }
  });
});

describe("usage budget presentation", () => {
  it("treats an unlimited (limit 0) budget as neutral, not as exhausted", () => {
    const budget = { limit: 0, used: 12_000, remaining: null, estimated: true };
    expect(budgetRatio(budget)).toBeNull();
    expect(budgetTone(budget)).toBe("outline");
    expect(budgetExhausted(budget)).toBe(false);
  });

  it("maps consumption onto tones", () => {
    const at = (used: number) => ({ limit: 100, used, remaining: 100 - used, estimated: false });
    expect(budgetTone(at(10))).toBe("up");
    expect(budgetTone(at(85))).toBe("accent");
    expect(budgetTone(at(100))).toBe("down");
    expect(budgetTone(at(120))).toBe("down");
    expect(budgetExhausted(at(99))).toBe(false);
    expect(budgetExhausted(at(100))).toBe(true);
    expect(budgetRatio(at(25))).toBeCloseTo(0.25, 10);
  });

  it("classifies a failed usage read", () => {
    expect(usageErrorDetailKey(503)).toBe("usage.error.unavailable");
    expect(usageErrorDetailKey(401)).toBe("usage.signIn.body");
    expect(usageErrorDetailKey(500)).toBeNull();
    expect(usageErrorDetailKey(null)).toBeNull();
    const unavailableKey = usageErrorDetailKey(503);
    expect(unavailableKey).not.toBeNull();
    expect(unavailableKey !== null && unavailableKey in zh).toBe(true);
  });
});

describe("usage wire parsing", () => {
  it("reads the current contract (sessions + totals) and marks extensions absent", () => {
    const report = parseAgentUsage({
      sessions: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          title: "SMA study",
          model: "epoch-mock",
          used: 1234,
          estimated: true,
          updatedAt: "2026-01-02T03:04:05.000Z",
        },
      ],
      totals: { used: 1234, estimated: true },
    });
    expect(report.sessions).toHaveLength(1);
    expect(report.sessions[0]).toMatchObject({ used: 1234, estimated: true });
    expect(report.totals).toEqual({
      total: 1234,
      estimated: true,
      real: null,
      estimatedTokens: null,
    });
    expect(report.byRole).toBeNull();
    expect(report.events).toBeNull();
  });

  it("reads the extended contract when the API grows byRole / events", () => {
    const report = parseAgentUsage({
      sessions: [],
      totals: { used: 300, estimated: false, real: 200, estimatedTokens: 100 },
      byRole: {
        proposer: { tokens: 200, real: 150, estimated: 50, calls: 2 },
        critic: { tokens: 100, real: 50, estimated: 50, calls: 1 },
      },
      events: [
        {
          role: "proposer",
          model: "epoch-mock",
          tokens: 120,
          estimated: false,
          createdAt: "2026-01-02T03:04:05.000Z",
        },
      ],
    });
    expect(report.totals).toEqual({
      total: 300,
      estimated: false,
      real: 200,
      estimatedTokens: 100,
    });
    expect(report.byRole).toEqual([
      { role: "proposer", calls: 2, tokens: 200, real: 150, estimated: 50 },
      { role: "critic", calls: 1, tokens: 100, real: 50, estimated: 50 },
    ]);
    expect(report.events).toEqual([
      {
        role: "proposer",
        model: "epoch-mock",
        tokens: 120,
        estimated: false,
        createdAt: "2026-01-02T03:04:05.000Z",
      },
    ]);
  });

  it("drops malformed rows and never throws on a partial payload", () => {
    expect(parseAgentUsage(null)).toEqual({
      sessions: [],
      totals: { total: 0, estimated: false, real: null, estimatedTokens: null },
      byRole: null,
      events: null,
    });

    const report = parseAgentUsage({
      sessions: [
        null,
        { id: "x" },
        { id: "id", title: "t", model: "m", used: -1, updatedAt: "now" },
        { id: "id", title: "t", model: "m", used: 10, updatedAt: "2026-01-01T00:00:00.000Z" },
        "nope",
      ],
      totals: { used: "many" },
      byRole: { critic: { calls: 2 } },
      events: [null, { role: "tool" }, { role: "tool", tokens: 5 }],
    });
    expect(report.sessions.map((row) => row.id)).toEqual(["id"]);
    expect(report.totals.total).toBe(10);
    expect(report.byRole).toEqual([{ role: "critic", calls: 2, tokens: 0, real: 0, estimated: 0 }]);
    expect(report.events).toEqual([
      { role: "tool", model: "", tokens: 5, estimated: false, createdAt: "" },
    ]);
  });

  it("keeps an empty event list distinct from a missing one", () => {
    const report = parseAgentUsage({ events: [], byRole: {} });
    expect(report.events).toEqual([]);
    expect(report.byRole).toEqual([]);
  });

  it("reads a light list of events capped to the newest 20", () => {
    const events = Array.from({ length: 25 }, (_, index) => ({
      role: "critic",
      model: "m",
      tokens: index,
      estimated: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    }));
    expect(recentEvents(events)).toHaveLength(20);
    expect(recentEvents(events, 3)).toHaveLength(3);
    expect(recentEvents(null)).toEqual([]);
    expect(recentEvents(events, -1)).toEqual([]);
  });
});

describe("agent budget wire parsing", () => {
  it("reads the budget view and preserves the unlimited sentinel", () => {
    expect(parseAgentBudget({ limit: 0, used: 5, remaining: null, estimated: false })).toEqual({
      limit: 0,
      used: 5,
      remaining: null,
      estimated: false,
    });
    expect(parseAgentBudget({ limit: 100, used: 40, remaining: 60, estimated: true })).toEqual({
      limit: 100,
      used: 40,
      remaining: 60,
      estimated: true,
    });
  });

  it("returns null rather than guessing on a malformed budget", () => {
    expect(parseAgentBudget(null)).toBeNull();
    expect(parseAgentBudget({ limit: "0", used: 1 })).toBeNull();
    expect(parseAgentBudget({ used: 1 })).toBeNull();
  });
});
