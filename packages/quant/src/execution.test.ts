import { describe, expect, it } from "vitest";
import {
  A_SHARE_COMMISSION,
  commissionBps,
  impactCostBps,
  nextAuctionPlan,
  povSchedule,
  twapSchedule,
  vwapEstimate,
} from "./execution";

describe("twapSchedule", () => {
  it("splits quantity evenly across time buckets and sums exactly", () => {
    const schedule = twapSchedule({
      quantity: 100,
      slices: 3,
      start: "2026-01-05T01:30:00.000Z",
      end: "2026-01-05T02:00:00.000Z",
    });

    expect(schedule.slices).toHaveLength(3);
    expect(schedule.planned).toBeCloseTo(100, 6);
    expect(schedule.slices.reduce((sum, slice) => sum + slice.quantity, 0)).toBeCloseTo(100, 6);
    expect(schedule.slices[0]?.at).toBe("2026-01-05T01:30:00.000Z");
    expect(schedule.slices[1]?.at).toBe("2026-01-05T01:40:00.000Z");
    expect(schedule.slices[2]?.at).toBe("2026-01-05T01:50:00.000Z");
    expect(schedule.slices[2]?.cumulative).toBeCloseTo(100, 6);
  });

  it("works for a single bucket and keeps monotonically increasing cumulative totals", () => {
    const schedule = twapSchedule({
      quantity: 500,
      slices: 5,
      start: "2026-01-05T01:30:00.000Z",
      end: "2026-01-05T02:00:00.000Z",
    });
    expect(schedule.slices).toHaveLength(5);
    for (let index = 1; index < schedule.slices.length; index += 1) {
      expect(schedule.slices[index]?.cumulative).toBeGreaterThan(
        schedule.slices[index - 1]?.cumulative ?? 0,
      );
    }
  });

  it("rejects zero quantity, bad slices and a non-positive window", () => {
    expect(() =>
      twapSchedule({
        quantity: 0,
        slices: 3,
        start: "2026-01-05T01:30:00Z",
        end: "2026-01-05T02:00:00Z",
      }),
    ).toThrow(RangeError);
    expect(() =>
      twapSchedule({
        quantity: 100,
        slices: 0,
        start: "2026-01-05T01:30:00Z",
        end: "2026-01-05T02:00:00Z",
      }),
    ).toThrow(RangeError);
    expect(() =>
      twapSchedule({
        quantity: 100,
        slices: 3,
        start: "2026-01-05T02:00:00Z",
        end: "2026-01-05T01:30:00Z",
      }),
    ).toThrow(RangeError);
  });
});

describe("povSchedule", () => {
  const profile = [
    { at: "09:30", volume: 10_000 },
    { at: "10:00", volume: 10_000 },
  ];

  it("caps each slice at participation × volume and finishes when capacity allows", () => {
    const schedule = povSchedule({
      quantity: 1_500,
      participationRate: 0.1,
      volumeProfile: profile,
    });

    expect(schedule.slices.map((slice) => slice.quantity)).toEqual([1_000, 500]);
    expect(schedule.planned).toBe(1_500);
    expect(schedule.unfilled).toBe(0);
    expect(schedule.slices[1]?.cumulative).toBe(1_500);
  });

  it("reports unfilled quantity when the profile is too thin instead of exceeding the cap", () => {
    const schedule = povSchedule({
      quantity: 3_000,
      participationRate: 0.1,
      volumeProfile: profile,
    });

    expect(schedule.planned).toBe(2_000);
    expect(schedule.unfilled).toBe(1_000);
    expect(schedule.slices.every((slice) => slice.quantity <= 1_000)).toBe(true);
  });

  it("rejects invalid quantity, participation and empty profiles", () => {
    expect(() =>
      povSchedule({ quantity: 0, participationRate: 0.1, volumeProfile: profile }),
    ).toThrow(RangeError);
    expect(() =>
      povSchedule({ quantity: 100, participationRate: 1.2, volumeProfile: profile }),
    ).toThrow(RangeError);
    expect(() => povSchedule({ quantity: 100, participationRate: 0.1, volumeProfile: [] })).toThrow(
      RangeError,
    );
  });
});

describe("vwapEstimate", () => {
  it("weights prices by volume", () => {
    const vwap = vwapEstimate([
      { price: 10, volume: 100 },
      { price: 12, volume: 300 },
    ]);
    expect(vwap).toBeCloseTo(11.5, 12);
  });

  it("returns null when no usable volume exists (missing stays missing)", () => {
    expect(vwapEstimate([])).toBeNull();
    expect(vwapEstimate([{ price: 10, volume: 0 }])).toBeNull();
    expect(vwapEstimate([{ price: Number.NaN, volume: 100 }])).toBeNull();
  });
});

