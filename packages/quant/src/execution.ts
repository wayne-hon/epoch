import type { Side } from "./costs";

/**
 * L4 execution planning (pure, no I/O).
 *
 * Everything here returns a **plan**, not a prediction: whether an order fills
 * is decided by the market, so the planner states quantities, prices and
 * assumptions and leaves the outcome to the execution report.
 *
 * Units: notional is CNY, volatility `sigma` is a daily decimal (`0.02` = 2%),
 * quantities are shares. A-share conventions used below: lot = 100 shares,
 * T+1 (shares bought today cannot be sold today), price limits 10%/20%/30%
 * depending on the board, stamp duty 0.05% on sells only, commission both sides
 * with a CNY 5 minimum.
 */

export interface TwapInput {
  /** Total shares to work; must be > 0. */
  quantity: number;
  /** Number of equal time buckets; must be an integer >= 1. */
  slices: number;
  /** ISO timestamp of the first bucket. */
  start: string;
  /** ISO timestamp just after the last bucket. Must be > `start`. */
  end: string;
}

export interface TwapSlice {
  /** ISO timestamp for this bucket. */
  at: string;
  /** Shares to work in this bucket. */
  quantity: number;
  /** Running total, so the caller can reconcile partial fills. */
  cumulative: number;
}

export interface TwapSchedule {
  slices: TwapSlice[];
  /** Total planned shares (equals the requested quantity). */
  planned: number;
}

/**
 * Split an order into equal time buckets. The final bucket absorbs rounding so
 * the plan always sums exactly to `quantity`. Invalid inputs throw `RangeError`
 * instead of producing a schedule that quietly trades the wrong size.
 */
export function twapSchedule(input: TwapInput): TwapSchedule {
  const { quantity, slices, start, end } = input;
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new RangeError("TWAP quantity 必须为正数");
  }
  if (!Number.isInteger(slices) || slices < 1) {
    throw new RangeError("TWAP slices 必须是 >= 1 的整数");
  }
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new RangeError("TWAP start/end 必须是有效 ISO 时间且 end > start");
  }

  const interval = (endMs - startMs) / slices;
  const base = Math.round((quantity / slices) * 1e6) / 1e6;
  const out: TwapSlice[] = [];
  let cumulative = 0;
  for (let index = 0; index < slices; index += 1) {
    const sliceQuantity =
      index === slices - 1 ? Math.round((quantity - cumulative) * 1e6) / 1e6 : base;
    cumulative = Math.round((cumulative + sliceQuantity) * 1e6) / 1e6;
    out.push({
      at: new Date(startMs + index * interval).toISOString(),
      quantity: sliceQuantity,
      cumulative,
    });
  }
  return { slices: out, planned: cumulative };
}

export interface VolumeProfilePoint {
  /** ISO timestamp of the bucket. */
  at: string;
  /** Forecast market volume for the bucket, in shares. */
  volume: number;
}

export interface PovInput {
  /** Total shares to work; must be > 0. */
  quantity: number;
  /** Participation cap as a fraction of each bucket's market volume (0, 1]. */
  participationRate: number;
  /** Forecast volume profile; must be non-empty. */
  volumeProfile: readonly VolumeProfilePoint[];
}

export interface PovSlice extends VolumeProfilePoint {
  /** Shares planned in this bucket. */
  quantity: number;
  /** Running total. */
  cumulative: number;
}

export interface PovSchedule {
  slices: PovSlice[];
  /** Shares that fit within the participation cap. */
  planned: number;
  /** Shares left over when the profile is too thin; caller must extend or cut. */
  unfilled: number;
  participationRate: number;
}

/**
 * Percentage-of-volume schedule: in each bucket work at most
 * `participationRate × forecastVolume`, carrying the remainder forward. If the
 * profile is too thin the leftover is reported as `unfilled`, never silently
 * increased past the cap.
 */
export function povSchedule(input: PovInput): PovSchedule {
  const { quantity, participationRate, volumeProfile } = input;
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new RangeError("POV quantity 必须为正数");
  }
  if (!Number.isFinite(participationRate) || participationRate <= 0 || participationRate > 1) {
    throw new RangeError("POV participationRate 必须落在 (0, 1]");
  }
  if (volumeProfile.length === 0) {
    throw new RangeError("POV volumeProfile 不能为空");
  }
  for (const point of volumeProfile) {
    if (!Number.isFinite(point.volume) || point.volume < 0) {
      throw new RangeError(`POV 成交量必须为非负有限数（bucket ${point.at}）`);
    }
  }

  let remaining = quantity;
  let cumulative = 0;
  const slices: PovSlice[] = [];
  for (const point of volumeProfile) {
    const capacity = participationRate * point.volume;
    const sliceQuantity = Math.round(Math.min(remaining, capacity) * 1e6) / 1e6;
    remaining = Math.round((remaining - sliceQuantity) * 1e6) / 1e6;
    cumulative = Math.round((cumulative + sliceQuantity) * 1e6) / 1e6;
    slices.push({ ...point, quantity: sliceQuantity, cumulative });
  }
  return {
    slices,
    planned: cumulative,
    unfilled: Math.max(0, Math.round((quantity - cumulative) * 1e6) / 1e6),
    participationRate,
  };
}

