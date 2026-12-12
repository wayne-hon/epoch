import { z } from "zod";

/**
 * Wire contracts for the risk runtime: the global KILL SWITCH and the pure
 * pre-trade check.
 *
 * Two different things share this domain, and the contracts keep them apart:
 *
 * - **KILL SWITCH** is a persisted, operator-controlled, global state. Freezing
 *   and resetting both require a human-written reason; the state carries the
 *   actor and the freeze instant so an audit can reconstruct it.
 * - **`/check`** is a pure calculation. It writes nothing and is safe to call on
 *   every order preview; it reuses `checkRiskLimits` and
 *   `evaluateCircuitBreakers` from `@epoch/quant` rather than re-implementing the
 *   thresholds, so the API cannot drift from the engine.
 */

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/* -------------------------------------------------------------------------- */
/* KILL SWITCH                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Current kill-switch state.
 *
 * `since` is the freeze instant and is null while armed; `reason`/`actorId`
 * describe the last transition (a reset keeps its own reason as a tombstone, so
 * "who released it and why" survives).
 */
export const KillSwitchSchema = z.object({
  frozen: z.boolean(),
  reason: z.string().nullable(),
  since: IsoDateTimeSchema.nullable(),
  actorId: z.string().nullable(),
});

/** Thresholds in force (decimal fractions of NAV), echoed for client display. */
export const RiskLimitsSchema = z.object({
  /** Max single-name weight of NAV (0.05 = 5%). */
  maxSingleNameWeight: z.number(),
  /** Max sector weight of NAV (0.15 = 15%). */
  maxSectorWeight: z.number(),
  /** Max absolute net exposure (0.20 = ±20%). */
  maxNetExposure: z.number(),
  /** Float-noise tolerance in ratio units. */
  tolerance: z.number(),
});

export const RiskStatusResponseSchema = z.object({
  killSwitch: KillSwitchSchema,
  limits: RiskLimitsSchema,
  /** When the status was read (UTC ISO-8601). */
  checkedAt: IsoDateTimeSchema,
});

/** Freeze request: both a non-empty reason and (nominally) an actor are required. */
export const KillSwitchBodySchema = z.object({
  reason: z.string().trim().min(1).max(500),
  /**
   * Override the recorded operator id. Defaults to the signed-in user, or
   * `system` on an auth-less local boot; never inferred from an agent identity.
   */
  actor: z.string().trim().min(1).max(120).optional(),
});

/** Reset request: a reason is mandatory — an unexplained thaw is not accepted. */
export const ResetKillSwitchBodySchema = z.object({
  reason: z.string().trim().min(1).max(500),
});

export const KillSwitchMutationResponseSchema = z.object({
  killSwitch: KillSwitchSchema,
  /** False when the call was a no-op (already frozen / already armed). */
  changed: z.boolean(),
});

/* -------------------------------------------------------------------------- */
/* Pre-trade check                                                            */
/* -------------------------------------------------------------------------- */

export const RiskPositionSchema = z.object({
  symbol: z.string().trim().min(1).max(32),
  /** Empty is allowed; `checkRiskLimits` aggregates it under `unknown`. */
  sector: z.string().max(64),
  /** Mark-to-market value in CNY; negative values are reported as violations. */
  marketValue: z.number(),
});

export const RiskCheckBodySchema = z.object({
  positions: z.array(RiskPositionSchema).max(2_000),
  /** Net asset value in CNY; non-positive values are reported, not rejected. */
  nav: z.number(),
  /** Authoritative sector weights; defaults to aggregation from `positions`. */
  sectorExposure: z.record(z.string().max(64), z.number()).optional(),
  /** Net exposure as a fraction of NAV (negative = net short). */
  netExposurePct: z.number().optional(),
  /** Signed daily P&L as a fraction of NAV. Defaults to 0. */
  dailyPnlPct: z.number().optional(),
  /** Drawdown from the high-water mark as a positive fraction. Defaults to 0. */
  drawdownPct: z.number().nonnegative().optional(),
});

export const RiskViolationSchema = z.object({
  code: z.enum(["invalid-input", "single-name-limit", "sector-limit", "net-exposure-limit"]),
  message: z.string(),
  value: z.number().optional(),
  limit: z.number().optional(),
  symbol: z.string().optional(),
  sector: z.string().optional(),
});

export const CircuitBreakerActionSchema = z.enum(["stop-new", "halve", "liquidate"]);

/**
 * Pure check result.
 *
 * `ok` is the conjunction a caller should gate on: no limit violation *and* no
 * circuit-breaker action. `halted` says order flow must stop entirely;
 * `actions` carries the ordered escalation plan (`stop-new`/`halve`/`liquidate`).
 */
export const RiskCheckResponseSchema = z.object({
  ok: z.boolean(),
  violations: z.array(RiskViolationSchema),
  actions: z.array(CircuitBreakerActionSchema),
  halted: z.boolean(),
});

export type RiskCheckResponse = z.infer<typeof RiskCheckResponseSchema>;
export type KillSwitchMutationResponse = z.infer<typeof KillSwitchMutationResponseSchema>;
export type RiskStatusResponse = z.infer<typeof RiskStatusResponseSchema>;
