import { reportSchema } from "@epoch/agent/report";
import { expect, it } from "vitest";
import { filters, screen } from "./screen";

function stock(
  symbol: string,
  changePercent: number,
  updatedAt = "2026-01-02T01:00:00Z",
  volume = 10,
) {
  return {
    symbol,
    name: symbol,
    sector: "Energy",
    assetClass: "equity" as const,
    currency: "CNY",
    quote: {
      price: 10,
      change: 1,
      previousClose: 9,
      dayLow: 8,
      dayHigh: 11,
      changePercent,
      volume,
      updatedAt,
    },
  };
}
it("uses one market-local date, excludes invalid rows and ranks before limiting", () => {
  const output = screen(
    [
      stock("A", 0.03),
      stock("B", 0.05, "2026-01-01T23:00:00Z"),
      stock("C", 0.2, "2026-01-01T08:00:00Z"),
      stock("D", 0.22, undefined, 0),
      stock("E", -0.01),
    ],
    filters.parse({ minChange: 0.03, limit: 1, sector: "energy" }),
  );
  const report = reportSchema.parse(output.details.report);
  expect(report.from).toBe("2026-01-02");
  expect(report.blocks[0]).toMatchObject({
    total: 5,
    eligible: 3,
    matched: 2,
    rows: [["B", "B", 0.05, 10, "CNY", 10, "Energy", "2026-01-01T23:00:00.000Z"]],
  });
  expect(JSON.parse(output.content).rows[0].symbol).toBe("B");
});
it("returns empty evidence and rejects inconsistent filters", () => {
  expect(screen([], filters.parse({})).details.report.blocks[0]).toMatchObject({
    eligible: 0,
    rows: [],
  });
  expect(() => screen([], filters.parse({ minChange: 0.1, maxChange: 0 }))).toThrow();
});
