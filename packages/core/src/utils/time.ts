import type { Candle } from "../schemas";

const MS_PER_DAY = 86_400_000;

export function toIso(date: Date): string {
  return date.toISOString();
}

export function fromIso(iso: string): Date {
  return new Date(iso);
}

export function utcMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * MS_PER_DAY);
}

export function isWeekend(date: Date): boolean {
  const day = date.getUTCDay();
  return day === 0 || day === 6;
}

/** Every business day in `[start, end]`, or every calendar day for 24/7 assets. */
export function eachTradingDay(start: Date, end: Date, includeWeekends = false): Date[] {
  const days: Date[] = [];
  let cursor = utcMidnight(start);
  const last = utcMidnight(end);
  while (cursor <= last) {
    if (includeWeekends || !isWeekend(cursor)) {
      days.push(cursor);
    }
    cursor = addDays(cursor, 1);
  }
  return days;
}

/** Monday 00:00 UTC of the ISO week containing `date`. */
export function startOfIsoWeek(date: Date): Date {
  const day = utcMidnight(date);
  const offset = (day.getUTCDay() + 6) % 7;
  return addDays(day, -offset);
}

export function startOfMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

export function daysBetween(from: Date, to: Date): number {
  return Math.round((utcMidnight(to).getTime() - utcMidnight(from).getTime()) / MS_PER_DAY);
}

/**
 * Aggregate OHLCV candles into weekly or monthly buckets. The output is
 * chronologically sorted and anchored to the first bar of each bucket.
 */
export function aggregateCandles(candles: readonly Candle[], target: "1w" | "1M"): Candle[] {
  if (candles.length === 0) return [];

  const buckets = new Map<string, Candle>();
  for (const candle of candles) {
    const date = new Date(candle.time);
    const bucketStart = target === "1w" ? startOfIsoWeek(date) : startOfMonth(date);
    const key = bucketStart.toISOString();
    const existing = buckets.get(key);
    if (existing == null) {
      buckets.set(key, {
        time: key,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume,
      });
      continue;
    }
    existing.high = Math.max(existing.high, candle.high);
    existing.low = Math.min(existing.low, candle.low);
    existing.close = candle.close;
    existing.volume += candle.volume;
  }

  return [...buckets.values()].sort((a, b) => a.time.localeCompare(b.time));
}

/** Resample to at most `limit` bars, keeping the most recent window. */
export function tail<T>(values: readonly T[], limit: number): T[] {
  if (limit <= 0) return [];
  return values.slice(Math.max(0, values.length - limit));
}
