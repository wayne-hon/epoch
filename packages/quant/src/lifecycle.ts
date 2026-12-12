/**
 * L6 strategy lifecycle (pure, no I/O).
 *
 * The state machine is the promotion path from `docs/design/quant-os.md`:
 *
 *   draft → probation → active → weighted → retired
 *
 * Rules enforced here:
 * - no skipping levels on the way up;
 * - demotion goes down one level at a time;
 * - `retired` is terminal: it cannot be revived, only superseded by a new
 *   version that starts again at `draft`;
 * - every retirement must be explained by a graveyard record, and the same
 *   failure reason cannot be re-registered for the same strategy (the whole
 *   point of a negative-knowledge base).
 *
 * Pure data in, pure data out: persistence and clocks live outside this module.
 */

export const STRATEGY_STATES = ["draft", "probation", "active", "weighted", "retired"] as const;

export type StrategyState = (typeof STRATEGY_STATES)[number];

export const STRATEGY_STATE_LABELS: Readonly<Record<StrategyState, string>> = {
  draft: "草案",
  probation: "观察期",
  active: "运行中",
  weighted: "加权",
  retired: "退役",
};

/** Allowed transitions. One level up, one level down, or retire. */
export const STRATEGY_TRANSITIONS: Readonly<Record<StrategyState, readonly StrategyState[]>> = {
  draft: ["probation", "retired"],
  probation: ["active", "retired"],
  active: ["weighted", "probation", "retired"],
  weighted: ["active", "retired"],
  retired: [],
};

export function canTransition(from: StrategyState, to: StrategyState): boolean {
  return STRATEGY_TRANSITIONS[from].includes(to);
}

export interface StrategyTransition {
  ok: boolean;
  from: StrategyState;
  to: StrategyState;
  /** Resulting state: `to` on success, `from` on rejection. */
  state: StrategyState;
  error?: string;
}

/** Apply one transition. Illegal moves return `ok: false` instead of throwing. */
export function transitionStrategy(from: StrategyState, to: StrategyState): StrategyTransition {
  if (!canTransition(from, to)) {
    return {
      ok: false,
      from,
      to,
      state: from,
      error:
        from === "retired"
          ? "退役策略不可复活，只能创建新版本（重新从 draft 开始）"
          : `非法迁移：${STRATEGY_STATE_LABELS[from]} → ${STRATEGY_STATE_LABELS[to]}`,
    };
  }
  return { ok: true, from, to, state: to };
}

export interface StrategyRecord {
  strategyId: string;
  /** Monotonic version number of this strategy family. */
  version: number;
  state: StrategyState;
}

/**
 * The only exit from `retired`: open a new version at `draft`. It keeps the
 * family id, bumps the version and deliberately forgets the old state — the new
 * version must earn its way back through every gate again.
 */
export function newStrategyVersion(previous: StrategyRecord): StrategyRecord {
  if (previous.state !== "retired") {
    throw new RangeError(`策略 ${previous.strategyId} 尚未退役，不能创建新版本`);
  }
  if (!Number.isInteger(previous.version) || previous.version < 1) {
    throw new RangeError("version 必须是 >= 1 的整数");
  }
  return {
    strategyId: previous.strategyId,
    version: previous.version + 1,
    state: "draft",
  };
}

/** Promotion gates: GATE 01 code, GATE 02 paper, GATE 03 small capital. */
export interface PromotionGates {
  /** GATE 01: out-of-sample Sharpe. Default 1.2. */
  minSharpe: number;
  /** GATE 01: Deflated Sharpe. Default 0.95. */
  minDsr: number;
  /** GATE 01: probability of backtest overfitting. Default 0.30. */
  maxPbo: number;
  /** GATE 01: net return after frictions. Default 0. */
  minNetReturn: number;
  /** GATE 02: paper-trading days. Default 60 (≈3 months). */
  minPaperDays: number;
  /** GATE 02: fill rate. Default 0.95. */
  minFillRate: number;
  /** GATE 02: realised slippage multiple of the model. Default 1.5. */
  maxSlippageMultiple: number;
  /** GATE 03: live days. Default 60. */
  minLiveDays: number;
  /** GATE 03: live drawdown multiple of the backtest. Default 1.3. */
  maxDrawdownMultiple: number;
}

/** Defaults mirror the three gates in `docs/design/quant-os.md` §3.5. */
export const DEFAULT_PROMOTION_GATES: PromotionGates = {
  minSharpe: 1.2,
  minDsr: 0.95,
  maxPbo: 0.3,
  minNetReturn: 0,
  minPaperDays: 60,
  minFillRate: 0.95,
  maxSlippageMultiple: 1.5,
  minLiveDays: 60,
  maxDrawdownMultiple: 1.3,
};

