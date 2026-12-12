import type { Auth } from "@epoch/auth";
import {
  createDatabase,
  createPaperAccount,
  type DatabaseHandle,
  insertCandles,
  upsertInstrument,
  upsertPaperNav,
  upsertPortfolioSnapshot,
} from "@epoch/db";
import type { NewCandleRow } from "@epoch/db/schema";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import type { AlphaDecayResponse, AttributionResponse } from "../../contracts";
import { TtlCache } from "../../lib/cache";
import {
  ALPHA_LOOKBACK_DAYS,
  computeAlphaDecay,
  computeAttribution,
  MIN_NAV_DAYS,
  RESIDUAL_TOLERANCE,
} from "../analytics";

/**
 * Tests for the L5 analytics wiring (approximate Brinson + Alpha decay).
 *
 * A migrated in-memory SQLite database carries fake but internally consistent
 * evidence: a 20-day NAV window, a two-name portfolio book plus a cash sleeve, a
 * stored index benchmark and the daily closes of the held names. That makes the
 * reconciliation checkable by hand — the fixture is built so the decomposition
 * equals the NAV's active return exactly:
 *
 * | name   | portfolio weight | benchmark weight (proxy) | return | benchmark return |
 * | ------ | ---------------- | ------------------------ | ------ | ---------------- |
 * | 600519 | 0.6              | 0.5                      | +20%   | +5%              |
 * | 300750 | 0.2              | 0.5                      | +5%    | +5%              |
 * | CASH   | 0.2              | 0                        | 0%     | 0%               |
 *
 * → portfolio return 13%, benchmark return 5%, active 8%; allocation −1%,
 * selection 7.5%, interaction 1.5%. The missing-evidence cases (short NAV, no
 * benchmark, non-index benchmark, empty book) must be `unavailable`, and a
 * partial book (a holding with no weight or no price) must leave
 * `residual`/`consistent` null rather than inventing a reconciliation.
 *
 * The Alpha-decay fixtures are three 80-close NAV series whose daily returns are
 * engineered to land in `ok`, `decay` and `halt` respectively under the
 * 20-day/60-observation monitor.
 */

const logger = pino({ level: "silent" });

/** Auth stub with no session: proves the analytics reads are gated when auth exists. */
const noSessionAuth = {
  api: { getSession: async () => null },
  handler: async () => new Response("not found", { status: 404 }),
} as unknown as Auth;

const MISSING_ID = "00000000-0000-4000-8000-000000000000";
const BENCHMARK = "000300.SH";
const MAOTAI = "600519.SH";
const CATL = "300750.SZ";
/** Registered but never given candles: the "missing price" holding. */
const UNPRICED = "000002.SZ";

const WINDOW_FROM = "2026-09-01";
const WINDOW_DAYS = 20;
const ALPHA_FROM = "2026-01-01";
const ALPHA_NAV_DAYS = 80;

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let authApp: ReturnType<typeof createApp>;

let benchmarkInstrumentId: string;
let maotaiInstrumentId: string;
let catlInstrumentId: string;

let attributionAccountId: string;
let partialAccountId: string;
let emptyBookAccountId: string;
let fallbackAccountId: string;
let shortNavAccountId: string;
let alphaOkAccountId: string;
let alphaDecayAccountId: string;
let alphaHaltAccountId: string;

/* -------------------------------------------------------------------------- */
/* Fixture helpers                                                             */
/* -------------------------------------------------------------------------- */

