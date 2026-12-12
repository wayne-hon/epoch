/**
 * Pure view model for the five-day intraday view (5 日).
 *
 * The five-day chart reuses the 5-minute bar feed (240 bars ≈ five trading days)
 * instead of the 1-minute tape, which only covers today. Because the bars arrive
 * as ISO timestamps and the exchange has an 11:30–13:00 lunch break plus an
 * overnight break, they are placed on an **ordinal** axis: bar *n* sits at slot
 * *n*. Weekends, holidays and the overnight window therefore collapse to zero
 * width, which is what keeps five sessions readable at 390 px.
 *
 * On top of the axis this module derives the three things the view promises:
 * the cumulative VWAP across the window, the day-by-day aggregate (open / high /
 * low / close / volume / change), and the baseline: the close of the session
 * *before* the first visible bar, which is the 0% reference of the window.
 *
 * Everything is pure so the aggregation is unit-tested instead of eyeballed.
 */
import type { MinuteBar } from "@/lib/queries";
import {
  type AxisTick,
  intradayTone,
  type PriceTone,
  parseBarStamp,
  SESSION_EPOCH_SECONDS,
} from "./intraday-model";
import { hasNumber } from "./tone";

/** The five-day view is built from 5-minute bars. */
export const FIVE_DAY_STEP_SECONDS = 5 * 60;

/** One bar on the five-day axis. */
export interface FiveDayRow {
  /** Ordinal slot: 0 for the first bar, one per bar after it. */
  index: number;
  /** Synthetic lightweight-charts time (seconds since epoch). */
  time: number;
  /** Trading date of the bar, `YYYY-MM-DD`. */
  date: string;
  /** Bar-open clock, `HH:MM`. */
  clock: string;
  /** Tooltip label, `MM-DD HH:MM`. */
  label: string;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Line value: the bar close. */
  price: number;
  /** Shares traded in the bar. */
  volume: number;
  /** Turnover in the instrument's currency (`amount`, or close × volume). */
  amount: number;
  /** Cumulative VWAP from the first bar of the window through this one. */
  average: number | null;
  /** Direction versus the previous close (A-share colour). */
  tone: PriceTone;
  /** 0-based index of the trading day this bar belongs to. */
  dayIndex: number;
}

interface ParsedBar {
  bar: MinuteBar;
  date: string;
  clock: string;
  epoch: number;
}

function parseBars(bars: readonly MinuteBar[]): ParsedBar[] {
  const parsed: ParsedBar[] = [];
  for (const bar of bars) {
    const stamp = parseBarStamp(bar.time);
    if (!stamp) continue;
    if (!hasNumber(bar.open) || !hasNumber(bar.high) || !hasNumber(bar.low)) continue;
    if (!hasNumber(bar.close) || !hasNumber(bar.volume)) continue;
    parsed.push({ bar, ...stamp, epoch: Date.parse(bar.time) });
  }
  parsed.sort((left, right) => {
    if (Number.isFinite(left.epoch) && Number.isFinite(right.epoch)) {
      return left.epoch - right.epoch;
    }
    return left.bar.time.localeCompare(right.bar.time);
  });
  return parsed;
}

/**
 * Normalises 5-minute bars into five-day rows.
 *
 * `baseline` (the previous session's close) only seeds the first bar's colour;
 * it never invents a value, and the returned rows carry the real vendor prices.
 * Bars with a broken timestamp or a non-numeric OHLC row are dropped, a repeated
 * timestamp keeps the later print, and the running VWAP is `Σamount / Σvolume`
 * with `close × volume` as the fallback when the vendor omits turnover.
 */
export function buildFiveDayRows(bars: readonly MinuteBar[], baseline?: number): FiveDayRow[] {
  const parsed = parseBars(bars);

  let cumulativeVolume = 0;
  let cumulativeAmount = 0;
  let previousClose = hasNumber(baseline) && baseline > 0 ? baseline : (parsed[0]?.bar.close ?? 0);
  let dayIndex = -1;
  let currentDate = "";

  return parsed.map(({ bar, date, clock }, index) => {
    if (date !== currentDate) {
      currentDate = date;
      dayIndex += 1;
    }
    const volume = hasNumber(bar.volume) && bar.volume > 0 ? bar.volume : 0;
    const amount = hasNumber(bar.amount) ? bar.amount : bar.close * volume;
    cumulativeVolume += volume;
    cumulativeAmount += amount;
    const average = cumulativeVolume > 0 ? cumulativeAmount / cumulativeVolume : null;
    const tone = intradayTone(bar.close, previousClose);
    previousClose = bar.close;

    return {
      index,
      time: SESSION_EPOCH_SECONDS + index * FIVE_DAY_STEP_SECONDS,
      date,
      clock,
      label: `${date.slice(5)} ${clock}`,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      price: bar.close,
      volume,
      amount,
      average,
      tone,
      dayIndex,
    } satisfies FiveDayRow;
  });
}

