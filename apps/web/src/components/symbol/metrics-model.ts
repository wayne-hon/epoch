import type { Candle } from "@epoch/core";
import type { TranslationKey } from "@/lib/i18n";

/**
 * View model for the symbol page's dense indicator panel.
 *
 * Two rules drive every field:
 *
 * 1. **No invented numbers.** A value is either backed by a real source (a vendor
 *    snapshot, the quote feed, the stored daily bars) or it is `null` and the UI
 *    renders 「暂无」. Nothing is zero-filled.
 * 2. **Provenance is part of the number.** Every row carries a `source` so the
 *    panel can mark vendor figures, local data and computed values differently.
 *    Share counts and EPS are *inferred* (`marketCap ÷ price`, `price ÷ P/E`) and
 *    are labelled `反推`; the volume ratio is computed and the chip estimate is
 *    labelled as estimated.
 *
 * Everything here is pure and unit-tested; the React panel only formats and
 * paints the rows.
 */

/** Where a displayed number came from. */
export type MetricSource = "vendor" | "quote" | "candles" | "derived" | "estimated" | "none";

/** How the panel renders a numeric value. */
export type MetricFormat =
  | "price"
  | "percent"
  | "ratio"
  | "number"
  | "compact"
  | "volume"
  | "shares";

export interface MetricDraft {
  /** Stable row identity (also the React key). */
  key: string;
  labelKey: TranslationKey;
  source: MetricSource;
  value: number | null;
  format: MetricFormat;
  /** Colour the value red/green by its sign (A-share convention). */
  toneBySign?: boolean;
  hintKey?: TranslationKey;
}

/** `stats` block of the aggregated profile (vendor valuation fields). */
export interface ProfileStatsInput {
  marketCap?: number | null;
  floatMarketCap?: number | null;
  pe?: number | null;
  pb?: number | null;
  turnoverRate?: number | null;
  amplitude?: number | null;
  marketCapSource?: "vendor" | "derived";
}

/** `history` block of the aggregated profile (stored daily-bar summary). */
export interface ProfileHistoryInput {
  lastClose?: number | null;
  high52w?: number | null;
  low52w?: number | null;
  changeYtd?: number | null;
}

/** Realtime quote fields the panel consumes (profile quote or batch quote). */
export interface QuoteInput {
  price?: number | null;
  prevClose?: number | null;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  volume?: number | null;
  amount?: number | null;
  /** Vendor snapshot clock as ISO-8601 (with the exchange offset). */
  timestamp?: string | number | null;
}

/** Local instrument detail: the DB-backed fallback for every quote/valuation row. */
export interface DetailInput {
  sharesOutstanding?: number | null;
  stats?: {
    open?: number | null;
    high?: number | null;
    low?: number | null;
    previousClose?: number | null;
    volume?: number | null;
    amount?: number | null;
    marketCap?: number | null;
    fiftyTwoWeekHigh?: number | null;
    fiftyTwoWeekLow?: number | null;
    volatility30d?: number | null;
    changeYtd?: number | null;
  } | null;
}

export interface SymbolMetricsInput {
  quote?: QuoteInput | null;
  stats?: ProfileStatsInput | null;
  history?: ProfileHistoryInput | null;
  detail?: DetailInput | null;
  /** Stored daily bars; only the tail is needed (volume ratio, trading date). */
  candles?: readonly Candle[] | null;
  /** Injectable clock for the elapsed-session calculation. */
  now?: Date;
}

/** Number of trading days the volume ratio averages over. */
export const VOLUME_RATIO_WINDOW = 5;
/** A-share continuous-trading minutes per session: 09:30–11:30 + 13:00–15:00. */
export const SESSION_MINUTES = 240;
/** Before this many minutes the ratio is statistically meaningless, so it is hidden. */
export const MIN_ELAPSED_MINUTES = 5;

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1_000;

