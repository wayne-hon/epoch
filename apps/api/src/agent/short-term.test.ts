import type { AgentTool } from "@epoch/agent";
import { reportSchema } from "@epoch/agent/report";
import { DatasourceError } from "@epoch/datasource";
import { createDatabase, type DatabaseHandle, schema } from "@epoch/db";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { configureOverviewDatasourceClient } from "../services/market";
import { dragonTools } from "./dragon";
import { fetchFocus, focusSymbols } from "./opening-focus";
import { safeDefaults } from "./presets";
import { sessionsThrough } from "./short-term";

const A = "600001.SH",
  B = "600002.SH",
  C = "600003.SH",
  D = "600004.SH";
const date = "2026-12-14",
  prior = "2026-12-11",
  base = "2026-12-10";
const at = (d: string, time: string) => new Date(`${d}T${time}+08:00`);
const days = sessionsThrough(date, 9);
const seal = (symbol: string, consecutiveBoards: number, price = 10) => ({
  symbol,
  name: symbol,
  price,
  changePercent: 0.1,
  consecutiveBoards,
});
const up: Record<string, unknown[]> = {
  [base]: [seal(A, 5), seal(B, 3)],
  [prior]: [seal(B, 4), seal(C, 1), seal(D, 1)],
  [date]: [seal(B, 5, 11), seal(A, 1, 10.45)],
};
let db: DatabaseHandle;
beforeAll(async () => {
  db = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  await db.db.insert(schema.instruments).values(
    [A, B, C, D].map((symbol) => ({
      id: symbol,
      symbol,
      name: symbol,
      exchange: "CN",
      market: "cn",
      currency: "CNY",
      assetClass: "equity" as const,
    })),
  );
  await db.db.insert(schema.instrumentIndustries).values(
    [A, B, C, D].map((symbol) => ({
      symbol,
      industry: "group",
      industryCode: "G",
      source: "fixture",
      updatedAt: at(symbol === D ? date : base, "10:00:00"),
    })),
  );
  await db.db.insert(schema.candles).values(
    [A, B, C].flatMap((symbol) =>
      days.map((d) => {
        const close =
          d === date
            ? symbol === B
              ? 11
              : symbol === C
                ? 9.1
                : 10.45
            : symbol === A && d === prior
              ? 9.5
              : 10;
        const ts = at(d, "15:00:00");
        return {
          instrumentId: symbol,
          ts,
          ingestedAt: ts,
          interval: "1d" as const,
          open: 10,
          close,
          high: 11,
          low: 9,
          volume: d === date && symbol === B ? 200 : 100,
        };
      }),
    ),
  );
  await db.db.insert(schema.auctionPrints).values(
    days.slice(-5, -1).map((day, i) => ({
      instrumentId: B,
      date: day,
      time: "09:25:01",
      price: i === 3 ? 11 : 10.1,
      volume: 100,
      session: "open" as const,
      capturedAt: at(i === 3 ? "2026-12-15" : day, "10:00:00"),
    })),
  );
});
afterAll(async () => db.close());
const run = vi.fn(
  async (_id: string, params?: Record<string, unknown>): Promise<{ data: unknown }> => ({
    data: {
      rows: params?.pool === "broken" ? [seal(C, 1)] : (up[String(params?.date)] ?? [seal(D, 1)]),
    },
  }),
);
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(+at(date, "15:30:00"));
  configureOverviewDatasourceClient({ run });
});
afterEach(() => {
  configureOverviewDatasourceClient(null);
  vi.restoreAllMocks();
  run.mockClear();
});

async function call(name: string, params: Record<string, unknown> = {}) {
  const tool = dragonTools(db.db).find((t) => t.name === name) as AgentTool;
  const out = await tool.execute(tool.parameters.parse(params), {
    sessionId: "test",
    toolCallId: "test",
    onUpdate: () => {},
  });
  const data = JSON.parse(out.content);
  expect(data.report).toBeUndefined();
  if (data.rows?.length)
    expect(reportSchema.parse((out.details as { report: unknown }).report).blocks[0]?.kind).toBe(
      "table",
    );
  return data;
}

