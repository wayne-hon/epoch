import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import { createPaperAccount } from "../repositories/paper";
import {
  getLatestStrategyGate,
  getLatestStrategyGates,
  listStrategyGates,
  type StrategyGateMetrics,
  upsertStrategyGate,
} from "../repositories/strategy-gates";
import { paperAccounts } from "../schema/paper";

/**
 * Integration tests for the strategy-scoped gate ledger.
 *
 * The subject is the *persistence contract* of GATE 02/03 evidence: a verdict is
 * stored against the strategy that the paper account tracks, same-day
 * evaluations replace in place, a later day appends, and reads return null
 * instead of inventing a verdict that was never written.
 */

const DAY_MS = 86_400_000;
const START = Date.UTC(2026, 0, 1);

const METRICS: StrategyGateMetrics = {
  days: 60,
  cumulativeReturn: 0.12,
  maxDrawdown: 0.08,
  dailyWinRate: 0.6,
  averageTurnover: 0.02,
  backtestDeviation: 0.03,
};

const CHECKS = [
  { label: "模拟盘交易日", passed: true, value: 60, threshold: 60, unit: "days" as const },
  { label: "累计收益", passed: true, value: 0.12, threshold: 0, unit: "percent" as const },
];

function at(dayOffset: number, hour = 9): Date {
  return new Date(START + dayOffset * DAY_MS + hour * 3_600_000);
}

