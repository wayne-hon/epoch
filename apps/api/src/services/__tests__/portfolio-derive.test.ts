import type { Auth } from "@epoch/auth";
import {
  appendPaperFill,
  createDatabase,
  createPaperAccount,
  createSnapshot,
  type DatabaseHandle,
  getAsOfClosePrices,
  getLatestPortfolioSnapshot,
  insertCandles,
  listAudit,
  upsertInstrument,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { TtlCache } from "../../lib/cache";
import {
  deriveAndSavePortfolio,
  derivePositions,
  isPointInTime,
  loadAsOfClosePrices,
  loadLatestClosePrices,
  PAPER_PORTFOLIO_PREFIX,
  paperPortfolioName,
} from "../portfolio-derive";

/**
 * Tests for fill-ledger → portfolio-snapshot derivation.
 *
 * The pure replay is tested without a database; the service and HTTP tests use a
 * migrated in-memory SQLite handle (same harness as the rest of the API suite),
 * so the price lookup, the `(asOf, name)` upsert and the audit trail are proven
 * together. Missing prices are exercised deliberately: the rule is that unknown
 * values are omitted, never written as 0.
 *
 * Pricing fixtures are built around `ingested_at`: the daily bars of the two
 * fully priced names were ingested *on* their bar day, so an as-of read at
 * 2026-03-03 sees exactly the same marks as the pre-PIT "latest" read. A third
 * name carries one bar that arrived months after its bar date — the row an
 * as-of read must exclude and a PIT verdict must refuse to bless.
 */

const logger = pino({ level: "silent" });

/** Simplified-Chinese characters: an English response must contain none of them. */
const CJK = /[\u4e00-\u9fff]/;
const JSON_HEADERS = { "content-type": "application/json" };
const post = (body: unknown) => ({
  method: "POST" as const,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});

/** Auth stub with no session: proves writes are gated when auth is configured. */
const noSessionAuth = {
  api: { getSession: async () => null },
  handler: async () => new Response("not found", { status: 404 }),
} as unknown as Auth;

const MISSING_ID = "00000000-0000-4000-8000-000000000000";
const MAOTAI = "600519.SH";
const CATL = "300750.SZ";
/** Name with one on-time bar and one bar ingested long after its bar date. */
const PINGAN = "000001.SZ";
/** The day every priced fixture below is as-of derived for; a snapshot is frozen for it. */
const PIT_DAY = "2026-03-03";
/** Arrival instant of the "back-filled after the fact" bar: well after every cut-off here. */
const LATE_INGEST = new Date(Date.UTC(2026, 11, 1));
/** Arrival instant of every on-time bar: the bar's own day, 08:00 UTC. */
const ingestedSameDay = (year: number, month: number, day: number) =>
  new Date(Date.UTC(year, month, day, 8));

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let authApp: ReturnType<typeof createApp>;
/** The `data_snapshot` frozen for PIT_DAY over the three priced names. */
let pitDaySnapshot: { universeHash: string; barCount: number };

/** Account whose fills are fully priced (the happy path). */
let pricedAccountId: string;
/** Account holding a symbol with no stored candle (missing mark). */
let unpricedAccountId: string;
/** Account holding a name whose newest bar was ingested after the cut-off. */
let lateAccountId: string;
/** Account with no fills at all. */
let emptyAccountId: string;
/** Account whose fills spend more cash than it started with. */
let underfundedAccountId: string;
/** Account used by the HTTP tests (kept separate so counters stay readable). */
let apiAccountId: string;

interface DeriveBody {
  snapshot: {
    id: string;
    asOf: string;
    name: string;
    nav: number;
    cash: number;
    positions: Array<{
      symbol: string;
      weight?: number;
      shares?: number;
      marketValue?: number;
    }>;
    note: string | null;
    createdAt: string;
  };
  created: boolean;
  derived: {
    positions: Array<{
      symbol: string;
      shares: number;
      marketValue: number | null;
      weight: number | null;
    }>;
    cash: number;
    nav: number;
    warnings: Array<{ code: string; severity: string; message: string }>;
  };
  /** Every warning's message (fill replay + pricing evidence), flattened for display. */
  warnings: string[];
  pricing: "latest" | "asof";
  pit?: { asOf: string; snapshot: boolean; lateIngested: number };
}

async function createAccount(input: {
  strategyId: string;
  initialCapital: number;
}): Promise<string> {
  const account = await createPaperAccount(handle.db, {
    strategyId: input.strategyId,
    name: `${input.strategyId} book`,
    initialCapital: input.initialCapital,
  });
  return account.id;
}

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });

  const maotai = await upsertInstrument(handle.db, {
    symbol: MAOTAI,
    name: MAOTAI,
    market: "cn",
    exchange: "SSE",
    currency: "CNY",
    assetClass: "equity",
    lotSize: 100,
    priceLimitPct: 0.1,
  });
  const catl = await upsertInstrument(handle.db, {
    symbol: CATL,
    name: CATL,
    market: "cn",
    exchange: "SZSE",
    currency: "CNY",
    assetClass: "equity",
    lotSize: 100,
    priceLimitPct: 0.2,
  });
  const pingan = await upsertInstrument(handle.db, {
    symbol: PINGAN,
    name: PINGAN,
    market: "cn",
    exchange: "SZSE",
    currency: "CNY",
    assetClass: "equity",
    lotSize: 100,
    priceLimitPct: 0.1,
  });

  // Two closes for MAOTAI (so "newest at or before asOf" is observable) and one
  // for CATL (so it is priced on 2026-03-03 through an older bar). Every bar
  // arrived on its own day, so the as-of read sees the same marks as "latest".
  await insertCandles(handle.db, [
    {
      instrumentId: maotai.id,
      interval: "1d",
      ts: new Date(Date.UTC(2026, 2, 2)),
      ingestedAt: ingestedSameDay(2026, 2, 2),
      open: 1_580,
      high: 1_620,
      low: 1_570,
      close: 1_600,
      volume: 10_000,
    },
    {
      instrumentId: maotai.id,
      interval: "1d",
      ts: new Date(Date.UTC(2026, 2, 3)),
      ingestedAt: ingestedSameDay(2026, 2, 3),
      open: 1_610,
      high: 1_670,
      low: 1_600,
      close: 1_650,
      volume: 12_000,
    },
    {
      instrumentId: catl.id,
      interval: "1d",
      ts: new Date(Date.UTC(2026, 2, 2)),
      ingestedAt: ingestedSameDay(2026, 2, 2),
      open: 198,
      high: 205,
      low: 196,
      close: 200,
      volume: 20_000,
    },
    // PINGAN: the 2026-03-02 bar arrived on time; the 2026-03-03 bar only
    // arrived in December. An as-of read on 2026-03-03 must mark at 10 (the
    // newest bar that had arrived), while the "latest" read uses 12.
    {
      instrumentId: pingan.id,
      interval: "1d",
      ts: new Date(Date.UTC(2026, 2, 2)),
      ingestedAt: ingestedSameDay(2026, 2, 2),
      open: 10,
      high: 10,
      low: 10,
      close: 10,
      volume: 1_000,
    },
    {
      instrumentId: pingan.id,
      interval: "1d",
      ts: new Date(Date.UTC(2026, 2, 3)),
      ingestedAt: LATE_INGEST,
      open: 12,
      high: 12,
      low: 12,
      close: 12,
      volume: 1_000,
    },
  ]);

  // Freeze the universe for PIT_DAY only: the same names prove both verdicts.
  // (2026-03-04 has identical, on-time history but no snapshot.)
  const frozen = await createSnapshot(handle.db, {
    asOf: PIT_DAY,
    symbols: [MAOTAI, CATL, PINGAN],
    note: "test freeze",
  });
  pitDaySnapshot = {
    universeHash: frozen.snapshot.universeHash,
    barCount: frozen.snapshot.barCount,
  };

  pricedAccountId = await createAccount({ strategyId: "priced", initialCapital: 1_000_000 });
  await appendPaperFill(handle.db, pricedAccountId, {
    date: "2026-03-02",
    symbol: MAOTAI,
    side: "buy",
    qty: 100,
    price: 1_600,
    fee: 8,
  });
  await appendPaperFill(handle.db, pricedAccountId, {
    date: "2026-03-03",
    symbol: MAOTAI,
    side: "sell",
    qty: 40,
    price: 1_650,
    fee: 5,
  });
  await appendPaperFill(handle.db, pricedAccountId, {
    date: "2026-03-03",
    symbol: CATL,
    side: "buy",
    qty: 100,
    price: 200,
    fee: 2,
  });

  unpricedAccountId = await createAccount({ strategyId: "unpriced", initialCapital: 1_000_000 });
  await appendPaperFill(handle.db, unpricedAccountId, {
    date: "2026-03-03",
    symbol: "999999.SH",
    side: "buy",
    qty: 100,
    price: 200,
  });

  lateAccountId = await createAccount({ strategyId: "late", initialCapital: 1_000_000 });
  await appendPaperFill(handle.db, lateAccountId, {
    date: "2026-03-02",
    symbol: PINGAN,
    side: "buy",
    qty: 100,
    price: 10,
  });

  emptyAccountId = await createAccount({ strategyId: "empty", initialCapital: 500_000 });

  underfundedAccountId = await createAccount({ strategyId: "unfunded", initialCapital: 1_000 });
  await appendPaperFill(handle.db, underfundedAccountId, {
    date: "2026-03-03",
    symbol: MAOTAI,
    side: "buy",
    qty: 100,
    price: 1_600,
  });

  apiAccountId = await createAccount({ strategyId: "api-book", initialCapital: 1_000_000 });
  await appendPaperFill(handle.db, apiAccountId, {
    date: "2026-03-02",
    symbol: MAOTAI,
    side: "buy",
    qty: 100,
    price: 1_600,
    fee: 8,
  });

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
}, 120_000);

