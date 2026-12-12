import { z } from "zod";
import { PortfolioSnapshotSchema } from "./portfolio";
import { StrategyStateSchema } from "./strategy";

/**
 * Wire contracts for the GATE 02/03 paper-trading evidence surface.
 *
 * The evidence chain is: an account (strategy + starting capital) → a daily NAV
 * series → the fills that produced it. The read endpoint returns the recent
 * window plus the gate verdict evaluated from exactly those rows, so a client
 * never has to re-derive the numbers or trust a stale cached decision.
 */

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

export const PaperFillSideSchema = z.enum(["buy", "sell"]);
export type PaperFillSide = z.infer<typeof PaperFillSideSchema>;

/* -------------------------------------------------------------------------- */
/* Rows                                                                        */
/* -------------------------------------------------------------------------- */

export const PaperAccountSchema = z.object({
  id: z.uuid(),
  /** Strategy the book tracks; application-level id, not necessarily registered. */
  strategyId: z.string().min(1).max(120),
  name: z.string().min(1).max(200),
  /** Starting equity of the simulated book. */
  initialCapital: z.number().positive(),
  createdAt: IsoDateTimeSchema,
});

export const PaperNavPointSchema = z.object({
  accountId: z.uuid(),
  /** Trading day the observation describes (`YYYY-MM-DD`). */
  date: z.iso.date(),
  /** Total net asset value (cash + positions value). */
  nav: z.number().nonnegative(),
  cash: z.number().nonnegative(),
  positionsValue: z.number().nonnegative(),
  /** Cumulative P&L as a decimal of the initial capital (0.05 = +5%). */
  pnlPct: z.number(),
  createdAt: IsoDateTimeSchema,
});

export const PaperFillSchema = z.object({
  id: z.uuid(),
  accountId: z.uuid(),
  date: z.iso.date(),
  symbol: z.string().min(1).max(32),
  side: PaperFillSideSchema,
  qty: z.number().positive(),
  price: z.number().positive(),
  notional: z.number().positive(),
  fee: z.number().nonnegative(),
  createdAt: IsoDateTimeSchema,
});

/* -------------------------------------------------------------------------- */
/* Gate result                                                                 */
/* -------------------------------------------------------------------------- */

export const PaperGateStatusSchema = z.enum(["passed", "failed", "pending"]);
export const PaperGateModeSchema = z.enum(["paper", "small_capital"]);

export const PaperGateCheckSchema = z.object({
  label: z.string().min(1),
  passed: z.boolean(),
  value: z.number(),
  threshold: z.number(),
  unit: z.enum(["days", "percent", "ratio", "count"]),
});

export const PaperGateMetricsSchema = z.object({
  days: z.number().int().nonnegative(),
  cumulativeReturn: z.number().nullable(),
  /** Positive magnitude (0.18 = 18%); null with no usable series. */
  maxDrawdown: z.number().nullable(),
  dailyWinRate: z.number().nullable(),
  averageTurnover: z.number().nullable(),
  backtestDeviation: z.number().nullable(),
});

/**
 * One gate verdict. `pending` means the window is too short to judge — it is
 * never a silent failure, which is why the reasons array explains the status.
 */
export const PaperGateResultSchema = z.object({
  gate: PaperGateModeSchema,
  status: PaperGateStatusSchema,
  metrics: PaperGateMetricsSchema,
  checks: z.array(PaperGateCheckSchema),
  reasons: z.array(z.string()),
});

/* -------------------------------------------------------------------------- */
/* Persisted gate records (strategy-scoped)                                    */
/* -------------------------------------------------------------------------- */

/**
 * One stored GATE 02/03 verdict (`strategy_gates`).
 *
 * Different from the live `PaperGateResultSchema` in `gates`: this is evidence
 * that was persisted — it has an id, the strategy it justified promoting, and
 * the day it was evaluated. A stored record is what a promotion can cite; the
 * detail endpoint's computed `gates` are only "what the ledger proves now".
 *
 * `evaluatedDay` is the UTC calendar key of `evaluatedAt`; `(accountId, gate,
 * evaluatedDay)` is unique, so a same-day re-evaluation replaces this row
 * instead of appending a second, contradictory verdict for the day.
 */
