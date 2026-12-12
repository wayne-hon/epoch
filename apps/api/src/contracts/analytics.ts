import { z } from "zod";

/**
 * Wire contracts for the L5 analytics surface (attribution + Alpha decay).
 *
 * These endpoints answer "where did the relative return come from?" from stored
 * evidence (`paper_nav`, the latest `portfolio_snapshots` book and `candles`
 * daily closes) instead of from a client-side calculation. They deliberately
 * reuse the pure functions in `@epoch/quant/attribution`:
 *
 * - `GET /api/v1/analytics/attribution` → `brinsonAttribution`, but the
 *   decomposition is **approximate**: the store has no index constituents, so
 *   benchmark weights are an equal-weight proxy and the benchmark's segment
 *   return is the index period return. The response carries `method` and
 *   `caveats` so a client cannot mistake it for standard (industry) Brinson.
 * - `GET /api/v1/analytics/alpha-decay` → `alphaDecay` fed with a rolling
 *   annualised Sharpe series computed from the account's daily NAV returns.
 *
 * Caliber: every return / weight / effect is a **decimal fraction** (`0.05` =
 * 5%), never a percent number. Estimates that cannot be computed are `null`,
 * never `0`. A response is always `{ status, data?, note?, warnings[] }`:
 * `unavailable` means "the evidence is not there", not "the return was zero".
 */

const IsoDateSchema = z.iso.date();

/* -------------------------------------------------------------------------- */
/* Shared envelope                                                             */
/* -------------------------------------------------------------------------- */

export const AnalyticsStatusSchema = z.enum(["ok", "unavailable"]);
export type AnalyticsStatus = z.infer<typeof AnalyticsStatusSchema>;

/** Account id used by both endpoints; a real paper account UUID. */
const accountIdField = z.uuid();

/* -------------------------------------------------------------------------- */
/* Attribution                                                                 */
/* -------------------------------------------------------------------------- */

export const AttributionQuerySchema = z.object({
  accountId: accountIdField,
  /**
   * Benchmark index symbol. It must exist in `instruments` with
   * `asset_class = "index"`; the DB ships 000300.SH / 000001.SH among others.
   */
  benchmark: z.string().trim().min(1).max(32).default("000300.SH"),
  /**
   * How many recent NAV observations form the attribution window (20..250).
   * The window returns are measured from the first to the last observation.
   */
  days: z.coerce.number().int().min(20).max(250).default(60),
});
export type AttributionQuery = z.infer<typeof AttributionQuerySchema>;

/**
 * One decomposition segment. Positions are individual names (`kind:
 * "position"`, segment level is symbol-level because no industry classification
 * is stored for index constituents); the cash sleeve is one `kind: "cash"`
 * segment with a benchmark weight of 0.
 */
export const AttributionSegmentSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(["position", "cash"]),
  portfolioWeight: z.number(),
  benchmarkWeight: z.number(),
  portfolioReturn: z.number(),
  benchmarkReturn: z.number(),
  /** `(wp − wb) · rb`. */
  allocation: z.number(),
  /** `wb · (rp − rb)`. */
  selection: z.number(),
  /** `(wp − wb) · (rp − rb)`. */
  interaction: z.number(),
  /** Sum of the three effects. */
  total: z.number(),
});
export type AttributionSegment = z.infer<typeof AttributionSegmentSchema>;

export const AttributionMethodSchema = z.object({
  /** Always true: this is not a standard Brinson decomposition. */
  approximate: z.literal(true),
  label: z.literal("holdings-based-approximate-brinson"),
  /** No industry classification is used; decomposition happens per symbol. */
  segmentLevel: z.literal("symbol"),
  /** Benchmark constituents are unknown → equal weight across priced holdings. */
  benchmarkWeightModel: z.literal("equal-weight-proxy"),
  /** Every segment's benchmark return uses the index period return. */
  benchmarkReturnModel: z.literal("index-period-return"),
  /** Human-readable assumptions and limitations (also mirrored in the docs). */
  caveats: z.array(z.string()),
});
export type AttributionMethod = z.infer<typeof AttributionMethodSchema>;

/** How much of the snapshot actually entered the decomposition. */
export const AttributionCoverageSchema = z.object({
  /** Positions in the snapshot. */
  positions: z.number().int().nonnegative(),
  /** Positions with both a weight and a price history. */
  priced: z.number().int().nonnegative(),
  /** Symbols held but without a usable close at one end of the window. */
  missingPrices: z.array(z.string()),
  /** Symbols held but with neither `weight` nor `marketValue` (unknown weight). */
  unknownWeights: z.array(z.string()),
  /** Sum of the portfolio weights that entered the decomposition. */
  coveredWeight: z.number().nullable(),
  /** `snapshot.cash / snapshot.nav`, or null when NAV is 0. */
  cashWeight: z.number().nullable(),
});
export type AttributionCoverage = z.infer<typeof AttributionCoverageSchema>;

