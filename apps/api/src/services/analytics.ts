import {
  type Db,
  findInstrumentBySymbol,
  getCandles,
  getLatestPortfolioSnapshot,
  getPaperAccount,
  listRecentPaperNav,
  type PortfolioPosition,
} from "@epoch/db";
import {
  alphaDecay,
  annualisedSharpe,
  type BrinsonSegment,
  brinsonAttribution,
  DEFAULT_ALPHA_DECAY_THRESHOLDS,
} from "@epoch/quant";
import type {
  AlphaDecayData,
  AlphaDecayResponse,
  AttributionData,
  AttributionResponse,
  AttributionSegment,
} from "../contracts";
import type { Locale } from "../lib/i18n";
import { t } from "../lib/messages";
import { paperPortfolioName } from "./portfolio-derive";

/**
 * L5 analytics wiring: stored evidence → `@epoch/quant/attribution`.
 *
 * The pure functions in `packages/quant/src/attribution.ts` answer the
 * questions; this module is the I/O seam that feeds them real rows and labels
 * every assumption it makes. Two independent reports are exposed (one endpoint
 * each) so a missing benchmark cannot take down Alpha decay:
 *
 * - {@link computeAttribution}: `paper_nav` window return + the latest
 *   portfolio snapshot's holdings + stored index daily closes → an
 *   **approximate** Brinson decomposition. The approximation is explicit: the
 *   store has no index constituents and no industry classification, so segment
 *   returns are symbol-level, benchmark weights are an equal-weight proxy and
 *   every segment's benchmark return is the index period return. See
 *   `docs/subsystems/attribution-wiring.md`.
 * - {@link computeAlphaDecay}: daily NAV returns → rolling annualised Sharpe →
 *   `alphaDecay` status/action with its thresholds.
 *
 * Integrity rules (shared with the rest of the evidence surface):
 * - No fabricated numbers: a missing weight/price/baseline returns
 *   `status: "unavailable"` with a note, or leaves `residual`/`consistent`
 *   `null` for a partial decomposition. Nothing is coerced to 0.
 * - "Not enough evidence" is not "zero return": a short NAV window (< 20
 *   observations) is `unavailable`, never a 0% attribution.
 * - Units are decimal fractions (`0.05` = 5%), matching the quant layer.
 */

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

/** Benchmark used when the request does not name one. */
export const DEFAULT_BENCHMARK = "000300.SH";

/** Minimum NAV observations before a window return is considered evidence. */
export const MIN_NAV_DAYS = 20;

/** `|residual|` at or below this (decimal, 1 bp) counts as reconciled. */
export const RESIDUAL_TOLERANCE = 1e-4;

/** Weight sums are expected to be 1; beyond this we warn instead of normalise. */
export const WEIGHT_SUM_TOLERANCE = 1e-3;

/** Rolling Sharpe sub-window (trading days) for the Alpha-decay monitor. */
export const ALPHA_LOOKBACK_DAYS = 20;

/** Trading days per year used to annualise the rolling Sharpe. */
export const ANNUALIZATION_DAYS = 252;

/** The cash sleeve is reported as its own segment under this name. */
export const CASH_SEGMENT_NAME = "CASH";

/**
 * Assumptions behind the approximate decomposition, echoed in every `ok`
 * response so a client cannot present it as standard (industry) Brinson.
 *
 * Keys (not rendered strings) are stored here so the caveats follow the request
 * locale: {@link approximationCaveats} renders them through `t(locale, key)`.
 */
const APPROXIMATION_CAVEAT_KEYS = [
  "analytics.caveat.benchmarkWeights",
  "analytics.caveat.symbolLevel",
  "analytics.caveat.snapshotWeights",
  "analytics.caveat.cashSleeve",
  "analytics.caveat.residual",
] as const;

/** The approximation caveats in `locale`, in stable order. */
export function approximationCaveats(locale: Locale = "zh"): string[] {
  return APPROXIMATION_CAVEAT_KEYS.map((key) => t(locale, key));
}

