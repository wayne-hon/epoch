/**
 * Circuit-breaker thresholds shown on `/risk`.
 *
 * They are **copied** from `@epoch/quant`'s `DEFAULT_CIRCUIT_BREAKER_RULES`
 * instead of imported: the web client only transpiles the workspace packages
 * listed in `next.config.ts`'s `transpilePackages`, so a value import of the
 * engine would make the client bundle depend on a config change outside this
 * page's scope. `circuit-breakers.test.ts` asserts the numbers still equal the
 * engine's constants, so the copy cannot drift silently — a threshold change in
 * the engine fails this app's test suite instead of quietly misreporting the
 * rules the `/check` endpoint applies.
 *
 * Units are decimal fractions (`0.02` = 2%), the same as every risk ratio on the
 * wire.
 */
export const CIRCUIT_BREAKER_THRESHOLDS = {
  /** Daily loss at/above this → `stop-new` (no new positions). */
  stopNewDailyLossPct: 0.02,
  /** Daily loss at/above this → `halted` (all order flow suspended). */
  haltDailyLossPct: 0.03,
  /** Drawdown at/above this → `halve` (cut the book by 50%). */
  halveDrawdownPct: 0.1,
  /** Drawdown at/above this → `liquidate` (and `halted`). */
  liquidateDrawdownPct: 0.2,
} as const;