describe("impactCostBps", () => {
  it("follows the square-root model and grows with participation", () => {
    const small = impactCostBps({
      orderNotional: 1_000_000,
      advNotional: 25_000_000,
      sigma: 0.02,
    });
    expect(small.participation).toBeCloseTo(0.04, 12);
    expect(small.bps).toBeCloseTo(24, 10);
    expect(small.capped).toBe(false);

    const large = impactCostBps({
      orderNotional: 10_000_000,
      advNotional: 25_000_000,
      sigma: 0.02,
    });
    expect(large.capped).toBe(true);
    expect(large.participation).toBeCloseTo(0.1, 12);
    expect(large.bps).toBeGreaterThan(small.bps);
  });

  it("returns 0 bps with explicit assumptions when ADV is unknown", () => {
    const estimate = impactCostBps({ orderNotional: 1_000_000, advNotional: 0, sigma: 0.02 });
    expect(estimate.bps).toBe(0);
    expect(estimate.participation).toBe(0);
    expect(estimate.assumptions.join(" ")).toContain("无法估计");
  });

  it("rejects negative or non-finite inputs", () => {
    expect(() => impactCostBps({ orderNotional: -1, advNotional: 1_000, sigma: 0.02 })).toThrow(
      RangeError,
    );
    expect(() =>
      impactCostBps({ orderNotional: 1_000, advNotional: 1_000, sigma: Number.NaN }),
    ).toThrow(RangeError);
  });
});

describe("commissionBps (A-share schedule)", () => {
  it("charges stamp duty and transfer fee on sells only", () => {
    expect(commissionBps({ side: "buy" })).toBeCloseTo(2.6, 12);
    expect(commissionBps({ side: "sell" })).toBeCloseTo(7.6, 12);
    expect(A_SHARE_COMMISSION.stampDutyBps).toBe(5);
    expect(A_SHARE_COMMISSION.minCommission).toBe(5);
  });

  it("drops A-share-only charges for other markets and accepts overrides", () => {
    expect(commissionBps({ side: "sell", isAStock: false })).toBeCloseTo(2.5, 12);
    expect(
      commissionBps({ side: "sell", schedule: { commissionBps: 1.5, stampDutyBps: 5 } }),
    ).toBeCloseTo(6.6, 12);
  });
});

describe("nextAuctionPlan (call auction queues orders, never promises fills)", () => {
  const base = {
    side: "buy" as const,
    quantity: 100,
    previousClose: 10,
    limitPrice: 10.5,
  };

  it("returns a limit-order plan with no-fill caveats", () => {
    const plan = nextAuctionPlan(base);

    expect(plan.accepted).toBe(true);
    expect(plan.reasonCode).toBeNull();
    expect(plan.orders).toHaveLength(1);
    expect(plan.orders[0]).toMatchObject({
      side: "buy",
      quantity: 100,
      price: 10.5,
      type: "limit",
      timeInForce: "day",
    });
    expect(plan.estimatedNotional).toBeCloseTo(1_050, 12);
    expect(plan.notes.join(" ")).toContain("不追求成交");
    expect(plan.notes.join(" ")).toContain("T+1");
  });

  it("rejects prices outside the 10% / 20% daily limit band", () => {
    const outside = nextAuctionPlan({ ...base, limitPrice: 11.5 });
    expect(outside.accepted).toBe(false);
    expect(outside.reasonCode).toBe("price-outside-limit-band");
    expect(outside.orders).toEqual([]);

    const wide = nextAuctionPlan({
      ...base,
      limitPrice: 11.5,
      priceLimitPct: 0.2,
    });
    expect(wide.accepted).toBe(true);
  });

  it("rejects odd lots and zero quantity", () => {
    const odd = nextAuctionPlan({ ...base, quantity: 150 });
    expect(odd.reasonCode).toBe("not-lot-multiple");

    const zero = nextAuctionPlan({ ...base, quantity: 0 });
    expect(zero.reasonCode).toBe("invalid-quantity");
  });

  it("enforces T+1: shares bought today cannot be sold today", () => {
    const sell = nextAuctionPlan({ ...base, side: "sell", limitPrice: 9.8 });
    expect(sell.accepted).toBe(false);
    expect(sell.reasonCode).toBe("t1-unsellable");
    expect(sell.reasons.join(" ")).toContain("T+1");

    const sellable = nextAuctionPlan({
      ...base,
      side: "sell",
      limitPrice: 9.8,
      sellableQuantity: 100,
    });
    expect(sellable.accepted).toBe(true);
    expect(sellable.orders[0]?.side).toBe("sell");
  });
});
