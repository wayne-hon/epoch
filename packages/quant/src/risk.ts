/**
 * L4 hard risk constraints (pure, no I/O).
 *
 * These are the execution-layer limits and circuit breakers from
 * `docs/design/quant-os.md` §3.6. Agents may read them but must not rewrite them at
 * runtime: overrides belong in versioned config reviewed by a human.
 *
 * Units: every ratio is a **decimal fraction** (`0.05` = 5% of NAV), never a
 * percent number. `dailyPnlPct` / `drawdownPct` are signed decimals for P&L and
 * positive magnitudes for drawdown. All functions are deterministic and do not
 * mutate their inputs.
 */

/** A long position snapshot valued in CNY. Shorts are carried separately. */
export interface PositionSnapshot {
  symbol: string;
  sector: string;
  /** Mark-to-market value in CNY; must be finite and >= 0. */
  marketValue: number;
}

/** The hard limits. Defaults match the A-share playbook. */
export interface RiskLimitConfig {
  /** Max single-name weight of NAV. Default 0.05. */
  maxSingleNameWeight: number;
  /** Max sector weight of NAV. Default 0.15. */
  maxSectorWeight: number;
  /** Max absolute net exposure (long − short) as a share of NAV. Default 0.20. */
  maxNetExposure: number;
  /** Float-noise tolerance, in ratio units. Default 1e-9. */
  tolerance: number;
}

/** Defaults: single name ≤ 5% NAV, sector ≤ 15%, net exposure ≤ ±20%. */
export const DEFAULT_RISK_LIMITS: RiskLimitConfig = {
  maxSingleNameWeight: 0.05,
  maxSectorWeight: 0.15,
  maxNetExposure: 0.2,
  tolerance: 1e-9,
};

export type RiskViolationCode =
  | "invalid-input"
  | "single-name-limit"
  | "sector-limit"
  | "net-exposure-limit";

export interface RiskViolation {
  code: RiskViolationCode;
  /** Human-readable, includes the measured value and the limit. */
  message: string;
  /** Measured exposure as a decimal fraction of NAV (when applicable). */
  value?: number;
  /** Limit that was breached, as a decimal fraction of NAV. */
  limit?: number;
  symbol?: string;
  sector?: string;
}

export interface RiskCheckInput {
  positions: readonly PositionSnapshot[];
  /** Net asset value in CNY. Must be > 0 for ratios to be meaningful. */
  nav: number;
  /**
   * Net exposure as a decimal fraction of NAV (negative = net short).
   * Defaults to the signed sum of `positions` / NAV.
   */
  netExposurePct?: number | null;
  /**
   * Authoritative sector exposure map (decimal fraction of NAV) when a
   * position-level ledger is unavailable. When omitted, sectors are aggregated
   * from `positions`.
   */
  sectorExposure?: Readonly<Record<string, number>> | null;
}

export interface RiskCheckResult {
  ok: boolean;
  violations: RiskViolation[];
  /** Net exposure actually checked, or `null` when NAV was invalid. */
  netExposurePct: number | null;
  /** Sector weights actually checked, keyed by sector. */
  sectorExposurePct: Readonly<Record<string, number>>;
}