afterAll(async () => {
  await handle.close();
});

/* -------------------------------------------------------------------------- */
/* Pure derivation                                                             */
/* -------------------------------------------------------------------------- */

describe("derivePositions", () => {
  it("replays a buy and a partial sell into cash and one open position", () => {
    const derived = derivePositions({
      initialCapital: 100_000,
      fills: [
        { date: "2026-01-05", symbol: "600519.SH", side: "buy", qty: 100, price: 100, fee: 5 },
        { date: "2026-01-06", symbol: "600519.SH", side: "sell", qty: 40, price: 110, fee: 3 },
      ],
      prices: new Map([["600519.SH", 120]]),
    });

    // 100_000 - (100×100 + 5) + (40×110 - 3) = 94_392.
    expect(derived.cash).toBe(94_392);
    expect(derived.positions).toEqual([
      { symbol: "600519.SH", shares: 60, marketValue: 7_200, weight: 7_200 / 101_592 },
    ]);
    expect(derived.nav).toBe(101_592);
    expect(derived.warnings).toEqual([]);
  });

  it("orders fills by date even when the caller hands them over unordered", () => {
    const derived = derivePositions({
      initialCapital: 100_000,
      fills: [
        { date: "2026-01-06", symbol: "600519.SH", side: "sell", qty: 40, price: 110 },
        { date: "2026-01-05", symbol: "600519.SH", side: "buy", qty: 100, price: 100 },
      ],
      prices: new Map([["600519.SH", 110]]),
    });

    expect(derived.positions[0]?.shares).toBe(60);
    expect(derived.warnings).toEqual([]);
  });

  it("skips an oversell and reports it as an error instead of going short", () => {
    const derived = derivePositions({
      initialCapital: 100_000,
      fills: [
        { date: "2026-01-05", symbol: "600519.SH", side: "buy", qty: 100, price: 100 },
        { date: "2026-01-06", symbol: "600519.SH", side: "sell", qty: 150, price: 110 },
      ],
      prices: new Map([["600519.SH", 110]]),
    });

    expect(derived.positions[0]?.shares).toBe(100);
    // Only the buy moved cash; the skipped sell is not fake income.
    expect(derived.cash).toBe(90_000);
    expect(derived.warnings).toHaveLength(1);
    expect(derived.warnings[0]).toMatchObject({
      code: "oversell",
      severity: "error",
      symbol: "600519.SH",
      date: "2026-01-06",
    });
    expect(derived.warnings[0]?.message).toContain("shorting");
  });

  it("leaves marketValue and weight unknown when no price was supplied", () => {
    const derived = derivePositions({
      initialCapital: 50_000,
      fills: [{ date: "2026-01-05", symbol: "999999.SH", side: "buy", qty: 100, price: 10 }],
      prices: new Map(),
    });

    expect(derived.positions).toEqual([
      { symbol: "999999.SH", shares: 100, marketValue: null, weight: null },
    ]);
    // NAV adds only what is known: the cash sleeve, not an invented value.
    expect(derived.nav).toBe(49_000);
    expect(derived.warnings).toHaveLength(1);
    expect(derived.warnings[0]).toMatchObject({ code: "missing_price", severity: "warning" });
  });

  it("computes no weights unless every holding is priced", () => {
    const derived = derivePositions({
      initialCapital: 100_000,
      fills: [
        { date: "2026-01-05", symbol: "600519.SH", side: "buy", qty: 100, price: 100 },
        { date: "2026-01-05", symbol: "999999.SH", side: "buy", qty: 100, price: 10 },
      ],
      prices: new Map([["600519.SH", 120]]),
    });

    expect(derived.positions).toEqual([
      { symbol: "600519.SH", shares: 100, marketValue: 12_000, weight: null },
      { symbol: "999999.SH", shares: 100, marketValue: null, weight: null },
    ]);
    expect(derived.nav).toBe(101_000);
  });

  it("drops a position once it is fully sold", () => {
    const derived = derivePositions({
      initialCapital: 10_000,
      fills: [
        { date: "2026-01-05", symbol: "600519.SH", side: "buy", qty: 100, price: 50 },
        { date: "2026-01-06", symbol: "600519.SH", side: "sell", qty: 100, price: 60 },
      ],
      prices: new Map([["600519.SH", 60]]),
    });

    expect(derived.positions).toEqual([]);
    expect(derived.nav).toBe(11_000);
    expect(derived.warnings).toEqual([]);
  });

  it("reports negative cash when a buy is not funded", () => {
    const derived = derivePositions({
      initialCapital: 1_000,
      fills: [{ date: "2026-01-05", symbol: "600519.SH", side: "buy", qty: 100, price: 100 }],
      prices: new Map(),
    });

    expect(derived.cash).toBe(-9_000);
    expect(derived.warnings.map((warning) => warning.code)).toContain("negative_cash");
  });

  it("normalizes symbols and ignores non-positive prices", () => {
    const derived = derivePositions({
      initialCapital: 10_000,
      fills: [{ date: "2026-01-05", symbol: " 600519.sh ", side: "buy", qty: 10, price: 50 }],
      prices: new Map([
        ["600519.SH", 0],
        [" 600519.sh ", 60],
      ]),
    });

    // The last write wins in the map copy and the symbol is canonical.
    expect(derived.positions).toEqual([
      { symbol: "600519.SH", shares: 10, marketValue: 600, weight: 600 / 10_100 },
    ]);
  });

  it("throws on a non-positive initial capital", () => {
    expect(() => derivePositions({ initialCapital: 0, fills: [], prices: new Map() })).toThrow(
      /initialCapital/,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Price lookup                                                                */
/* -------------------------------------------------------------------------- */

describe("loadLatestClosePrices", () => {
  it("picks the newest daily close at or before asOf and skips unknown symbols", async () => {
    const prices = await loadLatestClosePrices(
      handle.db,
      [MAOTAI, CATL, "999999.SH"],
      "2026-03-03",
    );
    expect(prices.get(MAOTAI)).toBe(1_650);
    expect(prices.get(CATL)).toBe(200);
    expect(prices.has("999999.SH")).toBe(false);
  });

  it("does not use a close that is newer than asOf", async () => {
    const prices = await loadLatestClosePrices(handle.db, [MAOTAI], "2026-03-01");
    expect(prices.size).toBe(0);
  });

  it("returns an empty map for an empty basket", async () => {
    await expect(loadLatestClosePrices(handle.db, [], "2026-03-03")).resolves.toEqual(new Map());
  });

  it("still uses the late-ingested bar, because it never looks at ingested_at", async () => {
    const prices = await loadLatestClosePrices(handle.db, [PINGAN], PIT_DAY);
    expect(prices.get(PINGAN)).toBe(12);
  });
});

/* -------------------------------------------------------------------------- */
/* Point-in-time price lookup                                                  */
/* -------------------------------------------------------------------------- */

describe("loadAsOfClosePrices", () => {
  it("marks at the newest close that had arrived and reports the day's snapshot", async () => {
    const result = await loadAsOfClosePrices(handle.db, {
      symbols: [MAOTAI, CATL, PINGAN, "999999.SH"],
      asOf: PIT_DAY,
    });

    expect(result.prices.get(MAOTAI)).toBe(1_650);
    expect(result.prices.get(CATL)).toBe(200);
    // The 2026-03-03 bar exists but arrived in December: invisible at the cut-off.
    expect(result.prices.get(PINGAN)).toBe(10);
    expect(result.prices.has("999999.SH")).toBe(false);
    expect(result.lateIngested).toBe(1);
    expect(result.snapshot).toMatchObject({
      asOf: PIT_DAY,
      universeHash: pitDaySnapshot.universeHash,
      // Coverage frozen at registration: 2 + 1 + 2 daily bars at or before the day.
      barCount: pitDaySnapshot.barCount,
    });
    expect(result.snapshot?.barCount).toBe(5);
  });

  it("returns snapshot null on a day that was never frozen, late count unchanged", async () => {
    const result = await loadAsOfClosePrices(handle.db, { symbols: [PINGAN], asOf: "2026-03-04" });
    expect(result.snapshot).toBeNull();
    // The late bar's market date (03-03) is inside the 03-04 window; it still arrived late.
    expect(result.lateIngested).toBe(1);
    expect(result.prices.get(PINGAN)).toBe(10);
  });

  it("returns no marks and no late rows for an empty basket but still names the day's snapshot", async () => {
    const result = await loadAsOfClosePrices(handle.db, { symbols: [], asOf: PIT_DAY });
    expect(result.prices.size).toBe(0);
    expect(result.lateIngested).toBe(0);
    expect(result.snapshot?.asOf).toBe(PIT_DAY);
  });

  it("exposes each mark's bar date through the repository read", async () => {
    const rows = await getAsOfClosePrices(handle.db, { symbols: [PINGAN], asOf: PIT_DAY });
    expect(rows).toEqual([{ symbol: PINGAN, close: 10, ts: "2026-03-02T00:00:00.000Z" }]);
  });

  it("applies the same verdict rule as validation: snapshot AND nothing late", () => {
    expect(isPointInTime({ asOf: PIT_DAY, snapshot: true, lateIngested: 0 })).toBe(true);
    expect(isPointInTime({ asOf: PIT_DAY, snapshot: false, lateIngested: 0 })).toBe(false);
    expect(isPointInTime({ asOf: PIT_DAY, snapshot: true, lateIngested: 1 })).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Service                                                                     */
/* -------------------------------------------------------------------------- */

describe("deriveAndSavePortfolio", () => {
  it("derives the book, writes `paper:<id>` and is idempotent for the same asOf", async () => {
    const first = await deriveAndSavePortfolio(handle.db, pricedAccountId, { asOf: "2026-03-03" });

    expect(first.created).toBe(true);
    expect(first.snapshot.name).toBe(`${PAPER_PORTFOLIO_PREFIX}${pricedAccountId}`);
    expect(first.snapshot.name).toBe(paperPortfolioName(pricedAccountId));
    expect(first.snapshot.asOf).toBe("2026-03-03");

    // Fees are deducted from cash on both sides: 1_000_000 - 160_008 + 65_995 - 20_002.
    expect(first.derived.cash).toBe(885_985);
    // 60 × 1_650 + 100 × 200.
    expect(first.derived.nav).toBe(1_004_985);
    expect(first.snapshot.cash).toBe(885_985);
    expect(first.snapshot.nav).toBe(1_004_985);
    expect(first.derived.warnings).toEqual([]);

    // Positions are ordered by symbol and carry the derived weight.
    expect(first.snapshot.positions).toEqual([
      { symbol: CATL, shares: 100, marketValue: 20_000, weight: 20_000 / 1_004_985 },
      { symbol: MAOTAI, shares: 60, marketValue: 99_000, weight: 99_000 / 1_004_985 },
    ]);

    const second = await deriveAndSavePortfolio(handle.db, pricedAccountId, { asOf: "2026-03-03" });
    expect(second.created).toBe(false);
    expect(second.snapshot.id).toBe(first.snapshot.id);
    expect(second.snapshot.createdAt).toBe(first.snapshot.createdAt);

    // The read the team wiring uses sees the derived book.
    const latest = await getLatestPortfolioSnapshot(handle.db, {
      name: paperPortfolioName(pricedAccountId),
    });
    expect(latest?.asOf).toBe("2026-03-03");
    expect(latest?.positions).toEqual(first.snapshot.positions);
  });

  it("omits weight for an unpriced holding and warns instead of guessing", async () => {
    const result = await deriveAndSavePortfolio(handle.db, unpricedAccountId, {
      asOf: "2026-03-03",
    });

    expect(result.derived.positions).toEqual([
      { symbol: "999999.SH", shares: 100, marketValue: null, weight: null },
    ]);
    // NAV is the cash sleeve plus the market value actually known (none here).
    expect(result.snapshot.nav).toBe(980_000);
    expect(result.snapshot.cash).toBe(980_000);
    expect(result.derived.warnings.map((warning) => warning.code)).toContain("missing_price");

    const stored = result.snapshot.positions[0];
    expect(stored).toEqual({ symbol: "999999.SH", shares: 100 });
    expect(stored).not.toHaveProperty("weight");
    expect(stored).not.toHaveProperty("marketValue");
    // The provenance note records the warning count.
    expect(result.snapshot.note).toContain("derived from");
    expect(result.snapshot.note).toContain("missing_price");
  });

  it("derives a fully sold book as cash only", async () => {
    const accountId = await createAccount({ strategyId: "round-trip", initialCapital: 100_000 });
    await appendPaperFill(handle.db, accountId, {
      date: "2026-03-02",
      symbol: MAOTAI,
      side: "buy",
      qty: 10,
      price: 1_600,
    });
    await appendPaperFill(handle.db, accountId, {
      date: "2026-03-03",
      symbol: MAOTAI,
      side: "sell",
      qty: 10,
      price: 1_650,
    });

    const result = await deriveAndSavePortfolio(handle.db, accountId, { asOf: "2026-03-03" });
    expect(result.snapshot.positions).toEqual([]);
    expect(result.snapshot.nav).toBe(100_500);
    expect(result.snapshot.cash).toBe(100_500);
  });

  it("honours an explicit name and an explicit price map", async () => {
    const result = await deriveAndSavePortfolio(handle.db, pricedAccountId, {
      asOf: "2026-03-04",
      name: "priced:manual",
      prices: new Map([
        [MAOTAI, 1_700],
        [CATL, 210],
      ]),
    });

    expect(result.snapshot.name).toBe("priced:manual");
    expect(result.derived.nav).toBe(885_985 + 60 * 1_700 + 100 * 210);
    expect(result.snapshot.positions.map((position) => position.symbol)).toEqual([CATL, MAOTAI]);
    // Explicit marks skip the store read, so no point-in-time claim is made.
    expect(result.pricing).toBe("asof");
    expect(result.pit).toBeUndefined();
    expect(result.warnings).toEqual([]);
    expect(result.snapshot.note).toContain("pricing=asof (explicit prices; PIT not evaluated)");
  });

  /* -------------------- pricing: "asof" (default) -------------------- */

  it("defaults to as-of pricing and proves PIT when a snapshot exists and nothing arrived late", async () => {
    const result = await deriveAndSavePortfolio(handle.db, pricedAccountId, { asOf: PIT_DAY });

    expect(result.pricing).toBe("asof");
    expect(result.pit).toEqual({ asOf: PIT_DAY, snapshot: true, lateIngested: 0 });
    expect(isPointInTime(result.pit!)).toBe(true);
    // Same marks as the pre-PIT read, because every bar arrived on time.
    expect(result.derived.nav).toBe(1_004_985);
    expect(result.derived.warnings).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.snapshot.note).toContain("pricing=asof");
    expect(result.snapshot.note).toContain(
      `data_snapshot=${PIT_DAY}#${pitDaySnapshot.universeHash.slice(0, 12)}`,
    );
    expect(result.snapshot.note).toContain("lateIngested=0");
    expect(result.snapshot.note).not.toContain("非 PIT");
  });

  it("flags 非 PIT in warnings when the day has no data_snapshot", async () => {
    // 2026-03-04: identical on-time history, but the day was never frozen.
    const result = await deriveAndSavePortfolio(handle.db, pricedAccountId, { asOf: "2026-03-04" });

    expect(result.pit).toEqual({ asOf: "2026-03-04", snapshot: false, lateIngested: 0 });
    expect(result.warnings.map((warning) => warning.code)).toEqual(["no_snapshot"]);
    expect(result.warnings[0]).toMatchObject({ severity: "warning", date: "2026-03-04" });
    expect(result.warnings[0]?.message).toContain("非 PIT");
    // The fill replay itself is untouched; only the pricing evidence warns.
    expect(result.derived.warnings).toEqual([]);
    expect(result.snapshot.note).toContain("1 warning(s): no_snapshot");
    expect(result.snapshot.note).toContain("data_snapshot=none");
  });

  it("renders the pricing-evidence warning in English when locale is en", async () => {
    const result = await deriveAndSavePortfolio(
      handle.db,
      pricedAccountId,
      { asOf: "2026-03-04" },
      "en",
    );

    expect(result.warnings.map((warning) => warning.code)).toEqual(["no_snapshot"]);
    expect(result.warnings[0]?.message).toContain("No as-of snapshot for 2026-03-04");
    expect(result.warnings[0]?.message).not.toMatch(CJK);
    // The persisted snapshot note stays the English provenance record regardless.
    expect(result.snapshot.note).toContain("pricing=asof");
    expect(result.snapshot.note).not.toMatch(CJK);
  });

  it("excludes a late-ingested bar from the mark and reports it, even with a snapshot", async () => {
    const result = await deriveAndSavePortfolio(handle.db, lateAccountId, { asOf: PIT_DAY });

    // Snapshot present AND a late bar: the verdict is still non-PIT.
    expect(result.pit).toEqual({ asOf: PIT_DAY, snapshot: true, lateIngested: 1 });
    expect(isPointInTime(result.pit!)).toBe(false);
    expect(result.warnings.map((warning) => warning.code)).toEqual(["late_ingested"]);
    expect(result.warnings[0]?.message).toContain("非 PIT");
    expect(result.warnings[0]?.message).toContain("1 根");
    // Marked at the 03-02 close (10), not the late 03-03 bar (12): 100 shares =
    // 1_000 of a 1_000_000 book (cash 999_000 + mark 1_000).
    const expected = { symbol: PINGAN, shares: 100, marketValue: 1_000, weight: 1_000 / 1_000_000 };
    expect(result.derived.positions).toEqual([expected]);
    expect(result.snapshot.positions).toEqual([expected]);
    expect(result.snapshot.nav).toBe(1_000_000);
    expect(result.snapshot.note).toContain("lateIngested=1");
  });

  it("names the symbols a snapshot does not cover without flipping the verdict on its own", async () => {
    // The unpriced name is not in the frozen universe; it is reported alongside
    // the missing mark, in the same words validation uses.
    const result = await deriveAndSavePortfolio(handle.db, unpricedAccountId, { asOf: PIT_DAY });
    const codes = result.warnings.map((warning) => warning.code);
    expect(codes).toContain("missing_price");
    expect(codes).toContain("uncovered_symbol");
    expect(
      result.warnings.find((warning) => warning.code === "uncovered_symbol")?.message,
    ).toContain("999999.SH");
    expect(result.pit).toEqual({ asOf: PIT_DAY, snapshot: true, lateIngested: 0 });
  });

  /* -------------------- pricing: "latest" (comparison) -------------------- */

  it("keeps the pre-PIT mark with pricing=latest and makes no PIT claim", async () => {
    const result = await deriveAndSavePortfolio(handle.db, lateAccountId, {
      asOf: PIT_DAY,
      pricing: "latest",
    });

    expect(result.pricing).toBe("latest");
    expect(result.pit).toBeUndefined();
    expect(result.warnings).toEqual([]);
    // The late bar is used: this is the "bookkeeping" mark, by design
    // (cash 999_000 + mark 1_200 = nav 1_000_200).
    expect(result.derived.positions).toEqual([
      { symbol: PINGAN, shares: 100, marketValue: 1_200, weight: 1_200 / 1_000_200 },
    ]);
    expect(result.snapshot.note).toContain("pricing=latest");
    expect(result.snapshot.note).not.toContain("data_snapshot");
  });

  it("404s for an unknown account", async () => {
    await expect(deriveAndSavePortfolio(handle.db, MISSING_ID, {})).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });
  });

  it("400s when there is nothing to derive", async () => {
    await expect(
      deriveAndSavePortfolio(handle.db, emptyAccountId, { asOf: "2026-03-03" }),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
  });

  it("400s when the fill ledger spends more cash than the account holds", async () => {
    const error = await deriveAndSavePortfolio(handle.db, underfundedAccountId, {
      asOf: "2026-03-03",
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    expect((error as Error).message).toContain("negative");
  });

  it("400s for a malformed asOf before touching the store", async () => {
    await expect(
      deriveAndSavePortfolio(handle.db, pricedAccountId, { asOf: "03/03/2026" }),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
  });
});

/* -------------------------------------------------------------------------- */
/* HTTP API                                                                    */
/* -------------------------------------------------------------------------- */

describe("POST /api/v1/paper/accounts/{id}/derive-portfolio", () => {
  const path = (id: string) => `/api/v1/paper/accounts/${id}/derive-portfolio`;

  it("derives 201 for a new day and 200 when the same day is re-derived", async () => {
    const first = await app.request(path(apiAccountId), post({ asOf: PIT_DAY }));
    expect(first.status).toBe(201);
    const body = (await first.json()) as DeriveBody;
    expect(body.created).toBe(true);
    expect(body.snapshot.name).toBe(paperPortfolioName(apiAccountId));
    expect(body.snapshot.asOf).toBe(PIT_DAY);
    // 100 × 1_650 marked, cash 1_000_000 - 160_008.
    expect(body.snapshot.nav).toBe(1_004_992);
    expect(body.snapshot.positions).toEqual([
      { symbol: MAOTAI, shares: 100, marketValue: 165_000, weight: 165_000 / 1_004_992 },
    ]);
    expect(body.derived.warnings).toEqual([]);
    expect(body.warnings).toEqual([]);
    // Default pricing is point-in-time; the day's snapshot backs the marks.
    expect(body.pricing).toBe("asof");
    expect(body.pit).toEqual({ asOf: PIT_DAY, snapshot: true, lateIngested: 0 });
    expect(body.snapshot.note).toContain("pricing=asof");

    const again = await app.request(path(apiAccountId), post({ asOf: PIT_DAY }));
    expect(again.status).toBe(200);
    expect(((await again.json()) as DeriveBody).created).toBe(false);

    // The portfolio read surface can serve the derived book by name.
    const latest = await app.request(
      `/api/v1/portfolio/snapshots/latest?name=${encodeURIComponent(paperPortfolioName(apiAccountId))}`,
    );
    expect(latest.status).toBe(200);
    const read = (await latest.json()) as { snapshot: DeriveBody["snapshot"] };
    expect(read.snapshot.positions).toEqual(body.snapshot.positions);
  });

  it("accepts pricing=latest for the comparison mark and omits pit", async () => {
    const accountId = await createAccount({ strategyId: "latest-mode", initialCapital: 1_000_000 });
    await appendPaperFill(handle.db, accountId, {
      date: "2026-03-02",
      symbol: PINGAN,
      side: "buy",
      qty: 100,
      price: 10,
    });

    const response = await app.request(path(accountId), post({ asOf: PIT_DAY, pricing: "latest" }));
    expect(response.status).toBe(201);
    const body = (await response.json()) as DeriveBody;
    expect(body.pricing).toBe("latest");
    expect(body).not.toHaveProperty("pit");
    expect(body.snapshot.positions).toEqual([
      { symbol: PINGAN, shares: 100, marketValue: 1_200, weight: 1_200 / 1_000_200 },
    ]);
    expect(body.snapshot.note).toContain("pricing=latest");
  });

  it("surfaces the 非 PIT warning over HTTP when the day has no snapshot", async () => {
    const response = await app.request(path(lateAccountId), post({ asOf: "2026-03-04" }));
    expect(response.status).toBe(201);
    const body = (await response.json()) as DeriveBody;
    expect(body.pit).toEqual({ asOf: "2026-03-04", snapshot: false, lateIngested: 1 });
    expect(body.warnings.join(" ")).toContain("非 PIT");
    expect(body.derived.warnings).toEqual([]);
  });

  it("accepts an empty body and defaults to today (UTC)", async () => {
    const accountId = await createAccount({ strategyId: "empty-body", initialCapital: 1_000_000 });
    await appendPaperFill(handle.db, accountId, {
      date: "2026-03-02",
      symbol: MAOTAI,
      side: "buy",
      qty: 10,
      price: 1_600,
    });

    const response = await app.request(path(accountId), post({}));
    expect(response.status).toBe(201);
    const body = (await response.json()) as DeriveBody;
    expect(body.snapshot.asOf).toBe(new Date().toISOString().slice(0, 10));
  });

  it("writes a portfolio.derive audit entry", async () => {
    const entries = await listAudit(handle.db, { action: "portfolio.derive", limit: 100 });
    const forApiAccount = entries.filter((entry) => entry.payload?.accountId === apiAccountId);
    // One entry for the 201 run and one for the 200 run: both are attributable.
    expect(forApiAccount).toHaveLength(2);
    expect(forApiAccount.map((entry) => entry.payload?.created).sort()).toEqual([false, true]);
    const latest = forApiAccount[0];
    expect(latest?.entity).toBe("portfolio");
    expect(latest?.payload?.asOf).toBe(PIT_DAY);
    expect(latest?.payload?.positions).toBe(1);
    // The audit trail records how the book was priced and the evidence behind it.
    expect(latest?.payload?.pricing).toBe("asof");
    expect(latest?.payload?.pit).toEqual({ asOf: PIT_DAY, snapshot: true, lateIngested: 0 });
  });

  it("localizes the pricing warnings over HTTP for ?lang=en", async () => {
    // A later day than the audit assertions above, so this run adds its own audit
    // entry without changing the counts that test pins.
    const response = await app.request(
      `${path(apiAccountId)}?lang=en`,
      post({ asOf: "2026-03-04" }),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as DeriveBody;
    expect(body.warnings.join(" ")).toContain("No as-of snapshot for 2026-03-04");
    expect(body.warnings.join(" ")).not.toMatch(CJK);
  });

  it("404s for an unknown account", async () => {
    const response = await app.request(path(MISSING_ID), post({ asOf: "2026-03-03" }));
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");
  });

  it("400s when the account has no fills", async () => {
    const response = await app.request(path(emptyAccountId), post({ asOf: "2026-03-03" }));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("BAD_REQUEST");
  });

  it("400s when the ledger is underfunded", async () => {
    const response = await app.request(path(underfundedAccountId), post({ asOf: "2026-03-03" }));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("BAD_REQUEST");
  });

  it("skips an oversell and reports it instead of going short", async () => {
    const accountId = await createAccount({ strategyId: "oversell", initialCapital: 100_000 });
    await appendPaperFill(handle.db, accountId, {
      date: "2026-03-03",
      symbol: MAOTAI,
      side: "sell",
      qty: 10,
      price: 1_650,
    });

    const response = await app.request(path(accountId), post({ asOf: "2026-03-03" }));
    expect(response.status).toBe(201);
    const body = (await response.json()) as DeriveBody;
    // The skipped sell is not fake income: cash stays at the opening capital.
    expect(body.snapshot.positions).toEqual([]);
    expect(body.snapshot.nav).toBe(100_000);
    expect(body.derived.warnings).toHaveLength(1);
    expect(body.derived.warnings[0]).toMatchObject({ code: "oversell", severity: "error" });
    // The flat warnings mirror the structured ones for display.
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain("shorting");
  });

  it("400s for a malformed asOf, an empty name or an unknown pricing mode", async () => {
    for (const body of [
      { asOf: "03/03/2026" },
      { asOf: PIT_DAY, name: "   " },
      { asOf: PIT_DAY, pricing: "closing" },
    ]) {
      const response = await app.request(path(apiAccountId), post(body));
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        "VALIDATION_ERROR",
      );
    }
  });

  it("400s for a non-UUID account id", async () => {
    const response = await app.request(
      "/api/v1/paper/accounts/not-a-uuid/derive-portfolio",
      post({}),
    );
    expect(response.status).toBe(400);
  });

  it("requires a session for the write when auth is configured", async () => {
    const response = await authApp.request(path(apiAccountId), post({ asOf: "2026-03-03" }));
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "UNAUTHORIZED",
    );
  });

  it("publishes the route in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    const route = document.paths?.["/api/v1/paper/accounts/{id}/derive-portfolio"];
    expect(route?.post?.operationId).toBe("derivePaperPortfolio");
    expect(route?.post?.responses).toHaveProperty("201");
    expect(route?.post?.responses).toHaveProperty("200");
    // The PIT evidence is part of the published contract, not an implementation detail.
    const request = route?.post?.requestBody;
    const json = JSON.stringify(request ?? {});
    expect(json).toContain('"pricing"');
    expect(json).toContain('"asof"');
    expect(json).toContain('"latest"');
    expect(JSON.stringify(route?.post?.responses?.["201"] ?? {})).toContain('"pit"');
  });
});
