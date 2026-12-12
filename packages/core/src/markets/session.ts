import { dateKeyUtc, isMarketTradingDay, parseDateKey } from "./calendar";
import type { MarketDefinition, MarketSessionStatus, TradingSession } from "./types";

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: string;
  dateKey: string;
}

function localParts(date: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).formatToParts(date);

  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "0";

  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    weekday: get("weekday"),
    dateKey: `${get("year")}-${get("month")}-${get("day")}`,
  };
}

function parseClock(value: string): number {
  const [hour = "0", minute = "0"] = value.split(":");
  return Number(hour) * 60 + Number(minute);
}

function timeZoneOffsetMinutes(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  }).formatToParts(date);
  const name = parts.find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  if (!match) return 0;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

/** Convert a local wall-clock time in a zone to the corresponding UTC instant. */
export function zonedTimeToUtc(dateKey: string, minutesOfDay: number, timeZone: string): Date {
  const [year = "1970", month = "01", day = "01"] = dateKey.split("-");
  const naive = Date.UTC(Number(year), Number(month) - 1, Number(day), 0, minutesOfDay);
  let instant = naive;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const offset = timeZoneOffsetMinutes(new Date(instant), timeZone);
    instant = naive - offset * 60_000;
  }
  return new Date(instant);
}

function sessionBounds(
  session: TradingSession,
  dateKey: string,
  timeZone: string,
): { start: number; end: number; startAt: Date; endAt: Date } {
  const start = parseClock(session.start);
  const end = parseClock(session.end);
  return {
    start,
    end,
    startAt: zonedTimeToUtc(dateKey, start, timeZone),
    endAt: zonedTimeToUtc(dateKey, end, timeZone),
  };
}

function nextTradingDateKey(dateKey: string, definition: MarketDefinition): string {
  const [year = "1970", month = "01", day = "01"] = dateKey.split("-");
  let cursor = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  for (let attempt = 0; attempt < 14; attempt += 1) {
    cursor = new Date(cursor.getTime() + 86_400_000);
    if (isMarketTradingDay(cursor, definition)) break;
  }
  return dateKeyUtc(cursor);
}

function nextOpenUtc(dateKey: string, definition: MarketDefinition): Date {
  const first = definition.sessions[0];
  if (!first) return new Date(`${dateKey}T00:00:00.000Z`);
  return zonedTimeToUtc(dateKey, parseClock(first.start), definition.timezone);
}

/**
 * Exchange-local session clock with lunch breaks.
 *
 * `nextEventAt` is the next open or close, whichever comes first; for a closed
 * day it points at the next trading day's open.
 */
export function marketSessionStatus(now: Date, definition: MarketDefinition): MarketSessionStatus {
  const local = localParts(now, definition.timezone);
  const localTime = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;

  const labelPrefix = definition.id === "cn" ? "A-share" : definition.shortName;

  if (definition.alwaysOpen) {
    return {
      status: "open",
      label: `${labelPrefix} 24/7`,
      nextEventAt: null,
      localTime,
      timezone: definition.timezone,
    };
  }

  if (!isMarketTradingDay(parseDateKey(local.dateKey), definition)) {
    const nextKey = nextTradingDateKey(local.dateKey, definition);
    return {
      status: "closed",
      label: `${labelPrefix} closed`,
      nextEventAt: nextOpenUtc(nextKey, definition).toISOString(),
      localTime,
      timezone: definition.timezone,
    };
  }

  const minutes = local.hour * 60 + local.minute;

  for (let index = 0; index < definition.sessions.length; index += 1) {
    const session = definition.sessions[index];
    if (!session) continue;
    const bounds = sessionBounds(session, local.dateKey, definition.timezone);
    if (minutes < bounds.start) {
      const isFirst = index === 0;
      return {
        status: isFirst ? "pre" : "closed",
        label: isFirst ? `${labelPrefix} pre-open` : `${labelPrefix} lunch break`,
        nextEventAt: bounds.startAt.toISOString(),
        localTime,
        timezone: definition.timezone,
      };
    }
    if (minutes < bounds.end) {
      return {
        status: "open",
        label: `${labelPrefix} session open`,
        nextEventAt: bounds.endAt.toISOString(),
        localTime,
        timezone: definition.timezone,
      };
    }
  }

  const nextKey = nextTradingDateKey(local.dateKey, definition);
  const nextAt = nextOpenUtc(nextKey, definition);
  return {
    status: "post",
    label: `${labelPrefix} after hours`,
    nextEventAt: nextAt.toISOString(),
    localTime,
    timezone: definition.timezone,
  };
}

export function parseLocalDateKey(date: Date, timezone: string): string {
  return localParts(date, timezone).dateKey;
}