export interface StrategyMetrics {
  /** Out-of-sample Sharpe. */
  sharpe: number;
  /** Deflated Sharpe. */
  dsr: number;
  /** Probability of backtest overfitting. */
  pbo: number;
  /** Net return after frictions (decimal). */
  netReturn: number;
  /** Paper-trading days. */
  paperDays?: number | null;
  /** Paper fill rate (0–1). */
  fillRate?: number | null;
  /** Realised slippage / modelled slippage. */
  slippageMultiple?: number | null;
  /** Live trading days. */
  liveDays?: number | null;
  /** Live max drawdown as a positive decimal magnitude. */
  maxDrawdown?: number | null;
  /** Backtest max drawdown as a positive decimal magnitude. */
  backtestMaxDrawdown?: number | null;
}

export type PromotionStage = "code" | "paper" | "small-capital" | "none";

export interface GateFailure {
  code: string;
  stage: PromotionStage;
  message: string;
}

export interface PromotionDecision {
  ok: boolean;
  from: StrategyState;
  /** Target state when `ok`, otherwise the unchanged state. */
  to: StrategyState;
  stage: PromotionStage;
  failures: GateFailure[];
  reasons: string[];
}

const PROMOTION_TARGET: Readonly<Partial<Record<StrategyState, StrategyState>>> = {
  draft: "probation",
  probation: "active",
  active: "weighted",
};

function requireMetric(
  value: number | null | undefined,
  _code: string,
  stage: PromotionStage,
  message: string,
  failures: GateFailure[],
): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    failures.push({ code: "missing-metric", stage, message: `${message}：数据缺失，fail-closed` });
    return null;
  }
  return value;
}

/**
 * Decide whether a strategy can move up exactly one level.
 *
 * Always re-checks the code gates (a strategy whose OOS edge decayed should not
 * be promoted even if it passed earlier), then the stage gate: paper metrics for
 * probation → active, small-capital metrics for active → weighted. Missing
 * metrics fail the gate — GATE 02/03 cannot be passed without real fills.
 */
