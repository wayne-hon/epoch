import type { Candle } from "@epoch/core";
import { DatasourceError, EndpointChainError } from "@epoch/datasource";
import type { Db } from "@epoch/db";
import {
  countLateIngestedCandles,
  findInstrumentBySymbol,
  getCandles,
  getSnapshotByAsOf,
  resolveAsOfBoundary,
} from "@epoch/db";
import {
  type DataQualityInput,
  type ValidateOptions,
  type ValidationReport,
  type Variant,
  validateStrategySet,
} from "@epoch/quant";
import {
  DAILY_ENDPOINT,
  type DailyBarsClient,
  type DailyCandles,
  fetchDailyCandles,
  resolveDailyClient,
} from "../datasource/daily";
import { getEnv } from "../env";
import { notFound, unprocessable } from "../lib/errors";
import type { Locale } from "../lib/i18n";
import { t } from "../lib/messages";

/** Minimum daily bars a walk-forward run needs, for both data-source modes. */
const MIN_BARS = 260;

/** Where the validation engine reads its candles from. */
export type ValidationDataSource = "db" | "datasource";

/**
 * The snapshot a report was validated against, echoed so a client can link the
 * run to the exact frozen universe instead of trusting a date alone.
 */
export interface ValidationSnapshotRef {
  asOf: string;
  universeHash: string;
  barCount: number;
}

/**
 * A validation report plus the as-of provenance of the run.
 *
 * The engine's own report shape is unchanged (`@epoch/quant` owns it); the
 * snapshot reference is attached by this service only when the run was pinned
 * to a day that has a registered snapshot.
 */
export type ValidatedReport = ValidationReport & { snapshot?: ValidationSnapshotRef };

export interface ValidationRequest {
  symbol: string;
  fastPeriods: number[];
  slowPeriods: number[];
  folds: number;
  capital: number;
  calibrate: boolean;
  /**
   * Candle source. `db` (default) reads stored history; `datasource` reads
   * through the `@epoch/datasource` interface layer and labels the report as
   * non-PIT. Omitted means `db`, so existing callers are unaffected.
   */
  dataSource?: ValidationDataSource;
  /**
   * Point-in-time cut-off (`YYYY-MM-DD`, UTC day). When set, candles are read in
   * as-of mode (only rows with `ts` and `ingestedAt` at or before the close of
   * that day) and `dataQuality.pointInTime` is *measured* rather than declared:
   * it requires a registered snapshot for the day **and** no late-ingested bar
   * in the window. Omitted means "latest stored history", the previous behaviour,
   * byte for byte.
   */
  asOf?: string;
  /** Honest count of attempts registered for this hypothesis, including this one. */
  trials?: number;
  /** Per-period Sharpe dispersion across prior attempts, when available. */
  srStandardDeviation?: number;
}

/**
 * Injectable seams for {@link executeValidation}.
 *
 * Production passes nothing: the interface-layer client is the process-wide one
 * over the built-in registry. Tests inject a fake client (and, when they need a
 * stable window, a clock) so no request ever leaves the process.
 */
export interface ValidationDeps {
  /** Interface-layer client used by `dataSource: "datasource"`. */
  client?: DailyBarsClient;
  /** Clock used to build the datasource window; defaults to `new Date()`. */
  now?: () => Date;
}

/**
 * Capability declarations for the providers the API can honestly name today.
 *
 * This is an explicit table rather than a runtime probe: only the synthetic
 * provider is actually wired for serving candles, so inferring capabilities
 * from whatever the database happens to hold would let an unverified feed claim
 * point-in-time status. The Tushare row mirrors `TushareProvider.capabilities`
 * in `@epoch/core`.
 */
const PROVIDER_CAPABILITIES: Record<string, { pointInTime: boolean; delayMinutes: number }> = {
  synthetic: { pointInTime: true, delayMinutes: 0 },
  tushare: { pointInTime: false, delayMinutes: 15 },
  // Eastmoney serves adjusted prices that are retroactively recomputed after
  // corporate actions, so it is not point-in-time either; EOD, so no delay.
  eastmoney: { pointInTime: false, delayMinutes: 0 },
};

/**
 * Forwards the request locale to the quant engine's generic data-quality copy,
 * but only when it is not the Chinese default: the zh declaration object stays
 * byte-identical to the pre-localization contract.
 */
function localeField(locale: Locale): { locale?: "zh" | "en" } {
  return locale === "en" ? { locale: "en" } : {};
}

/**
 * Resolves `DATA_PROVIDER` into the capability declaration consumed by the
 * validation engine.
 *
 * Unknown (or empty) provider names fail closed: pointInTime=false plus an
 * explicit warning, never a silent PIT assumption. There is deliberately no
 * `asOf` timestamp here because the env mapping is a contract declaration, not
 * a measurement of a live feed.
 */
