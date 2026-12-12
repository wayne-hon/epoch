import {
  DEMO_UNIVERSE,
  getMarketDefinition,
  type MarketInstrumentSeed,
  marketRegistry,
  marketTradingDays,
} from "../markets";
import type { Candle, Interval } from "../schemas";
import { clamp, roundTo } from "../utils/math";
import { aggregateCandles, eachTradingDay, tail } from "../utils/time";
import type { CandleRequest, MarketDataProvider, ProviderCapabilities } from "./provider";

const ANCHOR = new Date(Date.UTC(2022, 0, 3));
const INTRADAY_SESSIONS = 45;
const MS_PER_MINUTE = 60_000;
const DEFAULT_HOURLY_UTC_MINUTES = [810, 870, 930, 990, 1050, 1110, 1170];

/**
 * Strength of the pull back to the deterministic trend, per bar.
 *
 * A pure geometric random walk can wander far from a plausible price level over
 * five years (a 5x move in either direction is only ~1.5 sigma). A gentle
 * Ornstein-Uhlenbeck pull keeps the *level* realistic while leaving day-to-day
 * volatility and drawdowns untouched.
 */
const TREND_PULL = 0.008;

type SyntheticSeed = MarketInstrumentSeed & { priceLimitPct?: number | null };

function hashSeed(input: string): number {
  let hash = 2_166_136_261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

/** Small, fast, deterministic PRNG. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function gaussian(random: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = random();
  while (v === 0) v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function priceDecimals(price: number): number {
  return price < 5 ? 4 : 2;
}

export interface DailyGenerationOptions {
  /** Override the weekday calendar, e.g. to apply exchange holidays. */
  tradingDays?: readonly Date[];
}

/**
 * Generates a deterministic geometric-brownian-motion price path with drifting
 * volatility regimes, gap opens, price limits and volume that responds to price
 * action.
 *
 * The path always starts at the same anchor so every call — regardless of the
 * requested window — returns identical candles for identical dates.
 */
export function generateDailyCandles(
  descriptor: SyntheticSeed,
  end: Date,
  options: DailyGenerationOptions = {},
): Candle[] {
  const random = mulberry32(hashSeed(descriptor.symbol));
  const days = options.tradingDays ?? eachTradingDay(ANCHOR, end, descriptor.tradesWeekends);
  const periodsPerYear = descriptor.tradesWeekends ? 365 : 252;
  const dt = 1 / periodsPerYear;
  const phase = random() * Math.PI * 2;
  const limit = descriptor.priceLimitPct ?? null;
  const candles: Candle[] = [];
  let previousClose = descriptor.startPrice;

  for (let index = 0; index < days.length; index += 1) {
    const day = days[index] as Date;
    const regime = 1 + 0.55 * Math.sin(index / 110 + phase) + 0.2 * Math.sin(index / 23 + phase);
    const sigma = Math.max(descriptor.annualVolatility, 0.02) * Math.sqrt(dt);
    const yearsElapsed = index / periodsPerYear;
    const trendLog = Math.log(descriptor.startPrice) + descriptor.annualDrift * yearsElapsed;
    const pull = TREND_PULL * (trendLog - Math.log(previousClose));
    const mu =
      pull + (descriptor.annualDrift * (regime - 1) - 0.5 * descriptor.annualVolatility ** 2) * dt;

    const gap = gaussian(random) * sigma * 0.18;
    let open = previousClose * Math.exp(gap);
    let close = open * Math.exp(mu + sigma * gaussian(random));

    if (limit != null) {
      const floor = previousClose * (1 - limit);
      const ceiling = previousClose * (1 + limit);
      open = clamp(open, floor, ceiling);
      close = clamp(close, floor, ceiling);
    }

    const decimals = priceDecimals(close);
    const roundedOpen = roundTo(open, decimals);
    const roundedClose = roundTo(close, decimals);
    const bodyHigh = Math.max(roundedOpen, roundedClose);
    const bodyLow = Math.min(roundedOpen, roundedClose);
    const ceiling =
      limit == null ? Number.POSITIVE_INFINITY : roundTo(previousClose * (1 + limit), decimals);
    const floor = limit == null ? 0 : roundTo(previousClose * (1 - limit), decimals);
    const high = roundTo(
      Math.min(
        ceiling,
        Math.max(bodyHigh, bodyHigh * (1 + Math.abs(gaussian(random)) * sigma * 0.7)),
      ),
      decimals,
    );
    const low = roundTo(
      Math.max(
        floor,
        Math.max(0.01, Math.min(bodyLow, bodyLow * (1 - Math.abs(gaussian(random)) * sigma * 0.7))),
      ),
      decimals,
    );

    const relativeMove = Math.abs(roundedClose / roundedOpen - 1);
    const volume =
      descriptor.baseVolume === 0
        ? 0
        : Math.round(
            descriptor.baseVolume *
              (0.6 + random() * 0.8) *
              (1 + Math.min(4, relativeMove / sigma)),
          );

    candles.push({
      time: day.toISOString(),
      open: roundedOpen,
      high,
      low,
      close: roundedClose,
      volume,
    });
    previousClose = roundedClose;
  }

  return candles;
}

export interface HourlyGenerationOptions {
  sessions?: number;
  /** UTC minutes-of-day where each hourly bar starts. */
  sessionMinutesUtc?: readonly number[];
}

/**
 * Expands the trailing daily sessions into hourly bars. The first bar opens at
 * the daily open, the last bar closes at the daily close and every bar stays
 * inside the daily range.
 */
