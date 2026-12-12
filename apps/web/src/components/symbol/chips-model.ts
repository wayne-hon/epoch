import type { Candle } from "@epoch/core";

/**
 * Estimated chip distribution (筹码分布) for the symbol page.
 *
 * Neither data vendor exposes a chip/position-cost endpoint, so this is an
 * explicit **estimate** built from the stored daily bars — never presented as
 * vendor data:
 *
 * ```text
 * for each day t (oldest → newest), turnover_t = volume_t / floatShares
 *   existing chips:  w  ←  w × (1 − turnover_t)          // 换手衰减
 *   new chips:       volume_t split over [low_t, high_t] with a triangular
 *                    density peaking at the day's typical price   // 三角分布
 * ```
 *
 * The fixed point of that recursion is `Σ w ≈ floatShares`, which is why the
 * result can be read as a distribution over the free float. Both inputs are
 * real: `floatShares` is itself inferred from the vendor's float market cap
 * (`floatMarketCap ÷ price`), and the volume/turnover comes from the daily bars.
 *
 * Outputs: the binned distribution, its peak, the 70%/90% cost ranges and the
 * share of chips currently in profit. Every number is labelled as an estimate in
 * the UI.
 */

/** Bars used by the estimate (≤250, i.e. one year of sessions). */
export const CHIP_WINDOW_BARS = 250;
/** Price histogram resolution. */
export const CHIP_BINS = 60;
/** Fewer sessions than this cannot form a meaningful distribution. */
export const CHIP_MIN_BARS = 20;
/**
 * One-day close-to-close move above this is impossible on any A-share board
 * (10/20/30% limits), so it marks a corrupt bar rather than a real move.
 */
export const CHIP_SUSPICIOUS_MOVE = 0.5;
/**
 * Multiplier on the daily turnover before it decays the existing chips.
 *
 * `1` is the textbook 换手衰减 model: the day's turnover replaces its own share
 * of the float. A value below 1 keeps older cost bases alive longer (useful when
 * the vendor's float is stale); it is exposed as an option rather than a magic
 * constant so the estimate is reproducible from its inputs.
 */
export const CHIP_DECAY_FACTOR = 1;

export interface ChipBin {
  /** Bin centre price. */
  price: number;
  /** Share of the total estimated chips (`0..1`). */
  weight: number;
}

export interface ChipRange {
  low: number;
  high: number;
}

export interface ChipDistribution {
  bins: ChipBin[];
  min: number;
  max: number;
  /** Bin centre with the highest estimated chip share. */
  peakPrice: number;
  /** Share of the chips sitting in the peak bin (`0..1`). */
  peakWeight: number;
  /** Percentile range holding 70%/90% of the estimated chips. */
  cost70: ChipRange;
  cost90: ChipRange;
  /**
   * 集中度 of a cost range, `(high − low) / (high + low)` (同花顺口径):
   * smaller means the chips are packed into a narrower band.
   */
  concentration70: number;
  concentration90: number;
  /** Weighted average cost of the estimated chips. */
  averageCost: number;
  /** Estimated share of chips bought below the current price (`0..1`). */
  profitRatio: number;
  /** Estimated share of chips bought above the current price (`0..1`, 套牢盘). */
  aboveRatio: number;
  /** Sessions actually used. */
  window: number;
  /** Price the profit ratio was computed against. */
  currentPrice: number;
  /**
   * Bars whose close jumped more than 50% versus the previous usable close.
   *
   * A-share limits are 10/20/30%, so a move beyond 50% is a data defect (the
   * measured case is `002594.SZ` with a +330% bar on 2026-02-23 from a stale
   * synthetic tail in the candle store). The estimate is still returned — it is
   * the best available read — but the UI must warn that it is distorted.
   */
  suspiciousBars: number;
}

export interface ChipInput {
  candles: readonly Candle[];
  /** Free-float shares; must be positive for the estimate to run. */
  floatShares: number | null | undefined;
  /** Current price for the profitable-share calculation (falls back to last close). */
  currentPrice?: number | null;
  window?: number;
  bins?: number;
  /** Turnover decay multiplier, see {@link CHIP_DECAY_FACTOR}. */
  decayFactor?: number;
}

