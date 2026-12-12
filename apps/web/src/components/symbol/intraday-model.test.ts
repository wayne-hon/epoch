import { describe, expect, it } from "vitest";
import type { IntradayPoint, MinuteBar } from "@/lib/queries";
import {
  auctionSlot,
  buildAuctionRows,
  buildIntradayRows,
  buildMinuteRows,
  intradayAxisTicks,
  minuteAxisTicks,
  SESSION_SLOT_COUNT,
  sessionClock,
  sessionSlot,
  summarizeAuction,
} from "./intraday-model";

function point(time: string, price: number, volume = 100, avgPrice?: number): IntradayPoint {
  return { time, price, volume, ...(avgPrice === undefined ? {} : { avgPrice }) };
}

function bar(
  time: string,
  open: number,
  close: number,
  { high = Math.max(open, close), low = Math.min(open, close), volume = 1_000 } = {},
): MinuteBar {
  return { time, open, high, low, close, volume };
}

describe("sessionSlot", () => {
  it("maps the two continuous-trading windows onto contiguous slots", () => {
    expect(sessionSlot("09:30")).toBe(0);
    expect(sessionSlot("10:00")).toBe(30);
    expect(sessionSlot("11:30")).toBe(120);
    // 13:00 is the slot right after 11:30 — the lunch break collapses to zero.
    expect(sessionSlot("13:00")).toBe(121);
    expect(sessionSlot("14:00")).toBe(181);
    expect(sessionSlot("15:00")).toBe(241);
  });

  it("maps the opening call auction to a stretched negative axis", () => {
    // 09:15:00 … 09:25:00 become −60 … −10 on the auction axis (6× zoom),
    // while the continuous session keeps its 09:30 = 0 mapping.
    expect(auctionSlot("09:15:00")).toBe(-60);
    expect(auctionSlot("09:20:00")).toBe(-35);
    expect(auctionSlot("09:25:00")).toBe(-10);
    expect(auctionSlot("09:15")).toBe(-60);
    expect(auctionSlot("09:14:59")).toBeNull();
    expect(auctionSlot("09:30:00")).toBeNull();
    // sessionSlot still rejects auction times: they belong to the auction axis.
    expect(sessionSlot("09:25")).toBeNull();
    expect(sessionSlot("12:00")).toBeNull();
    expect(sessionSlot("15:01")).toBeNull();
    expect(sessionSlot("25:00")).toBeNull();
    expect(sessionSlot("nope")).toBeNull();
  });

  it("never yields a gap between 11:30 and 13:00", () => {
    const morningClose = sessionSlot("11:30");
    const afternoonOpen = sessionSlot("13:00");
    expect(morningClose).not.toBeNull();
    expect(afternoonOpen).not.toBeNull();
    expect((afternoonOpen as number) - (morningClose as number)).toBe(1);
  });
});

describe("sessionClock", () => {
  it("round-trips every slot in the session", () => {
    for (let slot = 0; slot < SESSION_SLOT_COUNT; slot += 1) {
      expect(sessionSlot(sessionClock(slot))).toBe(slot);
    }
  });

  it("clamps stray slots instead of throwing", () => {
    // sessionClock describes the continuous session only; auction rows carry
    // their own HH:MM:SS clock (see buildAuctionRows).
    expect(sessionClock(-5)).toBe("09:30");
    expect(sessionClock(10_000)).toBe("15:00");
  });
});

