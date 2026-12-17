import { createMockProvider, MOCK_MODEL, summaryMessage } from "@epoch/agent";
import { createSyntheticProvider, DEMO_UNIVERSE } from "@epoch/core";
import {
  addSymbolsToWatchlist,
  createDatabase,
  type DatabaseHandle,
  insertCandles,
  listAgentMessages,
  replaceAgentMessages,
  schema,
  upsertInstrument,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentProviderRuntime } from "./agent/provider";
import { AgentService } from "./agent/service";
import { createApp } from "./app";
import { TtlCache } from "./lib/cache";

const asOf = new Date(Date.UTC(2026, 11, 1));
const logger = pino({ level: "silent" });

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const provider = createSyntheticProvider({ asOf });

  for (const symbol of ["AAPL", "NVDA", "600519.SH", "300750.SZ", "000001.SH"]) {
    const descriptor = DEMO_UNIVERSE.find((item) => item.symbol === symbol);
    if (!descriptor) throw new Error(`missing descriptor ${symbol}`);
    const row = await upsertInstrument(handle.db, {
      symbol: descriptor.symbol,
      name: descriptor.name,
      market: descriptor.market,
      exchange: descriptor.exchange,
      board: descriptor.board,
      currency: descriptor.currency,
      assetClass: descriptor.assetClass,
      sector: descriptor.sector,
      country: descriptor.country,
      sharesOutstanding: descriptor.sharesOutstanding,
      lotSize: descriptor.lotSize,
      priceLimitPct: descriptor.priceLimitPct,
      description: descriptor.description,
    });
    const candles = await provider.getCandles({ symbol, interval: "1d" });
    await insertCandles(
      handle.db,
      candles.map((candle) => ({
        instrumentId: row.id,
        interval: "1d" as const,
        ts: new Date(candle.time),
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume,
      })),
    );
  }

  const [featured] = await handle.db
    .insert(schema.watchlists)
    .values({ name: "Featured CN", market: "cn", isFeatured: true })
    .returning();
  if (featured) {
    await addSymbolsToWatchlist(handle.db, featured.id, ["600519.SH", "300750.SZ"]);
  }

  app = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: null,
    config: {
      version: "test",
      apiUrl: "http://localhost:4000",
      webOrigin: "http://localhost:3000",
      trustedOrigins: ["http://localhost:3000"],
    },
    // Silent logger keeps test output readable.
    logger,
  });
}, 120_000);

afterAll(async () => {
  await handle.close();
});

