/**
 * Pure geometry for the 分时 (today's tape) and 分钟 K (multi-day minute bars)
 * charts.
 *
 * A-share sessions have two gaps that make a naive timestamp axis unusable:
 * the 11:30–13:00 lunch break and the overnight break between trading days.
 * Both charts therefore render on a **synthetic, gap-free axis**:
 *
 * - intraday points are mapped to one-minute session slots (09:30 = slot 0,
 *   11:30 = slot 120, 13:00 = slot 121, 15:00 = slot 241), so lunch collapses
 *   to a single slot and the price line never jumps;
 * - minute bars are mapped to their ordinal position, so a 5-day window has no
 *   overnight holes and every bar keeps a usable width on a 390 px screen.
 *
 * The synthetic timestamps are only keys for lightweight-charts; the clock /
 * date shown to the user always comes from the original vendor value, which
 * keeps this module free of timezone math. Everything here is pure, so the
 * axis/colour decisions are unit-tested instead of eyeballed.
 */
import type { IntradayPoint, MinuteBar, MinuteBarInterval } from "@/lib/queries";
import { hasNumber } from "./tone";

/** A-share colour direction, before the token swap (`up` paints red). */
export type PriceTone = "up" | "down" | "flat";

export interface AxisTick {
  /** 0‥1 along the visible data range. */
  position: number;
  label: string;
}

const MORNING_OPEN = 9 * 60 + 30;
const MORNING_CLOSE = 11 * 60 + 30;
const AFTERNOON_OPEN = 13 * 60;
const AFTERNOON_CLOSE = 15 * 60;
const MORNING_SLOTS = MORNING_CLOSE - MORNING_OPEN; // 120

/**
 * 开盘集合竞价（09:15–09:25）按**真实逐笔**绘制，并在横轴上放大，让参考价台阶和
 * 累计匹配量的增长看得清（同花顺「集合竞价」的读法）：09:15:00 → −60，
 * 09:25:00 → −10，09:30 = 0。放大后竞价段约占图宽 1/6，而不是被压成一条缝。
 */
const AUCTION_START_MINUTE = 9 * 60 + 15;
const AUCTION_END_MINUTE = 9 * 60 + 25;
const AUCTION_AXIS_START = -60;
const AUCTION_AXIS_END = -10;

/**
 * One-minute slots in a full session, both ends included: 09:30‥11:30 is
 * 121 slots and 13:00‥15:00 is another 121, so the last slot is 241.
 */
export const SESSION_SLOT_COUNT = MORNING_SLOTS + (AFTERNOON_CLOSE - AFTERNOON_OPEN) + 2;

/** Synthetic epoch for the day's line; never rendered as a date. */
export const SESSION_EPOCH_SECONDS = Math.floor(Date.UTC(2024, 0, 2) / 1_000);

const MINUTE_INTERVAL_SECONDS: Record<MinuteBarInterval, number> = {
  "5m": 5 * 60,
  "15m": 15 * 60,
  "30m": 30 * 60,
  "60m": 60 * 60,
};

/** `"09:15:04"` → seconds since midnight; accepts `HH:MM` too. */
function parseSecondOfDay(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] === undefined ? 0 : Number(match[3]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || !Number.isInteger(seconds)) {
    return null;
  }
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

/**
 * 09:15:00–09:25:59 → 放大后的负 slot（−60 ‥ −10）；其余时间返回 null。
 * 竞价段的实际时钟保留在 `IntradayRow.clock`（HH:MM:SS），轴标签另用
 * `landmarkSlot` 映射。
 */
export function auctionSlot(clock: string): number | null {
  const seconds = parseSecondOfDay(clock);
  if (seconds === null) return null;
  const start = AUCTION_START_MINUTE * 60;
  const end = AUCTION_END_MINUTE * 60;
  if (seconds < start || seconds > end + 59) return null;
  const ratio = Math.min(1, (seconds - start) / (end - start));
  return AUCTION_AXIS_START + (AUCTION_AXIS_END - AUCTION_AXIS_START) * ratio;
}

/** Axis position of round marks: auction clocks use the stretched mapping. */
function landmarkSlot(label: string): number | null {
  const auction = auctionSlot(label);
  if (auction !== null) return auction;
  return sessionSlot(label);
}