export const PaperGateRecordSchema = z.object({
  id: z.uuid(),
  /** Strategy the verdict is attached to (copied from the account). */
  strategyId: z.string().min(1).max(120),
  /** Paper account the evidence came from. */
  accountId: z.uuid(),
  gate: PaperGateModeSchema,
  status: PaperGateStatusSchema,
  metrics: PaperGateMetricsSchema,
  checks: z.array(PaperGateCheckSchema),
  reasons: z.array(z.string()),
  evaluatedAt: IsoDateTimeSchema,
  evaluatedDay: z.iso.date(),
  createdAt: IsoDateTimeSchema,
});

/** The lifecycle move a passed gate authorises. */
export const StrategyGateTransitionSchema = z.object({
  from: StrategyStateSchema,
  to: StrategyStateSchema,
});

/**
 * Apply-gate request. Both fields are optional so an empty body means
 * "evaluate GATE 02 and store the verdict, without promoting".
 *
 * `gate` is one promotion gate per call: `paper` (GATE 02) or `small_capital`
 * (GATE 03). `applyTransition` only has an effect when the verdict is `passed`;
 * a failed or pending gate is stored but never silently demotes/promotes.
 */
export const ApplyPaperGateBodySchema = z.object({
  gate: PaperGateModeSchema.optional().default("paper"),
  applyTransition: z.boolean().optional().default(false),
});

/**
 * Apply-gate response: the stored verdict plus, when a promotion was requested
 * and legal, the state move it performed. Metrics are included so a caller does
 * not have to re-read the detail endpoint to display the evidence.
 */
export const ApplyPaperGateResponseSchema = z.object({
  gate: PaperGateModeSchema,
  status: PaperGateStatusSchema,
  strategyId: z.string().min(1).max(120),
  metrics: PaperGateMetricsSchema,
  checks: z.array(PaperGateCheckSchema),
  reasons: z.array(z.string()),
  recordId: z.uuid(),
  evaluatedAt: IsoDateTimeSchema,
  evaluatedDay: z.iso.date(),
  transition: StrategyGateTransitionSchema.optional(),
});

/* -------------------------------------------------------------------------- */
/* Requests                                                                    */
/* -------------------------------------------------------------------------- */

export const CreatePaperAccountBodySchema = z.object({
  strategyId: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  initialCapital: z.number().positive().max(10_000_000_000).default(1_000_000),
});

/**
 * One daily NAV observation. `cash`/`positionsValue`/`pnlPct` are optional: the
 * route derives positions value from `nav - cash` and the cumulative return from
 * the account's initial capital when the caller only knows the close's NAV.
 */
export const UpsertPaperNavBodySchema = z.object({
  date: z.iso.date(),
  nav: z.number().nonnegative(),
  cash: z.number().nonnegative().optional(),
  positionsValue: z.number().nonnegative().optional(),
  pnlPct: z.number().optional(),
});

export const AppendPaperFillBodySchema = z.object({
  date: z.iso.date(),
  symbol: z.string().trim().min(1).max(32),
  side: PaperFillSideSchema,
  qty: z.number().positive(),
  price: z.number().positive(),
  /** Defaults to `qty × price`; send it only when the effective notional differs. */
  notional: z.number().positive().optional(),
  fee: z.number().nonnegative().default(0),
});

/**
 * Derivation request: which close to reconstruct, how to price it, and
 * (optionally) which book to write. Omitted fields default to today,
 * `pricing: "asof"` and `paper:<accountId>`.
 */
export const DerivePaperPortfolioBodySchema = z.object({
  /** Trading day (`YYYY-MM-DD`); omitted means today (UTC). */
  asOf: z.iso.date().optional(),
  /** Book name override; defaults to `paper:<accountId>`. */
  name: z.string().trim().min(1).max(200).optional(),
  /**
   * `"asof"` (default) marks holdings at the newest close that had *arrived* by
   * the as-of cut-off and reports the point-in-time evidence in `pit`;
   * `"latest"` keeps the newer-bar-regardless-of-ingest-time mark for comparison.
   */
  pricing: z.enum(["latest", "asof"]).optional(),
});

/* -------------------------------------------------------------------------- */
/* Responses                                                                   */
/* -------------------------------------------------------------------------- */

export const PaperAccountResponseSchema = z.object({ account: PaperAccountSchema });

export const PaperNavResponseSchema = z.object({ nav: PaperNavPointSchema });

export const PaperFillResponseSchema = z.object({ fill: PaperFillSchema });