describe("buildIntradayRows", () => {
  it("sorts the tape, drops invalid rows and de-duplicates a minute", () => {
    const rows = buildIntradayRows([
      point("09:32", 10.2),
      point("12:00", 99),
      point("09:31", 10.1),
      point("09:32", 10.25),
      point("15:00", 10.5),
    ]);
    expect(rows.map((row) => row.clock)).toEqual(["09:31", "09:32", "15:00"]);
    expect(rows[1]?.price).toBe(10.25);
  });

  it("paints ticks versus the previous print and versus yesterday's close", () => {
    const rows = buildIntradayRows(
      [point("09:30", 10), point("09:31", 10.2), point("09:32", 10.2)],
      10.1,
    );
    expect(rows.map((row) => row.tone)).toEqual(["down", "up", "flat"]);
  });

  it("falls back to a running VWAP when the vendor omits avgPrice", () => {
    const rows = buildIntradayRows([
      { time: "09:30", price: 10, volume: 100, amount: 1_000 },
      { time: "09:31", price: 12, volume: 100, amount: 1_200 },
    ]);
    expect(rows[0]?.average).toBeCloseTo(10);
    expect(rows[1]?.average).toBeCloseTo(11);
  });

  it("keeps a vendor avgPrice and carries it over a missing print", () => {
    const rows = buildIntradayRows([point("09:30", 10, 100, 10.05), point("09:31", 10.1, 100)]);
    expect(rows[0]?.average).toBe(10.05);
    expect(rows[1]?.average).toBe(10.05);
  });

  it("returns an empty series for an empty tape", () => {
    expect(buildIntradayRows([], 10)).toEqual([]);
  });
});

describe("intradayAxisTicks", () => {
  it("labels the session marks and merges the 11:30/13:00 pair", () => {
    const rows = buildIntradayRows(
      Array.from({ length: 242 }, (_, slot) => {
        const clock = sessionClock(slot);
        return point(clock, 10 + Math.sin(slot / 10) / 10);
      }),
    );
    const ticks = intradayAxisTicks(rows);
    expect(ticks.map((tick) => tick.label)).toEqual([
      "09:30",
      "10:30",
      "11:30/13:00",
      "14:00",
      "15:00",
    ]);
    for (const tick of ticks) {
      expect(tick.position).toBeGreaterThanOrEqual(0);
      expect(tick.position).toBeLessThanOrEqual(1);
    }
  });

  it("only labels marks inside a partial window", () => {
    const rows = buildIntradayRows([
      point("10:00", 10),
      point("10:30", 10.1),
      point("11:00", 10.2),
    ]);
    const ticks = intradayAxisTicks(rows);
    expect(ticks.map((tick) => tick.label)).toContain("10:30");
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect(ticks.some((tick) => tick.label === "09:30")).toBe(false);
  });

  it("falls back to real clock labels for a very short window", () => {
    const rows = buildIntradayRows([point("09:30", 10), point("09:31", 10.1)]);
    const ticks = intradayAxisTicks(rows);
    expect(ticks.map((tick) => tick.label)).toEqual(["09:30", "09:31"]);
  });
});

describe("buildMinuteRows", () => {
  it("places bars on an ordinal axis with real dates and clocks", () => {
    const rows = buildMinuteRows(
      [
        bar("2026-12-03 09:35:00", 10, 10.2),
        bar("2026-12-03 09:40:00", 10.2, 10.1),
        bar("2026-12-03 09:45:00", 10.1, 10.4),
      ],
      "5m",
    );
    expect(rows.map((row) => row.clock)).toEqual(["09:35", "09:40", "09:45"]);
    expect(rows[0]?.date).toBe("2026-12-03");
    expect(rows[0]?.label).toBe("12-03 09:35");
    expect(rows[1]?.tone).toBe("down");
    expect(rows[2]?.tone).toBe("up");
    expect(rows[1]?.time).toBeGreaterThan(rows[0]?.time ?? 0);
    expect(rows[2]?.time).toBeGreaterThan(rows[1]?.time ?? 0);
  });

  it("skips broken timestamps and non-numeric bars", () => {
    const rows = buildMinuteRows(
      [
        { ...bar("not-a-date", 10, 10.1) },
        bar("2026-12-03 09:35:00", 10, 10.2),
        { ...bar("2026-12-03 09:40:00", 10, 10.3), close: Number.NaN },
      ],
      "5m",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.clock).toBe("09:35");
  });

  it("is gap free across trading days (no overnight stretch)", () => {
    const rows = buildMinuteRows(
      [bar("2026-12-02 15:00:00", 10, 10.1), bar("2026-12-03 09:35:00", 10.1, 10.2)],
      "5m",
    );
    // One 5-minute step, not an 18-hour jump.
    expect((rows[1]?.time ?? 0) - (rows[0]?.time ?? 0)).toBe(5 * 60);
  });
});

