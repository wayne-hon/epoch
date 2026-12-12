import type { CreateHypothesisInput, CreateTrialInput, Hypothesis } from "@epoch/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import {
  appendTrial,
  countTrials,
  createExperiment,
  createHypothesis,
  getExperiment,
  getHypothesis,
  getTrialHistoryStats,
  listExperiments,
  listGates,
  listHypotheses,
  listTrials,
  listTrialsByHypothesis,
  recordGate,
  setHypothesisStatus,
  updateExperimentStatus,
} from "../repositories/research";
import { researchTrials } from "../schema/research";

/**
 * Integration tests against a real migrated SQLite database (in memory).
 * No mocks: the point is to prove the schema, the unique index and the
 * transactional `seq` allocation actually work together.
 */

const BASE_HYPOTHESIS: CreateHypothesisInput = {
  title: "Baseline hypothesis",
  economicClaim:
    "In A-share large caps, low realised volatility predicts higher risk-adjusted returns.",
  dependentVariable: "forward 20-day excess return",
  predictors: ["realised_vol_20d", "turnover_20d"],
  sampleFrom: "2015-01-01",
  sampleTo: "2024-12-31",
  nullHypothesis: "Low realised volatility has no predictive power for forward excess returns.",
  economicStory:
    "Leverage-constrained investors overpay for lottery-like names, so the low-volatility leg earns a premium.",
};

function trialInput(seq: number): CreateTrialInput {
  return {
    params: { fast: 10 + seq, slow: 60 + seq, threshold: 0.5 * seq },
    metrics: {
      sharpe: 0.8 + seq / 100,
      dsr: 0.42,
      pbo: 0.17,
      netReturn: 0.11,
      maxDrawdown: -0.09,
    },
    outcome: seq === 3 ? "rejected" : "accepted",
    reason: seq === 3 ? "cost model erases edge in small-cap universe" : null,
  };
}

/** Trial whose recorded Sharpe is pinned, for deterministic hand-computed stats. */
function trialInputWithSharpe(sharpe: number): CreateTrialInput {
  const base = trialInput(1);
  return { ...base, metrics: { ...base.metrics, sharpe } };
}