/* -------------------------------------------------------------------------- */
/* Internal shapes                                                             */
/* -------------------------------------------------------------------------- */

/** A daily close at or before a date, used for both ends of the window. */
interface CloseMark {
  close: number;
  /** Bar date (`YYYY-MM-DD`). */
  date: string;
}

/** A holding that carries both a weight and a window return. */
interface PricedHolding {
  symbol: string;
  weight: number;
  startClose: number;
  endClose: number;
  startDate: string;
  endDate: string;
  /** `endClose / startClose − 1`. */
  returnPct: number;
}

export interface AttributionRequest {
  accountId: string;
  /** Benchmark index symbol; defaults to {@link DEFAULT_BENCHMARK}. */
  benchmark?: string;
  /** NAV observations in the window (20..250); defaults to 60. */
  days?: number;
}

export interface AlphaDecayRequest {
  accountId: string;
  /** Rolling Sharpe observations compared (20..250); defaults to 60. */
  window?: number;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function unavailableAttribution(note: string, warnings: string[] = []): AttributionResponse {
  return { status: "unavailable", note, warnings };
}

function unavailableAlphaDecay(note: string, warnings: string[] = []): AlphaDecayResponse {
  return { status: "unavailable", note, warnings };
}

/** Symbol-list punctuation per locale; names are data, only the separator is copy. */
const SYMBOL_SEPARATOR: Record<Locale, string> = { zh: "、", en: ", " };

/** Renders a symbol list in `locale`; an empty list becomes "none" copy. */
function symbolList(locale: Locale, symbols: readonly string[]): string {
  if (symbols.length === 0) return t(locale, "analytics.symbols.none");
  return symbols.join(SYMBOL_SEPARATOR[locale]);
}

/**
 * The weight of one stored position: an explicit `weight` when the writer knew
 * it, otherwise `marketValue / nav` for a derived book whose writer could value
 * the mark but not the weight. `null` means the weight is genuinely unknown —
 * callers must not turn it into 0.
 */
function resolvePositionWeight(position: PortfolioPosition, nav: number): number | null {
  if (typeof position.weight === "number" && Number.isFinite(position.weight)) {
    return position.weight;
  }
  if (
    typeof position.marketValue === "number" &&
    Number.isFinite(position.marketValue) &&
    nav > 0
  ) {
    return position.marketValue / nav;
  }
  return null;
}

/**
 * Newest daily close at or before `date` (inclusive end of the UTC day).
 *
 * Using "at or before" instead of requiring a bar exactly on the date keeps the
 * window return computable across weekends/holidays; the returned `date` is
 * echoed so the report can say which close was actually used. A non-positive or
 * non-finite close is treated as missing, not as zero.
 */
async function lastCloseOnOrBefore(
  db: Db,
  instrumentId: string,
  date: string,
): Promise<CloseMark | null> {
  const bars = await getCandles(db, {
    instrumentId,
    interval: "1d",
    to: `${date}T23:59:59.999Z`,
    limit: 1,
  });
  const bar = bars.at(-1);
  if (!bar || !Number.isFinite(bar.close) || bar.close <= 0) return null;
  return { close: bar.close, date: bar.time.slice(0, 10) };
}

function sumWeights(holdings: readonly PricedHolding[]): number {
  return holdings.reduce((sum, holding) => sum + holding.weight, 0);
}

/* -------------------------------------------------------------------------- */
/* Attribution                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Approximate Brinson attribution for one paper account.
 *
 * Returns `null` when the account itself does not exist (the HTTP layer turns
 * that into a 404); every other missing input is reported as
 * `status: "unavailable"` with a note, because "no benchmark" is a different
 * fact from "the account is unknown".
 */
export async function computeAttribution(
  db: Db,
  request: AttributionRequest,
  locale: Locale = "zh",
): Promise<AttributionResponse | null> {
  const account = await getPaperAccount(db, request.accountId);
  if (!account) return null;

  const days = request.days ?? 60;
  const benchmarkSymbol = (request.benchmark ?? DEFAULT_BENCHMARK).trim().toUpperCase();
  const warnings: string[] = [];

  /* --- 1. NAV window ------------------------------------------------------ */

  const nav = await listRecentPaperNav(db, request.accountId, days);
  if (nav.length < MIN_NAV_DAYS) {
    return unavailableAttribution(
      t(locale, "analytics.attribution.shortNav", {
        accountId: request.accountId,
        observations: nav.length,
        min: MIN_NAV_DAYS,
      }),
    );
  }
  const navFirst = nav[0];
  const navLast = nav[nav.length - 1];
  if (!navFirst || !navLast) {
    return unavailableAttribution(t(locale, "analytics.attribution.emptyNav"));
  }
  if (!(navFirst.nav > 0) || !(navLast.nav > 0)) {
    return unavailableAttribution(
      t(locale, "analytics.attribution.nonPositiveNav", {
        fromDate: navFirst.date,
        fromNav: navFirst.nav,
        toDate: navLast.date,
        toNav: navLast.nav,
      }),
    );
  }
  const window = {
    from: navFirst.date,
    to: navLast.date,
    observations: nav.length,
  };
  const portfolioReturn = navLast.nav / navFirst.nav - 1;

  /* --- 2. Latest portfolio book ------------------------------------------- */

  const accountBook = paperPortfolioName(account.id);
  let snapshot = await getLatestPortfolioSnapshot(db, { name: accountBook });
  let snapshotSource: "account" | "latest" = "account";
  if (!snapshot) {
    // A derived paper book is the natural source, but a hand-written `main`
    // book is still real evidence. Fall back explicitly and say so — never
    // silently attribute one account's NAV to another book.
    snapshot = await getLatestPortfolioSnapshot(db);
    snapshotSource = "latest";
    if (snapshot) {
      warnings.push(
        t(locale, "analytics.attribution.snapshotFallback", {
          accountBook,
          snapshot: snapshot.name,
          asOf: snapshot.asOf,
        }),
      );
    }
  }
  if (!snapshot) {
    return unavailableAttribution(
      t(locale, "analytics.attribution.noSnapshot", { accountBook }),
      warnings,
    );
  }
  if (snapshot.positions.length === 0) {
    return unavailableAttribution(
      t(locale, "analytics.attribution.emptyPositions", {
        snapshot: snapshot.name,
        asOf: snapshot.asOf,
      }),
      warnings,
    );
  }
  if (snapshot.asOf < window.from) {
    warnings.push(
      t(locale, "analytics.attribution.snapshotBeforeWindow", {
        snapshotAsOf: snapshot.asOf,
        from: window.from,
      }),
    );
  } else if (snapshot.asOf > window.to) {
    warnings.push(
      t(locale, "analytics.attribution.snapshotAfterWindow", {
        snapshotAsOf: snapshot.asOf,
        to: window.to,
      }),
    );
  }

  /* --- 3. Benchmark index + window return --------------------------------- */

  const benchmark = await findInstrumentBySymbol(db, benchmarkSymbol);
  if (!benchmark) {
    return unavailableAttribution(
      t(locale, "analytics.attribution.benchmarkUnregistered", { symbol: benchmarkSymbol }),
      warnings,
    );
  }
  if (benchmark.assetClass !== "index") {
    return unavailableAttribution(
      t(locale, "analytics.attribution.benchmarkNotIndex", {
        symbol: benchmarkSymbol,
        assetClass: benchmark.assetClass,
      }),
      warnings,
    );
  }
  const benchmarkStart = await lastCloseOnOrBefore(db, benchmark.id, window.from);
  const benchmarkEnd = await lastCloseOnOrBefore(db, benchmark.id, window.to);
  if (!benchmarkStart || !benchmarkEnd) {
    return unavailableAttribution(
      t(locale, "analytics.attribution.benchmarkMissingCloses", {
        symbol: benchmarkSymbol,
        from: window.from,
        to: window.to,
      }),
      warnings,
    );
  }
  const benchmarkReturn = benchmarkEnd.close / benchmarkStart.close - 1;
  if (benchmarkStart.date !== window.from) {
    warnings.push(
      t(locale, "analytics.attribution.benchmarkStartClose", {
        symbol: benchmarkSymbol,
        date: benchmarkStart.date,
        from: window.from,
      }),
    );
  }
  if (benchmarkEnd.date !== window.to) {
    warnings.push(
      t(locale, "analytics.attribution.benchmarkEndClose", {
        symbol: benchmarkSymbol,
        date: benchmarkEnd.date,
        to: window.to,
      }),
    );
  }

  /* --- 4. Holdings → priced segments -------------------------------------- */

  const missingPrices: string[] = [];
  const unknownWeights: string[] = [];
  const priced: PricedHolding[] = [];
  for (const position of snapshot.positions) {
    const weight = resolvePositionWeight(position, snapshot.nav);
    if (weight === null) {
      unknownWeights.push(position.symbol);
      continue;
    }
    const instrument = await findInstrumentBySymbol(db, position.symbol);
    if (!instrument) {
      missingPrices.push(position.symbol);
      continue;
    }
    const start = await lastCloseOnOrBefore(db, instrument.id, window.from);
    const end = await lastCloseOnOrBefore(db, instrument.id, window.to);
    if (!start || !end) {
      missingPrices.push(position.symbol);
      continue;
    }
    if (start.date !== window.from) {
      warnings.push(
        t(locale, "analytics.attribution.holdingStartClose", {
          symbol: position.symbol,
          date: start.date,
          from: window.from,
        }),
      );
    }
    if (end.date !== window.to) {
      warnings.push(
        t(locale, "analytics.attribution.holdingEndClose", {
          symbol: position.symbol,
          date: end.date,
          to: window.to,
        }),
      );
    }
    priced.push({
      symbol: position.symbol,
      weight,
      startClose: start.close,
      endClose: end.close,
      startDate: start.date,
      endDate: end.date,
      returnPct: end.close / start.close - 1,
    });
  }

  if (unknownWeights.length > 0) {
    warnings.push(
      t(locale, "analytics.attribution.unknownWeights", {
        symbols: symbolList(locale, unknownWeights),
      }),
    );
  }
  if (missingPrices.length > 0) {
    warnings.push(
      t(locale, "analytics.attribution.missingPrices", {
        symbols: symbolList(locale, missingPrices),
      }),
    );
  }
  if (priced.length === 0) {
    return unavailableAttribution(
      t(locale, "analytics.attribution.noPricedHoldings", {
        snapshot: snapshot.name,
        positions: snapshot.positions.length,
        unknownWeights: symbolList(locale, unknownWeights),
        missingPrices: symbolList(locale, missingPrices),
      }),
      warnings,
    );
  }

  const cashWeight = snapshot.nav > 0 ? snapshot.cash / snapshot.nav : null;
  if (cashWeight === null) {
    return unavailableAttribution(
      t(locale, "analytics.attribution.cashWeightUnknown", {
        snapshot: snapshot.name,
        asOf: snapshot.asOf,
      }),
      warnings,
    );
  }

  /* --- 5. Approximate Brinson --------------------------------------------- */

  // Equal-weight proxy: the index's constituent weights are not in the store,
  // so every priced holding gets 1/N and the 1x benchmark universe is fully
  // allocated. Every segment's benchmark return is the index window return
  // (no industry/sector return series is available).
  const benchmarkWeightEach = 1 / priced.length;
  const segments: BrinsonSegment[] = priced.map((holding) => ({
    name: holding.symbol,
    portfolioWeight: holding.weight,
    benchmarkWeight: benchmarkWeightEach,
    portfolioReturn: holding.returnPct,
    benchmarkReturn,
  }));
  if (cashWeight > 0) {
    segments.push({
      name: CASH_SEGMENT_NAME,
      portfolioWeight: cashWeight,
      benchmarkWeight: 0,
      portfolioReturn: 0,
      benchmarkReturn: 0,
    });
  }

  // `brinsonAttribution` only reads `segments`; the portfolio/benchmark arrays
  // are passed as the same list because we have exactly one segment view.
  const result = brinsonAttribution({
    portfolio: segments,
    benchmark: segments,
    segments,
  });

  const pricedWeight = sumWeights(priced);
  const totalWeight = pricedWeight + cashWeight;
  if (Math.abs(totalWeight - 1) > WEIGHT_SUM_TOLERANCE) {
    warnings.push(
      t(locale, "analytics.attribution.weightSumMismatch", {
        totalWeight: totalWeight.toFixed(6),
      }),
    );
  }
  warnings.push(...result.warnings);

  const complete = unknownWeights.length === 0 && missingPrices.length === 0;
  const activeReturn = portfolioReturn - benchmarkReturn;
  const effectTotal = result.allocation + result.selection + result.interaction;
  const residual = complete ? activeReturn - effectTotal : null;
  const consistent = residual === null ? null : Math.abs(residual) <= RESIDUAL_TOLERANCE;
  if (!complete) {
    warnings.push(
      t(locale, "analytics.attribution.partialDecomposition", {
        priced: priced.length,
        positions: snapshot.positions.length,
      }),
    );
  } else if (!consistent) {
    warnings.push(
      t(locale, "analytics.attribution.residualMismatch", {
        effectTotal: effectTotal.toFixed(6),
        activeReturn: activeReturn.toFixed(6),
        residual: (residual ?? 0).toFixed(6),
        tolerance: RESIDUAL_TOLERANCE,
      }),
    );
  }

  const wireSegments: AttributionSegment[] = result.contributions.map((contribution) => ({
    name: contribution.name,
    kind: contribution.name === CASH_SEGMENT_NAME ? "cash" : "position",
    portfolioWeight: contribution.portfolioWeight,
    benchmarkWeight: contribution.benchmarkWeight,
    portfolioReturn: contribution.portfolioReturn,
    benchmarkReturn: contribution.benchmarkReturn,
    allocation: contribution.allocation,
    selection: contribution.selection,
    interaction: contribution.interaction,
    total: contribution.total,
  }));

  const data: AttributionData = {
    accountId: account.id,
    benchmark: {
      symbol: benchmarkSymbol,
      name: benchmark.name,
      instrumentId: benchmark.id,
      startDate: benchmarkStart.date,
      endDate: benchmarkEnd.date,
    },
    days,
    window,
    snapshot: {
      name: snapshot.name,
      asOf: snapshot.asOf,
      nav: snapshot.nav,
      cash: snapshot.cash,
      positions: snapshot.positions.length,
      source: snapshotSource,
    },
    portfolioReturn,
    benchmarkReturn,
    activeReturn,
    segmentPortfolioReturn: result.portfolioReturn,
    allocation: result.allocation,
    selection: result.selection,
    interaction: result.interaction,
    residual,
    consistent,
    coverage: {
      positions: snapshot.positions.length,
      priced: priced.length,
      missingPrices,
      unknownWeights,
      coveredWeight: pricedWeight,
      cashWeight,
    },
    method: {
      approximate: true,
      label: "holdings-based-approximate-brinson",
      segmentLevel: "symbol",
      benchmarkWeightModel: "equal-weight-proxy",
      benchmarkReturnModel: "index-period-return",
      caveats: approximationCaveats(locale),
    },
    segments: wireSegments,
  };

  return {
    status: "ok",
    data,
    note: t(locale, "analytics.attribution.note"),
    warnings: [...new Set(warnings)],
  };
}

/* -------------------------------------------------------------------------- */
/* Alpha decay                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Alpha-decay monitor for one paper account.
 *
 * The raw NAV series is turned into daily returns, then into a rolling 20-day
 * annualised Sharpe series (`annualisedSharpe`, √252). That rolling series is
 * exactly the `rollingSharpe` input `alphaDecay` expects, oldest → newest; the
 * function itself decides the reference (trailing-window peak) and the
 * ok/decay/halt thresholds (50% / 30% by default).
 *
 * Returns `null` when the account does not exist (→ 404). A short NAV series
 * yields `unavailable`; a short *rolling* sample (fewer than `window`
 * observations) is still an `ok` response with `sufficient: false`, mirroring
 * the quant function: a short sample is not evidence either way.
 */
export async function computeAlphaDecay(
  db: Db,
  request: AlphaDecayRequest,
  locale: Locale = "zh",
): Promise<AlphaDecayResponse | null> {
  const account = await getPaperAccount(db, request.accountId);
  if (!account) return null;

  const window = request.window ?? DEFAULT_ALPHA_DECAY_THRESHOLDS.window;
  // One extra point: N NAV closes produce N−1 returns and N−lookback+1
  // rolling observations, so `window + lookback + 1` closes give `window + 1`
  // rolling values (enough to compare `window` of them).
  const nav = await listRecentPaperNav(db, account.id, window + ALPHA_LOOKBACK_DAYS + 1);
  if (nav.length < MIN_NAV_DAYS) {
    return unavailableAlphaDecay(
      t(locale, "analytics.alpha.shortNav", {
        accountId: account.id,
        observations: nav.length,
        min: MIN_NAV_DAYS,
      }),
    );
  }
  const navFirst = nav[0];
  const navLast = nav[nav.length - 1];
  if (!navFirst || !navLast) {
    return unavailableAlphaDecay(t(locale, "analytics.alpha.emptyNav"));
  }
  const badPoint = nav.find((point) => !Number.isFinite(point.nav) || point.nav <= 0);
  if (badPoint) {
    return unavailableAlphaDecay(
      t(locale, "analytics.alpha.badNav", { date: badPoint.date, nav: badPoint.nav }),
    );
  }

  const returns: number[] = [];
  for (let index = 1; index < nav.length; index += 1) {
    const previous = nav[index - 1];
    const current = nav[index];
    if (!previous || !current) continue;
    returns.push(current.nav / previous.nav - 1);
  }

  const rollingSharpe: number[] = [];
  for (let end = ALPHA_LOOKBACK_DAYS - 1; end < returns.length; end += 1) {
    const subWindow = returns.slice(end - ALPHA_LOOKBACK_DAYS + 1, end + 1);
    rollingSharpe.push(annualisedSharpe(subWindow, ANNUALIZATION_DAYS));
  }
  if (rollingSharpe.length === 0) {
    return unavailableAlphaDecay(
      t(locale, "analytics.alpha.insufficientRolling", {
        observations: nav.length,
        lookback: ALPHA_LOOKBACK_DAYS,
        required: ALPHA_LOOKBACK_DAYS + 1,
      }),
    );
  }

  const result = alphaDecay({ rollingSharpe, thresholds: { window } });
  const data: AlphaDecayData = {
    accountId: account.id,
    asOf: navLast.date,
    window,
    lookback: ALPHA_LOOKBACK_DAYS,
    annualization: ANNUALIZATION_DAYS,
    navWindow: { from: navFirst.date, to: navLast.date },
    navObservations: nav.length,
    returnObservations: returns.length,
    rollingObservations: rollingSharpe.length,
    currentSharpe: result.currentSharpe,
    referenceSharpe: result.referenceSharpe,
    ratio: result.ratio,
    decayStatus: result.status,
    action: result.action,
    sufficient: result.sufficient,
    thresholds: {
      window,
      decayRatio: DEFAULT_ALPHA_DECAY_THRESHOLDS.decayRatio,
      haltRatio: DEFAULT_ALPHA_DECAY_THRESHOLDS.haltRatio,
    },
    reasons: [...result.reasons],
    rollingSharpe,
  };

  return {
    status: "ok",
    data,
    ...(result.sufficient
      ? {}
      : {
          note: t(locale, "analytics.alpha.shortSample", {
            observations: rollingSharpe.length,
            window,
          }),
        }),
    warnings: [],
  };
}
