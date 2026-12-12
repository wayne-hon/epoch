import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import {
  buryStrategy,
  getStrategy,
  InvalidStrategyTransitionError,
  listGraveyard,
  STRATEGY_TRANSITIONS,
  StrategyNotFoundError,
  transitionStrategy,
} from "../repositories/strategy";
import { type StrategyState, strategyGraveyard } from "../schema/strategy";

/**
 * Integration tests for the strategy lifecycle.
 *
 * The state machine is the subject: legal transitions bump `version`, illegal
 * ones throw and leave the row untouched, `retired` is terminal, and the
 * graveyard deduplicates by `(strategyId, reasonCode)`.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("strategy lifecycle", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("creates a strategy on its first transition to draft", async () => {
    const created = await transitionStrategy(db, "sma-cross-v1", "draft", {
      reason: "first implementation",
    });

    expect(created.strategyId).toBe("sma-cross-v1");
    expect(created.state).toBe("draft");
    expect(created.version).toBe(1);
    expect(created.reason).toBe("first implementation");
    expect(created.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    await expect(getStrategy(db, "sma-cross-v1")).resolves.toEqual(created);
  });

  it("walks draft -> probation -> active -> weighted, bumping the version", async () => {
    await transitionStrategy(db, "lifecycle", "draft");

    const probation = await transitionStrategy(db, "lifecycle", "probation", {
      reason: "paper trading",
    });
    expect(probation.state).toBe("probation");
    expect(probation.version).toBe(2);
    expect(probation.reason).toBe("paper trading");

    const active = await transitionStrategy(db, "lifecycle", "active");
    expect(active.state).toBe("active");
    expect(active.version).toBe(3);
    // Omitted reason clears the previous note: the row describes *now*.
    expect(active.reason).toBeNull();

    const weighted = await transitionStrategy(db, "lifecycle", "weighted", {
      reason: "core allocation",
    });
    expect(weighted.state).toBe("weighted");
    expect(weighted.version).toBe(4);
  });

  it("allows de-risking from weighted back to active/probation", async () => {
    const backToActive = await transitionStrategy(db, "de-risk", "draft");
    expect(backToActive.version).toBe(1);
    await transitionStrategy(db, "de-risk", "probation");
    await transitionStrategy(db, "de-risk", "active");
    await transitionStrategy(db, "de-risk", "weighted");

    const active = await transitionStrategy(db, "de-risk", "active", { reason: "de-weight" });
    expect(active.state).toBe("active");
    expect(active.version).toBe(5);

    const probation = await transitionStrategy(db, "de-risk", "probation");
    expect(probation.state).toBe("probation");
    expect(probation.version).toBe(6);
  });

  it("rejects an illegal transition without writing anything", async () => {
    const created = await transitionStrategy(db, "illegal", "draft");

    await expect(transitionStrategy(db, "illegal", "weighted")).rejects.toBeInstanceOf(
      InvalidStrategyTransitionError,
    );
    try {
      await transitionStrategy(db, "illegal", "weighted");
    } catch (error) {
      const transition = error as InvalidStrategyTransitionError;
      expect(transition.strategyId).toBe("illegal");
      expect(transition.from).toBe("draft");
      expect(transition.to).toBe("weighted");
      expect(transition.allowed).toEqual(STRATEGY_TRANSITIONS.draft);
    }

    // Still exactly where it was.
    await expect(getStrategy(db, "illegal")).resolves.toEqual(created);
  });

  it("treats retired as terminal", async () => {
    await transitionStrategy(db, "dead", "draft");
    const retired = await transitionStrategy(db, "dead", "retired", { reason: "cost killed it" });
    expect(retired.state).toBe("retired");
    expect(retired.version).toBe(2);
    expect(STRATEGY_TRANSITIONS.retired).toEqual([]);

    await expect(transitionStrategy(db, "dead", "active")).rejects.toBeInstanceOf(
      InvalidStrategyTransitionError,
    );
    await expect(getStrategy(db, "dead")).resolves.toEqual(retired);
  });

  it("refuses to start an unknown strategy in a non-draft state", async () => {
    await expect(transitionStrategy(db, "ghost", "active")).rejects.toBeInstanceOf(
      StrategyNotFoundError,
    );
    await expect(getStrategy(db, "ghost")).resolves.toBeNull();
  });

  it("rejects unknown target states even when TypeScript is bypassed", async () => {
    await expect(transitionStrategy(db, "bypassed", "exploded" as StrategyState)).rejects.toThrow(
      /Unknown strategy state/,
    );
  });

  it("buries a strategy once per reason code", async () => {
    await transitionStrategy(db, "graveyard-target", "draft");
    await transitionStrategy(db, "graveyard-target", "retired", { reason: "data revision" });

    const first = await buryStrategy(db, {
      strategyId: "graveyard-target",
      reasonCode: "data",
      evidence: "2026 backfill changed the sign of the edge",
    });
    expect(first.created).toBe(true);
    expect(first.burial.strategyId).toBe("graveyard-target");
    expect(first.burial.reasonCode).toBe("data");
    expect(first.burial.evidence).toContain("2026 backfill");
    expect(first.burial.retiredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const duplicate = await buryStrategy(db, {
      strategyId: "graveyard-target",
      reasonCode: "data",
      evidence: "same finding, different analyst",
    });
    expect(duplicate.created).toBe(false);
    expect(duplicate.burial.retiredAt).toBe(first.burial.retiredAt);

    // A different cause is a separate row: strategies can die twice.
    const secondCause = await buryStrategy(db, {
      strategyId: "graveyard-target",
      reasonCode: "cost",
      evidence: "A-share stamp duty flattening removed the edge",
    });
    expect(secondCause.created).toBe(true);

    const all = await listGraveyard(db, { limit: 100 });
    const forTarget = all.filter((entry) => entry.strategyId === "graveyard-target");
    expect(forTarget.map((entry) => entry.reasonCode).sort()).toEqual(["cost", "data"]);
  });

  it("does not mutate the lifecycle when burying", async () => {
    await transitionStrategy(db, "no-mutation", "draft");
    await buryStrategy(db, {
      strategyId: "no-mutation",
      reasonCode: "luck",
      evidence: "outcome was variance, not skill",
    });
    const lifecycle = await getStrategy(db, "no-mutation");
    expect(lifecycle?.state).toBe("draft");
    expect(lifecycle?.version).toBe(1);
  });

  it("rejects an empty evidence note and lists the graveyard newest first", async () => {
    await expect(
      buryStrategy(db, { strategyId: "empty-evidence", reasonCode: "logic", evidence: "  " }),
    ).rejects.toThrow(/evidence/);

    await sleep(3);
    await buryStrategy(db, {
      strategyId: "ordering-a",
      reasonCode: "logic",
      evidence: "lookahead in the signal",
    });
    await sleep(3);
    await buryStrategy(db, {
      strategyId: "ordering-b",
      reasonCode: "luck",
      evidence: "one lucky quarter",
    });

    const entries = await listGraveyard(db, { limit: 100 });
    const ordering = entries
      .filter((entry) => entry.strategyId.startsWith("ordering-"))
      .map((entry) => entry.strategyId);
    expect(ordering).toEqual(["ordering-b", "ordering-a"]);

    const page = await listGraveyard(db, { limit: 1, offset: 0 });
    expect(page).toHaveLength(1);
    expect(page[0]?.retiredAt).toBe(entries[0]?.retiredAt);

    // The graveyard table really holds one row per (strategy, reason).
    const rows = await db.select().from(strategyGraveyard);
    const keys = rows.map((row) => `${row.strategyId}:${row.reasonCode}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