export function resolveDataQuality(
  provider: string = getEnv().DATA_PROVIDER,
  locale: Locale = "zh",
): DataQualityInput {
  const key = provider.trim().toLowerCase();
  const capabilities = PROVIDER_CAPABILITIES[key];
  if (!capabilities) {
    return {
      source: key.length > 0 ? key : "unknown",
      pointInTime: false,
      delayMinutes: 0,
      warnings: [t(locale, "validation.unknownProvider", { provider: provider.trim() })],
      ...localeField(locale),
    };
  }

  return {
    source: key,
    pointInTime: capabilities.pointInTime,
    delayMinutes: capabilities.delayMinutes,
    ...localeField(locale),
  };
}

/**
 * Data-quality declaration for a report produced from interface-layer bars.
 *
 * Unlike `DATA_PROVIDER`, this is a measurement rather than a config promise:
 * `source` is the endpoint that actually served the payload (`usedId`), and the
 * declaration is always non-PIT because the daily endpoints serve forward-
 * adjusted prices that are recomputed after corporate actions. GATE 01 therefore
 * fails on the data-PIT check even if the statistics look good.
 */
export function resolveDatasourceQuality(
  input: {
    /** Endpoint that served the payload, e.g. `cn.equity.daily_tx`. */
    usedId: string;
    /** True when a declared fallback served the request. */
    degraded: boolean;
    /** Degradation/probation notice from the interface layer, if any. */
    notice?: string;
    /** Bars dropped while mapping (invalid rows, duplicate dates). */
    dropped?: number;
    /** True when no stored instrument existed, so frictions are inferred defaults. */
    assumedFrictions?: boolean;
  },
  locale: Locale = "zh",
): DataQualityInput {
  const warnings = [t(locale, "validation.datasourceNotPit", { usedId: input.usedId })];
  if (input.degraded) {
    warnings.push(
      t(locale, "validation.datasourceDegraded", {
        primary: DAILY_ENDPOINT,
        usedId: input.usedId,
      }),
    );
  }
  if (input.notice !== undefined && input.notice.trim().length > 0) warnings.push(input.notice);
  if (input.dropped !== undefined && input.dropped > 0) {
    warnings.push(t(locale, "validation.datasourceDropped", { count: input.dropped }));
  }
  if (input.assumedFrictions) {
    warnings.push(t(locale, "validation.assumedFrictions"));
  }

  return {
    source: input.usedId,
    pointInTime: false,
    delayMinutes: 0,
    warnings,
    ...localeField(locale),
  };
}

/** Trading frictions handed to the engine (from the instrument row or defaults). */
interface TradingFrictions {
  lotSize: number;
  priceLimitPct: number | null;
  /** True when these are inferred defaults rather than a stored instrument. */
  assumed: boolean;
}

/**
 * A-share frictions inferred from the code prefix when no instrument row exists.
 *
 * Mirrors `priceLimitOf` in `packages/core/src/markets/cn.ts` and the market
 * module's 100-share lot. This keeps `datasource` mode independent of whether
 * the symbol has been ingested into the local database.
 */
function assumeCnFrictions(symbol: string): TradingFrictions {
  const code = symbol.split(".")[0] ?? symbol;
  const priceLimitPct =
    code.startsWith("300") || code.startsWith("688")
      ? 0.2
      : code.startsWith("8") || code.startsWith("4")
        ? 0.3
        : 0.1;
  return { lotSize: 100, priceLimitPct, assumed: true };
}

/** Runs the statistical engine; the only place `@epoch/quant` is called. */
function runEngine(input: {
  candles: Candle[];
  variants: Variant[];
  request: ValidationRequest;
  lotSize: number;
  priceLimitPct: number | null;
  dataQuality: DataQualityInput;
}): ValidationReport {
  const { candles, variants, request } = input;
  const recent = candles.slice(-20);
  const averageDailyNotional =
    recent.reduce((total, candle) => total + candle.close * candle.volume, 0) / recent.length;

  const options: ValidateOptions = {
    candles,
    variants,
    folds: request.folds,
    embargoBars: 5,
    horizonBars: 1,
    capital: request.capital,
    lotSize: input.lotSize,
    priceLimitPct: input.priceLimitPct,
    averageDailyNotional: averageDailyNotional > 0 ? averageDailyNotional : null,
    periodsPerYear: 252,
    trials: request.trials ?? variants.length,
    srStandardDeviation: request.srStandardDeviation,
    calibrate: request.calibrate,
    minBars: MIN_BARS,
    dataQuality: input.dataQuality,
  };

  return validateStrategySet(options);
}

