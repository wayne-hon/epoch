import type { MarketDefinition } from "./types";

const MS_PER_DAY = 86_400_000;

export function dateKeyUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function parseDateKey(key: string): Date {
  return new Date(`${key}T00:00:00.000Z`);
}

export function isWeekend(date: Date): boolean {
  const day = date.getUTCDay();
  return day === 0 || day === 6;
}

/**
 * Synthetic daily candles are anchored at UTC midnight and carry the trading
 * date in their timestamp, so calendar checks use the UTC date key.
 */
export function isMarketTradingDay(date: Date, definition: MarketDefinition): boolean {
  if (definition.alwaysOpen) return true;
  if (isWeekend(date)) return false;
  return !definition.holidays.includes(dateKeyUtc(date));
}

export function marketTradingDays(start: Date, end: Date, definition: MarketDefinition): Date[] {
  const days: Date[] = [];
  let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  while (cursor <= last) {
    if (isMarketTradingDay(cursor, definition)) days.push(cursor);
    cursor = new Date(cursor.getTime() + MS_PER_DAY);
  }
  return days;
}

/** Next trading date strictly after `date`, used for session countdowns. */
export function nextTradingDay(date: Date, definition: MarketDefinition): Date {
  let cursor = new Date(date.getTime() + MS_PER_DAY);
  for (let attempt = 0; attempt < 14; attempt += 1) {
    if (isMarketTradingDay(cursor, definition)) return cursor;
    cursor = new Date(cursor.getTime() + MS_PER_DAY);
  }
  return cursor;
}