it("uses the synced industry table before cutoff and separates daily coverage from missing auctions", async () => {
  const data = await call("find_theme_leaders", { date });
  expect(data).toMatchObject({
    kind: "industry_proxy",
    auctionStatus: "unavailable",
    status: "no_confirmation",
    classified: 3,
    examined: 1,
    eligibleGroups: 1,
  });
  const group = await call("find_theme_leaders", {
    date,
    basket: { theme: "demo", evidence: "prior", symbols: [A, B] },
  });
  expect(group).toMatchObject({
    kind: "supplied_basket",
    status: "insufficient_history",
    classified: 2,
    eligibleGroups: 0,
  });
});

it("only confirms crossing on the second seal and counts prior losers, missing bars and real first-board retention independently of the page", async () => {
  const pending = await call("review_limit_ladder", { date: prior });
  expect(pending.rotation.pending).toEqual([B]);
  expect(pending.rotation.confirmed ?? []).not.toContain(B);
  const data = await call("review_limit_ladder", { limit: 1 });
  expect(data).toMatchObject({
    date,
    status: "partial",
    total: 2,
    next: 1,
    rotation: { confirmed: [B] },
    broken: 1,
    priorCohort: {
      priorSeals: 3,
      comparable: 2,
      negativeCloses: 1,
      missing: 1,
      worst: [{ symbol: C }],
      firstBoardRetention: { prior: 2, advanced: 0 },
    },
    rows: [{ symbol: B, height: 5, volumeMultiple: 2, volumeExpansion: true }],
  });
  expect(data.brokenShare).toBeCloseTo(1 / 3);
  expect(data.priorCohort.closeReturnMedian).toBeCloseTo(0.005);
  const second = await call("review_limit_ladder", { offset: 1, limit: 1 });
  expect(second.rows[0].symbol).toBe(A);
  expect(second.priorCohort).toEqual(data.priorCohort);
});

it("rejects a false handover when a tied incumbent still seals or may have been suspended", async () => {
  for (const [incumbent, expected] of [
    [A, []],
    [C, null],
  ] as const) {
    run
      .mockResolvedValueOnce({
        data: { rows: [seal(incumbent, incumbent === A ? 6 : 1), seal(B, 4)] },
      })
      .mockResolvedValueOnce({ data: { rows: [seal(A, 5), seal(D, 5), seal(B, 3)] } });
    const data = await call("review_limit_ladder");
    expect(data.rotation.pending).toEqual(expected);
  }
});

it("restricts the whole comparison to supplied members, not just the displayed list", async () => {
  const data = await call("review_limit_ladder", {
    basket: { theme: "fixture", symbols: [A, B], evidence: "prior list" },
    volumeThreshold: 3,
  });
  expect(data).toMatchObject({
    broken: 0,
    brokenShare: 0,
    priorCohort: { priorSeals: 1 },
    expanded: 0,
  });
});

it("does not backdate a completed session or promote a board statistic without a strict streak", async () => {
  vi.spyOn(Date, "now").mockReturnValue(+at(date, "09:25:11"));
  expect((await call("review_limit_ladder", { date })).status).toBe("not_closed");
  expect((await call("review_limit_ladder", { date: "2026-12-12" })).status).toBe(
    "non_trading_day",
  );
  expect(run).not.toHaveBeenCalled();
  run.mockResolvedValueOnce({
    data: { rows: [{ ...seal(B, 4), consecutiveBoards: undefined, boardCount: 4 }] },
  });
  const data = await call("review_limit_ladder");
  expect(data).toMatchObject({
    date: prior,
    status: "partial",
    rotation: { pending: null, confirmed: null },
    rows: [{ height: null }],
  });
});

it("never converts an empty, mismatched or failed source to zero broken boards", async () => {
  run.mockResolvedValueOnce({ data: { rows: [] } });
  expect((await call("review_limit_ladder")).status).toBe("unavailable");
  run
    .mockResolvedValueOnce({ data: { rows: up[date] } })
    .mockResolvedValueOnce({ data: { date, rows: up[prior] } })
    .mockResolvedValueOnce({ data: { rows: up[base] } })
    .mockRejectedValueOnce(new Error("no connection"));
  expect(await call("review_limit_ladder")).toMatchObject({
    status: "partial",
    broken: null,
    brokenShare: null,
    priorCohort: null,
    rotation: { confirmed: null },
  });
});