/** One trading day of the window, aggregated from its bars. */
export interface FiveDayAggregate {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Shares traded during the day. */
  volume: number;
  /**
   * Close versus the previous session's close (`0.0042` = +0.42%). The first day
   * has no in-window predecessor, so it is measured against `baseline` — or
   * `null` when the baseline is unknown (never 0).
   */
  changePct: number | null;
}

/**
 * Groups rows into trading days, in chronological order.
 *
 * The aggregate is the classic daily OHLC over the day's 5-minute bars, so the
 * day strip under the chart can show each session's move without a second daily
 * candles request.
 */
export function aggregateFiveDays(
  rows: readonly FiveDayRow[],
  baseline?: number,
): FiveDayAggregate[] {
  const days: FiveDayAggregate[] = [];

  for (const row of rows) {
    const last = days.at(-1);
    if (!last || last.date !== row.date) {
      days.push({
        date: row.date,
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close,
        volume: row.volume,
        changePct: null,
      });
    } else {
      last.high = Math.max(last.high, row.high);
      last.low = Math.min(last.low, row.low);
      last.close = row.close;
      last.volume += row.volume;
    }
  }

  // The change is measured on the day's close against the previous day's close;
  // the first day uses the window baseline, or stays null when it is unknown.
  let previousClose = hasNumber(baseline) && baseline > 0 ? baseline : null;
  for (const day of days) {
    day.changePct =
      previousClose !== null && previousClose > 0 ? day.close / previousClose - 1 : null;
    previousClose = day.close;
  }

  return days;
}

/** A daily bar as far as the baseline lookup needs it. */
export interface DailyCloseBar {
  time: string;
  close: number;
}

/**
 * Close of the session *before* the first bar of the window.
 *
 * This is the 0% line of the five-day view: the same reference an A-share
 * terminal uses (the previous close of the window's first day). The daily
 * candles are sorted defensively, a malformed row is skipped, and a window that
 * starts at the very beginning of the stored history yields `undefined` — the
 * chart then renders without a baseline instead of faking one.
 */
export function resolveFiveDayBaseline(
  bars: readonly MinuteBar[],
  daily: readonly DailyCloseBar[],
): number | undefined {
  let firstDate: string | null = null;
  for (const bar of bars) {
    const stamp = parseBarStamp(bar.time);
    if (!stamp) continue;
    if (firstDate === null || stamp.date < firstDate) firstDate = stamp.date;
  }
  if (firstDate === null) return undefined;

  let bestDate: string | null = null;
  let bestClose: number | undefined;
  for (const bar of daily) {
    const stamp = parseBarStamp(bar.time);
    if (!stamp) continue;
    if (stamp.date >= firstDate) continue;
    if (!hasNumber(bar.close) || bar.close <= 0) continue;
    if (bestDate === null || stamp.date > bestDate) {
      bestDate = stamp.date;
      bestClose = bar.close;
    }
  }
  return bestClose;
}

/**
 * X-axis labels for the five-day view.
 *
 * A five-day window spans several sessions, so each session gets one date label
 * (`MM-DD`) at its first bar — the ordinal axis guarantees those labels never
 * collide with lunch or overnight gaps. The final bar's clock (`15:00`) anchors
 * the right edge with a time, which makes dates and times both readable on a
 * 390 px axis; a window with more than five sessions is strided and always keeps
 * its newest session labelled.
 */
export function fiveDayAxisTicks(rows: readonly FiveDayRow[]): AxisTick[] {
  if (rows.length === 0) return [];
  const lastIndex = rows.length - 1;
  if (lastIndex === 0) return [{ position: 0, label: rows[0]?.label ?? "" }];

  const dayStarts: FiveDayRow[] = [];
  let previousDate: string | null = null;
  for (const row of rows) {
    if (row.date !== previousDate) {
      dayStarts.push(row);
      previousDate = row.date;
    }
  }

  const maxLabels = 5;
  const stride = Math.max(1, Math.ceil(dayStarts.length / maxLabels));
  const ticks: AxisTick[] = [];
  for (let index = 0; index < dayStarts.length; index += stride) {
    const row = dayStarts[index] as FiveDayRow;
    ticks.push({ position: row.index / lastIndex, label: row.date.slice(5) });
  }

  const newest = dayStarts[dayStarts.length - 1] as FiveDayRow;
  if (ticks.at(-1)?.label !== newest.date.slice(5)) {
    ticks.push({ position: newest.index / lastIndex, label: newest.date.slice(5) });
  }

  const lastRow = rows[lastIndex] as FiveDayRow;
  const rightmost = ticks.at(-1);
  if (rightmost && 1 - rightmost.position > 0.08 && lastRow.clock !== rightmost.label) {
    ticks.push({ position: 1, label: lastRow.clock });
  }
  return ticks;
}
