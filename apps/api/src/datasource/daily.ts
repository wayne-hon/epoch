/**
 * Interface-layer daily bars for the validation engine.
 *
 * The validator normally reads candles from the database. When the database has
 * no history for a symbol (or the stored feed is unusable) it can instead ask
 * the datasource interface layer for daily bars and map them into the same
 * `Candle[]` shape the engine consumes. That path is deliberately explicit and
 * loudly labelled: every report produced this way says which endpoint actually
 * served the data and that forward-adjusted vendor bars are not point-in-time.
 *
 * This module owns three things:
 *
 * 1. the request window (`symbol`/`from`/`to`/`limit`) — bounded so the declared
 *    fallbacks cannot silently return a different slice;
 * 2. the bar → `Candle` mapping, including the per-endpoint volume unit
 *    (`cn.equity.daily` reports 手, the fallbacks already report 股);
 * 3. the lazy process-wide client, over the built-in registry.
 *
 * It never calls a vendor directly: everything goes through `DatasourceClient`,
 * which enforces the whitelist, params validation, caching and the fallback
 * chain.
 */

import type { Candle } from "@epoch/core";
import {
  createDatasourceClient,
  type DatasourceClient,
  registerBuiltinEndpoints,
} from "@epoch/datasource";

/** Primary A-share daily endpoint (Eastmoney push2his, forward-adjusted). */
export const DAILY_ENDPOINT = "cn.equity.daily";

/**
 * Bars requested per call.
 *
 * `cn.equity.daily` caps `limit` at 500 while its fallbacks accept up to 640, so
 * the chain is asked at the primary's bound: params must always validate against
 * the primary, and the whole request stays inside every source's limit.
 */
export const DAILY_BARS_LIMIT = 500;

/**
 * Calendar days requested before "today".
 *
 * ~500 trading days are ~700 calendar days; three years leaves headroom for
 * holidays, suspensions and a sparse listing without asking for a decade of
 * history. The engine needs 260 bars, and 500 is enough for a six-fold
 * walk-forward with its 120-bar minimum training window.
 */
export const DAILY_LOOKBACK_DAYS = 1_100;

/**
 * Share multiplier for the volume unit each endpoint reports.
 *
 * Eastmoney `push2his` returns 手 (lots of 100 shares); Tencent `fqkline` and
 * Sina `getKLineData` are normalised to 股. The validator's liquidity estimate
 * (`close × volume`) is only meaningful in shares, so the unit is resolved from
 * the endpoint that actually served the payload, never from the requested id.
 */
const SHARES_PER_VOLUME_UNIT: Record<string, number> = {
  "cn.equity.daily": 100,
  "cn.equity.daily_tx": 1,
  "cn.equity.kline_sina": 1,
};

/** One failed attempt inside the endpoint's fallback chain. */
export interface DailyAttempt {
  /** Endpoint id that was attempted. */
  id: string;
  /** Classified failure (`blocked_endpoint`, `network_error`, …). */
  errorCode: string;
}

/**
 * The slice of `DatasourceClient` this module needs.
 *
 * Declared structurally so tests can inject a fake and never touch the network;
 * a real `DatasourceClient` satisfies it without adaptation.
 */
export interface DailyBarsClient {
  run(
    id: string,
    params?: Record<string, unknown>,
  ): Promise<{
    /** Endpoint that actually served the payload (primary or a fallback). */
    usedId: string;
    /** True when a fallback served this call because the primary failed. */
    degraded: boolean;
    /** Human-readable degradation/probation note, when applicable. */
    notice?: string;
    /** Failures that preceded the payload, in execution order. */
    attempts: readonly DailyAttempt[];
    /** Schema-validated normalised payload (`{ symbol, bars }` for this id). */
    data: unknown;
  }>;
}

export interface DailyBars {
  candles: Candle[];
  /** `bars` entries that could not be mapped (invalid row or duplicate date). */
  dropped: number;
}

/** Inclusive request window, formatted as the endpoints expect (`YYYY-MM-DD`). */
export interface DailyWindow {
  from: string;
  to: string;
}

