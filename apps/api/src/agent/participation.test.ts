import { reportSchema } from "@epoch/agent/report";
import { DatasourceError } from "@epoch/datasource";
import { createDatabase, type DatabaseHandle, schema } from "@epoch/db";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { configureOverviewDatasourceClient } from "../services/market";
import { participationTool } from "./participation";

vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: async () => {},
}));
const date = "2026-12-14",
  prior = "2026-12-11",
  base = "2026-12-10";
const time = (d: string, t: string) => `${d}T${t}:00+08:00`;
const symbols = ["600001.SH", "600002.SH", "600003.SH", "600004.SH"];
let handle: DatabaseHandle;
const run = vi.fn();
beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  await handle.db.insert(schema.instruments).values(
    symbols.map((symbol) => ({
      id: symbol,
      symbol,
      name: symbol,
      market: "cn",
      assetClass: "equity" as const,
      currency: "CNY",
      exchange: "SH",
    })),
  );
  await handle.db.insert(schema.candles).values(
    symbols.flatMap((symbol, i) =>
      [base, prior].map((d) => {
        const ts = new Date(time(d, "15:00"));
        return {
          instrumentId: symbol,
          interval: "1d" as const,
          ts,
          ingestedAt: i === 3 && d === prior ? new Date(time(date, "09:31")) : ts,
          volume: 1000 - i * 100,
          open: 100,
          high: 110,
          low: 90,
          close: d === prior ? 100 : [94, 106, 100, 94][i]!,
        };
      }),
    ),
  );
});
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(time(date, "09:43")));
  configureOverviewDatasourceClient({ run });
});
afterEach(() => {
  vi.restoreAllMocks();
  run.mockReset();
  configureOverviewDatasourceClient(null);
});
afterAll(() => handle.close());
const bar = (d: string, t: string, open: number, close: number) => ({
  time: time(d, t),
  open,
  close,
  high: Math.max(open, close),
  low: Math.min(open, close),
  volume: 100,
});
function feed(i: number, open: number, first: number, last: number) {
  return {
    data: {
      symbol: symbols[i],
      interval: "5m",
      bars: [
        bar(prior, "15:00", 100, 100),
        bar(date, "09:35", open, first),
        bar(date, "09:40", first, last),
        bar(date, "09:45", last, 500),
      ],
    },
  };
}
async function call(args: Record<string, unknown> = {}) {
  const tool = participationTool(handle.db);
  const result = await tool.execute(tool.parameters.parse({ date, first: "09:35", ...args }), {
    sessionId: "test",
    toolCallId: "fixed",
    onUpdate: () => {},
  });
  const data = JSON.parse(result.content);
  if (data.rows?.length)
    expect(reportSchema.safeParse((result.details as { report: unknown }).report).success).toBe(
      true,
    );
  return data;
}
it("keeps prior winners, laggards and flat controls fixed and distinguishes repaired from newly damaged names", async () => {
  run
    .mockResolvedValueOnce(feed(0, 110, 111, 105))
    .mockResolvedValueOnce(feed(1, 96, 94, 97))
    .mockResolvedValueOnce(feed(2, 100, 100, 100));
  const data = await call({ perGroup: 1 });
  expect(run.mock.calls[0]?.slice(0, 2)).toEqual([
    "equity.minute_bars.cn",
    expect.objectContaining({ from: prior, to: date, interval: "5m" }),
  ]);
  expect(data).toMatchObject({
    until: "09:40",
    priorSession: prior,
    status: "sample_only",
    summary: {
      planned: 3,
      observed: 3,
      abovePrior: 1,
      aboveOpen: 1,
      positiveButFading: 1,
      underwaterFirst: 1,
      reclaimedOpen: 1,
      newlyUnderwater: 1,
      onePrice: 1,
    },
  });
  expect(data.rows.map((r: { symbol: string }) => r.symbol)).toEqual(symbols.slice(0, 3));
  expect(data.eligible.strong).toBe(1);
  expect(data.rows[0].fromOpen).toBeCloseTo(105 / 110 - 1);
  expect(data.rows[0].offHigh).toBeCloseTo(105 / 111 - 1);
  expect(data.rows[1].amountCny).toBeNull();
});
it("retains a named stock and raw minute comparison without using a daily bar backfilled after open", async () => {
  run.mockResolvedValueOnce(feed(3, 100, 99, 101)).mockResolvedValueOnce(feed(1, 100, 101, 101));
  const data = await call({ symbols: [symbols[3], symbols[1]] });
  expect(data.rows[0]).toMatchObject({
    name: symbols[3],
    priorReturn: null,
    priorClose: null,
    prior: 100,
    status: "observed",
  });
});
it("preserves missing observations, price conflicts, duplicated bars and identity mismatches", async () => {
  const missing = feed(0, 100, 100, 102),
    wrong = feed(1, 100, 99, 100),
    dup = feed(2, 100, 100, 100);
  missing.data.bars.splice(1, 1);
  wrong.data.bars[0]!.close = 90;
  dup.data.bars.push(dup.data.bars[1]!);
  run
    .mockResolvedValueOnce(missing)
    .mockResolvedValueOnce(wrong)
    .mockResolvedValueOnce(dup)
    .mockResolvedValueOnce(feed(0, 100, 100, 100));
  expect(await call({ symbols })).toMatchObject({
    status: "unavailable",
    summary: { planned: 4, observed: 0, fromOpen: null },
    rows: [
      { status: "incomplete_path" },
      { status: "prior_mismatch" },
      { status: "duplicate" },
      { status: "misaligned" },
    ],
  });
});
it("separates a bounce below open from recovery and never labels a missing prior day return as flat", async () => {
  const first = feed(0, 100, 92, 98);
  const second = feed(1, 100, 99, 101);
  second.data.bars[1]!.volume = 0;
  run.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const data = await call({ symbols: [...symbols.slice(0, 2), "600099.SH"] });
  expect(data).toMatchObject({
    status: "partial",
    summary: {
      observed: 1,
      underwaterFirst: 1,
      stillUnderwater: 1,
      reclaimedOpen: 0,
      bouncedBelowOpen: 1,
      secondUp: 1,
    },
    rows: [
      { status: "observed" },
      { status: "no_trade" },
      { status: "unknown_equity", priorReturn: null },
    ],
  });
  expect(run).toHaveBeenCalledTimes(2);
});

