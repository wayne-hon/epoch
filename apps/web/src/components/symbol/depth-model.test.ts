import { describe, expect, it } from "vitest";
import { type DepthSnapshot, parseDepth } from "@/lib/queries";
import {
  askRows,
  bidRows,
  buildDepthBook,
  DEPTH_LEVELS,
  depthDisplayRows,
  depthSession,
  depthSizeMax,
  depthTone,
  formatUpdateClock,
  lotsFromShares,
  SHARES_PER_LOT,
} from "./depth-model";

function snapshot(asks: Array<[number, number]>, bids: Array<[number, number]>): DepthSnapshot {
  return {
    asks: asks.map(([price, volume]) => ({ price, volume })),
    bids: bids.map(([price, volume]) => ({ price, volume })),
  };
}

describe("parseDepth", () => {
  it("accepts the ok envelope and keeps the snapshot clock", () => {
    const parsed = parseDepth({
      status: "ok",
      data: {
        asks: [{ price: 10.1, volume: 100 }],
        bids: [{ price: 10, volume: 200 }],
        time: "15:30:10",
      },
    });
    expect(parsed.status).toBe("ok");
    if (parsed.status !== "ok") return;
    expect(parsed.data.asks).toEqual([{ price: 10.1, volume: 100 }]);
    expect(parsed.data.bids).toEqual([{ price: 10, volume: 200 }]);
    expect(parsed.data.time).toBe("15:30:10");
  });

  it("keeps an empty side (limit-up / limit-down books)", () => {
    const parsed = parseDepth({
      status: "ok",
      data: { asks: [], bids: [{ price: 10, volume: 100 }] },
    });
    expect(parsed.status).toBe("ok");
    if (parsed.status !== "ok") return;
    expect(parsed.data.asks).toEqual([]);
  });

  it("passes the unavailable note through", () => {
    const parsed = parseDepth({ status: "unavailable", note: "vendor blocked" });
    expect(parsed).toEqual({ status: "unavailable", note: "vendor blocked" });
  });

  it("degrades malformed payloads instead of throwing", () => {
    for (const payload of [null, "nope", {}, { status: "ok" }, { status: "ok", data: {} }]) {
      const parsed = parseDepth(payload);
      expect(parsed.status).toBe("unavailable");
    }
    const cleaned = parseDepth({
      status: "ok",
      data: {
        asks: [
          { price: 0, volume: 100 },
          { price: 10, volume: 100 },
        ],
        bids: [],
      },
    });
    expect(cleaned.status).toBe("ok");
    if (cleaned.status !== "ok") return;
    expect(cleaned.data.asks).toEqual([{ price: 10, volume: 100 }]);
  });
});

describe("lotsFromShares", () => {
  it("converts 股 to 手 with rounding", () => {
    expect(SHARES_PER_LOT).toBe(100);
    expect(lotsFromShares(1_000)).toBe(10);
    expect(lotsFromShares(250)).toBe(3);
    expect(lotsFromShares(149)).toBe(1);
    expect(lotsFromShares(150)).toBe(2);
    expect(lotsFromShares(0)).toBe(0);
  });

  it("never yields NaN for missing or negative sizes", () => {
    expect(lotsFromShares(Number.NaN)).toBe(0);
    expect(lotsFromShares(-100)).toBe(0);
  });
});

describe("askRows", () => {
  it("ranks the lowest ask first and sorts the wire order", () => {
    const rows = askRows([
      { price: 10.2, volume: 300 },
      { price: 10.0, volume: 100 },
      { price: 10.1, volume: 200 },
    ]);
    expect(rows.map((row) => row.price)).toEqual([10.0, 10.1, 10.2]);
    expect(rows.map((row) => row.rank)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.lots)).toEqual([1, 2, 3]);
  });

  it("drops unpriceable levels and keeps at most five", () => {
    const rows = askRows([
      { price: 10, volume: 100 },
      { price: 0, volume: 100 },
      { price: Number.NaN, volume: 100 },
      { price: 10.1, volume: -100 },
      { price: 10.2, volume: 100 },
      { price: 10.3, volume: 100 },
      { price: 10.4, volume: 100 },
      { price: 10.5, volume: 100 },
      { price: 10.6, volume: 100 },
    ]);
    expect(rows).toHaveLength(DEPTH_LEVELS);
    expect(rows.map((row) => row.price)).toEqual([10, 10.2, 10.3, 10.4, 10.5]);
  });
});