/** Builds the fast/slow grid, rejecting grids with no `slow > fast` variant. */
function buildVariants(request: ValidationRequest): Variant[] {
  const variants: Variant[] = [];
  for (const fast of request.fastPeriods) {
    for (const slow of request.slowPeriods) {
      if (slow > fast) variants.push({ fast, slow });
    }
  }
  if (variants.length === 0) {
    throw unprocessable("Every slow period must be greater than every fast period");
  }
  return variants;
}

/**
 * Interface-layer failure → 422 with readable context.
 *
 * A chain failure keeps the primary source's classification and the per-attempt
 * trail, so the caller can tell "Eastmoney is blocked and the fallback failed"
 * from "the symbol is not an A-share code". Attempts carry endpoint ids and
 * error codes only — never upstream URLs or headers.
 */
function datasourceFailure(error: unknown): ReturnType<typeof unprocessable> {
  if (error instanceof DatasourceError) {
    return unprocessable(
      `接口层取数失败（${error.code}）：${error.message}`,
      error instanceof EndpointChainError ? { attempts: error.attempts } : undefined,
    );
  }
  const detail = error instanceof Error ? error.message : String(error);
  return unprocessable(`接口层取数失败：${detail}`);
}

/** `dataSource: "datasource"` branch: read bars from the interface layer. */
async function executeDatasourceValidation(
  db: Db,
  request: ValidationRequest,
  symbol: string,
  deps: ValidationDeps,
  locale: Locale,
): Promise<ValidationReport> {
  const client = deps.client ?? resolveDailyClient();
  let fetched: DailyCandles;
  try {
    fetched = await fetchDailyCandles(client, symbol, { now: deps.now?.() ?? new Date() });
  } catch (error) {
    throw datasourceFailure(error);
  }

  if (fetched.candles.length < MIN_BARS) {
    throw unprocessable(
      `接口层 ${fetched.usedId} 只返回 ${fetched.candles.length} 根日线（${fetched.from}..${fetched.to}），验证至少需要 ${MIN_BARS} 根`,
      {
        usedId: fetched.usedId,
        degraded: fetched.degraded,
        from: fetched.from,
        to: fetched.to,
      },
    );
  }

  const variants = buildVariants(request);
  // The instrument row is optional here: when it exists its declared frictions
  // are used verbatim (ETF/index lots differ), otherwise A-share defaults are
  // inferred from the code and flagged in the warnings.
  const instrument = await findInstrumentBySymbol(db, symbol);
  const frictions: TradingFrictions = instrument
    ? { lotSize: instrument.lotSize, priceLimitPct: instrument.priceLimitPct, assumed: false }
    : assumeCnFrictions(symbol);

  return runEngine({
    candles: fetched.candles,
    variants,
    request,
    lotSize: frictions.lotSize,
    priceLimitPct: frictions.priceLimitPct,
    dataQuality: resolveDatasourceQuality(
      {
        usedId: fetched.usedId,
        degraded: fetched.degraded,
        notice: fetched.notice,
        dropped: fetched.dropped,
        assumedFrictions: frictions.assumed,
      },
      locale,
    ),
  });
}

/** Instrument row as returned by `findInstrumentBySymbol` (never null here). */
type StoredInstrument = NonNullable<Awaited<ReturnType<typeof findInstrumentBySymbol>>>;

/**
 * Data-quality declaration for an as-of run.
 *
 * `pointInTime` is a measurement, not a capability promise:
 *
 *   pointInTime = (a snapshot exists for that asOf day)
 *              && (no bar in the window was ingested after the cut-off)
 *
 * The capability declaration (`resolveDataQuality`) is still the `source` and
 * still contributes its warnings, because a snapshot proves the store's arrival
 * times and coverage — not that the upstream vendor never retroactively revised
 * its prices. Both caveats are surfaced; neither is silent.
 */
function resolveAsOfQuality(
  input: {
    asOf: string;
    boundary: Date;
    snapshot: { universeHash: string; barCount: number; symbols: string[] } | null;
    symbol: string;
    lateBars: number;
  },
  locale: Locale = "zh",
): DataQualityInput {
  const base = resolveDataQuality(getEnv().DATA_PROVIDER, locale);
  const warnings: string[] = [...(base.warnings ?? [])];

  if (!input.snapshot) {
    warnings.push(t(locale, "validation.asof.noSnapshot", { asOf: input.asOf }));
  } else if (!input.snapshot.symbols.includes(input.symbol)) {
    warnings.push(
      t(locale, "validation.asof.uncoveredSymbol", {
        asOf: input.asOf,
        universeHash: input.snapshot.universeHash,
        symbol: input.symbol,
      }),
    );
  }
  if (input.lateBars > 0) {
    warnings.push(
      t(locale, "validation.asof.lateBars", { count: input.lateBars, asOf: input.asOf }),
    );
  }
  if (!base.pointInTime) {
    warnings.push(t(locale, "validation.asof.providerNotPit", { source: base.source }));
  }

  return {
    source: base.source,
    pointInTime: input.snapshot !== null && input.lateBars === 0,
    delayMinutes: base.delayMinutes,
    // The measured cut-off instant, so the report says *which* boundary held.
    asOf: input.boundary.toISOString(),
    warnings,
    ...localeField(locale),
  };
}