export interface PriceVolumePoint {
  /** Price in CNY; must be finite and > 0 to contribute. */
  price: number;
  /** Volume in shares; must be finite and >= 0 to contribute. */
  volume: number;
}

/**
 * Volume-weighted average price of a profile. Returns `null` when there is no
 * usable volume — a missing response must stay missing, not become zero.
 */
export function vwapEstimate(profile: readonly PriceVolumePoint[]): number | null {
  let notional = 0;
  let volume = 0;
  for (const point of profile) {
    if (!Number.isFinite(point.price) || !Number.isFinite(point.volume)) continue;
    if (point.price <= 0 || point.volume <= 0) continue;
    notional += point.price * point.volume;
    volume += point.volume;
  }
  if (volume <= 0) return null;
  return notional / volume;
}

export interface ImpactCostInput {
  /** Order notional in CNY. */
  orderNotional: number;
  /** Average daily notional in CNY; 0 / unknown means "cannot estimate". */
  advNotional: number;
  /** Daily volatility as a decimal (e.g. 0.02 for 2%). */
  sigma: number;
  /** Optional explicit participation override; defaults to order / ADV. */
  participation?: number;
  /** Square-root impact coefficient k. Default 0.6. */
  coefficient?: number;
  /** Capacity cap on participation. Default 0.10 (10% ADV). */
  participationCap?: number;
}

export interface ImpactCostEstimate {
  /** One-side impact in basis points of notional (`0.6·σ·√ρ·10000`). */
  bps: number;
  /** Participation actually used in the formula. */
  participation: number;
  /** True when participation was clipped to the capacity cap. */
  capped: boolean;
  /** Explicit assumptions behind the number, rendered in reports. */
  assumptions: string[];
}

/**
 * Square-root market-impact model `k · σ · √(Q / ADV)` in bps.
 *
 * Assumptions are returned with the estimate: constant daily volatility, no
 * distinction between temporary and permanent impact, and a hard participation
 * cap. Returns 0 bps (with an explanatory assumption) when ADV is unknown,
 * because a zero is the honest answer to "we cannot estimate".
 */
export function impactCostBps(input: ImpactCostInput): ImpactCostEstimate {
  const coefficient = input.coefficient ?? 0.6;
  const participationCap = input.participationCap ?? 0.1;
  if (
    !Number.isFinite(input.orderNotional) ||
    input.orderNotional < 0 ||
    !Number.isFinite(input.advNotional) ||
    input.advNotional < 0 ||
    !Number.isFinite(input.sigma) ||
    input.sigma < 0
  ) {
    throw new RangeError("冲击成本输入必须是非负有限数");
  }
  if (!(coefficient > 0) || !(participationCap > 0)) {
    throw new RangeError("冲击成本系数与参与率上限必须为正数");
  }

  const assumptions: string[] = [
    "平方根模型：impact_bps = k · σ · √(Q/ADV) · 10000，σ 为日波动率（小数）",
    `k = ${coefficient}，参与率上限 = ${(participationCap * 100).toFixed(1)}% ADV`,
    "只估计一次性冲击，不含机会成本与后续价格漂移",
  ];

  if (!(input.advNotional > 0) || input.orderNotional === 0) {
    assumptions.push("ADV 未知或订单为零：无法估计冲击，返回 0 bps（不是「无成本」）");
    return { bps: 0, participation: 0, capped: false, assumptions };
  }

  const rawParticipation =
    input.participation !== undefined && input.participation > 0
      ? input.participation
      : input.orderNotional / input.advNotional;
  if (!Number.isFinite(rawParticipation)) {
    throw new RangeError("冲击成本参与率必须为有限数");
  }
  const participation = Math.min(rawParticipation, participationCap);
  const capped = rawParticipation > participationCap;
  if (capped) {
    assumptions.push(
      `参与率 ${(rawParticipation * 100).toFixed(2)}% 超过容量上限，按 ${(
        participationCap * 100
      ).toFixed(1)}% 截断（未建模的价格冲击更低估）`,
    );
  }
  const bps = coefficient * input.sigma * Math.sqrt(participation) * 10_000;
  return { bps, participation, capped, assumptions };
}