describe("research ledger", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  async function makeHypothesis(title: string): Promise<Hypothesis> {
    return createHypothesis(db, { ...BASE_HYPOTHESIS, title });
  }

  async function makeExperiment(hypothesisId: string) {
    return createExperiment(db, {
      hypothesisId,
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
      splitConfig: { folds: 5, embargo: 10, horizon: 20 },
      costModel: { feeBps: 5, slippageBps: 2 },
    });
  }

  it("creates a hypothesis and persists the declaration before any experiment", async () => {
    const hypothesis = await makeHypothesis("Low volatility premium");

    expect(hypothesis.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(hypothesis.status).toBe("draft");
    expect(hypothesis.authorId).toBeNull();
    expect(hypothesis.predictors).toEqual(["realised_vol_20d", "turnover_20d"]);
    expect(hypothesis.sampleFrom).toBe("2015-01-01");
    expect(hypothesis.createdAt).toBeTruthy();

    await expect(getHypothesis(db, hypothesis.id)).resolves.toEqual(hypothesis);

    const approved = await setHypothesisStatus(db, hypothesis.id, "approved");
    expect(approved?.status).toBe("approved");

    const approvedList = await listHypotheses(db, { status: "approved" });
    expect(approvedList.map((row) => row.id)).toContain(hypothesis.id);

    const draftList = await listHypotheses(db, { status: "draft" });
    expect(draftList.map((row) => row.id)).not.toContain(hypothesis.id);
  });

  it("links experiments to a hypothesis and filters the list by hypothesis", async () => {
    const first = await makeHypothesis("Momentum in mid caps");
    const second = await makeHypothesis("Value in small caps");

    const experimentA = await makeExperiment(first.id);
    const experimentB = await makeExperiment(second.id);

    expect(experimentA.status).toBe("draft");
    expect(experimentA.trials).toBe(0);
    expect(experimentA.strategySpec.market).toBe("cn");
    expect(experimentA.splitConfig.folds).toBe(5);

    const filtered = await listExperiments(db, first.id);
    expect(filtered.map((row) => row.id)).toEqual([experimentA.id]);

    const all = await listExperiments(db);
    expect(all.map((row) => row.id)).toEqual(
      expect.arrayContaining([experimentA.id, experimentB.id]),
    );

    const validated = await updateExperimentStatus(db, experimentA.id, "validated");
    expect(validated?.status).toBe("validated");
    await expect(getExperiment(db, experimentA.id)).resolves.toMatchObject({ status: "validated" });
  });

  it("appends trials with a dense seq and keeps the trial count honest", async () => {
    const hypothesis = await makeHypothesis("Trial bookkeeping");
    const experiment = await makeExperiment(hypothesis.id);

    const firstTrial = await appendTrial(db, experiment.id, trialInput(1));
    expect(firstTrial.seq).toBe(1);
    expect(firstTrial.experimentId).toBe(experiment.id);

    await appendTrial(db, experiment.id, trialInput(2));
    const thirdTrial = await appendTrial(db, experiment.id, trialInput(3));
    expect(thirdTrial.seq).toBe(3);
    expect(thirdTrial.outcome).toBe("rejected");
    expect(thirdTrial.reason).toContain("cost model");

    const trials = await listTrials(db, experiment.id);
    expect(trials.map((trial) => trial.seq)).toEqual([1, 2, 3]);
    expect(await countTrials(db, experiment.id)).toBe(3);

    // The denormalised counter on the experiment is updated in the same
    // transaction, so DSR cannot silently under-count the search.
    const reloaded = await getExperiment(db, experiment.id);
    expect(reloaded?.trials).toBe(3);

    // Another experiment starts its own sequence at 1.
    const other = await makeExperiment(hypothesis.id);
    const otherFirst = await appendTrial(db, other.id, trialInput(1));
    expect(otherFirst.seq).toBe(1);
  });

  it("rejects a duplicate (experiment_id, seq) pair at the database level", async () => {
    const hypothesis = await makeHypothesis("Unique sequence guard");
    const experiment = await makeExperiment(hypothesis.id);
    await appendTrial(db, experiment.id, trialInput(1));

    const duplicate = db.insert(researchTrials).values({
      experimentId: experiment.id,
      seq: 1,
      params: {},
      metrics: { sharpe: 0, dsr: 0, pbo: 0, netReturn: 0, maxDrawdown: 0 },
      outcome: "aborted",
    });

    await expect(duplicate).rejects.toThrow();
    expect(await countTrials(db, experiment.id)).toBe(1);
  });

  it("records gate decisions with their checks and keeps pending gates pending", async () => {
    const hypothesis = await makeHypothesis("Gate audit trail");
    const experiment = await makeExperiment(hypothesis.id);

    const passed = await recordGate(db, {
      experimentId: experiment.id,
      gate: "paper",
      status: "passed",
      checks: [
        { name: "out-of-sample sharpe > 0.5", passed: true, detail: "0.71" },
        { name: "turnover < 40%/month", passed: true },
      ],
      decidedBy: "user-42",
      decidedAt: "2026-01-15T09:30:00.000Z",
      note: "Paper-traded for two months.",
    });

    expect(passed.id).toBeTruthy();
    expect(passed.gate).toBe("paper");
    expect(passed.checks).toHaveLength(2);
    expect(passed.checks[0]).toMatchObject({ name: "out-of-sample sharpe > 0.5", passed: true });

    await recordGate(db, { experimentId: experiment.id, gate: "code" });

    const gates = await listGates(db, experiment.id);
    expect(gates).toHaveLength(2);
    expect(gates.map((gate) => gate.gate).sort()).toEqual(["code", "paper"]);

    const pending = gates.find((gate) => gate.gate === "code");
    expect(pending?.status).toBe("pending");
    expect(pending?.checks).toEqual([]);
    expect(pending?.decidedBy).toBeNull();
  });

  it("aggregates trial history across experiments and measures annualised Sharpe dispersion", async () => {
    const hypothesis = await makeHypothesis("Cross-experiment DSR history");
    const noiseHypothesis = await makeHypothesis("Unrelated DSR history");
    const firstExperiment = await makeExperiment(hypothesis.id);
    const secondExperiment = await makeExperiment(hypothesis.id);

    // Interleaved experiments and deliberately non-monotonic Sharpes: a query
    // scoped to one experiment, or one that sorts by Sharpe, cannot pass.
    const registered = [
      { experimentId: firstExperiment.id, sharpe: 1.1 },
      { experimentId: secondExperiment.id, sharpe: 0.7 },
      { experimentId: firstExperiment.id, sharpe: 1.4 },
      { experimentId: secondExperiment.id, sharpe: 1.0 },
    ];
    for (const entry of registered) {
      await appendTrial(db, entry.experimentId, trialInputWithSharpe(entry.sharpe));
    }

    // Trials of another hypothesis must never leak into the history.
    const noiseExperiment = await makeExperiment(noiseHypothesis.id);
    await appendTrial(db, noiseExperiment.id, trialInputWithSharpe(9.9));
    await appendTrial(db, noiseExperiment.id, trialInputWithSharpe(8.8));

    const history = await listTrialsByHypothesis(db, hypothesis.id);
    expect(history).toHaveLength(4);
    expect(new Set(history.map((trial) => trial.experimentId))).toEqual(
      new Set([firstExperiment.id, secondExperiment.id]),
    );
    expect(history.map((trial) => trial.metrics.sharpe).sort((a, b) => a - b)).toEqual([
      0.7, 1.0, 1.1, 1.4,
    ]);
    // `createdAt` ascending, as promised by the repository contract.
    const timestamps = history.map((trial) => new Date(trial.createdAt).getTime());
    expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b));

    const stats = await getTrialHistoryStats(db, hypothesis.id);
    expect(stats.count).toBe(4);
    // Hand-computed: mean = (1.1 + 1.4 + 0.7 + 1.0) / 4 = 1.05;
    // deviations are ±0.05 and ±0.35, so the sample variance is
    // (0.0025 + 0.1225 + 0.1225 + 0.0025) / (4 - 1) = 0.08333… and the sample
    // standard deviation is 0.2886751345948129.
    expect(stats.sharpeStd).not.toBeNull();
    expect(stats.sharpeStd).toBeCloseTo(0.2886751345948129, 10);

    // The per-experiment view is intentionally narrower than the history.
    expect(await listTrials(db, firstExperiment.id)).toHaveLength(2);
    expect(await listTrials(db, secondExperiment.id)).toHaveLength(2);
  });

  it("returns null Sharpe dispersion until at least two trials exist", async () => {
    const hypothesis = await makeHypothesis("Single-trial DSR history");
    const experiment = await makeExperiment(hypothesis.id);

    await expect(getTrialHistoryStats(db, hypothesis.id)).resolves.toEqual({
      count: 0,
      sharpeStd: null,
    });
    await expect(listTrialsByHypothesis(db, hypothesis.id)).resolves.toEqual([]);

    await appendTrial(db, experiment.id, trialInputWithSharpe(0.9));

    await expect(getTrialHistoryStats(db, hypothesis.id)).resolves.toEqual({
      count: 1,
      sharpeStd: null,
    });
    expect(await listTrialsByHypothesis(db, hypothesis.id)).toHaveLength(1);

    // A second trial, even on a different experiment, makes the dispersion
    // defined: count reaches 2 and the std is |a - b| / sqrt(2).
    const secondExperiment = await makeExperiment(hypothesis.id);
    await appendTrial(db, secondExperiment.id, trialInputWithSharpe(1.5));

    const stats = await getTrialHistoryStats(db, hypothesis.id);
    expect(stats.count).toBe(2);
    expect(stats.sharpeStd).toBeCloseTo(Math.abs(1.5 - 0.9) / Math.SQRT2, 10);
  });
});