function usable(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function positive(value: number | null | undefined): value is number {
  return usable(value) && value > 0;
}

function nonNegative(value: number | null | undefined): value is number {
  return usable(value) && value >= 0;
}

/** `YYYY-MM-DD` of the Beijing calendar day containing `instant`. */
export function beijingDate(instant: Date | string | number): string | null {
  const date = instant instanceof Date ? instant : new Date(instant);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

/** Beijing wall-clock minutes since midnight (`0..1439`), or `null`. */
export function beijingMinuteOfDay(instant: Date | string | number): number | null {
  const date = instant instanceof Date ? instant : new Date(instant);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return null;
  const shifted = new Date(ms + BEIJING_OFFSET_MS);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/**
 * Trading minutes elapsed by a wall clock, clamped to one session.
 *
 * 09:30 opens the morning session, 11:30–13:00 is lunch (counted as the full
 * morning), and 15:00 closes the day. Values outside those windows clamp to
 * `0` (before the open) or `240` (after the close), which is what the volume
 * ratio needs.
 */
export function elapsedTradingMinutes(minuteOfDay: number): number {
  if (!Number.isFinite(minuteOfDay)) return 0;
  const minute = Math.max(0, Math.floor(minuteOfDay));
  if (minute < 570) return 0; // before 09:30
  if (minute <= 690) return minute - 570; // 09:30–11:30
  if (minute < 780) return 120; // lunch
  if (minute <= 900) return 120 + (minute - 780); // 13:00–15:00
  return SESSION_MINUTES; // after the close
}

/**
 * Trading minutes elapsed for a quote snapshot.
 *
 * A snapshot from an earlier session is a completed day (`240`). A snapshot from
 * today is measured by its own print clock — not by `now` — because the vendor
 * timestamp is the moment the volume reading belongs to.
 */
export function quoteElapsedMinutes(
  timestamp: string | number | Date | null | undefined,
  now: Date = new Date(),
): number | null {
  if (timestamp === null || timestamp === undefined) return null;
  const quoteDate = beijingDate(timestamp);
  const quoteMinute = beijingMinuteOfDay(timestamp);
  if (quoteDate === null || quoteMinute === null) return null;
  if (quoteDate !== beijingDate(now)) return SESSION_MINUTES;
  return elapsedTradingMinutes(quoteMinute);
}

/**
 * Volume ratio: today's cumulative volume against the same elapsed fraction of
 * the trailing five-session average.
 *
 * `todayVolume / (avg5 × elapsed / 240)`. Returns `null` when the average is
 * unusable (fewer than five positive volumes) or the session has just opened
 * (fewer than {@link MIN_ELAPSED_MINUTES} minutes — the ratio explodes there and
 * would be misleading rather than informative).
 */
export function deriveVolumeRatio(input: {
  todayVolume: number | null | undefined;
  priorVolumes: readonly number[];
  elapsedMinutes: number | null;
}): number | null {
  const volumes = input.priorVolumes.filter((volume) => positive(volume));
  if (volumes.length < VOLUME_RATIO_WINDOW) return null;
  if (!nonNegative(input.todayVolume)) return null;
  if (input.elapsedMinutes === null || input.elapsedMinutes < MIN_ELAPSED_MINUTES) return null;
  const average =
    (volumes.slice(-VOLUME_RATIO_WINDOW).reduce((sum, volume) => sum + volume, 0) as number) /
    VOLUME_RATIO_WINDOW;
  if (!positive(average)) return null;
  const ratio = input.todayVolume / (average * (input.elapsedMinutes / SESSION_MINUTES));
  return Number.isFinite(ratio) ? ratio : null;
}

/**
 * Share count inferred from a market cap and a price.
 *
 * This is a division of two real numbers, not a report of an official share
 * count; callers must label it 「反推」. A missing or non-positive input yields
 * `null`.
 */
export function inferShares(
  marketCap: number | null | undefined,
  price: number | null | undefined,
): number | null {
  if (!positive(marketCap) || !positive(price)) return null;
  const shares = marketCap / price;
  return Number.isFinite(shares) && shares > 0 ? shares : null;
}

/**
 * Earnings per share inferred from the P/E (TTM) and the price.
 *
 * `price ÷ pe` is exactly the vendor's implied TTM EPS, so it is a real
 * derivation — but it inherits the vendor's P/E definition, so it is labelled
 * 「反推」 as well.
 */
export function inferEps(
  price: number | null | undefined,
  pe: number | null | undefined,
): number | null {
  if (!positive(price) || !usable(pe) || pe <= 0) return null;
  return price / pe;
}

/** The last `count` positive daily volumes strictly before `tradeDate`. */
export function priorVolumes(
  candles: readonly Candle[] | null | undefined,
  tradeDate: string,
  count = VOLUME_RATIO_WINDOW,
): number[] {
  if (!candles || candles.length === 0) return [];
  const volumes: number[] = [];
  for (let index = candles.length - 1; index >= 0 && volumes.length < count; index -= 1) {
    const candle = candles[index];
    if (candle === undefined) continue;
    if (candle.time.slice(0, 10) >= tradeDate) continue;
    if (candle.volume > 0) volumes.push(candle.volume);
  }
  return volumes;
}

/** First non-null candidate, preserving `0` as a real value. */
function firstUsable(...values: Array<number | null | undefined>): number | null {
  for (const value of values) if (usable(value)) return value;
  return null;
}

interface RowOptions {
  format: MetricFormat;
  source: MetricSource;
  hintKey?: TranslationKey;
  toneBySign?: boolean;
}

/**
 * One row; a `null` value always reports `source: "none"` so the panel never
 * claims a source for a number it does not have.
 */
function metricRow(
  key: string,
  labelKey: TranslationKey,
  value: number | null,
  options: RowOptions,
): MetricDraft {
  return {
    key,
    labelKey,
    value,
    format: options.format,
    source: value === null ? "none" : options.source,
    ...(options.hintKey === undefined ? {} : { hintKey: options.hintKey }),
    ...(options.toneBySign === undefined ? {} : { toneBySign: options.toneBySign }),
  };
}

/**
 * Builds the panel rows in the order an A-share terminal prints them.
 *
 * Quote/valuation fields prefer the freshest source and fall back down the
 * chain; fields with no source at all (static P/E, dividend yield) stay `null`
 * with `source: "none"`.
 */
export function buildSymbolMetrics(input: SymbolMetricsInput): MetricDraft[] {
  const quote = input.quote ?? null;
  const stats = input.stats ?? null;
  const history = input.history ?? null;
  const detail = input.detail ?? null;
  const detailStats = detail?.stats ?? null;
  const now = input.now ?? new Date();

  const price = firstUsable(quote?.price, history?.lastClose, detailStats?.previousClose);
  const prevClose = firstUsable(quote?.prevClose, detailStats?.previousClose);
  const high = firstUsable(quote?.high, detailStats?.high);
  const low = firstUsable(quote?.low, detailStats?.low);
  const volume = firstUsable(quote?.volume, detailStats?.volume);
  const amount = firstUsable(quote?.amount, detailStats?.amount);
  const tradeDate = beijingDate(quote?.timestamp ?? now);

  const marketCap = firstUsable(stats?.marketCap, detailStats?.marketCap);
  const marketCapSource: MetricSource =
    positive(stats?.marketCap) && stats?.marketCapSource === "vendor" ? "vendor" : "derived";
  const floatMarketCap = positive(stats?.floatMarketCap) ? stats.floatMarketCap : null;

  // A real share count from the instrument row wins; the division is only the
  // fallback and is labelled inferred.
  const realShares = positive(detail?.sharesOutstanding) ? detail.sharesOutstanding : null;
  const sharesTotal = realShares ?? inferShares(marketCap, price);
  const sharesFloat = inferShares(floatMarketCap, price);

  const volumeRatio =
    tradeDate === null
      ? null
      : deriveVolumeRatio({
          todayVolume: volume,
          priorVolumes: priorVolumes(input.candles, tradeDate),
          elapsedMinutes: quoteElapsedMinutes(quote?.timestamp, now),
        });

  const vendorAmplitude = nonNegative(stats?.amplitude) ? stats.amplitude : null;
  const derivedAmplitude =
    positive(high) && positive(low) && positive(prevClose) ? (high - low) / prevClose : null;
  const amplitude = vendorAmplitude ?? derivedAmplitude;
  const eps = inferEps(price, stats?.pe);

  return [
    metricRow("open", "sym.metrics.open", firstUsable(quote?.open, detailStats?.open), {
      format: "price",
      source: "quote",
    }),
    metricRow("prevClose", "symbol.stats.prevClose", prevClose, {
      format: "price",
      source: "quote",
    }),
    metricRow("high", "symbol.stats.high", high, { format: "price", source: "quote" }),
    metricRow("low", "symbol.stats.low", low, { format: "price", source: "quote" }),
    metricRow("amount", "sym.metrics.amount", amount, { format: "compact", source: "quote" }),
    metricRow("volume", "sym.metrics.volume", volume, { format: "volume", source: "quote" }),
    metricRow("volumeRatio", "sym.metrics.volumeRatio", volumeRatio, {
      format: "number",
      source: "derived",
      hintKey: "sym.metrics.volumeRatioHint",
    }),
    metricRow(
      "turnoverRate",
      "sym.metrics.turnoverRate",
      nonNegative(stats?.turnoverRate) ? stats.turnoverRate : null,
      { format: "ratio", source: "vendor" },
    ),
    metricRow("amplitude", "sym.metrics.amplitude", amplitude, {
      format: "ratio",
      source: vendorAmplitude === null ? "derived" : "vendor",
    }),
    metricRow("peDynamic", "sym.metrics.peDynamic", usable(stats?.pe) ? stats.pe : null, {
      format: "number",
      source: "vendor",
    }),
    // Static P/E needs an annual-report EPS feed the platform does not track yet.
    metricRow("peStatic", "sym.metrics.peStatic", null, { format: "number", source: "none" }),
    metricRow("pb", "sym.metrics.pb", usable(stats?.pb) ? stats.pb : null, {
      format: "number",
      source: "vendor",
    }),
    metricRow("marketCap", "sym.metrics.marketCap", marketCap, {
      format: "compact",
      source: marketCapSource,
    }),
    metricRow("floatMarketCap", "sym.metrics.floatMarketCap", floatMarketCap, {
      format: "compact",
      source: "vendor",
    }),
    metricRow("sharesTotal", "sym.metrics.sharesTotal", sharesTotal, {
      format: "shares",
      source: realShares === null ? "derived" : "candles",
      hintKey: realShares === null ? "sym.metrics.sharesHint" : undefined,
    }),
    metricRow("sharesFloat", "sym.metrics.sharesFloat", sharesFloat, {
      format: "shares",
      source: "derived",
      hintKey: "sym.metrics.sharesHint",
    }),
    metricRow("eps", "sym.metrics.eps", eps, {
      format: "price",
      source: "derived",
      hintKey: "sym.metrics.epsHint",
    }),
    // Dividend yield needs a dividend-per-share feed; no source, so no value.
    metricRow("dividendYield", "sym.metrics.dividendYield", null, {
      format: "ratio",
      source: "none",
    }),
    metricRow(
      "high52",
      "sym.metrics.high52",
      firstUsable(history?.high52w, detailStats?.fiftyTwoWeekHigh),
      { format: "price", source: "candles" },
    ),
    metricRow(
      "low52",
      "sym.metrics.low52",
      firstUsable(history?.low52w, detailStats?.fiftyTwoWeekLow),
      {
        format: "price",
        source: "candles",
      },
    ),
    metricRow("ytd", "sym.metrics.ytd", firstUsable(history?.changeYtd, detailStats?.changeYtd), {
      format: "percent",
      source: "candles",
      toneBySign: true,
    }),
    metricRow(
      "volatility",
      "sym.metrics.volatility",
      positive(detailStats?.volatility30d) ? detailStats.volatility30d : null,
      { format: "ratio", source: "candles" },
    ),
  ];
}

/** The row with the given key, or `undefined`. Convenience for the panel. */
export function metricByKey(rows: readonly MetricDraft[], key: string): MetricDraft | undefined {
  return rows.find((row) => row.key === key);
}
