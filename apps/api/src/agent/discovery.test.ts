import { reportSchema } from "@epoch/agent/report";
import type { DailyWindow } from "@epoch/db";
import { expect, it } from "vitest";
import { discover, discoveryQuery, factorSnapshot } from "./discovery";

const day = 86400000;
function sample(
  symbol: string,
  price = 120,
  volume = 200,
  sector: string | null = "Energy",
): DailyWindow {
  return {
    symbol,
    name: symbol,
    sector,
    bars: Array.from({ length: 21 }, (_, i) => [
      Date.UTC(2026, 0, 1) + day * i,
      i === 20 ? price : 100,
      i === 20 ? volume : 100,
    ]),
  };
}
it("uses prior volume only, subtracts unfiltered median and groups before truncation", () => {
  const data = factorSnapshot([
    sample("A"),
    sample("B", 110),
    sample("C", 90),
    sample("D", 130, 100, null),
  ]);
  const output = discover(
    data,
    discoveryQuery.parse({
      sector: "energy",
      limit: 1,
      minVolumeRatio: 2,
      breakout: true,
      aboveAverage: true,
      risingToday: true,
    }),
  );
  const result = JSON.parse(output.content);
  expect(result).toMatchObject({
    from: "2026-01-01",
    to: "2026-01-21",
    eligible: 4,
    matched: 2,
    rows: [{ symbol: "A", volumeRatio: 2 }],
    groups: [{ size: 3, hits: 2, breadth: 2 / 3 }],
  });
  expect(result.baseline).toBeCloseTo(0.15);
  expect(result.rows[0].relative).toBeCloseTo(0.05);
  expect(result.rows[0].breakoutGap).toBeCloseTo(0.2);
  expect(result.rows[0].maGap).toBeCloseTo(120 / 101 - 1);
  expect(reportSchema.parse(output.details.report).blocks).toHaveLength(2);
});
it("distinguishes incomplete, invalid, stale and offset series", () => {
  const short = sample("short");
  short.bars.shift();
  const invalid = sample("zero", 120, 0);
  const stale = sample("stale");
  for (const bar of stale.bars) bar[0] -= day;
  const gap = sample("gap");
  gap.bars[0]![0] -= day;
  const snapshot = factorSnapshot([sample("A"), sample("B"), short, invalid, stale, gap]);
  expect(snapshot).toMatchObject({
    total: 6,
    eligible: 2,
    excluded: { short: 1, invalid: 1, stale: 1, misaligned: 1 },
  });
  expect(factorSnapshot([sample("A"), gap])).toMatchObject({
    eligible: 0,
    tied: true,
    baseline: null,
  });
  expect(factorSnapshot([])).toMatchObject({ eligible: 0, from: "", to: "" });
});
it("does not hide drawdown after recovery or mutate cached ranking", () => {
  const recovered = sample("A");
  recovered.bars[12]![1] = 60;
  const snapshot = factorSnapshot([recovered, sample("B", 110, 350)]);
  expect(snapshot.rows[0]?.drawdown).toBeCloseTo(-0.4);
  for (const rank of ["volume", "resilience"]) {
    const result = JSON.parse(discover(snapshot, discoveryQuery.parse({ rank })).content);
    expect(result.rows[0].symbol).toBe("B");
  }
  expect(snapshot.rows[0]?.symbol).toBe("A");
  expect(
    JSON.parse(discover(snapshot, discoveryQuery.parse({ maxLoss: 0.2 })).content).matched,
  ).toBe(1);
  expect(
    JSON.parse(discover(snapshot, discoveryQuery.parse({ minVolumeRatio: 10 })).content),
  ).toMatchObject({ matched: 0, eligible: 2 });
});

it("does not shift the window to a newly listed short series or drop threshold ties", () => {
  const short = sample("new");
  short.bars = [[Date.UTC(2026, 0, 24), 100, 10]];
  const result = discover(
    factorSnapshot([short, sample("A", 120)]),
    discoveryQuery.parse({ minReturn: 0.2 }),
  );
  expect(JSON.parse(result.content)).toMatchObject({ eligible: 1, matched: 1, to: "2026-01-21" });
});
