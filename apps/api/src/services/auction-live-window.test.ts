import { describe, expect, it } from "vitest";
import { auctionLivePhaseAt, shanghaiDateString, validAuctionMatch } from "./auction-live-window";

describe("auctionLivePhaseAt", () => {
  it("returns the live phase only inside the extended auction windows", () => {
    // 2026-12-11 is a Friday (Asia/Shanghai).
    expect(auctionLivePhaseAt(new Date("2026-12-11T01:16:00.000Z"))).toBeNull(); // indicative only
    expect(auctionLivePhaseAt(new Date("2026-12-11T01:26:00.000Z"))).toBe("open"); // 09:26, after the match
    expect(auctionLivePhaseAt(new Date("2026-12-11T01:32:00.000Z"))).toBeNull(); // 09:32
    expect(auctionLivePhaseAt(new Date("2026-12-11T07:01:00.000Z"))).toBe("close"); // 15:01
    expect(auctionLivePhaseAt(new Date("2026-12-11T07:07:00.000Z"))).toBeNull(); // 15:07
    // Weekend: the auction does not happen.
    expect(auctionLivePhaseAt(new Date("2026-12-12T01:16:00.000Z"))).toBeNull();
  });
});
it("never presents yesterday, an indicative print or a future print as a live match", () => {
  const now = new Date("2026-12-11T09:25:05+08:00");
  expect(validAuctionMatch("2026-12-11", "09:25:01", "open", now)).toBe(true);
  expect(validAuctionMatch("2026-12-10", "09:25:01", "open", now)).toBe(false);
  for (const t of ["09:24:59", "09:25:06", "15:00:00"])
    expect(validAuctionMatch("2026-12-11", t, "open", now)).toBe(false);
});

describe("shanghaiDateString", () => {
  it("rolls over at the exchange midnight, not the process timezone", () => {
    expect(shanghaiDateString(new Date("2026-12-10T23:30:00.000Z"))).toBe("2026-12-11");
    expect(shanghaiDateString(new Date("2026-12-10T15:30:00.000Z"))).toBe("2026-12-10");
  });
});