export function promotionDecision(
  metrics: StrategyMetrics,
  gates: Partial<PromotionGates> = {},
  from: StrategyState = "probation",
): PromotionDecision {
  const config: PromotionGates = { ...DEFAULT_PROMOTION_GATES, ...gates };
  const target = PROMOTION_TARGET[from];
  if (!target) {
    return {
      ok: false,
      from,
      to: from,
      stage: "none",
      failures: [],
      reasons: [
        from === "weighted"
          ? "已处于最高档 weighted，继续晋级只能是退役"
          : "退役策略不可晋级，只能创建新版本",
      ],
    };
  }

  const failures: GateFailure[] = [];
  const reasons: string[] = [];

  const sharpe = requireMetric(metrics.sharpe, "sharpe", "code", "样本外 Sharpe", failures);
  const dsr = requireMetric(metrics.dsr, "dsr", "code", "Deflated Sharpe", failures);
  const pbo = requireMetric(metrics.pbo, "pbo", "code", "PBO", failures);
  const netReturn = requireMetric(metrics.netReturn, "net-return", "code", "净收益", failures);
  if (sharpe !== null && sharpe < config.minSharpe) {
    failures.push({
      code: "sharpe",
      stage: "code",
      message: `样本外 Sharpe ${sharpe.toFixed(2)} < ${config.minSharpe}`,
    });
  }
  if (dsr !== null && dsr < config.minDsr) {
    failures.push({
      code: "dsr",
      stage: "code",
      message: `DSR ${dsr.toFixed(3)} < ${config.minDsr}`,
    });
  }
  if (pbo !== null && pbo > config.maxPbo) {
    failures.push({
      code: "pbo",
      stage: "code",
      message: `PBO ${pbo.toFixed(3)} > ${config.maxPbo}`,
    });
  }
  if (netReturn !== null && netReturn <= config.minNetReturn) {
    failures.push({
      code: "net-return",
      stage: "code",
      message: `净收益 ${(netReturn * 100).toFixed(2)}% 未超过 ${(config.minNetReturn * 100).toFixed(2)}%`,
    });
  }

  const stage: PromotionStage = from === "probation" ? "paper" : "small-capital";

  if (from === "probation") {
    const paperDays = requireMetric(
      metrics.paperDays,
      "paper-days",
      "paper",
      "模拟盘天数",
      failures,
    );
    const fillRate = requireMetric(metrics.fillRate, "fill-rate", "paper", "成交率", failures);
    const slippageMultiple = requireMetric(
      metrics.slippageMultiple,
      "slippage-multiple",
      "paper",
      "滑点倍数",
      failures,
    );
    if (paperDays !== null && paperDays < config.minPaperDays) {
      failures.push({
        code: "paper-days",
        stage: "paper",
        message: `模拟盘 ${paperDays} 天 < ${config.minPaperDays} 天`,
      });
    }
    if (fillRate !== null && fillRate < config.minFillRate) {
      failures.push({
        code: "fill-rate",
        stage: "paper",
        message: `成交率 ${(fillRate * 100).toFixed(1)}% < ${(config.minFillRate * 100).toFixed(0)}%`,
      });
    }
    if (slippageMultiple !== null && slippageMultiple > config.maxSlippageMultiple) {
      failures.push({
        code: "slippage-multiple",
        stage: "paper",
        message: `滑点 ${slippageMultiple.toFixed(2)}× 模型 > ${config.maxSlippageMultiple}×`,
      });
    }
  }

  if (from === "active") {
    const liveDays = requireMetric(
      metrics.liveDays,
      "live-days",
      "small-capital",
      "实盘天数",
      failures,
    );
    const maxDrawdown = requireMetric(
      metrics.maxDrawdown,
      "max-drawdown",
      "small-capital",
      "实盘最大回撤",
      failures,
    );
    const backtestMaxDrawdown = requireMetric(
      metrics.backtestMaxDrawdown,
      "backtest-max-drawdown",
      "small-capital",
      "回测最大回撤",
      failures,
    );
    if (liveDays !== null && liveDays < config.minLiveDays) {
      failures.push({
        code: "live-days",
        stage: "small-capital",
        message: `实盘 ${liveDays} 天 < ${config.minLiveDays} 天`,
      });
    }
    if (backtestMaxDrawdown !== null && backtestMaxDrawdown > 0 && maxDrawdown !== null) {
      const multiple = maxDrawdown / backtestMaxDrawdown;
      if (multiple > config.maxDrawdownMultiple) {
        failures.push({
          code: "drawdown-multiple",
          stage: "small-capital",
          message: `实盘回撤 ${(maxDrawdown * 100).toFixed(2)}% 是回测的 ${multiple.toFixed(
            2,
          )}× > ${config.maxDrawdownMultiple}×`,
        });
      }
    }
  }

  const ok = failures.length === 0;
  if (ok) {
    reasons.push(`${STRATEGY_STATE_LABELS[from]} → ${STRATEGY_STATE_LABELS[target]}：全部门槛通过`);
  } else {
    reasons.push(
      `${STRATEGY_STATE_LABELS[from]} → ${STRATEGY_STATE_LABELS[target]} 被 ${failures.length} 项门槛阻止`,
    );
  }
  return { ok, from, to: ok ? target : from, stage, failures, reasons };
}

export interface DemotionGates {
  /** Rolling / reference Sharpe below this ratio triggers demotion. Default 0.5. */
  decayRatio: number;
  /** Below this ratio the demotion is treated as halt-severity. Default 0.3. */
  haltRatio: number;
  /** Live drawdown multiple of the backtest that forces demotion. Default 1.3. */
  maxDrawdownMultiple: number;
}

/** Defaults: decay at 50%, halt at 30%, drawdown 1.3× backtest. */
export const DEFAULT_DEMOTION_GATES: DemotionGates = {
  decayRatio: 0.5,
  haltRatio: 0.3,
  maxDrawdownMultiple: 1.3,
};

export interface DemotionMetrics {
  /** Current rolling Sharpe / reference Sharpe. */
  rollingSharpeRatio?: number | null;
  /** Live max drawdown / backtest max drawdown. */
  drawdownMultiple?: number | null;
  /** False when the data pipeline broke (forces demotion regardless of P&L). */
  dataIntegrity?: boolean | null;
  /** False when execution quality is unacceptable. */
  executionQuality?: boolean | null;
}

export type DemotionSeverity = "none" | "decay" | "halt";

export interface DemotionDecision {
  ok: boolean;
  from: StrategyState;
  /** One level down; `retired` when a probation strategy has nowhere left to fall. */
  to: StrategyState;
  severity: DemotionSeverity;
  reasons: string[];
}

/**
 * Decide whether to de-weight a strategy. Demotion is one level at a time
 * (weighted → active → probation); a probation strategy that keeps failing is
 * retired. Data / execution failures demote immediately: a good return series
 * built on bad data is not a good strategy.
 */