export function generateHourlyCandles(
  descriptor: SyntheticSeed,
  daily: readonly Candle[],
  options: number | HourlyGenerationOptions = {},
): Candle[] {
  const config = typeof options === "number" ? { sessions: options } : options;
  const sessions = config.sessions ?? INTRADAY_SESSIONS;
  const starts = config.sessionMinutesUtc ?? DEFAULT_HOURLY_UTC_MINUTES;
  const bars = Math.max(starts.length, 1);
  const random = mulberry32(hashSeed(`${descriptor.symbol}:1h`));
  const days = daily.slice(Math.max(0, daily.length - sessions));
  const perStepSigma =
    Math.max(descriptor.annualVolatility, 0.02) * Math.sqrt(1 / (252 * bars)) * 0.7;
  const candles: Candle[] = [];

  for (const day of days) {
    const dayStart = new Date(day.time).getTime();
    let price = day.open;

    for (let step = 0; step < bars; step += 1) {
      const isLast = step === bars - 1;
      const remaining = bars - step;
      const pull = (day.close - price) / remaining;
      const noise = price * perStepSigma * gaussian(random);
      const close = isLast ? day.close : Math.max(0.01, price + pull + noise);

      const open = price;
      const bodyHigh = Math.max(open, close);
      const bodyLow = Math.min(open, close);
      const high = Math.min(
        day.high,
        bodyHigh * (1 + Math.abs(gaussian(random)) * perStepSigma * 0.5),
      );
      const low = Math.max(
        day.low,
        bodyLow * (1 - Math.abs(gaussian(random)) * perStepSigma * 0.5),
      );

      candles.push({
        time: new Date(dayStart + (starts[step] ?? 0) * MS_PER_MINUTE).toISOString(),
        open: roundTo(open, priceDecimals(open)),
        high: roundTo(Math.max(high, bodyHigh), priceDecimals(open)),
        low: roundTo(Math.min(low, bodyLow), priceDecimals(open)),
        close: roundTo(close, priceDecimals(close)),
        volume: Math.round((day.volume / bars) * (0.6 + random() * 0.8)),
      });
      price = close;
    }
  }

  return candles;
}

export interface SyntheticProviderOptions {
  /** Freeze "now" for reproducible snapshots and tests. */
  asOf?: Date;
  /** Limit the provider to a subset of registered markets. */
  markets?: string[];
}

/**
 * Zero-dependency market data provider used for local development, demos and
 * tests. Swap it for a vendor adapter without touching the rest of the stack.
 */
export class SyntheticMarketDataProvider implements MarketDataProvider {
  readonly id = "synthetic";

  /**
   * Synthetic bars are generated deterministically without lookahead, so they
   * are point-in-time by construction. That says nothing about a vendor's
   * revision behaviour — do not read this as evidence that real feeds are PIT.
   */
  readonly capabilities: ProviderCapabilities;

  private readonly asOf: Date;
  private readonly instruments: MarketInstrumentSeed[];
  private readonly bySymbol: Map<string, MarketInstrumentSeed>;
  private readonly dailyCache = new Map<string, Candle[]>();
  private readonly intradayCache = new Map<string, Candle[]>();

  constructor(options: SyntheticProviderOptions = {}) {
    this.asOf = options.asOf ?? new Date();
    this.instruments = options.markets
      ? options.markets.flatMap((market) => marketRegistry.instruments(market))
      : [...DEMO_UNIVERSE];
    this.bySymbol = new Map(this.instruments.map((item) => [item.symbol, item]));
    this.capabilities = {
      pointInTime: true,
      delayMinutes: 0,
      source: "synthetic",
      asOf: this.asOf.toISOString(),
    };
  }

  async listInstruments(): Promise<MarketInstrumentSeed[]> {
    return [...this.instruments];
  }

  async getCandles(request: CandleRequest): Promise<Candle[]> {
    const descriptor = this.bySymbol.get(request.symbol);
    if (!descriptor) return [];

    const end = request.to ?? this.asOf;
    const definition = getMarketDefinition(descriptor.market);
    const daily = this.daily(descriptor, end, definition);
    let candles: Candle[];

    if (request.interval === "1d") {
      candles = daily;
    } else if (request.interval === "1h") {
      candles = this.intraday(descriptor, daily, definition.hourlyUtcMinutes);
    } else {
      candles = aggregateCandles(daily, request.interval);
    }

    if (request.from) {
      const from = request.from.getTime();
      candles = candles.filter((candle) => new Date(candle.time).getTime() >= from);
    }
    if (request.limit != null) {
      candles = tail(candles, request.limit);
    }
    return candles;
  }

  private daily(
    descriptor: MarketInstrumentSeed,
    end: Date,
    definition: ReturnType<typeof getMarketDefinition>,
  ): Candle[] {
    const key = `${descriptor.symbol}:${end.toISOString().slice(0, 10)}`;
    const cached = this.dailyCache.get(key);
    if (cached) return cached;
    const candles = generateDailyCandles(descriptor, end, {
      tradingDays: marketTradingDays(ANCHOR, end, definition),
    });
    this.dailyCache.set(key, candles);
    return candles;
  }

  private intraday(
    descriptor: MarketInstrumentSeed,
    daily: readonly Candle[],
    sessionMinutesUtc: readonly number[],
  ): Candle[] {
    const key = descriptor.symbol;
    const cached = this.intradayCache.get(key);
    if (cached) return cached;
    const candles = generateHourlyCandles(descriptor, daily, { sessionMinutesUtc });
    this.intradayCache.set(key, candles);
    return candles;
  }
}

export function createSyntheticProvider(options?: SyntheticProviderOptions): MarketDataProvider {
  return new SyntheticMarketDataProvider(options);
}

export type { Interval };