function usable(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Triangular density of one day's volume over its own high/low range. */
function triangleDistribution(
  binCentres: readonly number[],
  low: number,
  high: number,
  peak: number,
): number[] {
  const width = high - low;
  const area = new Array<number>(binCentres.length).fill(0);
  if (!(width > 0)) return area;
  const peakDistance = Math.max(Math.abs(peak - low), Math.abs(high - peak), width / 2);
  let total = 0;
  for (let index = 0; index < binCentres.length; index += 1) {
    const price = binCentres[index] as number;
    if (price < low || price > high) continue;
    const distance = Math.abs(price - peak);
    const density = Math.max(0, 1 - distance / (peakDistance || 1));
    area[index] = density;
    total += density;
  }
  if (total <= 0) {
    // A degenerate triangle (all mass outside the bins) falls back to a uniform
    // split of the day's volume over the bins inside [low, high].
    let inside = 0;
    for (let index = 0; index < binCentres.length; index += 1) {
      const price = binCentres[index] as number;
      if (price < low || price > high) continue;
      area[index] = 1;
      inside += 1;
    }
    return inside === 0 ? area : area.map((value) => (value > 0 ? 1 / inside : 0));
  }
  return area.map((value) => value / total);
}

/** Quantile price of a binned distribution; weights are assumed normalised. */
function quantilePrice(bins: readonly ChipBin[], quantile: number): number {
  const clamped = Math.min(1, Math.max(0, quantile));
  let cumulative = 0;
  for (const bin of bins) {
    cumulative += bin.weight;
    if (cumulative >= clamped) return bin.price;
  }
  return bins.at(-1)?.price ?? 0;
}

/**
 * Builds the chip-distribution estimate.
 *
 * Returns `null` — rendered as 「暂无」 — when there are too few usable bars,
 * when the free-float share count is missing, or when the price range collapses.
 * No placeholder distribution is invented.
 */
export function estimateChips(input: ChipInput): ChipDistribution | null {
  const window = Math.max(CHIP_MIN_BARS, input.window ?? CHIP_WINDOW_BARS);
  const binCount = Math.max(10, input.bins ?? CHIP_BINS);
  const decayFactor = usable(input.decayFactor)
    ? Math.min(1, Math.max(0, input.decayFactor))
    : CHIP_DECAY_FACTOR;
  const floatShares = input.floatShares;
  if (!usable(floatShares) || floatShares <= 0) return null;

  const bars = input.candles
    .filter(
      (candle) =>
        Number.isFinite(candle.close) &&
        Number.isFinite(candle.high) &&
        Number.isFinite(candle.low) &&
        candle.high > 0 &&
        candle.low > 0 &&
        candle.volume > 0,
    )
    .slice(-window);
  if (bars.length < CHIP_MIN_BARS) return null;

  // A single bad bar poisons the whole distribution, so count the impossible
  // ones: no A-share board allows a >50% one-day close-to-close move.
  let suspiciousBars = 0;
  let lastBreak = -1;
  for (let index = 1; index < bars.length; index += 1) {
    const previous = bars[index - 1] as Candle;
    const current = bars[index] as Candle;
    const move = Math.abs(current.close / previous.close - 1);
    if (Number.isFinite(move) && move > CHIP_SUSPICIOUS_MOVE) {
      suspiciousBars += 1;
      lastBreak = index;
    }
  }

  // Estimate from the newest clean segment: chips are a cost-basis read, and a
  // basis discontinuity (synthetic seed meeting real bars, or a vendor that
  // disagrees about a halt) makes everything before it meaningless. Only when
  // the clean tail is too short do we fall back to the whole window — and then
  // the warning below is what tells the reader not to trust it.
  // Keep the whole filtered window for the warning, the clean tail for the math.
  const usableBars =
    lastBreak >= 0 && bars.length - lastBreak >= CHIP_MIN_BARS ? bars.slice(lastBreak) : bars;

  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const bar of usableBars) {
    min = Math.min(min, bar.low);
    max = Math.max(max, bar.high);
  }
  if (!(max > min)) return null;

  const step = (max - min) / binCount;
  const centres = Array.from({ length: binCount }, (_, index) => min + step * (index + 0.5));
  const weights = new Array<number>(binCount).fill(0);

  for (const bar of usableBars) {
    const turnover = Math.min(1, Math.max(0, (bar.volume / floatShares) * decayFactor));
    const decay = 1 - turnover;
    for (let index = 0; index < binCount; index += 1) {
      const current = weights[index] as number;
      weights[index] = current * decay;
    }
    // Typical price `(H + L + C) / 3` is a better triangle peak than the range
    // midpoint: it pulls the mass towards where the day actually closed. The
    // candle store carries no turnover column, so a true VWAP is not available.
    const peak = Math.min(bar.high, Math.max(bar.low, (bar.high + bar.low + bar.close) / 3));
    const distribution = triangleDistribution(centres, bar.low, bar.high, peak);
    for (let index = 0; index < binCount; index += 1) {
      weights[index] = (weights[index] as number) + bar.volume * (distribution[index] as number);
    }
  }

  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!(total > 0)) return null;

  const bins: ChipBin[] = centres.map((price, index) => ({
    price,
    weight: (weights[index] as number) / total,
  }));

  const positiveChips = bins.filter((bin) => bin.weight > 0);
  const lastClose = usableBars.at(-1)?.close;
  const currentPrice = usable(input.currentPrice)
    ? input.currentPrice
    : usable(lastClose)
      ? lastClose
      : (positiveChips.at(-1)?.price ?? max);

  const profitRatio = bins.reduce(
    (sum, bin) => (bin.price <= currentPrice ? sum + bin.weight : sum),
    0,
  );
  let peakPrice = positiveChips[0]?.price ?? max;
  let peakWeight = -1;
  for (const bin of positiveChips) {
    if (bin.weight > peakWeight) {
      peakWeight = bin.weight;
      peakPrice = bin.price;
    }
  }

  const cost70 = { low: quantilePrice(bins, 0.15), high: quantilePrice(bins, 0.85) };
  const cost90 = { low: quantilePrice(bins, 0.05), high: quantilePrice(bins, 0.95) };

  /** 集中度: 区间越窄，筹码越集中（同花顺 The(chip) 口径 `(H−L)/(H+L)`）。 */
  const concentration = (range: ChipRange): number =>
    range.high + range.low > 0 ? (range.high - range.low) / (range.high + range.low) : 0;

  const averageCost = bins.reduce((sum, bin) => sum + bin.price * bin.weight, 0);
  const clampedProfit = Math.min(1, Math.max(0, profitRatio));

  return {
    bins,
    min,
    max,
    peakPrice,
    peakWeight: Math.max(0, peakWeight),
    cost70,
    cost90,
    concentration70: concentration(cost70),
    concentration90: concentration(cost90),
    averageCost,
    profitRatio: clampedProfit,
    aboveRatio: 1 - clampedProfit,
    window: usableBars.length,
    currentPrice,
    suspiciousBars,
  };
}