/**
 * `db` mode pinned to an as-of day: point-in-time read + measured PIT status.
 *
 * Three facts are established before the engine runs, so the report can be
 * audited rather than trusted:
 *
 * 1. the day's snapshot (was the universe frozen then?),
 * 2. the as-of candles themselves (`ts` and `ingestedAt` bounded),
 * 3. how many bars in the window arrived later (did the store learn the day
 *    only afterwards?).
 *
 * Fact 3 is why a snapshot alone is not enough: a back-filled bar can cover a
 * day in the window while being invisible at the cut-off.
 */
async function executeAsOfValidation(
  db: Db,
  request: ValidationRequest,
  instrument: StoredInstrument,
  asOf: string,
  locale: Locale,
): Promise<ValidatedReport> {
  const boundary = resolveAsOfBoundary(asOf);
  const [snapshot, candles, lateBars] = await Promise.all([
    getSnapshotByAsOf(db, asOf),
    getCandles(db, { instrumentId: instrument.id, interval: "1d", asOf, limit: 1_200 }),
    countLateIngestedCandles(db, { instrumentId: instrument.id, interval: "1d", asOf }),
  ]);

  if (candles.length < MIN_BARS) {
    throw unprocessable(
      `Need at least ${MIN_BARS} daily bars as of ${asOf}, got ${candles.length}`,
    );
  }

  const variants = buildVariants(request);
  const report = runEngine({
    candles,
    variants,
    request,
    lotSize: instrument.lotSize,
    priceLimitPct: instrument.priceLimitPct,
    dataQuality: resolveAsOfQuality(
      {
        asOf,
        boundary,
        snapshot,
        symbol: instrument.symbol,
        lateBars,
      },
      locale,
    ),
  });

  return {
    ...report,
    // Echoed only when a snapshot was actually consulted: without one there is
    // no frozen universe to name, and the PIT warnings say so.
    ...(snapshot
      ? {
          snapshot: {
            asOf: snapshot.asOf,
            universeHash: snapshot.universeHash,
            barCount: snapshot.barCount,
          },
        }
      : {}),
  };
}

/**
 * Runs the validation engine.
 *
 * The service is deliberately thin: all statistical work lives in `@epoch/quant`
 * so the same code powers API responses, CLI runs and agent tools.
 *
 * `dataSource` defaults to `"db"`, whose behaviour is unchanged (instrument must
 * exist, candles come from `getCandles`, data quality from `DATA_PROVIDER`).
 * `"datasource"` reads `cn.equity.daily` through the interface layer and labels
 * the report with the endpoint that actually served it. `asOf` is only valid
 * with `db` history: interface-layer bars carry no store arrival time, so an
 * as-of claim about them would be a fiction rather than a measurement.
 */
export async function executeValidation(
  db: Db,
  request: ValidationRequest,
  deps: ValidationDeps = {},
  locale: Locale = "zh",
): Promise<ValidatedReport> {
  const symbol = request.symbol.trim().toUpperCase();
  const asOf = request.asOf?.trim() ?? "";

  if ((request.dataSource ?? "db") === "datasource") {
    if (asOf.length > 0) {
      throw unprocessable(
        'asOf 只适用于 dataSource="db"：接口层日线没有本库的摄入时间，无法证明 as-of 可观察性。',
      );
    }
    return executeDatasourceValidation(db, request, symbol, deps, locale);
  }

  const instrument = await findInstrumentBySymbol(db, symbol);
  if (!instrument) throw notFound(`Unknown instrument "${symbol}"`);

  if (asOf.length > 0) {
    return executeAsOfValidation(db, request, instrument, asOf, locale);
  }

  const candles = await getCandles(db, {
    instrumentId: instrument.id,
    interval: "1d",
    limit: 1_200,
  });
  if (candles.length < MIN_BARS) {
    throw unprocessable(
      `Need at least ${MIN_BARS} daily bars for validation, got ${candles.length}`,
    );
  }

  const variants = buildVariants(request);

  return runEngine({
    candles,
    variants,
    request,
    lotSize: instrument.lotSize,
    priceLimitPct: instrument.priceLimitPct,
    // Capability declaration comes from config, never from probing stored rows.
    dataQuality: resolveDataQuality(getEnv().DATA_PROVIDER, locale),
  });
}