it("separates historical auction deviation from prediction and ignores the late backfill and out-of-order snapshot", async () => {
  vi.spyOn(Date, "now").mockReturnValue(+at(date, "09:25:11"));
  const q = {
    symbol: B,
    price: 10.4,
    open: 10.4,
    high: 10.4,
    low: 10.4,
    volume: 200,
    amount: 2080,
    prevClose: 10,
    time: at(date, "09:25:09").toISOString(),
  };
  run.mockResolvedValueOnce({
    data: { quotes: [q, { ...q, price: 11, time: at(date, "09:25:03").toISOString() }] },
  });
  const data = await call("scan_opening_auction", { symbols: [B, D] });
  expect(run.mock.calls.map((c) => c.slice(0, 2))).toEqual([
    ["quote.batch.cn", { symbols: [B, D] }],
  ]);
  expect(data.missing).toEqual([D]);
  expect(data).toMatchObject({
    previousSession: prior,
    expectation: { status: "no_prior_plan" },
    metricCoverage: { floatTurnover: 0, volumeMultiple: 1, gap: 1 },
    rows: [
      { symbol: B, price: 10.4, volumeMultiple: 2, gapBaselineDays: 3 },
      { symbol: D, gapVsMedian: null },
    ],
  });
  expect(data.rows[0].gapVsMedian).toBeCloseTo(0.03);
});