describe("agent", () => {
  it("runs the mock provider through tools and persists the transcript", async () => {
    const provider: AgentProviderRuntime = {
      kind: "mock",
      label: "Epoch Demo",
      model: MOCK_MODEL,
      streamFn: createMockProvider({ delayMs: 0 }),
      summarize: async () => "demo summary",
    };
    const cache = new TtlCache();
    const service = new AgentService({
      db: handle.db,
      cache,
      logger,
      provider,
      maxTurns: 4,
      autoCompact: false,
    });
    const agentApp = createApp({
      db: handle.db,
      cache,
      auth: null,
      agent: service,
      config: {
        version: "test",
        apiUrl: "http://localhost:4000",
        webOrigin: "http://localhost:3000",
        trustedOrigins: ["http://localhost:3000"],
      },
      logger,
    });

    const created = await agentApp.request("/api/v1/agent/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { id: string } };

    const prompt = await agentApp.request(`/api/v1/agent/sessions/${session.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Analyze AAPL", mode: "prompt" }),
    });
    expect(prompt.status).toBe(202);

    await service.waitForIdle(session.id);

    const detail = await agentApp.request(`/api/v1/agent/sessions/${session.id}`);
    expect(detail.status).toBe(200);
    const body = (await detail.json()) as {
      title: string;
      running: boolean;
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(body.running).toBe(false);
    expect(body.title).toBe("Analyze AAPL");
    expect(body.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);

    const assistant = body.messages.at(-1);
    expect(assistant?.role).toBe("assistant");
    expect(JSON.stringify(assistant?.content)).toContain("AAPL");

    const persisted = await listAgentMessages(handle.db, session.id);
    expect(persisted).toHaveLength(5);
    expect(persisted.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);

    await replaceAgentMessages(handle.db, session.id, [
      persisted[0]!,
      summaryMessage("demo checkpoint", 100),
    ]);
    const replaced = await listAgentMessages(handle.db, session.id);
    expect(replaced.map((message) => message.role)).toEqual(["system", "summary"]);
    const date = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
    const events = await agentApp.request(`/api/v1/agent/automation-events?date=${date}`);
    expect(events.status).toBe(200);
    const board = (await events.json()) as { tasks: unknown[]; events: { status: string }[] };
    expect(board.tasks.length).toBeGreaterThan(0);
    expect(board.events.map((e) => e.status)).toEqual(expect.arrayContaining(["running", "ok"]));
    const path = `/api/v1/agent/sessions/${session.id}`;
    const removed = await agentApp.request(`${path}/workspace`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete", confirm: session.id }),
    });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ session: null });
    expect((await agentApp.request(path)).status).toBe(404);
  });
});

describe("api", () => {
  it("generates an OpenAPI 3.1 document including agent routes", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/agent/sessions");
    expect(document.paths).toHaveProperty("/api/v1/agent/sessions/{id}/messages");
    expect(document.paths).toHaveProperty("/api/v1/instruments");
  });

  it("reports health", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; database: string };
    expect(body.status).toBe("ok");
    expect(body.database).toBe("ok");
  });

  it("lists market modules and A-share overview data", async () => {
    const markets = await app.request("/api/v1/markets");
    expect(markets.status).toBe(200);
    const marketBody = (await markets.json()) as {
      markets: Array<{ id: string; currency: string }>;
    };
    expect(marketBody.markets.map((market) => market.id)).toEqual(["cn", "us", "hk", "crypto"]);
    expect(marketBody.markets[0]?.currency).toBe("CNY");

    const overview = await app.request("/api/v1/market/overview?market=cn");
    expect(overview.status).toBe(200);
    const overviewBody = (await overview.json()) as {
      market: string;
      indices: Array<{ symbol: string }>;
      watchlist: Array<{ symbol: string }>;
      totals: { trackedInstruments: number };
    };
    expect(overviewBody.market).toBe("cn");
    expect(overviewBody.indices.map((item) => item.symbol)).toEqual(["000001.SH"]);
    expect(overviewBody.watchlist.map((item) => item.symbol)).toEqual(["600519.SH", "300750.SZ"]);
    expect(overviewBody.totals.trackedInstruments).toBe(3);
  });

  it("lists instruments with quotes", async () => {
    const response = await app.request("/api/v1/instruments");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      instruments: Array<{ symbol: string; quote: { price: number; changePercent: number } }>;
      total: number;
    };
    expect(body.total).toBe(3);
    expect(body.instruments.map((item) => item.symbol)).toEqual([
      "000001.SH",
      "300750.SZ",
      "600519.SH",
    ]);
    expect(body.instruments[0]?.quote.price).toBeGreaterThan(0);

    const us = await app.request("/api/v1/instruments?market=us");
    expect(us.status).toBe(200);
    const usBody = (await us.json()) as { instruments: Array<{ symbol: string }> };
    expect(usBody.instruments.map((item) => item.symbol)).toEqual(["AAPL", "NVDA"]);
  });

  it("returns instrument detail, candles and indicators", async () => {
    const detail = await app.request("/api/v1/instruments/AAPL");
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      stats: { fiftyTwoWeekHigh: number; marketCap: number | null };
      quote: { price: number };
    };
    expect(detailBody.stats.fiftyTwoWeekHigh).toBeGreaterThan(detailBody.quote.price * 0.5);
    expect(detailBody.stats.marketCap).toBeGreaterThan(0);

    const candles = await app.request("/api/v1/instruments/AAPL/candles?interval=1w&limit=10");
    expect(candles.status).toBe(200);
    const candleBody = (await candles.json()) as { candles: unknown[]; interval: string };
    expect(candleBody.interval).toBe("1w");
    expect(candleBody.candles).toHaveLength(10);

    const indicators = await app.request(
      "/api/v1/instruments/AAPL/indicators?interval=1d&limit=220",
    );
    expect(indicators.status).toBe(200);
    const indicatorBody = (await indicators.json()) as {
      overlays: { sma20: unknown[] };
      oscillators: { rsi14: unknown[] };
    };
    expect(indicatorBody.overlays.sma20.length).toBeGreaterThan(100);
    expect(indicatorBody.oscillators.rsi14.length).toBeGreaterThan(100);
  });

  it("runs a backtest and validates the request", async () => {
    const response = await app.request("/api/v1/backtests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        symbol: "AAPL",
        strategy: { type: "sma_cross", fast: 20, slow: 50 },
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      metrics: { tradeCount: number };
      equityCurve: unknown[];
    };
    expect(body.equityCurve.length).toBeGreaterThan(200);
    expect(body.metrics.tradeCount).toBeGreaterThan(0);

    const invalid = await app.request("/api/v1/backtests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        symbol: "AAPL",
        strategy: { type: "sma_cross", fast: 50, slow: 20 },
      }),
    });
    expect(invalid.status).toBe(400);
  });

  it("serves the featured watchlist to anonymous visitors", async () => {
    const response = await app.request("/api/v1/watchlists");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      scope: string;
      watchlists: Array<{ symbols: string[] }>;
    };
    expect(body.scope).toBe("featured");
    expect(body.watchlists[0]?.symbols).toEqual(["600519.SH", "300750.SZ"]);
  });

  it("returns a typed 404 for unknown instruments", async () => {
    const response = await app.request("/api/v1/instruments/NOPE");
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string; requestId: string } };
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.error.requestId).toBeTruthy();
  });

  it("returns a typed 400 for an invalid query", async () => {
    const response = await app.request("/api/v1/instruments?limit=9999");
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("research domain", () => {
  it("registers a hypothesis, an experiment and a validation trial", async () => {
    const created = await app.request("/api/v1/research/hypotheses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "SMA crossover on A-share large caps",
        economicClaim: "A 20/50 SMA crossover captures medium-term trend persistence.",
        dependentVariable: "next 5-day return",
        predictors: ["sma20", "sma50"],
        sampleFrom: "2022-01-04",
        sampleTo: "2026-12-01",
        nullHypothesis: "The crossover has no edge after costs.",
        economicStory: "Slow-moving institutional flows make trends persist.",
      }),
    });
    expect(created.status).toBe(201);
    const { hypothesis } = (await created.json()) as { hypothesis: { id: string; status: string } };
    expect(hypothesis.status).toBe("draft");

    const approved = await app.request(`/api/v1/research/hypotheses/${hypothesis.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "approved" }),
    });
    expect(approved.status).toBe(200);

    const experimentResponse = await app.request("/api/v1/research/experiments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hypothesisId: hypothesis.id,
        strategySpec: {
          kind: "sma_cross",
          symbol: "600519.SH",
          interval: "1d",
          fast: 20,
          slow: 50,
          market: "cn",
          lotSize: 100,
          priceLimitPct: 0.1,
        },
        splitConfig: { folds: 4, embargo: 3, horizon: 1 },
        costModel: { feeBps: 5, slippageBps: 2 },
      }),
    });
    expect(experimentResponse.status).toBe(201);
    const { experiment } = (await experimentResponse.json()) as {
      experiment: { id: string; trials: number };
    };
    expect(experiment.trials).toBe(0);

    const validated = await app.request(`/api/v1/research/experiments/${experiment.id}/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(validated.status).toBe(200);
    const validation = (await validated.json()) as {
      trial: { seq: number; metrics: { dsr: number } };
      trialCount: number;
      report: { statistics: { legs: number } };
    };
    expect(validation.trial.seq).toBe(1);
    expect(validation.trialCount).toBe(1);
    expect(validation.trial.metrics.dsr).toBeGreaterThanOrEqual(0);
    expect(validation.report.statistics.legs).toBe(1);

    const detail = await app.request(`/api/v1/research/experiments/${experiment.id}`);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      experiment: { trials: number; status: string };
      trials: unknown[];
      trialCount: number;
    };
    expect(detailBody.trialCount).toBe(1);
    expect(detailBody.trials).toHaveLength(1);
    expect(detailBody.experiment.trials).toBe(1);

    const gate = await app.request(`/api/v1/research/experiments/${experiment.id}/gates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        gate: "code",
        status: "failed",
        checks: [{ name: "oos sharpe", passed: false, detail: "below threshold" }],
        note: "return to research",
      }),
    });
    expect(gate.status).toBe(201);
  });

  it("exposes research routes in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/research/validate");
    expect(document.paths).toHaveProperty("/api/v1/research/hypotheses");
    // Trials are appended explicitly or written by a validation run; both land
    // in the same ledger, and the OpenAPI document must expose the append path.
    expect(document.paths).toHaveProperty("/api/v1/research/experiments/{id}/trials");
  });
});
