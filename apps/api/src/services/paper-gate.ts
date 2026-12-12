import type { Db } from "@epoch/db";
import {
  appendAudit,
  getPaperAccount,
  getStrategy,
  InvalidStrategyTransitionError,
  listPaperFills,
  listRecentPaperNav,
  type PaperAccount,
  type PaperFill,
  type PaperNavPoint,
  type StrategyGateRecord,
  StrategyNotFoundError,
  type StrategyState,
  transitionStrategy,
  upsertStrategyGate,
} from "@epoch/db";
import {
  evaluatePaperGate,
  type PaperFillObservation,
  type PaperGateMode,
  type PaperGateResult,
  type PaperNavObservation,
} from "@epoch/quant";
import { HttpError, unprocessable } from "../lib/errors";

/**
 * GATE 02/03 application: evaluate a paper book, persist the verdict, and — only
 * when the operator asks and the verdict passed — promote the strategy.
 *
 * This module is the bridge that was missing between three pieces that already
 * existed in isolation:
 *
 * 1. `@epoch/quant`'s `evaluatePaperGate` (pure judge of the evidence),
 * 2. `paper_accounts` / `paper_nav` / `paper_fills` (the lived evidence),
 * 3. `strategy_state` (the lifecycle the gate is supposed to move).
 *
 * The rules encoded here are deliberately narrow:
 *
 * - **Promotion is explicit, never automatic.** `applyTransition: false` (the
 *   default) stores the verdict only. This keeps "the book passed" separate from
 *   "the strategy was promoted", which is the audit trail an operator needs.
 * - **Only upward moves**, and only from the one state each gate guards:
 *   GATE 02 promotes `probation → active`, GATE 03 promotes `active → weighted`.
 *   Every other current state is a 422, not a silent skip.
 * - **No demotion.** A failed/short book stores a `failed`/`pending` verdict and
 *   changes nothing. De-risking is a separate, deliberate transition (the
 *   lifecycle API already exposes it); a gate evaluation must not quietly
 *   downgrade a live strategy.
 * - **A verdict is evidence even when the promotion is rejected.** The record is
 *   written before the transition is attempted, so a 422 still leaves behind
 *   "this gate passed at time T, and the promotion was refused" in the ledger.
 */

/** NAV window GATE 02/03 is evaluated over, matching the detail endpoint. */
export const PAPER_GATE_RECENT_DAYS = 60;

/**
 * The one promotion each gate authorises.
 *
 * `paper` (GATE 02) takes a strategy out of paper trading; `small_capital`
 * (GATE 03) admits a live-but-small strategy to a weighted allocation. There is
 * intentionally no mapping for any other gate or direction.
 */
export const PAPER_GATE_PROMOTIONS = {
  paper: { from: "probation", to: "active" },
  small_capital: { from: "active", to: "weighted" },
} as const satisfies Record<PaperGateMode, { from: StrategyState; to: StrategyState }>;

/** Evidence read for a gate evaluation (the same rows the detail endpoint shows). */
export interface PaperGateEvidence {
  /** Daily NAV observations, oldest first. */
  nav: PaperNavPoint[];
  /** Fills inside the NAV window, oldest first. */
  fills: PaperFill[];
  navSeries: PaperNavObservation[];
  fillObservations: PaperFillObservation[];
}

export interface PaperGateEvaluations {
  paper: PaperGateResult;
  smallCapital: PaperGateResult;
}

export interface ApplyPaperGateOptions {
  /** Which promotion gate to evaluate; defaults to GATE 02 (`paper`). */
  gate?: PaperGateMode;
  /** Move the strategy when (and only when) the verdict is `passed`. */
  applyTransition?: boolean;
  /** Actor for the `paper.gate` audit entry (the logged-in user, if any). */
  actorId?: string | null;
  /** Request id for the `paper.gate` audit entry. */
  requestId?: string | null;
  /** Injectable clock (tests); defaults to now. */
  now?: Date;
}

export interface ApplyPaperGateResult {
  /** The persisted verdict. */
  record: StrategyGateRecord;
  /** The fresh evaluation the record was built from. */
  evaluation: PaperGateResult;
  /** The state move performed, or null when none was requested/necessary. */
  transition: { from: StrategyState; to: StrategyState } | null;
}

/* -------------------------------------------------------------------------- */
/* Evidence                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Reads the exact window GATE 02/03 is judged on.
 *
 * The window is the last 60 NAV observations plus the fills inside their date
 * range: bounding fills by the window stops a fill recorded after the latest
 * close from leaking into a completed evidence window (the same rule the detail
 * endpoint uses, which is why both go through this function).
 */
export async function loadPaperGateEvidence(db: Db, accountId: string): Promise<PaperGateEvidence> {
  const nav = await listRecentPaperNav(db, accountId, PAPER_GATE_RECENT_DAYS);
  const windowStart = nav[0]?.date;
  const windowEnd = nav[nav.length - 1]?.date;
  const fills = await listPaperFills(db, accountId, {
    ...(windowStart ? { from: windowStart } : {}),
    ...(windowEnd ? { to: windowEnd } : {}),
    limit: 5_000,
  });

  return {
    nav,
    fills,
    navSeries: nav.map((point) => ({ date: point.date, nav: point.nav })),
    fillObservations: fills.map((fill) => ({ date: fill.date, notional: fill.notional })),
  };
}