describe("strategy gate ledger", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("stores a passed verdict against the account's strategy", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "sma-cross-v1",
      name: "600519 paper",
      initialCapital: 1_000_000,
    });

    const record = await upsertStrategyGate(db, {
      accountId: account.id,
      gate: "paper",
      status: "passed",
      metrics: METRICS,
      checks: CHECKS,
      reasons: [],
      evaluatedAt: at(0),
    });

    expect(record).not.toBeNull();
    expect(record!.strategyId).toBe("sma-cross-v1");
    expect(record!.accountId).toBe(account.id);
    expect(record!.gate).toBe("paper");
    expect(record!.status).toBe("passed");
    expect(record!.metrics).toEqual(METRICS);
    expect(record!.checks).toEqual(CHECKS);
    expect(record!.reasons).toEqual([]);
    expect(record!.evaluatedDay).toBe("2026-01-01");
    expect(record!.evaluatedAt).toBe(at(0).toISOString());
    expect(record!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    await expect(getLatestStrategyGate(db, account.id, "paper")).resolves.toEqual(record);
    // A gate that was never evaluated reads as null, not as a fake verdict.
    await expect(getLatestStrategyGate(db, account.id, "small_capital")).resolves.toBeNull();
  });

  it("replaces a same-day re-evaluation in place (pending -> passed)", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "re-evaluated",
      name: "re-evaluated book",
      initialCapital: 1_000_000,
    });

    const pending = await upsertStrategyGate(db, {
      accountId: account.id,
      gate: "paper",
      status: "pending",
      metrics: { ...METRICS, days: 12, cumulativeReturn: null },
      checks: [{ label: "模拟盘交易日", passed: false, value: 12, threshold: 60, unit: "days" }],
      reasons: ["模拟盘仅有 12 个交易日"],
      evaluatedAt: at(0, 15),
    });
    expect(pending!.status).toBe("pending");

    // Same UTC day, later clock time: the verdict is corrected, not appended.
    const passed = await upsertStrategyGate(db, {
      accountId: account.id,
      gate: "paper",
      status: "passed",
      metrics: METRICS,
      checks: CHECKS,
      reasons: [],
      evaluatedAt: at(0, 23),
    });

    expect(passed!.id).toBe(pending!.id);
    expect(passed!.createdAt).toBe(pending!.createdAt);
    expect(passed!.status).toBe("passed");
    expect(passed!.evaluatedAt).toBe(at(0, 23).toISOString());

    const rows = await listStrategyGates(db, { accountId: account.id });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("passed");
  });

  it("appends a new day's verdict instead of overwriting the previous one", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "two-day",
      name: "two-day book",
      initialCapital: 1_000_000,
    });

    const first = await upsertStrategyGate(db, {
      accountId: account.id,
      gate: "paper",
      status: "pending",
      metrics: { ...METRICS, days: 30 },
      checks: CHECKS,
      reasons: ["数据不足"],
      evaluatedAt: at(0),
    });
    const second = await upsertStrategyGate(db, {
      accountId: account.id,
      gate: "paper",
      status: "passed",
      metrics: METRICS,
      checks: CHECKS,
      reasons: [],
      evaluatedAt: at(1),
    });

    expect(second!.id).not.toBe(first!.id);

    const rows = await listStrategyGates(db, { accountId: account.id });
    expect(rows).toHaveLength(2);
    // Newest first.
    expect(rows.map((row) => row.status)).toEqual(["passed", "pending"]);

    const latest = await getLatestStrategyGate(db, account.id, "paper");
    expect(latest!.id).toBe(second!.id);
    expect(latest!.evaluatedDay).toBe("2026-01-02");
  });

  it("returns both gates' latest verdicts and filters the strategy view", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "two-gates",
      name: "two-gates book",
      initialCapital: 1_000_000,
    });

    await upsertStrategyGate(db, {
      accountId: account.id,
      gate: "paper",
      status: "passed",
      metrics: METRICS,
      checks: CHECKS,
      reasons: [],
      evaluatedAt: at(3),
    });
    await upsertStrategyGate(db, {
      accountId: account.id,
      gate: "small_capital",
      status: "failed",
      metrics: { ...METRICS, maxDrawdown: 0.3 },
      checks: CHECKS,
      reasons: ["最大回撤 30.00% 超过 15.00% 的上限。"],
      evaluatedAt: at(3),
    });

    const latest = await getLatestStrategyGates(db, account.id);
    expect(latest.paper!.gate).toBe("paper");
    expect(latest.smallCapital!.gate).toBe("small_capital");
    expect(latest.smallCapital!.status).toBe("failed");
    expect(latest.smallCapital!.reasons).toHaveLength(1);

    const byStrategy = await listStrategyGates(db, { strategyId: "two-gates" });
    expect(byStrategy).toHaveLength(2);
    const onlySmallCapital = await listStrategyGates(db, {
      strategyId: "two-gates",
      gate: "small_capital",
    });
    expect(onlySmallCapital).toHaveLength(1);
  });

  it("returns null for an unknown account and removes evidence when the account is deleted", async () => {
    await expect(
      upsertStrategyGate(db, {
        accountId: "00000000-0000-4000-8000-000000000000",
        gate: "paper",
        status: "passed",
        metrics: METRICS,
        checks: CHECKS,
        reasons: [],
      }),
    ).resolves.toBeNull();

    const account = await createPaperAccount(db, {
      strategyId: "cascade",
      name: "cascade book",
      initialCapital: 1_000_000,
    });
    await upsertStrategyGate(db, {
      accountId: account.id,
      gate: "paper",
      status: "passed",
      metrics: METRICS,
      checks: CHECKS,
      reasons: [],
      evaluatedAt: at(0),
    });

    // `account_id` cascades: deleting the book removes its gate evidence.
    await db.delete(paperAccounts).where(eq(paperAccounts.id, account.id));
    await expect(listStrategyGates(db, { accountId: account.id })).resolves.toHaveLength(0);
  });

  it("rejects invalid verdicts before touching the database", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "validation",
      name: "validation book",
      initialCapital: 1_000_000,
    });

    await expect(
      upsertStrategyGate(db, {
        accountId: account.id,
        gate: "code" as never,
        status: "passed",
        metrics: METRICS,
        checks: CHECKS,
        reasons: [],
      }),
    ).rejects.toThrow(/Unknown strategy gate/);

    await expect(
      upsertStrategyGate(db, {
        accountId: account.id,
        gate: "paper",
        status: "maybe" as never,
        metrics: METRICS,
        checks: CHECKS,
        reasons: [],
      }),
    ).rejects.toThrow(/Unknown strategy gate status/);

    await expect(
      upsertStrategyGate(db, {
        accountId: account.id,
        gate: "paper",
        status: "passed",
        metrics: { ...METRICS, days: -1 },
        checks: CHECKS,
        reasons: [],
      }),
    ).rejects.toThrow(/metrics\.days/);

    await expect(
      upsertStrategyGate(db, {
        accountId: account.id,
        gate: "paper",
        status: "passed",
        metrics: METRICS,
        checks: CHECKS,
        reasons: [""],
      }),
    ).rejects.toThrow(/reasons/);

    await expect(listStrategyGates(db, { accountId: account.id })).resolves.toHaveLength(0);
  });
});