/** `"09:30"` → minutes since midnight. Tolerates a single-digit hour. */
export function parseClock(value: string): number | null {
  // Accepts `HH:MM` and `HH:MM:SS` (auction prints carry seconds).
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function pad(value: number): string {
  return value.toString().padStart(2, "0");
}

/** Minutes since midnight → `"HH:MM"`. */
export function formatClock(minutes: number): string {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/**
 * Maps a vendor clock to its session slot, or `null` for times outside the two
 * continuous-trading windows (call auction, pre-open, post-close).
 */
export function sessionSlot(clock: string): number | null {
  const minutes = parseClock(clock);
  if (minutes === null) return null;
  if (minutes >= MORNING_OPEN && minutes <= MORNING_CLOSE) return minutes - MORNING_OPEN;
  if (minutes >= AFTERNOON_OPEN && minutes <= AFTERNOON_CLOSE) {
    return MORNING_SLOTS + 1 + (minutes - AFTERNOON_OPEN);
  }
  return null;
}

/** Inverse of `sessionSlot`; clamped to the session so a stray slot still renders. */
export function sessionClock(slot: number): string {
  const bounded = Math.min(SESSION_SLOT_COUNT - 1, Math.max(0, Math.round(slot)));
  if (bounded <= MORNING_SLOTS) return formatClock(MORNING_OPEN + bounded);
  return formatClock(AFTERNOON_OPEN + (bounded - MORNING_SLOTS - 1));
}

/** One normalised intraday point, already placed on the synthetic axis. */
export interface IntradayRow {
  slot: number;
  /** Synthetic lightweight-charts time (seconds since epoch). */
  time: number;
  clock: string;
  price: number;
  /** Vendor average price, or a volume-weighted fallback; `null` when unknown. */
  average: number | null;
  volume: number;
  /** Direction of this tick versus the previous one (A-share colour). */
  tone: PriceTone;
}

export function intradayTone(value: number, baseline: number): PriceTone {
  if (value > baseline) return "up";
  if (value < baseline) return "down";
  return "flat";
}

/**
 * Normalises the vendor's point list onto session slots: drops rows outside the
 * session, de-duplicates a repeated minute (keeping the later print), sorts by
 * clock and derives the average-price fallback.
 *
 * The fallback is a running VWAP (`Σamount / Σvolume`, or `Σprice·volume` when
 * the vendor omits turnover) so the dashed average line still renders when the
 * feed does not print `avgPrice` — it never invents a value from a single price.
 */
/**
 * An average more than 50% away from the price is a vendor unit slip, not a
 * value: plotting it drags the price scale to zero and shows a negative axis
 * (measured on 688146.SH). Kept at the view layer too, so a bad payload from any
 * source can never distort the chart.
 */
function plausibleAverage(average: number | null | undefined, price: number): number | null {
  if (average === null || average === undefined) return null;
  if (!Number.isFinite(average) || average <= 0) return null;
  const ratio = average / price;
  return ratio >= 0.5 && ratio <= 2 ? average : null;
}

export function buildIntradayRows(points: IntradayPoint[], prevClose?: number): IntradayRow[] {
  const bySlot = new Map<number, IntradayPoint>();
  for (const point of points) {
    if (!hasNumber(point.price) || point.price <= 0) continue;
    if (!hasNumber(point.volume) || point.volume < 0) continue;
    const slot = sessionSlot(point.time);
    if (slot === null) continue;
    bySlot.set(slot, point);
  }

  const ordered = [...bySlot.entries()].sort(([left], [right]) => left - right);
  // A vendor average is only usable when at least one value is on the price
  // scale; otherwise the cumulative VWAP below is the honest fallback.
  const vendorAverage = ordered.some(
    ([, point]) => plausibleAverage(point.avgPrice, point.price) !== null,
  );

  let cumulativeVolume = 0;
  let cumulativeAmount = 0;
  let carriedAverage: number | null = null;
  let previousPrice = hasNumber(prevClose) && prevClose > 0 ? prevClose : ordered[0]?.[1].price;

  return ordered.map(([slot, point]) => {
    const volume = hasNumber(point.volume) ? point.volume : 0;
    let average: number | null = null;
    if (vendorAverage) {
      const candidate = plausibleAverage(point.avgPrice, point.price);
      if (candidate !== null) {
        average = candidate;
        carriedAverage = candidate;
      } else {
        average = carriedAverage;
      }
    } else {
      cumulativeVolume += volume;
      cumulativeAmount += hasNumber(point.amount) ? point.amount : point.price * volume;
      average = cumulativeVolume > 0 ? cumulativeAmount / cumulativeVolume : null;
    }

    const tone = intradayTone(point.price, previousPrice ?? point.price);
    previousPrice = point.price;

    return {
      slot,
      time: SESSION_EPOCH_SECONDS + slot * 60,
      clock: sessionClock(slot),
      price: point.price,
      average,
      volume,
      tone,
    } satisfies IntradayRow;
  });
}

/** One auction print with its change versus the previous print. */
export interface AuctionDeltaPrint {
  /** `HH:MM:SS`. */
  time: string;
  price: number;
  /** Cumulative matched capacity at this instant (indicative, can retreat). */
  volume: number;
  /** Δ matched capacity vs the previous print; negative = orders cancelled. */
  deltaVolume: number;
  /** Δ price vs the previous print. */
  deltaPrice: number;
  /** True when this print was a net cancellation (deltaVolume < 0). */
  cancelled: boolean;
}

/** Detail panel model for the opening call auction (09:15–09:25). */
export interface AuctionSummary {
  prints: AuctionDeltaPrint[];
  firstPrice: number;
  lastPrice: number;
  high: number;
  low: number;
  /** Matching volume at the last indicative print (≙ 09:25 result volume). */
  matched: number;
  /** Net cancellations observed in the tape (count and shares). */
  cancelCount: number;
  cancelVolume: number;
  priceChange: number;
}

/**
 * Turn the persisted indicative sequence into a per-print change list.
 *
 * The vendor tick tape has no order counts and no unmatched volume, so "单的变化"
 * is expressed honestly as **each print's delta** (matched volume change and
 * price change); a negative delta means orders were cancelled between two
 * prints. Nothing here is inferred beyond arithmetic on the vendor's own numbers.
 */
export function summarizeAuction(
  curve: readonly { time: string; price: number; volume: number }[] | null | undefined,
): AuctionSummary | null {
  if (curve === null || curve === undefined || curve.length === 0) return null;
  const prints: AuctionDeltaPrint[] = [];
  let high = Number.NEGATIVE_INFINITY;
  let low = Number.POSITIVE_INFINITY;
  let cancelCount = 0;
  let cancelVolume = 0;
  let previousVolume: number | undefined;
  let previousPrice: number | undefined;

  for (const point of curve) {
    if (!hasNumber(point.price) || point.price <= 0) continue;
    if (!hasNumber(point.volume) || point.volume < 0) continue;
    const deltaVolume = previousVolume === undefined ? 0 : point.volume - previousVolume;
    const deltaPrice = previousPrice === undefined ? 0 : point.price - previousPrice;
    if (deltaVolume < 0) {
      cancelCount += 1;
      cancelVolume += -deltaVolume;
    }
    high = Math.max(high, point.price);
    low = Math.min(low, point.price);
    prints.push({
      time: point.time,
      price: point.price,
      volume: point.volume,
      deltaVolume,
      deltaPrice,
      cancelled: deltaVolume < 0,
    });
    previousVolume = point.volume;
    previousPrice = point.price;
  }

  if (prints.length === 0) return null;
  const first = prints[0] as AuctionDeltaPrint;
  const last = prints[prints.length - 1] as AuctionDeltaPrint;
  return {
    prints,
    firstPrice: first.price,
    lastPrice: last.price,
    high,
    low,
    matched: last.volume,
    cancelCount,
    cancelVolume,
    priceChange: last.price - first.price,
  };
}

/**
 * Opening call-auction rows on their negative slots.
 *
 * Input is the persisted indicative sequence (09:15–09:25 `ts=0` prints). Its
 * `volume` is the **cumulative capacity at that instant** (it can retreat when
 * orders cancel), so the chart must never render it as a per-minute histogram —
 * it is shown in the tooltip only. The final matched result stays a horizontal
 * reference line (from the auction print), which is why the curve stops at 09:25.
 */
export function buildAuctionRows(
  curve: readonly { time: string; price: number; volume: number }[] | null | undefined,
): IntradayRow[] {
  if (curve === null || curve === undefined) return [];
  // Keep every print: two prints in the same minute are different ticks, and
  // the whole point of this segment is the fine-grained step line.
  const entries: Array<{ slot: number; time: string; price: number; volume: number }> = [];
  for (const point of curve) {
    if (!hasNumber(point.price) || point.price <= 0) continue;
    if (!hasNumber(point.volume) || point.volume < 0) continue;
    const slot = auctionSlot(point.time);
    if (slot === null) continue;
    entries.push({ slot, time: point.time, price: point.price, volume: point.volume });
  }
  const ordered = entries.sort((left, right) => left.slot - right.slot);
  let previous = ordered[0]?.price;
  return ordered.map((point) => {
    const tone = intradayTone(point.price, previous ?? point.price);
    previous = point.price;
    return {
      slot: point.slot,
      time: SESSION_EPOCH_SECONDS + point.slot * 60,
      // The real auction clock (with seconds) — never reconstructed from the slot.
      clock: point.time,
      price: point.price,
      average: null,
      volume: point.volume,
      tone,
    } satisfies IntradayRow;
  });
}

const SESSION_LANDMARKS = ["09:30", "10:30", "11:30", "13:00", "14:00", "15:00"] as const;
/** Round mark at the start of the auction segment; shown only when it exists. */
const PRE_OPEN_LANDMARKS = ["09:15"] as const;

/** Minimum distance (fraction of the axis) before two labels are merged. */
const LABEL_MERGE_EPSILON = 0.12;

function mergeTicks(ticks: AxisTick[]): AxisTick[] {
  const merged: AxisTick[] = [];
  for (const tick of ticks) {
    const previous = merged.at(-1);
    if (previous && tick.position - previous.position < LABEL_MERGE_EPSILON) {
      previous.label = `${previous.label}/${tick.label}`;
      previous.position = (previous.position + tick.position) / 2;
      continue;
    }
    merged.push({ ...tick });
  }
  return merged;
}

function evenTicks(labels: string[]): AxisTick[] {
  if (labels.length === 0) return [];
  if (labels.length === 1) return [{ position: 0, label: labels[0] as string }];
  return labels.map((label, index) => ({
    position: index / (labels.length - 1),
    label,
  }));
}

/**
 * X-axis labels for the intraday line: the session's round marks that fall
 * inside the available data (09:30 / 10:30 / 11:30 / 13:00 / 14:00 / 15:00).
 * 11:30 and 13:00 are adjacent slots on the collapsed axis, so they are merged
 * into a single `11:30/13:00` label instead of overlapping.
 */
export function intradayAxisTicks(rows: IntradayRow[]): AxisTick[] {
  if (rows.length === 0) return [];
  const first = rows[0] as IntradayRow;
  const last = rows[rows.length - 1] as IntradayRow;
  const span = last.slot - first.slot;
  if (span <= 0) return [{ position: 0, label: first.clock }];

  const landmarks =
    first.slot < 0 ? [...PRE_OPEN_LANDMARKS, ...SESSION_LANDMARKS] : SESSION_LANDMARKS;
  const positioned = landmarks.flatMap((label) => {
    const slot = landmarkSlot(label);
    if (slot === null || slot > last.slot) return [];
    // The 09:15 mark can sit a hair before the first print (09:15:01) and must
    // still label the segment start; session marks keep the strict window rule.
    if (
      slot < first.slot &&
      !PRE_OPEN_LANDMARKS.includes(label as (typeof PRE_OPEN_LANDMARKS)[number])
    ) {
      return [];
    }
    return [{ position: Math.min(1, Math.max(0, (slot - first.slot) / span)), label }];
  });

  const ticks = mergeTicks(positioned);
  if (ticks.length >= 2) return ticks;
  // A short or unusual window (late open, suspension) has no round marks left:
  // fall back to even spacing with the real clock labels of the data.
  const fallback = [first.clock, rows[Math.floor(rows.length / 2)]?.clock, last.clock].filter(
    (label, index, labels): label is string => Boolean(label) && labels.indexOf(label) === index,
  );
  return evenTicks(fallback);
}

/** One minute bar placed on the ordinal synthetic axis. */
export interface MinuteRow {
  index: number;
  time: number;
  /** Trading date of the bar, `YYYY-MM-DD`. */
  date: string;
  /** Bar open clock, `HH:MM`. */
  clock: string;
  /** Full label for the tooltip, `MM-DD HH:MM`. */
  label: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  tone: PriceTone;
}

/** Splits an ISO bar stamp into its trading date and bar-open clock, or `null`. */
export function parseBarStamp(iso: string): { date: string; clock: string } | null {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(iso.trim());
  if (!match) return null;
  return { date: match[1] as string, clock: `${match[2]}:${match[3]}` };
}

/**
 * Normalises minute bars: skips rows whose timestamp or OHLC is unparseable,
 * sorts them chronologically and assigns each one the next ordinal slot. Bars
 * are drawn one-per-slot so weekends and holidays do not stretch the axis.
 */
export function buildMinuteRows(bars: MinuteBar[], interval: MinuteBarInterval): MinuteRow[] {
  const parsed = bars.flatMap((bar) => {
    const stamp = parseBarStamp(bar.time);
    if (!stamp) return [];
    if (!hasNumber(bar.open) || !hasNumber(bar.high) || !hasNumber(bar.low)) return [];
    if (!hasNumber(bar.close) || !hasNumber(bar.volume)) return [];
    return [{ bar, stamp, epoch: Date.parse(bar.time) }];
  });

  parsed.sort((left, right) => {
    if (Number.isFinite(left.epoch) && Number.isFinite(right.epoch)) {
      return left.epoch - right.epoch;
    }
    return left.bar.time.localeCompare(right.bar.time);
  });

  const step = MINUTE_INTERVAL_SECONDS[interval];
  return parsed.map(({ bar, stamp }, index) => ({
    index,
    time: SESSION_EPOCH_SECONDS + index * step,
    date: stamp.date,
    clock: stamp.clock,
    label: `${stamp.date.slice(5)} ${stamp.clock}`,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    tone: bar.close >= bar.open ? "up" : "down",
  }));
}

/**
 * X-axis labels for minute bars.
 *
 * - one trading day → the session marks closest to the available bars
 *   (`09:35`, `10:30`, …), unless the window is too short for two of them;
 * - several trading days → one date label per day (`MM-DD`), capped at five
 *   evenly spread days so a 390 px axis never turns into a smear.
 */
export function minuteAxisTicks(rows: MinuteRow[]): AxisTick[] {
  if (rows.length === 0) return [];
  const lastIndex = rows.length - 1;
  const first = rows[0] as MinuteRow;
  const last = rows[lastIndex] as MinuteRow;

  const dayStarts: MinuteRow[] = [];
  let previousDate: string | null = null;
  for (const row of rows) {
    if (row.date !== previousDate) {
      dayStarts.push(row);
      previousDate = row.date;
    }
  }

  if (dayStarts.length > 1) {
    const maxLabels = 5;
    const stride = Math.max(1, Math.ceil(dayStarts.length / maxLabels));
    const picked: MinuteRow[] = [];
    for (let index = 0; index < dayStarts.length; index += stride) {
      picked.push(dayStarts[index] as MinuteRow);
    }
    const lastDay = dayStarts[dayStarts.length - 1] as MinuteRow;
    if (picked.at(-1) !== lastDay) picked.push(lastDay);
    return picked.map((row) => ({
      position: lastIndex === 0 ? 0 : row.index / lastIndex,
      label: row.date.slice(5),
    }));
  }

  const landmarks = SESSION_LANDMARKS.flatMap((label) => {
    const minutes = parseClock(label);
    if (minutes === null) return [];
    let best: MinuteRow | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      const rowMinutes = parseClock(row.clock);
      if (rowMinutes === null) continue;
      const distance = Math.abs(rowMinutes - minutes);
      if (distance < bestDistance) {
        best = row;
        bestDistance = distance;
      }
    }
    if (!best) return [];
    return [{ row: best as MinuteRow, distance: bestDistance }];
  });

  // Keep the landmarks that actually have a bar close by (a 60m series starts
  // at 10:30, so 09:30 would otherwise point at a bar two hours away).
  const closeEnough = landmarks
    .filter((entry) => entry.distance <= 30)
    .map((entry) => entry.row)
    .sort((left, right) => left.index - right.index);

  const unique = closeEnough.filter(
    (row, index) => index === 0 || row.index !== (closeEnough[index - 1] as MinuteRow).index,
  );

  const ticks = mergeTicks(
    unique.map((row) => ({
      position: lastIndex === 0 ? 0 : row.index / lastIndex,
      label: row.clock,
    })),
  );

  if (ticks.length >= 2) return ticks;
  return evenTicks([first.clock, last.clock]);
}

export { MINUTE_INTERVAL_SECONDS };