describe("bidRows", () => {
  it("ranks the highest bid first", () => {
    const rows = bidRows([
      { price: 9.8, volume: 100 },
      { price: 9.9, volume: 100 },
      { price: 9.7, volume: 100 },
    ]);
    expect(rows.map((row) => row.price)).toEqual([9.9, 9.8, 9.7]);
    expect(rows.map((row) => row.rank)).toEqual([1, 2, 3]);
  });
});

describe("buildDepthBook / depthDisplayRows", () => {
  it("pads both sides to five levels", () => {
    const book = buildDepthBook(
      snapshot(
        [
          [10.0, 100],
          [10.1, 200],
        ],
        [[9.9, 300]],
      ),
    );
    expect(book.asks).toHaveLength(DEPTH_LEVELS);
    expect(book.bids).toHaveLength(DEPTH_LEVELS);
    expect(book.asks[0]?.price).toBe(10);
    expect(book.asks[2]).toBeNull();
    expect(book.bids[0]?.price).toBe(9.9);
    expect(book.bids[1]).toBeNull();
  });

  it("prints 卖5 → 卖1 then 买1 → 买5", () => {
    const book = buildDepthBook(snapshot([[10.0, 100]], [[9.9, 100]]));
    const rows = depthDisplayRows(book);
    expect(rows).toHaveLength(DEPTH_LEVELS * 2);
    expect(rows.map((row) => row.side)).toEqual([
      "ask",
      "ask",
      "ask",
      "ask",
      "ask",
      "bid",
      "bid",
      "bid",
      "bid",
      "bid",
    ]);
    // Only 卖1 exists: the top four rows pad the empty ask levels.
    expect(rows[4]?.level?.price).toBe(10);
    expect(rows[0]?.level).toBeNull();
    expect(rows[5]?.level?.price).toBe(9.9);
  });

  it("scales bars from the largest size on either side", () => {
    const book = buildDepthBook(snapshot([[10, 100]], [[9.9, 900]]));
    expect(depthSizeMax(book)).toBe(900);
    expect(depthSizeMax(buildDepthBook(snapshot([], [])))).toBe(0);
  });
});

describe("depthTone", () => {
  it("paints versus yesterday's close (A-share red up)", () => {
    expect(depthTone(10.1, 10)).toBe("up");
    expect(depthTone(9.9, 10)).toBe("down");
    expect(depthTone(10, 10)).toBe("flat");
    expect(depthTone(10.1, undefined)).toBe("flat");
    expect(depthTone(10.1, 0)).toBe("flat");
  });
});

describe("formatUpdateClock", () => {
  it("renders HH:MM:SS and tolerates missing data", () => {
    expect(formatUpdateClock(new Date(2026, 11, 4, 15, 0, 5))).toBe("15:00:05");
    expect(formatUpdateClock(new Date(2026, 0, 2, 9, 30, 0))).toBe("09:30:00");
    expect(formatUpdateClock("not-a-date")).toBeNull();
    expect(formatUpdateClock(null)).toBeNull();
    expect(formatUpdateClock(undefined)).toBeNull();
  });
});

describe("depthSession", () => {
  it("is open inside the two continuous-trading windows", () => {
    expect(depthSession(new Date("2026-12-04T10:00:00+08:00")).open).toBe(true);
    expect(depthSession(new Date("2026-12-04T14:30:00+08:00")).open).toBe(true);
    expect(depthSession(new Date("2026-12-04T10:00:00+08:00")).localTime).toBe("10:00");
  });

  it("stops polling at the lunch break, pre-open and after the close", () => {
    expect(depthSession(new Date("2026-12-04T12:00:00+08:00")).open).toBe(false);
    expect(depthSession(new Date("2026-12-04T09:00:00+08:00")).open).toBe(false);
    expect(depthSession(new Date("2026-12-04T15:30:00+08:00")).open).toBe(false);
  });

  it("stops polling on weekends and exchange holidays", () => {
    expect(depthSession(new Date("2026-12-05T10:00:00+08:00")).phase).toBe("closed");
    expect(depthSession(new Date("2026-10-01T10:00:00+08:00")).open).toBe(false);
  });
});
