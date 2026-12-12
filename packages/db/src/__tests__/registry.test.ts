import { createHash } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import {
  canonicalJson,
  computeConfigHash,
  getByRunId,
  listRegistry,
  normalizeDataAsOf,
  registerExperiment,
} from "../repositories/registry";
import { createExperiment, createHypothesis } from "../repositories/research";
import { experimentRegistry } from "../schema/experiment_registry";

/**
 * Integration tests for the reproducibility registry against a real migrated
 * in-memory SQLite database. No mocks: the point is to prove the canonical hash,
 * the unique `(config_hash, data_as_of, seed)` contract and the idempotent
 * registration actually hold at the database level.
 */

const CONFIG = {
  symbol: "600519.SH",
  fastPeriods: [5, 10],
  slowPeriods: [20, 30],
  folds: 4,
  capital: 1_000_000,
  calibrate: true,
};

function baseInput(overrides: Partial<Parameters<typeof registerExperiment>[1]> = {}) {
  return {
    runId: "trial:run-0001",
    codeVersion: "0.1.0-test",
    dataAsOf: "2026-12-01",
    universeSnapshot: { symbols: ["600519.SH"], market: "cn" },
    config: { ...CONFIG },
    ...overrides,
  };
}

describe("experiment registry", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  async function rowCount(): Promise<number> {
    const [row] = await db.select({ value: count() }).from(experimentRegistry);
    return Number(row?.value ?? 0);
  }

  it("registers a run and returns the canonical hash of its configuration", async () => {
    const { entry, created } = await registerExperiment(db, baseInput());

    expect(created).toBe(true);
    expect(entry.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(entry.runId).toBe("trial:run-0001");
    expect(entry.codeVersion).toBe("0.1.0-test");
    expect(entry.dataAsOf).toBe("2026-12-01");
    expect(entry.seed).toBe(0);
    expect(entry.hypothesisId).toBeNull();
    expect(entry.experimentId).toBeNull();
    expect(entry.config).toEqual(CONFIG);
    expect(entry.universeSnapshot).toEqual({ symbols: ["600519.SH"], market: "cn" });
    expect(entry.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // The stored hash really is sha256 over canonical JSON.
    expect(entry.configHash).toBe(createHash("sha256").update(canonicalJson(CONFIG)).digest("hex"));
    expect(entry.configHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hashes independently of object key order", () => {
    const forward = { a: 1, b: { x: 2, y: [3, 4] }, c: "z" };
    const backward = { c: "z", b: { y: [3, 4], x: 2 }, a: 1 };
    expect(canonicalJson(forward)).toBe(canonicalJson(backward));
    expect(computeConfigHash(forward)).toBe(computeConfigHash(backward));
    // Array order is data, so it must change the hash.
    expect(computeConfigHash({ values: [1, 2] })).not.toBe(computeConfigHash({ values: [2, 1] }));
    // A different single value changes the hash.
    expect(computeConfigHash({ a: 1 })).not.toBe(computeConfigHash({ a: 2 }));
  });

  it("treats the (configHash, dataAsOf, seed) triple as the content address", async () => {
    const before = await rowCount();
    const first = await registerExperiment(db, baseInput());

    // Same configuration, different caller-minted run id: deduplicated.
    const duplicate = await registerExperiment(db, baseInput({ runId: "trial:run-0002" }));
    expect(duplicate.created).toBe(false);
    expect(duplicate.entry.id).toBe(first.entry.id);
    expect(duplicate.entry.runId).toBe("trial:run-0001");
    expect(await rowCount()).toBe(before);

    // Different seed: a genuinely different run.
    const seeded = await registerExperiment(db, baseInput({ runId: "trial:run-0003", seed: 7 }));
    expect(seeded.created).toBe(true);
    expect(seeded.entry.seed).toBe(7);
    expect(seeded.entry.configHash).toBe(first.entry.configHash);

    // Different data cut-off: a new row even with the same config.
    const refreshed = await registerExperiment(
      db,
      baseInput({ runId: "trial:run-0004", dataAsOf: "2026-12-02" }),
    );
    expect(refreshed.created).toBe(true);
    expect(refreshed.entry.dataAsOf).toBe("2026-12-02");
    expect(await rowCount()).toBe(before + 2);
  });

  it("accepts an explicit configHash and a date-time dataAsOf", async () => {
    const configHash = "a".repeat(64);
    const { entry } = await registerExperiment(
      db,
      baseInput({
        runId: "trial:external-1",
        configHash,
        dataAsOf: "2026-11-30T09:30:00.000Z",
        config: { external: true },
      }),
    );
    expect(entry.configHash).toBe(configHash);
    expect(entry.dataAsOf).toBe("2026-11-30");
  });

  it("finds a registration by run id", async () => {
    const { entry } = await registerExperiment(
      db,
      baseInput({ runId: "trial:lookup-1", dataAsOf: "2026-11-15", config: { lookup: true } }),
    );
    await expect(getByRunId(db, "trial:lookup-1")).resolves.toEqual(entry);
    await expect(getByRunId(db, "trial:missing")).resolves.toBeNull();
  });

  it("rejects a duplicate runId with a different content address", async () => {
    await registerExperiment(
      db,
      baseInput({ runId: "trial:unique-run", dataAsOf: "2026-11-16", config: { unique: true } }),
    );
    await expect(
      registerExperiment(
        db,
        baseInput({ runId: "trial:unique-run", dataAsOf: "2020-01-02", config: { other: 1 } }),
      ),
    ).rejects.toThrow();
  });

  it("lists newest first and filters by experiment and hypothesis", async () => {
    const hypothesis = await createHypothesis(db, {
      title: "Registry filter hypothesis",
      economicClaim: "Trend persistence exists in A-share large caps.",
      dependentVariable: "forward 20-day return",
      predictors: ["sma20"],
      sampleFrom: "2020-01-01",
      sampleTo: "2026-12-01",
      nullHypothesis: "No trend persistence after costs.",
      economicStory: "Institutional flow makes trends persist.",
    });
    const experiment = await createExperiment(db, {
      hypothesisId: hypothesis.id,
      strategySpec: {
        kind: "sma_cross",
        symbol: "600519.SH",
        interval: "1d",
        fast: 20,
        slow: 60,
        market: "cn",
        lotSize: 100,
        priceLimitPct: 0.1,
      },
      splitConfig: { folds: 4, embargo: 3, horizon: 1 },
      costModel: { feeBps: 5, slippageBps: 2 },
    });

    const linked = await registerExperiment(
      db,
      baseInput({
        runId: "trial:linked-1",
        hypothesisId: hypothesis.id,
        experimentId: experiment.id,
        dataAsOf: "2026-12-03",
        config: { linked: true },
      }),
    );
    expect(linked.entry.experimentId).toBe(experiment.id);

    const byExperiment = await listRegistry(db, { experimentId: experiment.id });
    expect(byExperiment.map((row) => row.id)).toEqual([linked.entry.id]);

    const byHypothesis = await listRegistry(db, { hypothesisId: hypothesis.id });
    expect(byHypothesis.map((row) => row.id)).toEqual([linked.entry.id]);

    await expect(
      listRegistry(db, { experimentId: "00000000-0000-0000-0000-000000000000" }),
    ).resolves.toEqual([]);

    const all = await listRegistry(db, { limit: 100 });
    expect(all.length).toBeGreaterThan(1);
    const timestamps = all.map((row) => Date.parse(row.createdAt));
    expect([...timestamps].sort((left, right) => right - left)).toEqual(timestamps);

    const page = await listRegistry(db, { limit: 2, offset: 1 });
    expect(page.map((row) => row.id)).toEqual(all.slice(1, 3).map((row) => row.id));
  });

  it("normalises data cut-offs and rejects unrepresentable configs", async () => {
    expect(normalizeDataAsOf("2026-12-01")).toBe("2026-12-01");
    expect(normalizeDataAsOf(" 2026-12-01T15:00:00Z ")).toBe("2026-12-01");
    expect(() => normalizeDataAsOf("12/01/2026")).toThrow(/dataAsOf/);

    await expect(
      registerExperiment(db, { ...baseInput({ runId: "trial:bad-config" }), config: [] as never }),
    ).rejects.toThrow(/config must be a JSON object/);

    await expect(
      registerExperiment(db, {
        ...baseInput({ runId: "trial:cycle" }),
        config: (() => {
          const cyclic: Record<string, unknown> = {};
          cyclic.self = cyclic;
          return cyclic;
        })(),
      }),
    ).rejects.toThrow();
  });

  it("reads back a registration unchanged and exposes no mutation path", async () => {
    const { entry } = await registerExperiment(db, baseInput({ runId: "trial:immutable-1" }));
    const [row] = await db
      .select()
      .from(experimentRegistry)
      .where(eq(experimentRegistry.id, entry.id));
    expect(row?.configHash).toBe(computeConfigHash(CONFIG));

    // The registry is evidence: the repository exports reads plus one idempotent
    // write, never an update/delete of a registered run.
    const repository = await import("../repositories/registry");
    expect(
      Object.keys(repository)
        .filter((key) => key !== "default")
        .sort(),
    ).toEqual(
      [
        "canonicalJson",
        "computeConfigHash",
        "getByRunId",
        "listRegistry",
        "normalizeDataAsOf",
        "registerExperiment",
      ].sort(),
    );
  });
});