function formatPct(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

/**
 * Check a portfolio snapshot against the hard limits.
 *
 * Fail-closed: a non-positive / non-finite NAV or a malformed position produces
 * an `invalid-input` violation instead of silently skipping the check, so the
 * caller cannot trade on a corrupt snapshot.
 */
export function checkRiskLimits(
  input: RiskCheckInput,
  limits: Partial<RiskLimitConfig> = {},
): RiskCheckResult {
  const config: RiskLimitConfig = { ...DEFAULT_RISK_LIMITS, ...limits };
  const violations: RiskViolation[] = [];

  if (!Number.isFinite(input.nav) || input.nav <= 0) {
    violations.push({
      code: "invalid-input",
      message: `NAV 必须为正数（收到 ${input.nav}）`,
    });
    return { ok: false, violations, netExposurePct: null, sectorExposurePct: {} };
  }

  const nav = input.nav;
  const sectorTotals = new Map<string, number>();
  let signedValue = 0;

  for (const position of input.positions) {
    if (!Number.isFinite(position.marketValue)) {
      violations.push({
        code: "invalid-input",
        symbol: position.symbol,
        message: `持仓 ${position.symbol} 的市值非有限数（收到 ${position.marketValue}）`,
      });
      continue;
    }
    if (position.marketValue < 0) {
      violations.push({
        code: "invalid-input",
        symbol: position.symbol,
        message: `持仓 ${position.symbol} 的市值不得为负（空头请显式建模）`,
        value: position.marketValue,
      });
      continue;
    }
    signedValue += position.marketValue;
    const weight = position.marketValue / nav;
    if (weight > config.maxSingleNameWeight + config.tolerance) {
      violations.push({
        code: "single-name-limit",
        symbol: position.symbol,
        value: weight,
        limit: config.maxSingleNameWeight,
        message: `单票 ${position.symbol} 权重 ${formatPct(weight)} 超过上限 ${formatPct(
          config.maxSingleNameWeight,
        )}`,
      });
    }
    const sector = position.sector || "unknown";
    sectorTotals.set(sector, (sectorTotals.get(sector) ?? 0) + weight);
  }

  let sectorExposurePct: Record<string, number> = {};
  if (input.sectorExposure) {
    for (const [sector, weight] of Object.entries(input.sectorExposure)) {
      if (!Number.isFinite(weight)) {
        violations.push({
          code: "invalid-input",
          sector,
          message: `行业 ${sector} 的敞口非有限数（收到 ${weight}）`,
        });
        continue;
      }
      sectorExposurePct[sector] = weight;
    }
  } else {
    sectorExposurePct = Object.fromEntries(
      [...sectorTotals.entries()].map(([sector, weight]) => [sector, weight]),
    );
  }

  for (const [sector, weight] of Object.entries(sectorExposurePct)) {
    if (Math.abs(weight) > config.maxSectorWeight + config.tolerance) {
      violations.push({
        code: "sector-limit",
        sector,
        value: Math.abs(weight),
        limit: config.maxSectorWeight,
        message: `行业 ${sector} 敞口 ${formatPct(Math.abs(weight))} 超过上限 ${formatPct(
          config.maxSectorWeight,
        )}`,
      });
    }
  }

  const netExposurePct =
    input.netExposurePct === undefined || input.netExposurePct === null
      ? signedValue / nav
      : input.netExposurePct;
  if (!Number.isFinite(netExposurePct)) {
    violations.push({
      code: "invalid-input",
      message: `净敞口非有限数（收到 ${netExposurePct}）`,
    });
  } else if (Math.abs(netExposurePct) > config.maxNetExposure + config.tolerance) {
    violations.push({
      code: "net-exposure-limit",
      value: Math.abs(netExposurePct),
      limit: config.maxNetExposure,
      message: `净敞口 ${formatPct(Math.abs(netExposurePct))} 超过上限 ${formatPct(
        config.maxNetExposure,
      )}`,
    });
  }

  return {
    ok: violations.length === 0,
    violations,
    netExposurePct: Number.isFinite(netExposurePct) ? netExposurePct : null,
    sectorExposurePct,
  };
}

/** Circuit-breaker thresholds. Losses are positive magnitudes. Defaults: 2/3/10/20. */
export interface CircuitBreakerRules {
  /** Daily loss that stops new entries. Default 0.02 (2%). */
  stopNewDailyLossPct: number;
  /** Daily loss that halts all trading. Default 0.03 (3%). */
  haltDailyLossPct: number;
  /** Drawdown that halves the book. Default 0.10 (10%). */
  halveDrawdownPct: number;
  /** Drawdown that liquidates the book. Default 0.20 (20%). */
  liquidateDrawdownPct: number;
}

/** Defaults from the playbook: -2% stop new, -3% halt, 10% halve, 20% liquidate. */
export const DEFAULT_CIRCUIT_BREAKER_RULES: CircuitBreakerRules = {
  stopNewDailyLossPct: 0.02,
  haltDailyLossPct: 0.03,
  halveDrawdownPct: 0.1,
  liquidateDrawdownPct: 0.2,
};

export type CircuitBreakerAction = "stop-new" | "halve" | "liquidate";

export interface CircuitBreakerInput {
  /** Signed daily P&L as a decimal fraction of NAV (negative = loss). */
  dailyPnlPct: number;
  /** Drawdown from the high-water mark as a positive decimal magnitude. */
  drawdownPct: number;
}

export interface CircuitBreakerResult {
  /** True when trading must stop entirely (daily halt or drawdown liquidation). */
  halted: boolean;
  /** Ordered escalation plan. `liquidate` supersedes `halve`. */
  actions: CircuitBreakerAction[];
  reasons: string[];
  dailyPnlPct: number;
  drawdownPct: number;
}

/**
 * Evaluate the circuit breakers.
 *
 * Mapping (documented so the report can be audited line by line):
 * - daily loss ≥ 2%        → `stop-new` (no new positions; exits allowed)
 * - daily loss ≥ 3%        → `halted` (all order flow suspended)
 * - drawdown ≥ 10%         → `halve` (cut the book by 50%)
 * - drawdown ≥ 20%         → `liquidate` (also sets `halted`)
 *
 * At the 20% line `liquidate` subsumes `halve`, so only the strongest action is
 * returned. Throws `RangeError` for non-finite inputs or inconsistent rules
 * rather than guessing.
 */
export function evaluateCircuitBreakers(
  input: CircuitBreakerInput,
  rules: Partial<CircuitBreakerRules> = {},
): CircuitBreakerResult {
  const config: CircuitBreakerRules = { ...DEFAULT_CIRCUIT_BREAKER_RULES, ...rules };
  if (
    !Number.isFinite(input.dailyPnlPct) ||
    !Number.isFinite(input.drawdownPct) ||
    input.drawdownPct < 0
  ) {
    throw new RangeError("日盈亏必须为有限数，回撤必须为非负有限数（0.1 表示 10%）");
  }
  if (
    !(config.stopNewDailyLossPct > 0) ||
    !(config.haltDailyLossPct > config.stopNewDailyLossPct) ||
    !(config.halveDrawdownPct > 0) ||
    !(config.liquidateDrawdownPct > config.halveDrawdownPct)
  ) {
    throw new RangeError("断路器阈值必须满足 0 < 停新 < 全停 且 0 < 减半 < 清仓");
  }

  const dailyLoss = Math.max(0, -input.dailyPnlPct);
  const actions: CircuitBreakerAction[] = [];
  const reasons: string[] = [];
  let halted = false;

  if (dailyLoss >= config.stopNewDailyLossPct) {
    actions.push("stop-new");
    reasons.push(
      `日亏 ${formatPct(dailyLoss)} 达到停新仓阈值 ${formatPct(config.stopNewDailyLossPct)}`,
    );
  }
  if (dailyLoss >= config.haltDailyLossPct) {
    halted = true;
    reasons.push(`日亏 ${formatPct(dailyLoss)} 达到全停阈值 ${formatPct(config.haltDailyLossPct)}`);
  }

  if (input.drawdownPct >= config.liquidateDrawdownPct) {
    actions.push("liquidate");
    halted = true;
    reasons.push(
      `回撤 ${formatPct(input.drawdownPct)} 达到清仓阈值 ${formatPct(config.liquidateDrawdownPct)}`,
    );
  } else if (input.drawdownPct >= config.halveDrawdownPct) {
    actions.push("halve");
    reasons.push(
      `回撤 ${formatPct(input.drawdownPct)} 达到减半阈值 ${formatPct(config.halveDrawdownPct)}`,
    );
  }

  return {
    halted,
    actions,
    reasons,
    dailyPnlPct: input.dailyPnlPct,
    drawdownPct: input.drawdownPct,
  };
}

export type KillSwitchState = "armed" | "frozen";

export interface KillSwitchTrigger {
  source: "manual" | "auto";
  /** Short machine-readable code, e.g. `drawdown` / `data-gap`. */
  code: string;
  detail?: string;
}

export interface KillSwitchInput {
  /** Human pressed the button. */
  manual?: boolean;
  /** Any automatic trigger that fired this tick. */
  autoTriggers?: readonly (string | { code: string; detail?: string })[];
  /** Previous state; defaults to `armed`. */
  state?: KillSwitchState;
  /**
   * Explicit human reset. The operator name is required and must not be an
   * agent identity (`agent` / `auto`), which is how the "Agent 不可重置"
   * constraint is enforced at the boundary.
   */
  reset?: { by: string } | null;
}

export interface KillSwitchResult {
  state: KillSwitchState;
  frozen: boolean;
  /** A frozen switch stays frozen until a valid human reset. */
  requiresManualReset: boolean;
  triggers: KillSwitchTrigger[];
  resetBy: string | null;
  reasons: string[];
  /** Whether this call changed the state. */
  changed: boolean;
}

const NON_HUMAN_OPERATORS = new Set(["agent", "auto", "system"]);

function normaliseTriggers(autoTriggers: KillSwitchInput["autoTriggers"]): KillSwitchTrigger[] {
  const triggers: KillSwitchTrigger[] = [];
  for (const trigger of autoTriggers ?? []) {
    if (typeof trigger === "string") {
      if (trigger.trim().length === 0) continue;
      triggers.push({ source: "auto", code: trigger });
    } else if (trigger.code.trim().length > 0) {
      triggers.push({ source: "auto", code: trigger.code, detail: trigger.detail });
    }
  }
  return triggers;
}

/**
 * Kill-switch state machine: either source (manual or any automatic trigger)
 * freezes it; only an explicit named human reset restores it. Frozen is sticky:
 * clearing the triggers does not re-arm, which is the whole point of a kill
 * switch and prevents an agent from "fixing" it by waiting one tick.
 */
export function killSwitch(input: KillSwitchInput = {}): KillSwitchResult {
  const state: KillSwitchState = input.state ?? "armed";
  const triggers = normaliseTriggers(input.autoTriggers);
  const reasons: string[] = [];
  const manual = input.manual === true;
  if (manual) triggers.unshift({ source: "manual", code: "manual" });

  const resetBy = input.reset?.by?.trim() ?? "";
  const wantsReset = resetBy.length > 0;

  if (state === "frozen") {
    if (triggers.length > 0) {
      return {
        state: "frozen",
        frozen: true,
        requiresManualReset: true,
        triggers,
        resetBy: null,
        reasons: ["已有触发信号，禁止复位；必须先排查并清除触发原因"],
        changed: false,
      };
    }
    if (!wantsReset) {
      return {
        state: "frozen",
        frozen: true,
        requiresManualReset: true,
        triggers: [],
        resetBy: null,
        reasons: ["KILL SWITCH 已冻结，等待人工显式复位"],
        changed: false,
      };
    }
    if (NON_HUMAN_OPERATORS.has(resetBy.toLowerCase())) {
      return {
        state: "frozen",
        frozen: true,
        requiresManualReset: true,
        triggers: [],
        resetBy: null,
        reasons: [`拒绝由「${resetBy}」复位：KILL SWITCH 只接受人类操作员复位`],
        changed: false,
      };
    }
    return {
      state: "armed",
      frozen: false,
      requiresManualReset: false,
      triggers: [],
      resetBy,
      reasons: [`人工复位：${resetBy}`],
      changed: true,
    };
  }

  if (triggers.length > 0) {
    reasons.push(`KILL SWITCH 冻结：${triggers.map((trigger) => trigger.code).join("、")}`);
    if (wantsReset) {
      reasons.push("同一轮仍有触发信号，复位被忽略（fail-closed）");
    }
    return {
      state: "frozen",
      frozen: true,
      requiresManualReset: true,
      triggers,
      resetBy: null,
      reasons,
      changed: true,
    };
  }

  reasons.push(wantsReset ? "复位被忽略：当前未冻结" : "KILL SWITCH 处于待命状态");
  return {
    state: "armed",
    frozen: false,
    requiresManualReset: false,
    triggers: [],
    resetBy: null,
    reasons,
    changed: false,
  };
}

/** Fresh, armed kill switch. */
export function createKillSwitch(): KillSwitchResult {
  return {
    state: "armed",
    frozen: false,
    requiresManualReset: false,
    triggers: [],
    resetBy: null,
    reasons: ["KILL SWITCH 处于待命状态"],
    changed: false,
  };
}