/** One trading day's chip snapshot: the date, its close and the estimate there. */
export interface ChipSnapshot {
  /** The trading day the distribution belongs to (YYYY-MM-DD). */
  date: string;
  /** That day's close, used for the profit/underwater split and the price line. */
  close: number;
  /** Null when the day has too little history or no float share count. */
  distribution: ChipDistribution | null;
}

/**
 * 任意交易日的筹码分布（图右侧筹码槽随时间轴切换用）。
 *
 * 筹码是「当天之前所有成交沉淀下来的成本结构」，所以选定日期 D 的分布只取决于
 * **D 及之前**的日线：把窗口截断到 D 再跑同一套估算即可，不需要第二套算法、也不
 * 需要服务端再取一次数据。没有给日期时取最新一根；日期早于数据起点时取第一根
 * （此时分布为 null，因为不足 CHIP_MIN_BARS 根）。
 */
export function estimateChipsAsOf(input: {
  candles: readonly Candle[];
  floatShares: number | null | undefined;
  /** YYYY-MM-DD; omitted = the newest bar. */
  date?: string | null;
  window?: number;
  bins?: number;
}): ChipSnapshot | null {
  const ordered = [...input.candles]
    .filter((candle) => Number.isFinite(candle.close) && candle.close > 0)
    .sort((left, right) => left.time.localeCompare(right.time));
  if (ordered.length === 0) return null;

  const target = input.date ?? null;
  const upto =
    target === null ? ordered : ordered.filter((candle) => candle.time.slice(0, 10) <= target);
  const last = upto[upto.length - 1] ?? ordered[0];
  if (last === undefined) return null;

  const distribution = estimateChips({
    candles: upto.length > 0 ? upto : [last],
    floatShares: input.floatShares,
    currentPrice: last.close,
    ...(input.window === undefined ? {} : { window: input.window }),
    ...(input.bins === undefined ? {} : { bins: input.bins }),
  });

  return { date: last.time.slice(0, 10), close: last.close, distribution };
}