it("uses the afternoon after the break without inventing lunchtime bars", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(time(date, "13:08")));
  const full = Array.from({ length: 24 }, (_, i) => {
    const end = 575 + i * 5;
    return bar(
      date,
      `${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}`,
      100,
      100,
    );
  });
  for (const symbol of symbols.slice(0, 2))
    run.mockResolvedValueOnce({
      data: {
        symbol,
        interval: "5m",
        bars: [bar(prior, "15:00", 100, 100), ...full, bar(date, "13:05", 100, 101)],
      },
    });
  expect(await call({ first: "11:30", symbols: symbols.slice(0, 2) })).toMatchObject({
    until: "13:05",
    summary: { observed: 2, secondUp: 2 },
  });
});
it("rejects future, weekend, lunch, duplicate names or reversed checkpoints without requests", async () => {
  expect((await call({ until: "09:45" })).status).toBe("not_ready");
  expect((await call({ date: "2026-12-13" })).status).toBe("non_trading_day");
  expect((await call({ first: "09:40", until: "09:35" })).status).toBe("invalid_window");
  await expect(call({ until: "12:05" })).rejects.toThrow();
  await expect(call({ symbols: [symbols[0], symbols[0]] })).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
});
it("stops a serial batch on refusal without substituting another name or echoing upstream errors", async () => {
  run
    .mockResolvedValueOnce(feed(0, 100, 99, 100))
    .mockRejectedValueOnce(
      new DatasourceError("rate_limited", "sensitive upstream detail", { httpStatus: 429 }),
    );
  const data = await call({ perGroup: 1 });
  expect(data).toMatchObject({
    status: "partial",
    summary: { planned: 3, observed: 1, missing: 2 },
    rows: [{ status: "observed" }, { status: "unavailable" }, { status: "stopped" }],
  });
  expect(run).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(data)).not.toContain("sensitive upstream");
});