export function demotionDecision(
  metrics: DemotionMetrics,
  gates: Partial<DemotionGates> = {},
  from: StrategyState = "weighted",
): DemotionDecision {
  const config: DemotionGates = { ...DEFAULT_DEMOTION_GATES, ...gates };
  if (
    !(config.haltRatio > 0) ||
    !(config.decayRatio > config.haltRatio) ||
    !(config.decayRatio < 1)
  ) {
    throw new RangeError("demotion 阈值必须满足 0 < haltRatio < decayRatio < 1");
  }
  if (from === "retired" || from === "draft") {
    return {
      ok: false,
      from,
      to: from,
      severity: "none",
      reasons: [from === "retired" ? "已退役，无需降档" : "草案尚未上线，无需降档"],
    };
  }

  const reasons: string[] = [];
  let severity: DemotionSeverity = "none";

  if (metrics.dataIntegrity === false) {
    severity = "halt";
    reasons.push("数据完整性失败：数据不可信时任何收益都不作数");
  }
  if (metrics.executionQuality === false) {
    severity = "halt";
    reasons.push("执行质量不合格：滑点/成交率超出可接受范围");
  }

  const ratio = metrics.rollingSharpeRatio;
  if (ratio !== null && ratio !== undefined) {
    if (!Number.isFinite(ratio)) throw new RangeError("rollingSharpeRatio 必须为有限数");
    if (ratio <= config.haltRatio && severity !== "halt") {
      severity = "halt";
      reasons.push(`滚动 Sharpe 降至参考值的 ${(ratio * 100).toFixed(1)}%（≤ 30%）`);
    } else if (ratio <= config.decayRatio && severity === "none") {
      severity = "decay";
      reasons.push(`滚动 Sharpe 降至参考值的 ${(ratio * 100).toFixed(1)}%（≤ 50%）`);
    }
  }

  const drawdownMultiple = metrics.drawdownMultiple;
  if (drawdownMultiple !== null && drawdownMultiple !== undefined) {
    if (!Number.isFinite(drawdownMultiple) || drawdownMultiple < 0) {
      throw new RangeError("drawdownMultiple 必须为非负有限数");
    }
    if (drawdownMultiple > config.maxDrawdownMultiple && severity === "none") {
      severity = "decay";
      reasons.push(
        `实盘回撤是回测的 ${drawdownMultiple.toFixed(2)}×（> ${config.maxDrawdownMultiple}×）`,
      );
    }
  }

  if (severity === "none") {
    return { ok: false, from, to: from, severity: "none", reasons: ["未触发降档条件"] };
  }

  const to: StrategyState =
    from === "weighted" ? "active" : from === "active" ? "probation" : "retired";
  reasons.push(
    to === "retired"
      ? "观察期策略继续失败，降级为退役（需登记 Graveyard）"
      : `降档：${STRATEGY_STATE_LABELS[from]} → ${STRATEGY_STATE_LABELS[to]}`,
  );
  return { ok: true, from, to, severity, reasons };
}

export type RetirementReasonCode = "data" | "logic" | "cost" | "luck";

export const RETIREMENT_REASON_LABELS: Readonly<Record<RetirementReasonCode, string>> = {
  data: "数据问题",
  logic: "逻辑错误",
  cost: "成本吃掉收益",
  luck: "只是运气",
};

export interface RetirementSignals {
  /** `false` when the data pipeline was not trustworthy. */
  dataIntegrity?: boolean | null;
  /** `false` when replication / red-team audit rejected the logic. */
  logicValidated?: boolean | null;
  /** Gross return before frictions (decimal). */
  grossReturn?: number | null;
  /** Net return after frictions (decimal). */
  netReturn?: number | null;
  /** Cost drag in bps of NAV. */
  costDragBps?: number | null;
  /** t-stat of live excess return; |t| < 1.5 is indistinguishable from noise. */
  liveTStat?: number | null;
}

export interface RetirementDecision {
  reasonCode: RetirementReasonCode;
  confidence: "high" | "medium" | "low";
  evidence: string[];
}

/**
 * Classify why a strategy failed. Priority is deliberate: a data problem
 * invalidates everything downstream, a logic error invalidates the signal, cost
 * is a real mechanism, and "luck" is the fallback when no falsifiable cause can
 * be shown. The fallback has low confidence — it is not an excuse, it is a label
 * saying "we could not prove what went wrong".
 */
