import { reportSchema } from "@epoch/agent/report";
import { createDatabase, type DatabaseHandle, schema } from "@epoch/db";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { relayBacktestTool } from "./relay-backtest";
import { environmentTool, observeEnvironment } from "./relay-environment";
import { sessionsThrough } from "./short-term";

const end = "2026-12-15";
const dates = sessionsThrough(end, 26);
let handle: DatabaseHandle;
beforeAll(async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-16T11:10:00+08:00"));
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const symbols = ["600001.SH", "600002.SH", "000001.SZ"];
  await handle.db.insert(schema.instruments).values(
    symbols.map((symbol) => ({
      id: symbol,
      symbol,
      name: symbol,
      market: "cn",
      currency: "CNY",
      assetClass: "equity" as const,
      exchange: symbol.slice(-2),
      lotSize: 100,
      priceLimitPct: 0.1,
    })),
  );
  await handle.db.insert(schema.candles).values(
    dates.flatMap((d, i) =>
      symbols.map((symbol, k) => {
        const price = i % 2 ? [10.6, 9.4, 10][k]! : 10;
        const ts = new Date(`${d}T15:00:00+08:00`);
        return {
          instrumentId: symbol,
          interval: "1d" as const,
          ts,
          open: price,
          close: price,
          high: price,
          low: price,
          volume: 1000000,
          ingestedAt: i === 1 && k === 0 ? new Date(`${dates[2]}T09:15:00+08:00`) : ts,
        };
      }),
    ),
  );
});
afterAll(async () => {
  vi.restoreAllMocks();
  await handle.close();
});
async function run(args: Record<string, unknown> = {}, signal?: AbortSignal) {
  const tool = relayBacktestTool(handle.db);
  const out = await tool.execute(tool.parameters.parse({ sessions: 24, perGroup: 1, ...args }), {
    signal,
    sessionId: "a",
    toolCallId: "b",
    onUpdate: () => {},
  });
  return { data: JSON.parse(out.content), details: JSON.parse(JSON.stringify(out.details)) };
}
it("holds out the last third, uses only completed sessions and replays identical data with the same fingerprint", async () => {
  const { data, details } = await run();
  expect(data).toMatchObject({
    status: "exploratory",
    pointInTime: false,
    config: { end },
    early: { matched: 8, to: dates[17] },
    holdout: { matched: 4, from: dates[18], to: end },
  });
  expect(data.accounts).toBeUndefined();
  expect(details.accounts.holdout[0].trades).toHaveLength(4);
  const report = reportSchema.parse(details.report);
  expect(report.blocks).toHaveLength(5);
  expect(report.notice).toContain("日线回顾");
  expect(report.blocks[0]).toMatchObject({ kind: "table", matched: 2 });
  expect(report.blocks[1]).toMatchObject({ kind: "table", matched: 6 });
  expect((await run({ end })).data).toEqual(data);
  const strict = (await run({ timing: "as_known" })).data;
  expect(strict.dataHash).toBe(data.dataHash);
  expect(strict.configHash).not.toBe(data.configHash);
  expect(strict.early).toMatchObject({ matched: 7, lowCoverage: 1 });
  expect(strict.holdout).toEqual(data.holdout);
});
it("does not silently move the clock, register an experiment, or accept arbitrary strategy code", async () => {
  const tool = relayBacktestTool(handle.db);
  for (const args of [{ sessions: 121 }, { hold: 0 }, { experimentId: "x" }, { strategy: "code" }])
    expect(tool.parameters.safeParse(args).success).toBe(false);
  expect((await run({ end: "2026-12-16" })).data.status).toBe("invalid_window");
  expect((await run({ end: "2026-12-13" })).data.status).toBe("invalid_window");
  await expect(run({}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
});
it("keeps unavailable cohorts null, not flat, without emitting misleading equity series", async () => {
  const { data, details } = await run({ end: "2026-06-10" });
  expect(data.status).toBe("insufficient_data");
  expect(data.holdout.strongMinusFlat).toBeNull();
  expect(data.holdout.groups[0].net).toBeNull();
  expect(reportSchema.parse(details.report).blocks).toHaveLength(2);
});

it("reads the same history as the backtest without inventing zeroes for undersized groups", async () => {
  const tool = environmentTool(handle.db);
  const result = await tool.execute(tool.parameters.parse({ window: 12, end }), {
    sessionId: "a",
    toolCallId: "b",
    onUpdate: () => {},
  });
  const data = JSON.parse(result.content);
  expect(data).toMatchObject({
    dataHash: (await run()).data.dataHash,
    status: "insufficient_data",
    shift: null,
    latest: { reason: "thin_cohort" },
    previous: { paired: 0, strongAhead: null },
  });
  expect(data.days).toBeUndefined();
  const report = reportSchema.parse((result.details as { report: unknown }).report);
  for (const block of report.blocks)
    if (block.kind === "table")
      expect(block.rows.every((r) => r.length === block.columns.length)).toBe(true);
});

it("freezes yesterday's cohorts before checking coverage and separates overnight gains from red-but-fading closes", () => {
  const stocks = Array.from({ length: 30 }, (_, i) => ({
    symbol: `6000${String(i).padStart(2, "0")}.SH`,
    name: `n${i}`,
    lotSize: 100,
    priceLimitPct: 0.1,
  }));
  const bar = (close: number, open = close) => ({ open, close, volume: 100, arrival: 1 });
  const base = new Map(stocks.map((s) => [s.symbol, bar(100)]));
  const prior = new Map(stocks.map((s, i) => [s.symbol, bar(i < 10 ? 105 : i < 20 ? 95 : 100)]));
  const current = new Map(
    stocks.map((s, i) => [s.symbol, i < 10 ? bar(106, 110) : i < 20 ? bar(96, 95) : bar(100)]),
  );
  const read = (mode: "as_known" | "retrospective") =>
    observeEnvironment(end, stocks, base, prior, current, mode, 5);
  const before = read("as_known");
  expect(before.strong).toMatchObject({ members: 10, observed: 10, fading: 1, positive: 0 });
  expect(before.strong.gap).toBeCloseTo(110 / 105 - 1);
  expect(before.strongSpread).toBeCloseTo(106 / 110 - 1);
  expect(before.weakSpread).toBeCloseTo(96 / 95 - 1);
  current.delete(stocks[0]!.symbol);
  expect(read("as_known").reason).toBeNull();
  current.delete(stocks[1]!.symbol);
  expect(read("as_known")).toMatchObject({
    reason: "thin_cohort",
    strong: { members: 10, observed: 8, move: null },
    weakSpread: null,
  });
  for (const s of stocks.slice(0, 4))
    prior.get(s.symbol)!.arrival = Date.parse(`${end}T09:15:00+08:00`);
  expect(read("as_known")).toMatchObject({ reason: "signal_coverage", timely: 26, eligible: 26 });
  expect(read("retrospective").eligible).toBe(30);
});

it("returns a shift only for adjacent complete paired windows, not when a group disappears", async () => {
  const isolated = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  try {
    const symbols = Array.from({ length: 15 }, (_, i) => `${600100 + i}.SH`);
    await isolated.db.insert(schema.instruments).values(
      symbols.map((symbol) => ({
        id: symbol,
        symbol,
        name: symbol,
        assetClass: "equity" as const,
        market: "cn",
        exchange: "SH",
        currency: "CNY",
      })),
    );
    const sessions = dates.slice(-8);
    for (const [i, d] of sessions.entries()) {
      const ts = new Date(`${d}T15:00:00+08:00`);
      await isolated.db.insert(schema.candles).values(
        symbols.map((s, k) => {
          const close = 10 * (k < 5 ? 1.06 : k < 10 ? 0.94 : 1) ** i;
          const open = k < 5 ? close / (i < 5 ? 1.01 : 0.99) : close;
          return {
            instrumentId: s,
            interval: "1d" as const,
            ts,
            ingestedAt: ts,
            volume: 1000000,
            close,
            open,
            high: Math.max(open, close),
            low: Math.min(open, close),
          };
        }),
      );
    }
    const tool = environmentTool(isolated.db);
    const call = async (minMembers: number) =>
      JSON.parse(
        (
          await tool.execute(tool.parameters.parse({ window: 3, minMembers, timing: "as_known" }), {
            sessionId: "fixture",
            toolCallId: "test",
            onUpdate: () => {},
          })
        ).content,
      );
    const result = await call(5);
    expect(result).toMatchObject({
      status: "observed",
      previous: { paired: 3, strongAhead: 3 },
      recent: { paired: 3, strongAhead: 0, strong: { fading: 1 } },
    });
    expect(result.shift.strongSpread).toBeCloseTo(-0.02, 8);
    expect((await call(6)).shift).toBeNull();
  } finally {
    await isolated.close();
  }
});