/** Everything one interface-layer read produced, including its provenance. */
export interface DailyCandles extends DailyBars, DailyWindow {
  symbol: string;
  /** Endpoint that served the payload, e.g. `cn.equity.daily_tx`. */
  usedId: string;
  /** True when a fallback served the payload (Eastmoney is blocked today). */
  degraded: boolean;
  notice?: string;
  attempts: readonly DailyAttempt[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * A-share quote precision (2 decimals).
 *
 * Mirrors the ingestion adapter (`packages/db/src/scripts/ingest-datasource.ts`):
 * Tencent prints qfq prices with 3 decimals, which is an adjustment artefact, so
 * rounding keeps interface-layer validation comparable with stored history.
 */
function roundPrice(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Map an endpoint payload (`{ symbol, bars: [{date, open, high, low, close,
 * volume}] }`) into the engine's `Candle[]`.
 *
 * The payload is already schema-validated by the endpoint definition; the checks
 * here are a defensive second line rather than the trust boundary. Rows are
 * dropped (never silently coerced) when the date is not ISO or a price is
 * non-positive, duplicate dates collapse to one bar, and the result is ascending
 * by date. `volume` is converted to shares using the *serving* endpoint's unit.
 */
export function mapDailyBars(data: unknown, usedId: string): DailyBars {
  const record = asRecord(data);
  const raw = record?.bars;
  if (!Array.isArray(raw)) {
    throw new Error(`接口层 ${usedId} 的返回缺少 bars 数组`);
  }

  const multiplier = SHARES_PER_VOLUME_UNIT[usedId] ?? 1;
  const byDate = new Map<string, Candle>();
  let dropped = 0;

  for (const item of raw) {
    const bar = asRecord(item);
    if (!bar) {
      dropped += 1;
      continue;
    }
    const { date, open, high, low, close, volume } = bar;
    if (
      typeof date !== "string" ||
      !ISO_DATE.test(date) ||
      !isFiniteNumber(open) ||
      !isFiniteNumber(high) ||
      !isFiniteNumber(low) ||
      !isFiniteNumber(close) ||
      !isFiniteNumber(volume) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0 ||
      high < low ||
      volume < 0
    ) {
      dropped += 1;
      continue;
    }
    if (byDate.has(date)) dropped += 1;
    byDate.set(date, {
      // Daily bars are stamped at UTC midnight, the same convention the
      // database rows use (`packages/db/src/scripts/ingest-datasource.ts`).
      time: `${date}T00:00:00.000Z`,
      open: roundPrice(open),
      high: roundPrice(high),
      low: roundPrice(low),
      close: roundPrice(close),
      volume: Math.round(volume * multiplier),
    });
  }

  const candles = [...byDate.values()].sort((left, right) => left.time.localeCompare(right.time));
  return { candles, dropped };
}

function formatIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Inclusive `[today - lookbackDays, today]` window in UTC. */
export function dailyWindow(
  now: Date = new Date(),
  lookbackDays = DAILY_LOOKBACK_DAYS,
): DailyWindow {
  const to = formatIsoDate(now);
  const from = formatIsoDate(new Date(now.getTime() - lookbackDays * 86_400_000));
  return { from, to };
}

/**
 * Read daily bars for `symbol` through the interface layer.
 *
 * Asks the `cn.equity.daily` chain once: Eastmoney is currently blocked, so the
 * client records that attempt and serves the request from the declared fallback
 * (`cn.equity.daily_tx`, Tencent qfq). `degraded`/`usedId`/`attempts` are kept
 * verbatim so the caller can label the resulting report honestly. Errors from
 * the interface layer propagate unchanged (classified `DatasourceError`s).
 */
export async function fetchDailyCandles(
  client: DailyBarsClient,
  symbol: string,
  options: { now?: Date; limit?: number } = {},
): Promise<DailyCandles> {
  const window = dailyWindow(options.now ?? new Date());
  const run = await client.run(DAILY_ENDPOINT, {
    symbol,
    from: window.from,
    to: window.to,
    limit: options.limit ?? DAILY_BARS_LIMIT,
  });
  const mapped = mapDailyBars(run.data, run.usedId);
  return {
    ...mapped,
    ...window,
    symbol,
    usedId: run.usedId,
    degraded: run.degraded,
    notice: run.notice,
    attempts: run.attempts,
  };
}

let defaultClient: DatasourceClient | null = null;

/**
 * Process-wide interface-layer client over the built-in registry.
 *
 * `registerBuiltinEndpoints()` is idempotent (it only adds missing ids), so this
 * lazy fallback is safe next to the API boot path, which registers the same
 * catalog when the datasource routes are imported.
 */
export function resolveDailyClient(): DatasourceClient {
  if (defaultClient === null) {
    registerBuiltinEndpoints();
    defaultClient = createDatasourceClient();
  }
  return defaultClient;
}
