import { createDatabase, type DatabaseHandle } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";

/**
 * HTTP contract for `POST /api/v1/research/experiments/{id}/trials`.
 *
 * The trial ledger is the deflated-Sharpe denominator, so the two properties
 * that matter are: the server assigns a dense 1-based `seq` (never the client)
 * and the experiment's `trials` counter reflects every append.
 */

const logger = pino({ level: "silent" });
const CONFIG = {
  version: "test",
  apiUrl: "http://localhost:4000",
  webOrigin: "http://localhost:3000",
  trustedOrigins: ["http://localhost:3000"],
};

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;

function post(body: unknown) {
  return {
    method: "POST" as const,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

const METRICS = {
  sharpe: 1.1,
  dsr: 0.7,
  pbo: 0.12,
  netReturn: 0.18,
  maxDrawdown: 0.09,
};

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  app = createApp({ db: handle.db, cache: new TtlCache(), auth: null, config: CONFIG, logger });
}, 120_000);

afterAll(async () => {
  await handle.close();
});

/** Creates one hypothesis + experiment through the public API. */
async function createExperiment(): Promise<string> {
  const hypothesisResponse = await app.request(
    "/api/v1/research/hypotheses",
    post({
      title: "Trial ledger hypothesis",
      economicClaim: "A 20/60 SMA crossover captures medium-term trend persistence.",
      dependentVariable: "forward 5-day return",
      predictors: ["sma20", "sma60"],
      sampleFrom: "2022-01-04",
      sampleTo: "2026-12-01",
      nullHypothesis: "The crossover has no edge after costs.",
      economicStory: "Slow institutional flows make trends persist.",
    }),
  );
  expect(hypothesisResponse.status).toBe(201);
  const { hypothesis } = (await hypothesisResponse.json()) as { hypothesis: { id: string } };

  const experimentResponse = await app.request(
    "/api/v1/research/experiments",
    post({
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
    }),
  );
  expect(experimentResponse.status).toBe(201);
  const { experiment } = (await experimentResponse.json()) as { experiment: { id: string } };
  return experiment.id;
}

describe("POST /api/v1/research/experiments/{id}/trials", () => {
  it("assigns dense server-side seq values and updates the experiment counter", async () => {
    const experimentId = await createExperiment();

    for (const [index, outcome] of ["rejected", "rejected", "accepted"].entries()) {
      const response = await app.request(
        `/api/v1/research/experiments/${experimentId}/trials`,
        post({
          params: { fast: 20, slow: 60, attempt: index + 1 },
          metrics: METRICS,
          outcome,
          reason: outcome === "rejected" ? "below gate" : null,
        }),
      );
      const body = (await response.json()) as {
        trial: { seq: number; experimentId: string; outcome: string };
        trialCount: number;
      };
      expect(response.status).toBe(201);
      expect(body.trial.experimentId).toBe(experimentId);
      expect(body.trial.seq).toBe(index + 1);
      expect(body.trialCount).toBe(index + 1);
      expect(body.trial.outcome).toBe(outcome);
    }

    const detail = await app.request(`/api/v1/research/experiments/${experimentId}`);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      experiment: { trials: number };
      trials: Array<{ seq: number }>;
      trialCount: number;
    };
    expect(detailBody.trialCount).toBe(3);
    expect(detailBody.experiment.trials).toBe(3);
    expect(detailBody.trials.map((trial) => trial.seq)).toEqual([1, 2, 3]);
  });

  it("404s for an unknown experiment and 400s for an invalid body", async () => {
    const missing = await app.request(
      "/api/v1/research/experiments/00000000-0000-4000-8000-000000000000/trials",
      post({ params: {}, metrics: METRICS, outcome: "rejected", reason: null }),
    );
    expect(missing.status).toBe(404);

    const experimentId = await createExperiment();
    const invalid = await app.request(
      `/api/v1/research/experiments/${experimentId}/trials`,
      post({ params: {}, metrics: {}, outcome: "rejected" }),
    );
    expect(invalid.status).toBe(400);
  });
});