export function retirementReason(signals: RetirementSignals = {}): RetirementDecision {
  const evidence: string[] = [];

  if (signals.dataIntegrity === false) {
    evidence.push("数据完整性检查失败：PIT/缺失/口径存在已知问题");
    return { reasonCode: "data", confidence: "high", evidence };
  }
  if (signals.logicValidated === false) {
    evidence.push("独立复现或红队审计否定了策略逻辑（未来函数/过拟合/成交不可行）");
    return { reasonCode: "logic", confidence: "high", evidence };
  }

  const gross = signals.grossReturn;
  const net = signals.netReturn;
  const costDrag = signals.costDragBps;
  const costAteGross =
    typeof gross === "number" && typeof net === "number" && gross > 0 && net <= 0;
  const highCostDrag =
    typeof costDrag === "number" && costDrag >= 50 && typeof net === "number" && net <= 0;
  if (costAteGross || highCostDrag) {
    if (costAteGross) {
      evidence.push(
        `毛利 ${(gross * 100).toFixed(2)}% 被成本拖累为净利 ${(net * 100).toFixed(2)}%`,
      );
    }
    if (highCostDrag) {
      evidence.push(`成本拖累 ${costDrag.toFixed(1)} bps 且净收益为负`);
    }
    return { reasonCode: "cost", confidence: "high", evidence };
  }
  if (typeof costDrag === "number" && costDrag >= 50) {
    evidence.push(`成本拖累 ${costDrag.toFixed(1)} bps，但净收益仍为正：记录为成本敏感`);
    return { reasonCode: "cost", confidence: "medium", evidence };
  }

  const tStat = signals.liveTStat;
  if (typeof tStat === "number" && Math.abs(tStat) < 1.5) {
    evidence.push(`实盘超额收益 t = ${tStat.toFixed(2)}，与 0 无显著差异，无法区分运气`);
    return { reasonCode: "luck", confidence: "medium", evidence };
  }
  evidence.push("没有可证伪的数据/逻辑/成本证据，按「运气」登记，置信度低");
  return { reasonCode: "luck", confidence: "low", evidence };
}

export interface GraveyardRecord {
  strategyId: string;
  reasonCode: RetirementReasonCode;
  /** Why the strategy died; must be concrete enough to be actionable. */
  evidence: string;
  /** ISO timestamp of retirement. */
  retiredAt: string;
}

export interface GraveyardRegistration {
  ok: boolean;
  /** Full graveyard after the call (unchanged when rejected). */
  records: GraveyardRecord[];
  /** The existing record that made this registration a duplicate. */
  duplicate: GraveyardRecord | null;
  message: string;
}

/** Stable dedupe key: one strategy may die of different causes, but not twice of the same one. */
export function graveyardKey(record: Pick<GraveyardRecord, "strategyId" | "reasonCode">): string {
  return `${record.strategyId}::${record.reasonCode}`;
}

/**
 * Register a failure. Re-registering the same (strategyId, reasonCode) pair is
 * rejected — duplicated evidence would inflate the graveyard and hide the real
 * distribution of failure modes. A different reason for the same strategy is
 * allowed (e.g. it died once of cost and a redesigned version died of data).
 */
export function registerGraveyardRecord(
  records: readonly GraveyardRecord[],
  record: GraveyardRecord,
): GraveyardRegistration {
  const strategyId = record.strategyId.trim();
  const evidence = record.evidence.trim();
  if (strategyId.length === 0) {
    return {
      ok: false,
      records: [...records],
      duplicate: null,
      message: "Graveyard 登记失败：strategyId 不能为空",
    };
  }
  if (evidence.length === 0) {
    return {
      ok: false,
      records: [...records],
      duplicate: null,
      message: "Graveyard 登记失败：evidence 不能为空",
    };
  }
  if (!Number.isFinite(Date.parse(record.retiredAt))) {
    return {
      ok: false,
      records: [...records],
      duplicate: null,
      message: `Graveyard 登记失败：retiredAt 不是有效 ISO 时间（${record.retiredAt}）`,
    };
  }

  const key = graveyardKey(record);
  const duplicate = records.find((existing) => graveyardKey(existing) === key) ?? null;
  if (duplicate) {
    return {
      ok: false,
      records: [...records],
      duplicate,
      message: `同一策略「${strategyId}」的失败原因「${RETIREMENT_REASON_LABELS[record.reasonCode]}」已登记，不重复记录`,
    };
  }

  return {
    ok: true,
    records: [...records, { ...record, strategyId, evidence }],
    duplicate: null,
    message: `已登记 ${strategyId}：${RETIREMENT_REASON_LABELS[record.reasonCode]}`,
  };
}

/** All failures for one strategy, in registration order. */
export function graveyardFor(
  records: readonly GraveyardRecord[],
  strategyId: string,
): GraveyardRecord[] {
  return records.filter((record) => record.strategyId === strategyId);
}