/** Evaluates both promotion gates from one evidence read (pure wrapper). */
export function evaluatePaperGates(evidence: PaperGateEvidence): PaperGateEvaluations {
  return {
    paper: evaluatePaperGate({
      navSeries: evidence.navSeries,
      fills: evidence.fillObservations,
      gate: "paper",
    }),
    smallCapital: evaluatePaperGate({
      navSeries: evidence.navSeries,
      fills: evidence.fillObservations,
      gate: "small_capital",
    }),
  };
}

/* -------------------------------------------------------------------------- */
/* Apply                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Applies one gate: evaluates the account's evidence, persists the verdict and
 * optionally promotes the strategy.
 *
 * Returns `null` when the account does not exist (the HTTP layer's 404). Throws
 * a 422 `HttpError` when a promotion was requested but is not legal:
 *
 * - the verdict is not `passed` (nothing is demoted — the message says so);
 * - the strategy has no lifecycle row to move;
 * - the current state is not the gate's guarded origin (including "already
 *   promoted": repeating the call is reported, not silently accepted).
 */
export async function applyPaperGate(
  db: Db,
  accountId: string,
  options: ApplyPaperGateOptions = {},
): Promise<ApplyPaperGateResult | null> {
  const account = await getPaperAccount(db, accountId);
  if (!account) return null;

  const gate: PaperGateMode = options.gate ?? "paper";
  const evidence = await loadPaperGateEvidence(db, accountId);
  const evaluation = evaluatePaperGate({
    navSeries: evidence.navSeries,
    fills: evidence.fillObservations,
    gate,
  });

  const record = await upsertStrategyGate(db, {
    accountId,
    gate,
    status: evaluation.status,
    metrics: evaluation.metrics,
    checks: evaluation.checks,
    reasons: evaluation.reasons,
    ...(options.now ? { evaluatedAt: options.now } : {}),
  });
  // The account existed a moment ago; losing it now is a race worth a 404.
  if (!record) return null;

  // Evaluate the promotion separately from the verdict: a refused promotion is
  // still an attempted promotion, so it is audited below and then surfaced as a
  // 422 — the stored verdict is not rolled back with it.
  let transition: { from: StrategyState; to: StrategyState } | null = null;
  let promotionError: unknown = null;
  if (options.applyTransition) {
    try {
      transition = await promote(db, account, gate, evaluation);
    } catch (error) {
      promotionError = error;
    }
  }

  await appendAudit(db, {
    actorId: options.actorId ?? null,
    action: "paper.gate",
    entity: "paper_account",
    entityId: accountId,
    requestId: options.requestId ?? null,
    payload: {
      accountId,
      strategyId: account.strategyId,
      gate,
      status: evaluation.status,
      recordId: record.id,
      evaluatedDay: record.evaluatedDay,
      days: evaluation.metrics.days,
      promotionRequested: options.applyTransition === true,
      transition: transition ? { from: transition.from, to: transition.to } : null,
      promotionRefused: promotionError
        ? {
            status: promotionError instanceof HttpError ? promotionError.status : 500,
            message:
              promotionError instanceof Error ? promotionError.message : String(promotionError),
          }
        : null,
      reasons: evaluation.reasons,
    },
  });

  if (promotionError) throw promotionError;
  return { record, evaluation, transition };
}

/**
 * Performs the one legal promotion for `gate`, or throws a 422.
 *
 * The transition itself is validated transactionally by `transitionStrategy`;
 * this wrapper only turns its domain errors into API errors with the expected
 * origin in the message, so an operator sees "probation → active expected, found
 * draft" instead of a bare state-machine error.
 */
async function promote(
  db: Db,
  account: PaperAccount,
  gate: PaperGateMode,
  evaluation: PaperGateResult,
): Promise<{ from: StrategyState; to: StrategyState }> {
  const promotion = PAPER_GATE_PROMOTIONS[gate];

  if (evaluation.status !== "passed") {
    throw unprocessable(
      `Gate ${gate} is ${evaluation.status}; promotion requires a passed gate and never demotes`,
      { gate, status: evaluation.status, reasons: evaluation.reasons },
    );
  }

  // Read first for a precise error; the write re-validates inside its own
  // transaction, so a concurrent transition still loses safely.
  const current = await getStrategy(db, account.strategyId);
  if (!current) {
    throw unprocessable(
      `Strategy "${account.strategyId}" has no lifecycle state; register it at "${promotion.from}" before promoting`,
      { strategyId: account.strategyId, expectedFrom: promotion.from, to: promotion.to },
    );
  }
  if (current.state !== promotion.from) {
    throw unprocessable(
      `Cannot promote GATE ${gate === "paper" ? "02" : "03"}: strategy "${account.strategyId}" is "${current.state}", expected "${promotion.from}"`,
      {
        strategyId: account.strategyId,
        current: current.state,
        expectedFrom: promotion.from,
        to: promotion.to,
      },
    );
  }

  try {
    const lifecycle = await transitionStrategy(db, account.strategyId, promotion.to, {
      reason: `GATE ${gate === "paper" ? "02" : "03"} passed on paper account ${account.id}`,
    });
    return { from: promotion.from, to: lifecycle.state };
  } catch (error) {
    if (error instanceof InvalidStrategyTransitionError || error instanceof StrategyNotFoundError) {
      throw unprocessable(
        `Strategy "${account.strategyId}" cannot be promoted to "${promotion.to}"`,
        {
          strategyId: account.strategyId,
          expectedFrom: promotion.from,
          to: promotion.to,
        },
      );
    }
    throw error;
  }
}