/** Commission schedule for one side of a trade. */
export interface CommissionSchedule {
  /** Brokerage commission in bps, charged both sides. Default 2.5. */
  commissionBps: number;
  /** Minimum commission in CNY per order (cannot be expressed in bps). Default 5. */
  minCommission: number;
  /** Stamp duty in bps, sells only. Default 5 (= 0.05%). */
  stampDutyBps: number;
  /** Transfer fee in bps, both sides. Default 0.1. */
  transferFeeBps: number;
}

/** A-share retail defaults, matching `A_SHARE_COSTS` in `costs.ts`. */
export const A_SHARE_COMMISSION: CommissionSchedule = {
  commissionBps: 2.5,
  minCommission: 5,
  stampDutyBps: 5,
  transferFeeBps: 0.1,
};

export interface CommissionInput {
  side: Side;
  /** Defaults to true; non-A-share markets drop stamp duty and transfer fee. */
  isAStock?: boolean;
  /** Per-call overrides (e.g. negotiated institutional commission). */
  schedule?: Partial<CommissionSchedule>;
}

/**
 * Marginal commission rate in bps for one side, **excluding** the CNY 5
 * minimum (which needs the order notional: `max(rate·notional, minCommission)`).
 * A-share buy = 2.6 bps, sell = 7.6 bps with the defaults.
 */
export function commissionBps(input: CommissionInput): number {
  const schedule: CommissionSchedule = { ...A_SHARE_COMMISSION, ...input.schedule };
  const isAStock = input.isAStock !== false;
  if (!Number.isFinite(schedule.commissionBps) || schedule.commissionBps < 0) {
    throw new RangeError("commissionBps 必须为非负有限数");
  }
  if (!Number.isFinite(schedule.stampDutyBps) || schedule.stampDutyBps < 0) {
    throw new RangeError("stampDutyBps 必须为非负有限数");
  }
  if (!Number.isFinite(schedule.transferFeeBps) || schedule.transferFeeBps < 0) {
    throw new RangeError("transferFeeBps 必须为非负有限数");
  }
  const stamp = isAStock && input.side === "sell" ? schedule.stampDutyBps : 0;
  const transfer = isAStock ? schedule.transferFeeBps : 0;
  return schedule.commissionBps + stamp + transfer;
}

export type AuctionSession = "open" | "close";

export type AuctionRejectReason =
  | "invalid-quantity"
  | "not-lot-multiple"
  | "price-outside-limit-band"
  | "t1-unsellable"
  | "no-reference-price";

export interface AuctionPlanInput {
  side: Side;
  /** Shares to queue; must be a positive multiple of the lot size. */
  quantity: number;
  /** Previous close in CNY, used to derive the daily price limit band. */
  previousClose: number;
  /** Indicative / decision price. Defaults to `previousClose`. */
  referencePrice?: number;
  /** Limit price to queue; defaults to `referencePrice`. */
  limitPrice?: number;
  /** Board limit: 0.1 / 0.2 / 0.3 (main board / ChiNext & STAR / BSE style). Default 0.1. */
  priceLimitPct?: number;
  /**
   * Shares available to sell today (T+1: only holdings bought on a previous
   * day count). Defaults to 0 for sells — fail-closed when the ledger is absent.
   */
  sellableQuantity?: number;
  /** Lot size in shares. Default 100 for A-shares. */
  lotSize?: number;
  /** Which call auction to queue into. Default `open`. */
  session?: AuctionSession;
}

export interface AuctionOrderDraft {
  side: Side;
  quantity: number;
  /** Limit price in CNY. */
  price: number;
  type: "limit";
  timeInForce: "day";
}

export interface AuctionPlan {
  accepted: boolean;
  session: AuctionSession;
  /** Limit orders to submit. Call auctions only queue orders; no fill is promised. */
  orders: AuctionOrderDraft[];
  /** First rejection reason, when `accepted` is false. */
  reasonCode: AuctionRejectReason | null;
  reasons: string[];
  /** Caller-facing caveats (T+1, no-fill risk, auction windows). */
  notes: string[];
  /** Best-effort notional in CNY, or null when no valid price exists. */
  estimatedNotional: number | null;
}