const archivedTape = (symbol: string) => ({
  symbol,
  date,
  auction: { open: { time: "09:25:01", volume: 1000, price: 10 } },
  rows: Array.from({ length: 10 }, (_, i) => ({
    date,
    time: `09:${30 + i}:45`,
    price: i < 5 ? 9.9 : 10.1,
    volume: 100,
    side: i < 5 ? "buy" : "sell",
  })),
});
it("compares opening pressure and price separately, excluding the next window and retaining unknown sides", async () => {
  const first = archivedTape(A),
    second = archivedTape(B);
  first.rows.push({ ...first.rows[0]!, time: "09:40:00", price: 4 });
  run.mockResolvedValueOnce({ data: first }).mockResolvedValueOnce({
    data: { ...second, rows: second.rows.map((r, i) => (i <= 1 ? { ...r, side: null } : r)) },
  });
  const out = await call("replay_opening_pressure", { date, symbols: [A, B] });
  expect(out).toMatchObject({
    status: "partial",
    observed: 1,
    rows: [
      {
        first: { pressure: 1 },
        second: { pressure: -1 },
        repaired: true,
        firstResponse: { pattern: "buy_stalled" },
        secondResponse: { pattern: "sell_held" },
      },
      { status: "partial", first: { pressure: null }, firstResponse: null },
    ],
  });
  expect(out.rows[0].secondMove).toBeCloseTo(10.1 / 9.9 - 1);
  expect(out.rows[0].firstResponse.perTenPoints).toBeCloseTo(-0.001, 8);
  expect(out.rows[0].secondResponse.perTenPoints).toBeCloseTo(-(10.1 / 9.9 - 1) / 10, 8);
  expect(run.mock.calls[0]?.slice(0, 2)).toEqual(["equity.ticks.cn", { symbol: A, date }]);
});
it("suppresses weak imbalance and cannot infer a second response from a missing first mark", async () => {
  const a = archivedTape(A),
    b = archivedTape(B);
  a.rows[0]!.side = "sell";
  a.rows[1]!.side = "sell";
  b.rows.splice(1, 1);
  run.mockResolvedValueOnce({ data: a }).mockResolvedValueOnce({ data: b });
  const result = await call("replay_opening_pressure", {
    date,
    symbols: [A, B],
    pressureFloor: 0.25,
  });
  expect(result.rows[0].first.pressure).toBeCloseTo(0.2);
  expect(result.rows[0].firstResponse).toBeNull();
  expect(result.rows[1]).toMatchObject({
    firstResponse: null,
    secondResponse: null,
    secondMove: null,
    repaired: null,
  });
});
it("compares fixed basket activity even without leadership, refusing incomplete membership", async () => {
  const basket = { theme: "fixed", symbols: [A, B, C], evidence: "declared sample" };
  const tool: AgentTool = dragonTools(db.db).find((t) => t.name === "find_theme_leaders")!;
  const result = await tool.execute(tool.parameters.parse({ basket, date }), {
    sessionId: "a",
    toolCallId: "b",
    onUpdate: () => {},
  });
  expect(JSON.parse(result.content)).toMatchObject({
    status: "no_confirmation",
    rotation: {
      status: "observed",
      changed: null,
      rows: [{ activityChange: 0 }, { activityChange: 0 }, { activityChange: 0 }],
    },
  });
  expect(
    reportSchema.parse((result.details as { report: unknown }).report).blocks[0],
  ).toMatchObject({ kind: "table", matched: 3 });
  expect(tool.parameters.safeParse({ basket: { ...basket, symbols: [A, A, B] } }).success).toBe(
    false,
  );
  expect(
    (await call("find_theme_leaders", { date, basket: { ...basket, symbols: [A, B, C, D] } }))
      .rotation.status,
  ).toBe("insufficient_history");
  expect(run).not.toHaveBeenCalled();
});
it("rejects out-of-range replay before spending quota; no substitution on missing, mismatched or ambiguous prints", async () => {
  for (const d of ["2026-08-12", "2026-12-13", "2026-12-15"])
    await call("replay_opening_pressure", { date: d, symbols: [A] });
  expect(run).not.toHaveBeenCalled();
  const third = archivedTape(C);
  run
    .mockResolvedValueOnce({ data: { ...archivedTape(A), auction: {} } })
    .mockResolvedValueOnce({ data: { ...archivedTape(B), date: prior } })
    .mockResolvedValueOnce({ data: { ...third, rows: [...third.rows, third.rows[0]] } });
  expect(await call("replay_opening_pressure", { date, symbols: [A, B, C] })).toMatchObject({
    status: "unavailable",
    rows: [{ status: "missing_match" }, { status: "misaligned" }, { status: "ambiguous_seconds" }],
  });
});
it("stops a paid replay or ladder on refusal and only returns controlled reasons", async () => {
  const error = new DatasourceError("upstream_blocked", "private vendor detail", {
    httpStatus: 404,
    issues: ["licence_rejected"],
  });
  run.mockRejectedValueOnce(error);
  const out = await call("replay_opening_pressure", { date, symbols: [A, B, C] });
  expect(out).toMatchObject({
    feedFailure: { reason: "licence_rejected" },
    rows: [{ status: "unavailable" }, { status: "not_requested" }, { status: "not_requested" }],
  });
  expect(JSON.stringify(out)).not.toContain("private vendor detail");
  run.mockResolvedValueOnce({ data: { rows: up[date] } }).mockRejectedValueOnce(error);
  expect(await call("review_limit_ladder", { date })).toMatchObject({
    status: "partial",
    failures: [{ reason: "licence_rejected" }],
    broken: null,
  });
  expect(run).toHaveBeenCalledTimes(3);
});
it("distinguishes upstream failure from a weak market without echoing raw errors", async () => {
  vi.spyOn(Date, "now").mockReturnValue(+at(date, "09:25:11"));
  run.mockRejectedValueOnce(
    new DatasourceError("http_error", "private upstream details", { httpStatus: 404 }),
  );
  const result = await call("scan_opening_auction");
  expect(result).toMatchObject({
    status: "unavailable",
    landscape: null,
    feedFailure: { code: "http_error", httpStatus: 404 },
  });
  expect(JSON.stringify(result)).not.toContain("private upstream details");
});

it("isolates focused batches from a separate full scan and honors explicit empty ranks", async () => {
  vi.spyOn(Date, "now").mockReturnValue(+at(date, "09:25:11"));
  const quotes = [A, B, C].map((symbol) => ({
    symbol,
    price: 10.4,
    open: 10.4,
    high: 10.4,
    low: 10.4,
    volume: 20,
    amount: 208,
    prevClose: 10,
    floatMarketCap: 0,
    time: at(date, "09:25:09").toISOString(),
  }));
  run.mockResolvedValueOnce({ data: { quotes } }).mockResolvedValueOnce({ data: { quotes } });
  const data = await call("scan_opening_auction", { symbols: [A], limit: 1 });
  expect(data).toMatchObject({
    requestedSort: "auto",
    sort: "amountCny",
    rankable: 1,
    scope: "focus",
    landscape: null,
    focusSummary: { observed: 1 },
    universe: 1,
  });
  expect(await call("scan_opening_auction", { sort: "floatTurnover" })).toMatchObject({
    rankable: 0,
    rows: [],
    landscape: { market: { observed: 3 } },
  });
});