/** `YYYY-MM-DD` plus N calendar days (UTC). */
function isoDate(from: string, offsetDays: number): string {
  const date = new Date(`${from}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

/** `count` consecutive calendar days starting at `from`. */
function dateRange(from: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => isoDate(from, index));
}

/** `count` values linearly interpolated from `start` to `end` inclusive. */
function linear(start: number, end: number, count: number): number[] {
  if (count < 2) throw new Error("linear fixture needs at least two points");
  return Array.from({ length: count }, (_, index) => start + ((end - start) * index) / (count - 1));
}

function candleRows(
  instrumentId: string,
  dates: readonly string[],
  closes: readonly number[],
): NewCandleRow[] {
  return dates.map((date, index) => {
    const close = closes[index];
    if (close === undefined) throw new Error(`missing close for ${date}`);
    return {
      instrumentId,
      interval: "1d" as const,
      ts: new Date(`${date}T00:00:00.000Z`),
      open: close,
      high: close,
      low: close,
      close,
      volume: 1_000,
    };
  });
}

async function seedAccount(strategyId: string, initialCapital = 1_000_000): Promise<string> {
  const account = await createPaperAccount(handle.db, {
    strategyId,
    name: `${strategyId} book`,
    initialCapital,
  });
  return account.id;
}

async function seedNav(accountId: string, dates: readonly string[], navs: readonly number[]) {
  for (let index = 0; index < dates.length; index += 1) {
    const date = dates[index];
    const nav = navs[index];
    if (date === undefined || nav === undefined) throw new Error("bad NAV fixture");
    await upsertPaperNav(handle.db, accountId, { date, nav });
  }
}

/** 80 NAV closes whose 79 daily returns follow the supplied pattern. */
function navFromReturns(returns: readonly number[]): number[] {
  const navs = [1_000_000];
  let value = 1_000_000;
  for (const returnPct of returns) {
    value *= 1 + returnPct;
    navs.push(value);
  }
  return navs;
}

const hasWarning = (report: { warnings: string[] }, fragment: string): boolean =>
  report.warnings.some((warning) => warning.includes(fragment));

/** Simplified-Chinese characters: an English response must contain none of them. */
const CJK = /[\u4e00-\u9fff]/;

/* -------------------------------------------------------------------------- */
/* Setup                                                                       */
/* -------------------------------------------------------------------------- */

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });

  const config = {
    version: "test",
    apiUrl: "http://localhost:4000",
    webOrigin: "http://localhost:3000",
    trustedOrigins: ["http://localhost:3000"],
  };
  app = createApp({ db: handle.db, cache: new TtlCache(), auth: null, config, logger });
  authApp = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: noSessionAuth,
    config,
    logger,
  });

  /* --- Instruments ------------------------------------------------------- */

  const benchmark = await upsertInstrument(handle.db, {
    symbol: BENCHMARK,
    name: "沪深300",
    market: "cn",
    exchange: "SSE",
    currency: "CNY",
    assetClass: "index",
  });
  const maotai = await upsertInstrument(handle.db, {
    symbol: MAOTAI,
    name: "贵州茅台",
    market: "cn",
    exchange: "SSE",
    currency: "CNY",
    assetClass: "equity",
    sector: "食品饮料",
  });
  const catl = await upsertInstrument(handle.db, {
    symbol: CATL,
    name: "宁德时代",
    market: "cn",
    exchange: "SZSE",
    currency: "CNY",
    assetClass: "equity",
    sector: "电力设备",
  });
  await upsertInstrument(handle.db, {
    symbol: UNPRICED,
    name: "万科A",
    market: "cn",
    exchange: "SZSE",
    currency: "CNY",
    assetClass: "equity",
  });
  benchmarkInstrumentId = benchmark.id;
  maotaiInstrumentId = maotai.id;
  catlInstrumentId = catl.id;

  /* --- September daily closes (the attribution window) ------------------- */

  const windowDates = dateRange(WINDOW_FROM, WINDOW_DAYS);
  await insertCandles(handle.db, [
    ...candleRows(maotaiInstrumentId, windowDates, linear(100, 120, WINDOW_DAYS)),
    ...candleRows(catlInstrumentId, windowDates, linear(100, 105, WINDOW_DAYS)),
    ...candleRows(benchmarkInstrumentId, windowDates, linear(100, 105, WINDOW_DAYS)),
  ]);

  /* --- Attribution account (the reconciled happy path) -------------------- */

  attributionAccountId = await seedAccount("attribution-priced");
  await seedNav(attributionAccountId, windowDates, linear(1_000_000, 1_130_000, WINDOW_DAYS));
  await upsertPortfolioSnapshot(handle.db, {
    asOf: isoDate(WINDOW_FROM, WINDOW_DAYS - 1),
    name: `paper:${attributionAccountId}`,
    nav: 1_130_000,
    cash: 226_000,
    positions: [
      { symbol: MAOTAI, weight: 0.6, marketValue: 678_000 },
      { symbol: CATL, weight: 0.2, marketValue: 226_000 },
    ],
  });

  /* --- Partial account: one unpriced holding + one weightless holding ----- */

  partialAccountId = await seedAccount("attribution-partial");
  await seedNav(partialAccountId, windowDates, linear(1_000_000, 1_050_000, WINDOW_DAYS));
  await upsertPortfolioSnapshot(handle.db, {
    asOf: isoDate(WINDOW_FROM, WINDOW_DAYS - 1),
    name: `paper:${partialAccountId}`,
    nav: 1_050_000,
    cash: 315_000,
    positions: [
      { symbol: MAOTAI, weight: 0.5 },
      // Shares only: the weight is unknown, never 0.
      { symbol: CATL, shares: 100 },
      // No stored candle: the window return is unknown, never 0.
      { symbol: UNPRICED, weight: 0.2 },
    ],
  });

  /* --- Empty book: a cash-only account has no holdings to attribute ------- */

  emptyBookAccountId = await seedAccount("attribution-cash-only");
  await seedNav(emptyBookAccountId, windowDates, linear(1_000_000, 1_000_000, WINDOW_DAYS));
  await upsertPortfolioSnapshot(handle.db, {
    asOf: isoDate(WINDOW_FROM, WINDOW_DAYS - 1),
    name: `paper:${emptyBookAccountId}`,
    nav: 1_000_000,
    cash: 1_000_000,
    positions: [],
  });

  /* --- Fallback account: no `paper:` book, only a global `main` book ------ */

  fallbackAccountId = await seedAccount("attribution-fallback");
  await seedNav(fallbackAccountId, windowDates, linear(1_000_000, 1_100_000, WINDOW_DAYS));
  await upsertPortfolioSnapshot(handle.db, {
    // Far-future date so `getLatestPortfolioSnapshot()` deterministically picks
    // this book over the account-specific books registered above.
    asOf: "2099-01-01",
    name: "main",
    nav: 1_100_000,
    cash: 0,
    positions: [{ symbol: MAOTAI, weight: 1 }],
  });

  /* --- Short NAV account --------------------------------------------------- */

  shortNavAccountId = await seedAccount("attribution-short");
  await seedNav(
    shortNavAccountId,
    dateRange("2026-02-01", MIN_NAV_DAYS - 15),
    linear(1_000_000, 1_004_000, MIN_NAV_DAYS - 15),
  );

  /* --- Alpha-decay accounts (ok / decay / halt) --------------------------- */

  const alphaDates = dateRange(ALPHA_FROM, ALPHA_NAV_DAYS);
  const highReturns = Array.from({ length: ALPHA_NAV_DAYS - 1 }, (_, index) =>
    index % 2 === 0 ? 0.02 : -0.01,
  );
  const decayReturns = [
    ...highReturns.slice(0, ALPHA_NAV_DAYS - 21),
    ...Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? 0.004 : -0.003)),
  ];
  const haltReturns = [
    ...highReturns.slice(0, ALPHA_NAV_DAYS - 21),
    ...Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? 0.002 : -0.004)),
  ];
  expect(decayReturns).toHaveLength(ALPHA_NAV_DAYS - 1);
  expect(haltReturns).toHaveLength(ALPHA_NAV_DAYS - 1);

  alphaOkAccountId = await seedAccount("alpha-ok");
  await seedNav(alphaOkAccountId, alphaDates, navFromReturns(highReturns));
  alphaDecayAccountId = await seedAccount("alpha-decay");
  await seedNav(alphaDecayAccountId, alphaDates, navFromReturns(decayReturns));
  alphaHaltAccountId = await seedAccount("alpha-halt");
  await seedNav(alphaHaltAccountId, alphaDates, navFromReturns(haltReturns));
}, 120_000);

afterAll(async () => {
  await handle.close();
});

/* -------------------------------------------------------------------------- */
/* Service: attribution                                                        */
/* -------------------------------------------------------------------------- */

describe("computeAttribution", () => {
  it("reconciles allocation + selection + interaction to the NAV active return", async () => {
    const report = await computeAttribution(handle.db, { accountId: attributionAccountId });
    expect(report).not.toBeNull();
    expect(report?.status).toBe("ok");
    if (!report?.data) throw new Error("expected attribution data");

    const data = report.data;
    expect(data.portfolioReturn).toBeCloseTo(0.13, 10);
    expect(data.benchmarkReturn).toBeCloseTo(0.05, 10);
    expect(data.activeReturn).toBeCloseTo(0.08, 10);
    expect(data.allocation).toBeCloseTo(-0.01, 10);
    expect(data.selection).toBeCloseTo(0.075, 10);
    expect(data.interaction).toBeCloseTo(0.015, 10);
    // The stated acceptance: the three effects add up to the active return.
    expect(data.allocation + data.selection + data.interaction).toBeCloseTo(data.activeReturn, 9);
    expect(data.residual).not.toBeNull();
    expect(Math.abs(data.residual ?? Number.NaN)).toBeLessThan(RESIDUAL_TOLERANCE);
    expect(data.consistent).toBe(true);

    // Units/coverage.
    expect(data.window).toEqual({
      from: WINDOW_FROM,
      to: isoDate(WINDOW_FROM, 19),
      observations: 20,
    });
    expect(data.days).toBe(60);
    expect(data.snapshot.source).toBe("account");
    expect(data.snapshot.positions).toBe(2);
    expect(data.coverage.priced).toBe(2);
    expect(data.coverage.missingPrices).toEqual([]);
    expect(data.coverage.unknownWeights).toEqual([]);
    expect(data.coverage.coveredWeight).toBeCloseTo(0.8, 10);
    expect(data.coverage.cashWeight).toBeCloseTo(0.2, 10);
    expect(data.segments).toHaveLength(3);
    expect(data.segments.map((segment) => segment.kind)).toEqual(["position", "position", "cash"]);
    expect(data.segments[0]?.name).toBe(MAOTAI);
    expect(data.segments[0]?.portfolioWeight).toBeCloseTo(0.6, 10);
    expect(data.segments[0]?.benchmarkWeight).toBeCloseTo(0.5, 10);
    expect(data.segments[2]?.name).toBe("CASH");
    expect(data.benchmark).toMatchObject({ symbol: BENCHMARK, name: "沪深300" });

    // The approximation is labelled, not claimed as standard Brinson.
    expect(data.method.approximate).toBe(true);
    expect(data.method.label).toBe("holdings-based-approximate-brinson");
    expect(data.method.segmentLevel).toBe("symbol");
    expect(data.method.benchmarkWeightModel).toBe("equal-weight-proxy");
    expect(data.method.benchmarkReturnModel).toBe("index-period-return");
    expect(data.method.caveats.length).toBeGreaterThanOrEqual(3);
    expect(report.note).toContain("近似 Brinson");
    // A fully reconciled, fully priced book needs no warnings.
    expect(report.warnings).toEqual([]);
  });

  it("is unavailable when the benchmark is not registered", async () => {
    const report = await computeAttribution(handle.db, {
      accountId: attributionAccountId,
      benchmark: "999999.SH",
    });
    expect(report?.status).toBe("unavailable");
    expect(report?.data).toBeUndefined();
    expect(report?.note).toContain("基准 999999.SH");
    expect(report?.warnings).toEqual([]);
  });

  it("is unavailable when the benchmark is not an index", async () => {
    const report = await computeAttribution(handle.db, {
      accountId: attributionAccountId,
      benchmark: MAOTAI,
    });
    expect(report?.status).toBe("unavailable");
    expect(report?.note).toContain("不是 index");
  });

  it("is unavailable with fewer than the minimum NAV observations", async () => {
    const report = await computeAttribution(handle.db, { accountId: shortNavAccountId });
    expect(report?.status).toBe("unavailable");
    expect(report?.note).toContain(String(MIN_NAV_DAYS));
    // Never a fake 0% attribution.
    expect(report?.data).toBeUndefined();
  });

  it("is unavailable for a cash-only book with no holdings", async () => {
    const report = await computeAttribution(handle.db, { accountId: emptyBookAccountId });
    expect(report?.status).toBe("unavailable");
    expect(report?.note).toContain("没有持仓");
  });

  it("keeps a partial decomposition honest: residual/consistent are null", async () => {
    const report = await computeAttribution(handle.db, { accountId: partialAccountId });
    expect(report?.status).toBe("ok");
    if (!report?.data) throw new Error("expected partial attribution data");
    const data = report.data;
    expect(data.coverage.positions).toBe(3);
    expect(data.coverage.priced).toBe(1);
    expect(data.coverage.missingPrices).toEqual([UNPRICED]);
    expect(data.coverage.unknownWeights).toEqual([CATL]);
    // A partial decomposition is not reconciled to the NAV: null, never 0/false.
    expect(data.residual).toBeNull();
    expect(data.consistent).toBeNull();
    expect(hasWarning(report, "residual/consistent 置为 null")).toBe(true);
    // The effects still describe the covered holding.
    expect(data.segments).toHaveLength(2);
    expect(data.segments[1]?.kind).toBe("cash");
  });

  it("falls back to the newest portfolio book and reports it", async () => {
    const report = await computeAttribution(handle.db, { accountId: fallbackAccountId });
    expect(report?.status).toBe("ok");
    if (!report?.data) throw new Error("expected fallback attribution data");
    expect(report.data.snapshot.source).toBe("latest");
    expect(report.data.snapshot.name).toBe("main");
    expect(hasWarning(report, "已回退到全局最新快照 main")).toBe(true);
    // The fallback book does not reproduce this account's NAV move: flagged.
    expect(report.data.consistent).toBe(false);
    expect(hasWarning(report, "未对账成功")).toBe(true);
  });

  it("returns null for an unknown paper account (the route turns that into 404)", async () => {
    const report = await computeAttribution(handle.db, { accountId: MISSING_ID });
    expect(report).toBeNull();
  });

  it("renders the note and caveats in English when locale is en", async () => {
    const report = await computeAttribution(handle.db, { accountId: attributionAccountId }, "en");
    expect(report?.status).toBe("ok");
    expect(report?.note).toContain("Approximate Brinson");
    expect(report?.note).not.toMatch(CJK);
    const caveats = report?.data?.method.caveats ?? [];
    expect(caveats).toHaveLength(5);
    expect(caveats.join(" ")).toContain("equal-weight proxy");
    expect(caveats.join(" ")).not.toMatch(CJK);
  });

  it("renders unavailable notes and warnings in English when locale is en", async () => {
    const short = await computeAttribution(handle.db, { accountId: shortNavAccountId }, "en");
    expect(short?.note).toContain("daily NAV observations");
    expect(short?.note).not.toMatch(CJK);

    const fallback = await computeAttribution(handle.db, { accountId: fallbackAccountId }, "en");
    expect(fallback?.warnings.join(" ")).toContain("newest global snapshot");
    expect(fallback?.warnings.join(" ")).toContain("did not reconcile");
    expect(fallback?.warnings.join(" ")).not.toMatch(CJK);
  });
});

/* -------------------------------------------------------------------------- */
/* Service: alpha decay                                                        */
/* -------------------------------------------------------------------------- */

describe("computeAlphaDecay", () => {
  it("reports ok when the rolling Sharpe holds its trailing peak", async () => {
    const report = await computeAlphaDecay(handle.db, { accountId: alphaOkAccountId });
    expect(report?.status).toBe("ok");
    if (!report?.data) throw new Error("expected alpha data");
    expect(report.data.decayStatus).toBe("ok");
    expect(report.data.action).toBe("keep");
    expect(report.data.sufficient).toBe(true);
    expect(report.data.rollingObservations).toBe(ALPHA_NAV_DAYS - ALPHA_LOOKBACK_DAYS);
    expect(report.data.currentSharpe).toBeCloseTo(report.data.referenceSharpe ?? 0, 6);
    expect(report.data.ratio).toBeCloseTo(1, 6);
    expect(report.data.lookback).toBe(ALPHA_LOOKBACK_DAYS);
    expect(report.data.annualization).toBe(252);
    expect(report.data.navObservations).toBe(ALPHA_NAV_DAYS);
    expect(report.data.rollingSharpe).toHaveLength(ALPHA_NAV_DAYS - ALPHA_LOOKBACK_DAYS);
    expect(report.data.thresholds).toEqual({ window: 60, decayRatio: 0.5, haltRatio: 0.3 });
  });

  it("reports decay (deweight) when the rolling Sharpe falls to ≤ 50% of its peak", async () => {
    const report = await computeAlphaDecay(handle.db, { accountId: alphaDecayAccountId });
    expect(report?.status).toBe("ok");
    if (!report?.data) throw new Error("expected alpha data");
    expect(report.data.decayStatus).toBe("decay");
    expect(report.data.action).toBe("deweight");
    expect(report.data.ratio).not.toBeNull();
    expect(report.data.ratio ?? 1).toBeLessThanOrEqual(0.5);
    expect(report.data.ratio ?? 0).toBeGreaterThan(0);
    expect(report.data.reasons.join(" ")).toContain("50%");
  });

  it("reports halt (downgrade) when the rolling Sharpe falls to ≤ 30% of its peak", async () => {
    const report = await computeAlphaDecay(handle.db, { accountId: alphaHaltAccountId });
    expect(report?.status).toBe("ok");
    if (!report?.data) throw new Error("expected alpha data");
    expect(report.data.decayStatus).toBe("halt");
    expect(report.data.action).toBe("downgrade");
    expect(report.data.ratio ?? 0).toBeLessThanOrEqual(0.3);
    expect(report.data.reasons.join(" ")).toContain("30%");
  });

  it("is unavailable with too short a NAV series", async () => {
    const report = await computeAlphaDecay(handle.db, { accountId: shortNavAccountId });
    expect(report?.status).toBe("unavailable");
    expect(report?.data).toBeUndefined();
    expect(report?.note).toContain(String(MIN_NAV_DAYS));
  });

  it("returns null for an unknown paper account", async () => {
    expect(await computeAlphaDecay(handle.db, { accountId: MISSING_ID })).toBeNull();
  });

  it("renders the unavailable note in English when locale is en", async () => {
    const report = await computeAlphaDecay(handle.db, { accountId: shortNavAccountId }, "en");
    expect(report?.status).toBe("unavailable");
    expect(report?.note).toContain("rolling Sharpe and Alpha decay");
    expect(report?.note).not.toMatch(CJK);
  });
});

/* -------------------------------------------------------------------------- */
/* HTTP surface                                                                */
/* -------------------------------------------------------------------------- */

describe("GET /api/v1/analytics/attribution", () => {
  it("returns 200 with the approximate report and its disclaimer", async () => {
    const response = await app.request(
      `/api/v1/analytics/attribution?accountId=${attributionAccountId}&days=20`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as AttributionResponse;
    expect(body.status).toBe("ok");
    expect(body.warnings).toEqual([]);
    expect(body.note).toContain("近似 Brinson");
    expect(body.data?.method.approximate).toBe(true);
    expect(body.data?.activeReturn).toBeCloseTo(0.08, 10);
  });

  it("returns 200 with status unavailable when the evidence is missing", async () => {
    const response = await app.request(
      `/api/v1/analytics/attribution?accountId=${shortNavAccountId}`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as AttributionResponse;
    expect(body.status).toBe("unavailable");
    expect(body.data).toBeUndefined();
    expect(body.note).toContain(String(MIN_NAV_DAYS));
  });

  it("defaults the benchmark to 000300.SH and days to 60", async () => {
    const body = (await (
      await app.request(`/api/v1/analytics/attribution?accountId=${attributionAccountId}`)
    ).json()) as AttributionResponse;
    expect(body.status).toBe("ok");
    expect(body.data?.benchmark.symbol).toBe(BENCHMARK);
    expect(body.data?.days).toBe(60);
  });

  it("localizes the note, caveats and warnings for ?lang=en", async () => {
    const response = await app.request(
      `/api/v1/analytics/attribution?accountId=${attributionAccountId}&lang=en`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as AttributionResponse;
    expect(body.note).toContain("Approximate Brinson");
    expect(body.note).not.toMatch(CJK);
    expect(body.data?.method.caveats.join(" ")).not.toMatch(CJK);

    const fallback = await app.request(
      `/api/v1/analytics/attribution?accountId=${fallbackAccountId}&lang=en`,
    );
    const withWarnings = (await fallback.json()) as AttributionResponse;
    expect(withWarnings.warnings.join(" ")).toContain("newest global snapshot");
    expect(withWarnings.warnings.join(" ")).not.toMatch(CJK);

    // The default (no lang) stays Chinese: existing clients are unaffected.
    const zh = (await (
      await app.request(`/api/v1/analytics/attribution?accountId=${attributionAccountId}`)
    ).json()) as AttributionResponse;
    expect(zh.note).toContain("近似 Brinson");
  });

  it("400s for invalid query parameters", async () => {
    for (const query of [
      `accountId=not-a-uuid`,
      `accountId=${attributionAccountId}&days=5`,
      `accountId=${attributionAccountId}&days=251`,
      `accountId=${attributionAccountId}&days=abc`,
      `accountId=${attributionAccountId}&benchmark=`,
    ]) {
      const response = await app.request(`/api/v1/analytics/attribution?${query}`);
      expect(response.status, query).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("404s for an unknown paper account", async () => {
    const response = await app.request(`/api/v1/analytics/attribution?accountId=${MISSING_ID}`);
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
  });
});

describe("GET /api/v1/analytics/alpha-decay", () => {
  it("returns 200 with the decay verdict", async () => {
    const response = await app.request(
      `/api/v1/analytics/alpha-decay?accountId=${alphaDecayAccountId}&window=60`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as AlphaDecayResponse;
    expect(body.status).toBe("ok");
    expect(body.data?.decayStatus).toBe("decay");
    expect(body.data?.action).toBe("deweight");
    expect(body.data?.window).toBe(60);
  });

  it("returns 200 with status unavailable for a short NAV series", async () => {
    const response = await app.request(
      `/api/v1/analytics/alpha-decay?accountId=${shortNavAccountId}`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as AlphaDecayResponse;
    expect(body.status).toBe("unavailable");
    expect(body.data).toBeUndefined();
  });

  it("localizes the unavailable note for ?lang=en", async () => {
    const response = await app.request(
      `/api/v1/analytics/alpha-decay?accountId=${shortNavAccountId}&lang=en`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as AlphaDecayResponse;
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("daily NAV observations");
    expect(body.note).not.toMatch(CJK);
  });

  it("400s for an invalid window and 404s for an unknown account", async () => {
    const invalid = await app.request(
      `/api/v1/analytics/alpha-decay?accountId=${alphaDecayAccountId}&window=1`,
    );
    expect(invalid.status).toBe(400);

    const missing = await app.request(`/api/v1/analytics/alpha-decay?accountId=${MISSING_ID}`);
    expect(missing.status).toBe(404);
  });
});

describe("analytics auth policy and docs", () => {
  it("requires a session for reads when auth is configured", async () => {
    for (const path of [
      `/api/v1/analytics/attribution?accountId=${attributionAccountId}`,
      `/api/v1/analytics/alpha-decay?accountId=${alphaOkAccountId}`,
    ]) {
      const response = await authApp.request(path);
      expect(response.status, path).toBe(401);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("UNAUTHORIZED");
    }
  });

  it("documents both endpoints in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/analytics/attribution");
    expect(document.paths).toHaveProperty("/api/v1/analytics/alpha-decay");
  });
});
