import { expect, it } from "vitest";
import { batchPlans } from "./plans";
import { auctionDataDate, formatDataDate } from "./runner";

it("requires the requested Shanghai date and phase, not daily candle freshness or a zero exit code", () => {
  const date = formatDataDate(new Date("2026-12-15T23:59:00Z"));
  expect(date).toBe("2026-12-16");
  const receipt = (open: number, close: number) =>
    `log\n[auction:receipt] ${JSON.stringify({ date, open, close })}\r\n`;
  expect(auctionDataDate(receipt(1, 0), "open", date)).toBe(date);
  expect(auctionDataDate(receipt(1, 0), "close", date)).toBeNull();
  expect(auctionDataDate(receipt(0, 2), "both", date)).toBeNull();
  expect(auctionDataDate(receipt(1, 2), "both", date)).toBe(date);
  expect(auctionDataDate(receipt(1, 2), "open", "2026-12-17")).toBeNull();
  for (const bad of ["", "[auction:receipt] {", receipt(0, 0)])
    expect(auctionDataDate(bad, "open", date)).toBeNull();
  const copy = batchPlans(
    new Map([
      [
        "copy",
        {
          id: "copy",
          template: "intraday.auction_open",
          enabled: true,
          at: "09:26",
          seconds: null,
        },
      ],
    ]),
  );
  expect(copy.find((p) => p.id === "copy")?.auctionSession).toBe("open");
});