it("compares an explicit plan before ranking, retaining non-winners and respecting inclusive boundaries", async () => {
  vi.spyOn(Date, "now").mockReturnValue(+at(date, "09:25:11"));
  const quotes = [A, B, C].map((symbol) => ({
    symbol,
    price: 10.4,
    open: 10.4,
    high: 10.4,
    low: 10.4,
    volume: 20,
    amount: 208,
    prevClose: 10,
    time: at(date, "09:25:09").toISOString(),
  }));
  const plan = {
    date,
    recordedAt: `${prior}T21:00:00+08:00`,
    evidence: "user scenario 1",
    ranges: [
      { symbol: A, low: 0.06, high: 0.08 },
      { symbol: B, low: 0.02, high: 0.04 },
      { symbol: C, low: -0.02, high: 0.01 },
      { symbol: D, low: -0.01, high: 0.01 },
    ],
  };
  const name = "scan_opening_auction";
  run.mockResolvedValueOnce({ data: { quotes } });
  const data = await call(name, { plan, sort: "gap", limit: 1 });
  expect(data.rows).toHaveLength(1);
  expect(data.expectation).toMatchObject({
    status: "supplied_unverified",
    comparisons: [
      { outcome: "below" },
      { outcome: "within" },
      { outcome: "above" },
      { outcome: "unknown" },
    ],
  });
  expect(safeDefaults(name, { plan, limit: 1 })).toEqual({ limit: 1 });
  for (const variant of [{ date: prior }, { recordedAt: `${date}T01:15:00Z` }]) {
    run.mockResolvedValueOnce({ data: { quotes } });
    expect((await call(name, { plan: { ...plan, ...variant } })).expectation).toEqual({
      status: "wrong_session_or_late",
    });
  }
});

const point = (time: string, price: number) => ({ time, price, volume: 10 });
function intraday(symbol: string, prices: number[], day = date) {
  return {
    data: {
      symbol,
      date: day,
      points: prices.map((p, i) => point(["10:00", "10:05", "10:10"][i]!, p)),
    },
  };
}
it("compares exact event marks, never forward-filling missing peers or stale sessions", async () => {
  run
    .mockResolvedValueOnce(intraday(A, [10, 11, 10]))
    .mockResolvedValueOnce(intraday(B, [10, 9, 10]))
    .mockResolvedValueOnce(intraday(C, [10, 10]))
    .mockResolvedValueOnce(intraday(D, [10, 11, 11], prior));
  const data = await call("compare_intraday_event", {
    date,
    symbols: [A, B, C, D],
    eventTime: "10:05",
  });
  expect(data).toMatchObject({
    status: "partial",
    comparable: { before: 3, after: 2 },
    rows: [{ status: "ok" }, { status: "ok" }, { afterMove: null }, { status: "misaligned" }],
  });
  expect(data.rows[0].beforeMove).toBeCloseTo(0.1);
  expect(data.rows[1].afterMove).toBeCloseTo(1 / 9);
});
it("does not bridge lunch, look ahead, or substitute today's feed for a historical request", async () => {
  vi.spyOn(Date, "now").mockReturnValue(+at(date, "10:06:00"));
  const args = { date, eventTime: "10:05", symbols: [A, B] };
  expect((await call("compare_intraday_event", { ...args, date: prior })).status).toBe(
    "today_only",
  );
  expect((await call("compare_intraday_event", { ...args, eventTime: "12:00" })).status).toBe(
    "outside_session",
  );
  expect((await call("compare_intraday_event", { ...args, eventTime: "13:01" })).status).toBe(
    "not_ready",
  );
  expect(run).not.toHaveBeenCalled();
  run
    .mockResolvedValueOnce(intraday(A, [10, 11, 10]))
    .mockResolvedValueOnce(intraday(B, [10, 9, 10]));
  expect(await call("compare_intraday_event", args)).toMatchObject({
    after: null,
    comparable: { after: 0 },
  });
  vi.spyOn(Date, "now").mockReturnValue(+at(date, "14:00:00"));
  expect((await call("compare_intraday_event", { ...args, eventTime: "13:01" })).before).toBeNull();
});