describe("minuteAxisTicks", () => {
  it("labels each trading day when the window spans several", () => {
    const bars = [
      bar("2026-12-01 09:35:00", 10, 10.1),
      bar("2026-12-01 15:00:00", 10.1, 10.2),
      bar("2026-12-02 09:35:00", 10.2, 10.3),
      bar("2026-12-02 15:00:00", 10.3, 10.4),
      bar("2026-12-03 09:35:00", 10.4, 10.5),
      bar("2026-12-03 15:00:00", 10.5, 10.6),
    ];
    const ticks = minuteAxisTicks(buildMinuteRows(bars, "5m"));
    expect(ticks.map((tick) => tick.label)).toEqual(["12-01", "12-02", "12-03"]);
    expect(ticks[0]?.position).toBe(0);
    // The last day is labelled at its first bar, not at the right edge.
    expect(ticks.at(-1)?.position).toBeCloseTo(0.8);
  });

  it("uses clock labels for a single trading day", () => {
    const bars = Array.from({ length: 48 }, (_, index) => {
      const minutes = 9 * 60 + 35 + index * 5;
      const clock = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
      return bar(`2026-12-03 ${clock}:00`, 10, 10 + index / 100);
    });
    const ticks = minuteAxisTicks(buildMinuteRows(bars, "5m"));
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    for (const tick of ticks) {
      expect(tick.label).toMatch(/^\d{2}:\d{2}$/);
    }
  });

  it("returns no ticks for an empty series", () => {
    expect(minuteAxisTicks([])).toEqual([]);
  });
});

describe("buildAuctionRows", () => {
  it("keeps every print at second resolution on the stretched axis", () => {
    const rows = buildAuctionRows([
      { time: "09:15:01", price: 12.58, volume: 33_500 },
      { time: "09:20:03", price: 12.62, volume: 220_000 },
      { time: "09:20:30", price: 12.61, volume: 240_000 },
      { time: "09:25:00", price: 12.59, volume: 424_900 },
    ]);
    // Two prints in the same minute are different ticks — the fine-grained step
    // line is the point of this view, so nothing is collapsed to a minute.
    expect(rows.map((row) => row.clock)).toEqual(["09:15:01", "09:20:03", "09:20:30", "09:25:00"]);
    expect(rows[0]?.slot).toBeCloseTo(-59.92, 1);
    expect(rows.at(-1)?.slot).toBe(-10);
    expect(rows.every((row) => row.slot < 0)).toBe(true);
    // Auction rows never invent an average: the line has no VWAP there.
    expect(rows.every((row) => row.average === null)).toBe(true);
  });

  it("drops continuous-session clocks from the auction curve", () => {
    expect(buildAuctionRows([{ time: "09:30:00", price: 12.6, volume: 1 }]).length).toBe(0);
  });
});

describe("summarizeAuction", () => {
  it("derives per-print deltas, cancellations, range and the final match", () => {
    const summary = summarizeAuction([
      { time: "09:15:01", price: 10, volume: 100 },
      { time: "09:16:00", price: 10.2, volume: 180 },
      { time: "09:17:00", price: 10.1, volume: 150 },
      { time: "09:20:00", price: 10.3, volume: 260 },
    ]);
    expect(summary).not.toBeNull();
    expect(summary?.prints.map((print) => print.deltaVolume)).toEqual([0, 80, -30, 110]);
    expect(summary?.prints[2]?.cancelled).toBe(true);
    expect(summary?.prints[2]?.deltaPrice).toBeCloseTo(-0.1, 10);
    expect(summary?.cancelCount).toBe(1);
    expect(summary?.cancelVolume).toBe(30);
    expect(summary?.high).toBe(10.3);
    expect(summary?.low).toBe(10);
    expect(summary?.matched).toBe(260);
    expect(summary?.priceChange).toBeCloseTo(0.3, 10);
  });

  it("returns null for an empty or invalid curve", () => {
    expect(summarizeAuction(null)).toBeNull();
    expect(summarizeAuction([])).toBeNull();
    expect(summarizeAuction([{ time: "09:15:01", price: 0, volume: 10 }])).toBeNull();
  });
});