export const AttributionDataSchema = z.object({
  accountId: z.uuid(),
  benchmark: z.object({
    symbol: z.string().min(1),
    name: z.string().min(1),
    instrumentId: z.string().min(1),
    /** Date of the close used as the window start for the benchmark. */
    startDate: IsoDateSchema,
    /** Date of the close used as the window end for the benchmark. */
    endDate: IsoDateSchema,
  }),
  days: z.number().int(),
  /** The NAV window the return is measured over (oldest → newest). */
  window: z.object({
    from: IsoDateSchema,
    to: IsoDateSchema,
    observations: z.number().int().nonnegative(),
  }),
  snapshot: z.object({
    name: z.string().min(1),
    asOf: IsoDateSchema,
    nav: z.number(),
    cash: z.number(),
    positions: z.number().int().nonnegative(),
    /** `account` = the `paper:<accountId>` book; `latest` = fallback book. */
    source: z.enum(["account", "latest"]),
  }),
  /** Portfolio window return from `paper_nav` (first → last close). */
  portfolioReturn: z.number(),
  /** Benchmark window return from stored index daily closes. */
  benchmarkReturn: z.number(),
  /** `portfolioReturn − benchmarkReturn`. */
  activeReturn: z.number(),
  /** Segment-implied portfolio return `Σ wp·rp` (the decomposition's own Rp). */
  segmentPortfolioReturn: z.number(),
  allocation: z.number(),
  selection: z.number(),
  interaction: z.number(),
  /**
   * `activeReturn − (allocation + selection + interaction)`: how far the
   * holdings decomposition is from the NAV move. `null` when a weight or a
   * price is missing (a partial decomposition is not reconciled to the NAV).
   */
  residual: z.number().nullable(),
  /** True when `residual` is within tolerance (1 bp); null when residual is null. */
  consistent: z.boolean().nullable(),
  coverage: AttributionCoverageSchema,
  method: AttributionMethodSchema,
  segments: z.array(AttributionSegmentSchema),
});
export type AttributionData = z.infer<typeof AttributionDataSchema>;

export const AttributionResponseSchema = z.object({
  status: AnalyticsStatusSchema,
  /** Present only when `status` is `ok`. */
  data: AttributionDataSchema.optional(),
  /** Why the report is unavailable, or the approximation disclaimer when ok. */
  note: z.string().optional(),
  /** Non-fatal issues (stale snapshot, skipped holding, weight sum ≠ 1, …). */
  warnings: z.array(z.string()),
});
export type AttributionResponse = z.infer<typeof AttributionResponseSchema>;

/* -------------------------------------------------------------------------- */
/* Alpha decay                                                                 */
/* -------------------------------------------------------------------------- */

export const AlphaDecayQuerySchema = z.object({
  accountId: accountIdField,
  /**
   * Rolling Sharpe observations compared (20..250). The default mirrors the
   * playbook's 60-day window; the trailing-window peak is the reference.
   */
  window: z.coerce.number().int().min(20).max(250).default(60),
});
export type AlphaDecayQuery = z.infer<typeof AlphaDecayQuerySchema>;

export const AlphaDecayDataSchema = z.object({
  accountId: z.uuid(),
  /** Last NAV date in the series. */
  asOf: IsoDateSchema,
  /** Rolling Sharpe observations compared. */
  window: z.number().int(),
  /** Sub-window (trading days) of the rolling Sharpe computation. */
  lookback: z.number().int(),
  /** Annualisation factor applied to the rolling Sharpe. */
  annualization: z.number().int(),
  navWindow: z.object({ from: IsoDateSchema, to: IsoDateSchema }),
  navObservations: z.number().int().nonnegative(),
  returnObservations: z.number().int().nonnegative(),
  rollingObservations: z.number().int().nonnegative(),
  currentSharpe: z.number().nullable(),
  referenceSharpe: z.number().nullable(),
  /** `currentSharpe / referenceSharpe`, or null when it cannot be computed. */
  ratio: z.number().nullable(),
  decayStatus: z.enum(["ok", "decay", "halt"]),
  action: z.enum(["keep", "deweight", "downgrade"]),
  /** False when fewer than `window` rolling observations exist. */
  sufficient: z.boolean(),
  thresholds: z.object({
    window: z.number().int(),
    decayRatio: z.number(),
    haltRatio: z.number(),
  }),
  reasons: z.array(z.string()),
  /** The rolling annualised Sharpe series, oldest → newest. */
  rollingSharpe: z.array(z.number()),
});
export type AlphaDecayData = z.infer<typeof AlphaDecayDataSchema>;

export const AlphaDecayResponseSchema = z.object({
  status: AnalyticsStatusSchema,
  data: AlphaDecayDataSchema.optional(),
  note: z.string().optional(),
  warnings: z.array(z.string()),
});
export type AlphaDecayResponse = z.infer<typeof AlphaDecayResponseSchema>;