const AUCTION_NOTES = [
  "集合竞价只允许挂限价单，不追求成交：本函数返回的是挂单计划，不是成交预测",
  "开盘集合竞价 9:15–9:25，收盘集合竞价（深市/北交所部分标的）14:57–15:00；未成交部分收盘后作废",
  "A 股 T+1：当日买入的股份当日不可卖出，卖出计划必须使用昨日收盘后的可卖数量",
];

/**
 * Build a call-auction order plan. It validates the A-share constraints that
 * make an auction order impossible (price outside the daily band, odd lot, T+1
 * unsellable) and returns an explainable rejection instead of an order. It
 * never claims the order will fill.
 */
export function nextAuctionPlan(input: AuctionPlanInput): AuctionPlan {
  const session = input.session ?? "open";
  const lotSize = input.lotSize ?? 100;
  const priceLimitPct = input.priceLimitPct ?? 0.1;
  const reasons: string[] = [];
  const notes = [...AUCTION_NOTES];
  let reasonCode: AuctionRejectReason | null = null;

  const fail = (code: AuctionRejectReason, message: string): void => {
    if (reasonCode === null) reasonCode = code;
    reasons.push(message);
  };

  if (!Number.isInteger(lotSize) || lotSize < 1) {
    throw new RangeError("lotSize 必须是正整数");
  }
  if (!Number.isFinite(priceLimitPct) || priceLimitPct <= 0 || priceLimitPct > 0.3) {
    throw new RangeError("priceLimitPct 必须落在 (0, 0.3]，A 股常用 0.1 / 0.2 / 0.3");
  }

  if (
    !Number.isFinite(input.quantity) ||
    input.quantity <= 0 ||
    !Number.isInteger(input.quantity)
  ) {
    fail("invalid-quantity", `委托数量必须为正整数（收到 ${input.quantity}）`);
  } else if (input.quantity % lotSize !== 0) {
    fail("not-lot-multiple", `委托数量 ${input.quantity} 不是 ${lotSize} 股的整数倍`);
  }

  if (!Number.isFinite(input.previousClose) || input.previousClose <= 0) {
    fail("no-reference-price", "缺少有效昨收价，无法确定涨跌停价带");
  }

  const referencePrice = input.referencePrice ?? input.previousClose;
  const limitPrice = input.limitPrice ?? referencePrice;
  const priceValid =
    Number.isFinite(referencePrice) &&
    referencePrice > 0 &&
    Number.isFinite(limitPrice) &&
    limitPrice > 0;
  if (!priceValid) {
    fail("no-reference-price", "缺少有效参考价/委托价");
  } else if (Number.isFinite(input.previousClose) && input.previousClose > 0) {
    const upper = input.previousClose * (1 + priceLimitPct);
    const lower = input.previousClose * (1 - priceLimitPct);
    const tolerance = 1e-6;
    if (limitPrice > upper + tolerance || limitPrice < lower - tolerance) {
      fail(
        "price-outside-limit-band",
        `委托价 ${limitPrice.toFixed(2)} 超出涨跌停价带 [${lower.toFixed(2)}, ${upper.toFixed(
          2,
        )}]（昨收 ${input.previousClose}，限幅 ${(priceLimitPct * 100).toFixed(0)}%）`,
      );
    }
  }

  if (input.side === "sell") {
    const sellable = input.sellableQuantity ?? 0;
    if (!Number.isFinite(sellable) || sellable < 0) {
      fail("t1-unsellable", "可卖数量无效（必须为非负有限数）");
    } else if (input.quantity > sellable) {
      fail(
        "t1-unsellable",
        `T+1 限制：可卖 ${sellable} 股，委托 ${input.quantity} 股；当日买入部分不可卖出`,
      );
    }
  }

  const accepted = reasonCode === null;
  const estimatedNotional =
    priceValid && Number.isFinite(input.quantity) && input.quantity > 0
      ? limitPrice * input.quantity
      : null;

  if (!accepted) {
    return {
      accepted: false,
      session,
      orders: [],
      reasonCode,
      reasons,
      notes: [...notes, "拒单：未生成任何挂单"],
      estimatedNotional,
    };
  }

  notes.push(
    input.side === "buy"
      ? "买单可能排在一字涨停后方，成交概率低但不构成拒单理由"
      : "卖单排队顺序靠后时可能未成交，需在连续竞价阶段补单",
  );
  return {
    accepted: true,
    session,
    orders: [
      {
        side: input.side,
        quantity: input.quantity,
        price: limitPrice,
        type: "limit",
        timeInForce: "day",
      },
    ],
    reasonCode: null,
    reasons,
    notes,
    estimatedNotional,
  };
}