/**
 * Account detail: the recent NAV window (oldest first), the fills that fall in
 * that window, both gate verdicts computed from those rows, and the latest
 * *stored* verdict per promotion gate.
 *
 * `gates` is computed fresh on every read (the live judge of the evidence);
 * `gateRecords` is what was actually persisted by `POST /apply-gate` and is the
 * only thing a promotion can cite. They are reported separately on purpose: a
 * client can tell "this book would pass today" from "this gate was signed off
 * and recorded". Either record is null when that gate was never applied.
 */
export const PaperAccountDetailResponseSchema = z.object({
  account: PaperAccountSchema,
  nav: z.array(PaperNavPointSchema),
  fills: z.array(PaperFillSchema),
  gates: z.object({
    paper: PaperGateResultSchema,
    smallCapital: PaperGateResultSchema,
  }),
  gateRecords: z.object({
    paper: PaperGateRecordSchema.nullable(),
    smallCapital: PaperGateRecordSchema.nullable(),
  }),
});

/* -------------------------------------------------------------------------- */
/* Portfolio derivation                                                        */
/* -------------------------------------------------------------------------- */

/**
 * One thing the derivation could not do, reported instead of guessed at.
 *
 * `severity: "error"` marks a fill that was *skipped* (it could not be applied:
 * an oversell, or a malformed fill); `severity: "warning"` marks an incomplete
 * mark (a missing price) that leaves the value unknown. Either way the number is
 * never invented.
 *
 * The `no_snapshot` / `uncovered_symbol` / `late_ingested` codes are pricing
 * evidence from an as-of run: they say the marks cannot claim point-in-time
 * status, and their messages spell out "非 PIT".
 */
export const PortfolioDerivationWarningSchema = z.object({
  code: z.enum([
    "oversell",
    "negative_cash",
    "missing_price",
    "invalid_fill",
    "no_snapshot",
    "uncovered_symbol",
    "late_ingested",
  ]),
  severity: z.enum(["error", "warning"]),
  message: z.string().min(1),
  symbol: z.string().min(1).max(32).optional(),
  date: z.iso.date().optional(),
});

/** A derived holding: `marketValue`/`weight` are null when no price was known. */
export const DerivedPortfolioPositionSchema = z.object({
  symbol: z.string().min(1).max(32),
  shares: z.number().positive(),
  marketValue: z.number().nonnegative().nullable(),
  weight: z.number().min(0).max(1).nullable(),
});

/**
 * The derivation output, not the stored snapshot: it keeps `null`s where the
 * snapshot omits unknown values (`weight`), so a caller can tell "unknown" from
 * "zero".
 */
export const DerivedPortfolioSchema = z.object({
  positions: z.array(DerivedPortfolioPositionSchema),
  cash: z.number(),
  nav: z.number().nonnegative(),
  warnings: z.array(PortfolioDerivationWarningSchema),
});

/**
 * Point-in-time evidence for an as-of derivation. The verdict is the same rule
 * validation applies to `dataQuality.pointInTime`: `snapshot && lateIngested === 0`.
 * A missing snapshot or any late-ingested bar makes the book non-PIT, and the
 * response's `warnings` say so in words.
 */
export const PortfolioPitSchema = z.object({
  /** Trading day the evidence is for (`YYYY-MM-DD`). */
  asOf: z.iso.date(),
  /** Whether a `data_snapshot` was registered for that day. */
  snapshot: z.boolean(),
  /** Bars inside the window that were ingested after the cut-off (and excluded). */
  lateIngested: z.number().int().nonnegative(),
});

/**
 * Response of the derive endpoint. `created` is false when the same `(asOf,
 * name)` already existed and was replaced in place — the call is idempotent, so
 * a retry returns 200 instead of appending a second snapshot for the day.
 *
 * `pricing` says which price read produced the marks (`"asof"` is the default;
 * `"latest"` is the pre-PIT comparison mark). `pit` is present only for an
 * as-of run that read the store: it carries the snapshot / late-ingest evidence
 * behind the marks, so a consumer can tell a point-in-time book from one that
 * merely looks like it.
 *
 * `warnings` repeats every warning's message as plain strings for callers that
 * only want to display them; `derived.warnings` keeps the structured form of
 * the fill-replay warnings (pricing-evidence warnings appear only at the top level).
 */
export const DerivePaperPortfolioResponseSchema = z.object({
  snapshot: PortfolioSnapshotSchema,
  created: z.boolean(),
  derived: DerivedPortfolioSchema,
  warnings: z.array(z.string()),
  pricing: z.enum(["latest", "asof"]),
  pit: PortfolioPitSchema.optional(),
});