it("switches stale full-market snapshots to the broker, scales only matching prior closes and excludes unknown identities", async () => {
  vi.spyOn(Date, "now").mockReturnValue(+at(date, "09:26:00"));
  const row = {
    dm: A.slice(0, 6),
    p: 10,
    o: 10,
    h: 10,
    l: 10,
    pv: 11000,
    cje: 110000,
    yc: 9,
    t: `${date} 09:25:02`,
  };
  run
    .mockResolvedValueOnce({
      data: {
        quotes: [
          {
            symbol: A,
            time: `${prior}T15:34:00+08:00`,
            price: 9,
            prevClose: 9,
            volume: 4000,
            amount: 36000,
            floatMarketCap: 9000000,
          },
        ],
      },
    })
    .mockResolvedValueOnce({ data: { truncated: false, rows: [row, { ...row, dm: "600099" }] } });
  const result = await call("scan_opening_auction");
  expect(run.mock.calls.map((c) => c[0])).toEqual(["quote.all.cn", "cn.equity.by_245"]);
  expect(result).toMatchObject({
    liveRows: 1,
    rows: [
      {
        symbol: A,
        price: 10,
        volume: 11000,
        source: "cn.equity.by_245",
        floatMarketCapCny: 10000000,
        capBasis: "previous_close_scaled",
      },
    ],
  });
});

it("limits focused requests, drops stale, off-list and mismatched prints and stops on refusal", async () => {
  const symbols = Array.from({ length: 61 }, (_, i) => `${600001 + i}.SH`);
  expect(focusSymbols.safeParse([...symbols, A]).success).toBe(false);
  const q = {
    symbol: A,
    price: 10,
    open: 10,
    low: 10,
    high: 10,
    prevClose: 9,
    amount: 10000,
    volume: 1000,
    time: `${date}T09:25:01+08:00`,
  };
  run
    .mockResolvedValueOnce({
      data: {
        quotes: [
          q,
          { ...q, symbol: B, time: `${prior}T09:25:01+08:00` },
          { ...q, symbol: C, amount: 20000 },
          { ...q, symbol: D, high: 11 },
          { ...q, symbol: symbols[20] },
          null,
        ],
      },
    })
    .mockResolvedValueOnce({ data: { quotes: [{ ...q, symbol: symbols[20] }] } })
    .mockRejectedValueOnce(new DatasourceError("rate_limited", "sensitive"));
  const data = await fetchFocus(date, symbols, () => +at(date, "09:25:04"));
  expect(data).toMatchObject({ blocked: true, attempted: 3, failure: { code: "rate_limited" } });
  expect(data.quotes.map((q) => q.symbol)).toEqual([A, symbols[20]]);
  expect(run.mock.calls.map((c) => c.slice(0, 2))).toEqual(
    [0, 20, 40].map((i) => ["quote.batch.cn", { symbols: symbols.slice(i, i + 20) }]),
  );
  expect(JSON.stringify(data)).not.toContain("sensitive");
});

it("rejects a batch received at the continuous open, never falling back to the market", async () => {
  const clock = vi
    .fn()
    .mockReturnValueOnce(+at(date, "09:29:59"))
    .mockReturnValue(+at(date, "09:30:00"));
  run.mockResolvedValueOnce({
    data: {
      quotes: [
        {
          symbol: A,
          price: 10,
          open: 10,
          high: 10,
          low: 10,
          volume: 100,
          amount: 1000,
          prevClose: 9,
          time: `${date}T09:25:00+08:00`,
        },
      ],
    },
  });
  expect((await fetchFocus(date, [A], clock)).quotes).toEqual([]);
  expect(run).toHaveBeenCalledTimes(1);
});
