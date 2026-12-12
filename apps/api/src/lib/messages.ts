import type { Locale } from "./i18n";

/**
 * Bilingual error copy for the API, keyed by the stable machine `code`.
 *
 * The `code` is the contract and never changes with the language; only
 * `message` is translated. Every entry must provide both `zh` and `en` — the
 * maintenance rule lives in `docs/subsystems/api-i18n.md`.
 *
 * Interpolation is `{name}` strings, filled from `HttpError.details` (and from
 * a few request-scoped values the HTTP layer passes explicitly). Unknown codes,
 * unknown placeholders and codes missing from the table fall back to the
 * call-site message, which is the English source text.
 */
export interface ErrorMessageTemplate {
  zh: string;
  en: string;
  /**
   * The call-site message carries request-specific data (an instrument id, a
   * reason, a failed precondition). Localized templates then end with
   * `{detail}` so the data is preserved verbatim instead of being dropped.
   * Data is not translated: it is an identifier or a caller-supplied reason.
   */
  keepDetail?: boolean;
}

export type MessageParams = Record<string, string | number | undefined>;

export const ERROR_MESSAGES: Record<string, ErrorMessageTemplate> = {
  UNAUTHORIZED: {
    zh: "请登录后继续。",
    en: "Sign in to continue.",
  },
  FORBIDDEN: {
    zh: "你没有访问该资源的权限。",
    en: "You do not have access to this resource.",
  },
  FORBIDDEN_ROLE: {
    zh: '该操作需要 "{required}" 或更高角色；当前用户角色为 "{actual}"。',
    en: 'This operation requires the "{required}" role or higher; the current user has the "{actual}" role.',
  },
  NOT_FOUND: {
    zh: "请求的资源不存在：{detail}",
    en: "The requested resource was not found: {detail}",
    keepDetail: true,
  },
  BAD_REQUEST: {
    zh: "请求无效：{detail}",
    en: "Bad request: {detail}",
    keepDetail: true,
  },
  UNPROCESSABLE_ENTITY: {
    zh: "请求无法处理：{detail}",
    en: "The request could not be processed: {detail}",
    keepDetail: true,
  },
  VALIDATION_ERROR: {
    zh: "请求校验失败。",
    en: "Request validation failed.",
  },
  HTTP_ERROR: {
    zh: "请求无法处理。",
    en: "The request could not be processed.",
  },
  RATE_LIMITED: {
    zh: "请求过于频繁，请稍后重试。",
    en: "Too many requests. Try again shortly.",
  },
  BUDGET_EXCEEDED: {
    zh: "本次会话的 token 预算已用尽：已使用 {used}/{limit}，剩余 {remaining}，本次请求 {requested}。请提高 AGENT_TOKEN_BUDGET 或开启新会话。",
    en: "Token budget exhausted for this session: {used} of {limit} tokens used (remaining {remaining}, requested {requested}). Raise AGENT_TOKEN_BUDGET or start a new session.",
  },
  KILL_SWITCH_ACTIVE: {
    // The paper guard already composes a Chinese message that includes the
    // freeze reason; `{detail}` keeps that reason verbatim (see docs).
    zh: "{detail}",
    en: "The KILL SWITCH is active; paper writes are rejected.",
    keepDetail: true,
  },
  PROBE_IN_PROGRESS: {
    zh: "数据源探针扫描正在运行，请在其结束后重试。",
    en: "A datasource probe sweep is already running; retry after it finishes.",
  },
  UNSUPPORTED_MARKET: {
    zh: "该市场不支持此操作。",
    en: "This operation is not supported for the requested market.",
  },
  UNKNOWN_MARKET: {
    zh: "未知的市场。",
    en: "Unknown market.",
  },
  AGENT_IDLE: {
    zh: "Agent 当前未运行；请发送提示词启动运行。",
    en: "The agent is not running; send a prompt instead.",
  },
  AGENT_BUSY: {
    zh: "Agent 正在运行，无法压缩上下文。",
    en: "Cannot compact while the agent is running.",
  },
  AGENT_DISABLED: {
    zh: "Agent 运行时未配置。请配置模型 provider（AGENT_PROVIDER；使用真实模型时还需 AGENT_API_KEY）后再使用 Agent 与研究团队。",
    en: "Agent runtime is not configured. Configure a provider (AGENT_PROVIDER, and AGENT_API_KEY for a real model) to use the agent and the research team.",
  },
  AGENT_TEAM_NOT_CONFIGURED: {
    zh: "研究团队需要真实模型 provider：请设置 AGENT_PROVIDER=openai 与 AGENT_API_KEY。演示 provider 仅用于开发与测试环境。",
    en: "Team runs require a real model provider: set AGENT_PROVIDER=openai and AGENT_API_KEY. The demo provider is only available in development and tests.",
  },
  INTERNAL_SERVER_ERROR: {
    zh: "服务器内部错误，请稍后重试。",
    en: "Unexpected server error.",
  },
};

/* -------------------------------------------------------------------------- */
/* Note / warning / caveat copy                                                */
/* -------------------------------------------------------------------------- */

/**
 * One localized explanatory string returned in a response envelope (`note`,
 * `warnings[]`, `method.caveats[]`). Unlike errors there is no machine `code`
 * in the payload, so the catalog key is semantic (`analytics.noBenchmark`) and
 * lives only in the service layer — the wire contract stays `string[]`.
 */
export interface NoteMessageTemplate {
  zh: string;
  en: string;
}

/**
 * Bilingual copy for the analytics / validation / portfolio-derivation notes.
 *
 * Services receive the request `locale` explicitly and render through
 * {@link t}; they never read the Hono context. `zh` is the default at every
 * call site so existing behaviour (and the tests that assert Chinese copy) is
 * unchanged. Every entry must provide both languages and the same
 * `{placeholder}` set — `i18n.test.ts` enforces both rules. The maintenance
 * rule lives in `docs/subsystems/api-i18n.md`.
 */
export const NOTE_MESSAGES = {
  /* --- Shared list copy -------------------------------------------------- */
  "analytics.symbols.none": {
    zh: "无",
    en: "none",
  },

  /* --- Analytics: approximate Brinson caveats ---------------------------- */
  "analytics.caveat.benchmarkWeights": {
    zh: "基准（index）没有成分股权重：各持仓的 benchmarkWeight 用等权代理 1/参与分解的持仓数，现金段为 0。",
    en: "The index has no constituent weights: each holding's benchmarkWeight uses the equal-weight proxy 1/(number of decomposed holdings), and the cash segment gets 0.",
  },
  "analytics.caveat.symbolLevel": {
    zh: "没有行业分类，也不构造板块收益：分解停在个券级，所有持仓段的 benchmarkReturn 统一取基准指数区间收益。",
    en: "No industry classification exists and no sector returns are constructed: the decomposition stops at the symbol level, and every holding segment's benchmarkReturn uses the index's window return.",
  },
  "analytics.caveat.snapshotWeights": {
    zh: "组合权重取最新组合快照的权重（缺 weight 时用 marketValue / snapshot.nav），不是区间期初权重；快照越晚，权重漂移越可能进入 residual。",
    en: "Portfolio weights come from the latest portfolio snapshot (marketValue / snapshot.nav when weight is absent), not the weights at the start of the window; the later the snapshot, the more weight drift can enter residual.",
  },
  "analytics.caveat.cashSleeve": {
    zh: "现金单列为 CASH 段：组合可以持现金、基准满仓，因此 allocation 近似包含现金拖累。",
    en: "Cash is reported as its own CASH segment: the portfolio may hold cash while the benchmark is fully invested, so allocation approximately includes the cash drag.",
  },
  "analytics.caveat.residual": {
    zh: "residual = 净值区间收益 − (allocation + selection + interaction)；缺失权重或价格时为 null（部分分解不对账到净值）。",
    en: "residual = NAV window return − (allocation + selection + interaction); it is null when a weight or price is missing (a partial decomposition is not reconciled to NAV).",
  },

  /* --- Analytics: attribution notes / warnings --------------------------- */
  "analytics.attribution.shortNav": {
    zh: "paper 账户 {accountId} 只有 {observations} 个日净值观测（< {min}），不足以计算区间归因；先补齐 paper_nav 再试。",
    en: "Paper account {accountId} has only {observations} daily NAV observations (< {min}), which is not enough to compute window attribution; backfill paper_nav first.",
  },
  "analytics.attribution.emptyNav": {
    zh: "净值序列为空，无法计算区间收益。",
    en: "The NAV series is empty; the window return cannot be computed.",
  },
  "analytics.attribution.nonPositiveNav": {
    zh: "净值序列的首/尾净值非正（{fromDate}: {fromNav}，{toDate}: {toNav}），无法计算区间收益。",
    en: "The first/last NAV values are not positive ({fromDate}: {fromNav}, {toDate}: {toNav}); the window return cannot be computed.",
  },
  "analytics.attribution.snapshotFallback": {
    zh: "未找到账户专属组合快照 {accountBook}，已回退到全局最新快照 {snapshot}（asOf {asOf}）；请确认该 book 属于此账户。",
    en: "No account-specific portfolio snapshot {accountBook} was found; fell back to the newest global snapshot {snapshot} (asOf {asOf}); confirm that book belongs to this account.",
  },
  "analytics.attribution.noSnapshot": {
    zh: "未找到组合快照（既无 {accountBook}，也无其他 book），无法获得持仓权重做归因。",
    en: "No portfolio snapshot was found (neither {accountBook} nor any other book), so holdings weights for attribution are unavailable.",
  },
  "analytics.attribution.emptyPositions": {
    zh: "组合快照 {snapshot}（asOf {asOf}）没有持仓；纯现金账户没有可归因的持仓收益。",
    en: "Portfolio snapshot {snapshot} (asOf {asOf}) has no holdings; a cash-only account has no holding returns to attribute.",
  },
  "analytics.attribution.snapshotBeforeWindow": {
    zh: "组合快照日期 {snapshotAsOf} 早于净值区间起点 {from}，持仓权重可能不代表区间内实际持仓。",
    en: "Portfolio snapshot date {snapshotAsOf} is earlier than the NAV window start {from}; the holding weights may not represent the actual holdings in the window.",
  },
  "analytics.attribution.snapshotAfterWindow": {
    zh: "组合快照日期 {snapshotAsOf} 晚于净值区间终点 {to}，使用最新快照权重做近似。",
    en: "Portfolio snapshot date {snapshotAsOf} is later than the NAV window end {to}; the latest snapshot weights are used as an approximation.",
  },
  "analytics.attribution.benchmarkUnregistered": {
    zh: "基准 {symbol} 未在 instruments 中注册，缺少基准日线，无法计算主动收益。",
    en: "Benchmark {symbol} is not registered in instruments and has no benchmark daily bars; active return cannot be computed.",
  },
  "analytics.attribution.benchmarkNotIndex": {
    zh: "基准 {symbol} 的资产类别是 {assetClass}（不是 index），只接受指数作为基准。",
    en: "Benchmark {symbol} has asset class {assetClass} (not index); only indices are accepted as a benchmark.",
  },
  "analytics.attribution.benchmarkMissingCloses": {
    zh: "基准 {symbol} 在 {from}..{to} 区间缺少可用日线收盘（起点或终点缺失），无法计算基准收益。",
    en: "Benchmark {symbol} has no usable daily close in {from}..{to} (start or end missing); the benchmark return cannot be computed.",
  },
  "analytics.attribution.benchmarkStartClose": {
    zh: "基准 {symbol} 起始收盘取 {date}（区间起点 {from} 当日或之前最近的交易日）。",
    en: "Benchmark {symbol} start close uses {date} (the nearest trading day on or before window start {from}).",
  },
  "analytics.attribution.benchmarkEndClose": {
    zh: "基准 {symbol} 结束收盘取 {date}（区间终点 {to} 当日或之前最近的交易日）。",
    en: "Benchmark {symbol} end close uses {date} (the nearest trading day on or before window end {to}).",
  },
  "analytics.attribution.holdingStartClose": {
    zh: "持仓 {symbol} 起始收盘取 {date}（区间起点 {from} 当日或之前最近的交易日）。",
    en: "Holding {symbol} start close uses {date} (the nearest trading day on or before window start {from}).",
  },
  "analytics.attribution.holdingEndClose": {
    zh: "持仓 {symbol} 结束收盘取 {date}（区间终点 {to} 当日或之前最近的交易日）。",
    en: "Holding {symbol} end close uses {date} (the nearest trading day on or before window end {to}).",
  },
  "analytics.attribution.unknownWeights": {
    zh: "持仓 {symbols} 缺少 weight/marketValue，权重未知，已从分解中剔除（不按 0 计）。",
    en: "Holdings {symbols} have no weight/marketValue; their weights are unknown and they were excluded from the decomposition (not treated as 0).",
  },
  "analytics.attribution.missingPrices": {
    zh: "持仓 {symbols} 在区间内缺少可用日线收盘，已从分解中剔除（不按 0 收益计）。",
    en: "Holdings {symbols} have no usable daily close in the window and were excluded from the decomposition (not treated as a 0 return).",
  },
  "analytics.attribution.noPricedHoldings": {
    zh: "组合快照 {snapshot} 的 {positions} 个持仓都无法同时定权与定价（缺权重：{unknownWeights}；缺价格：{missingPrices}），无法做归因。",
    en: "None of the {positions} holdings in portfolio snapshot {snapshot} can be both weighted and priced (missing weights: {unknownWeights}; missing prices: {missingPrices}), so attribution cannot run.",
  },
  "analytics.attribution.cashWeightUnknown": {
    zh: "组合快照 {snapshot}（asOf {asOf}）的 NAV 为 0，无法计算现金权重。",
    en: "Portfolio snapshot {snapshot} (asOf {asOf}) has NAV 0, so the cash weight cannot be computed.",
  },
  "analytics.attribution.weightSumMismatch": {
    zh: "组合权重合计（含现金）{totalWeight} ≠ 1；分解按原值计算，未归一化。",
    en: "Total portfolio weight including cash is {totalWeight} ≠ 1; the decomposition uses the raw values and does not normalise.",
  },
  "analytics.attribution.partialDecomposition": {
    zh: "只有 {priced}/{positions} 个持仓参与了分解：residual/consistent 置为 null，部分分解不对账到净值（不编造）。",
    en: "Only {priced}/{positions} holdings took part in the decomposition: residual/consistent are null, and a partial decomposition is not reconciled to NAV (nothing is fabricated).",
  },
  "analytics.attribution.residualMismatch": {
    zh: "分解合计 {effectTotal} 与主动收益 {activeReturn} 相差 {residual}（> {tolerance}）：持仓权重/价格与净值序列未对账成功。",
    en: "The decomposition total {effectTotal} differs from the active return {activeReturn} by {residual} (> {tolerance}): the holding weights/prices did not reconcile with the NAV series.",
  },
  "analytics.attribution.note": {
    zh: "近似 Brinson：个券级 + 基准等权代理，不是标准（行业）Brinson；口径与局限见 method.caveats 与 docs/subsystems/attribution-wiring.md。",
    en: "Approximate Brinson: symbol-level with an equal-weight benchmark proxy, not standard (industry) Brinson; see method.caveats and docs/subsystems/attribution-wiring.md for the method and its limits.",
  },

  /* --- Analytics: Alpha decay -------------------------------------------- */
  "analytics.alpha.shortNav": {
    zh: "paper 账户 {accountId} 只有 {observations} 个日净值观测（< {min}），不足以计算滚动 Sharpe 与 Alpha 衰减。",
    en: "Paper account {accountId} has only {observations} daily NAV observations (< {min}), which is not enough to compute the rolling Sharpe and Alpha decay.",
  },
  "analytics.alpha.emptyNav": {
    zh: "净值序列为空，无法计算滚动 Sharpe。",
    en: "The NAV series is empty; the rolling Sharpe cannot be computed.",
  },
  "analytics.alpha.badNav": {
    zh: "净值序列包含非正/非有限净值（{date}: {nav}），无法计算日收益。",
    en: "The NAV series contains a non-positive/non-finite value ({date}: {nav}); daily returns cannot be computed.",
  },
  "analytics.alpha.insufficientRolling": {
    zh: "净值 {observations} 日不足以计算 {lookback} 日滚动 Sharpe（至少需要 {required} 日净值）。",
    en: "{observations} days of NAV are not enough to compute a {lookback}-day rolling Sharpe (at least {required} NAV days are required).",
  },
  "analytics.alpha.shortSample": {
    zh: "滚动 Sharpe 样本 {observations} < window {window}，按 ok 处理但不算证据（sufficient: false）。",
    en: "The rolling Sharpe sample {observations} < window {window}; the result stays ok but is not evidence (sufficient: false).",
  },

  /* --- Validation: data-quality declarations ----------------------------- */
  "validation.unknownProvider": {
    zh: '未知数据源 "{provider}"，无法确认 PIT 能力，按非 PIT 处理（fail-closed）。',
    en: 'Unknown data provider "{provider}"; its PIT capability cannot be confirmed, so it is treated as non-PIT (fail-closed).',
  },
  "validation.datasourceNotPit": {
    zh: "数据来自接口层 {usedId}（前复权；除权后历史价格会被追溯重算），非 PIT。",
    en: "Data comes from interface-layer endpoint {usedId} (forward-adjusted; historical prices are recomputed after corporate actions), non-PIT.",
  },
  "validation.datasourceDegraded": {
    zh: "主源 {primary} 不可用，接口层已降级到 {usedId}；本次结果按降级源标注。",
    en: "Primary source {primary} is unavailable and the interface layer degraded to {usedId}; this result is labelled with the degraded source.",
  },
  "validation.datasourceDropped": {
    zh: "接口层返回的日线中有 {count} 根因字段无效或日期重复被丢弃。",
    en: "{count} daily bars from the interface layer were dropped for invalid fields or duplicate dates.",
  },
  "validation.assumedFrictions": {
    zh: "本地库无该标的记录，交易摩擦按 A 股默认值推断（100 股/手；涨跌停按代码前缀：300/688 为 20%，4/8 开头为 30%，其余 10%）。",
    en: "No local instrument row exists for this symbol, so trading frictions are inferred from A-share defaults (100 shares/lot; price limits by code prefix: 20% for 300/688, 30% for 4/8, 10% otherwise).",
  },

  /* --- Validation: point-in-time (asOf) evidence ------------------------- */
  "validation.asof.noSnapshot": {
    zh: "无 {asOf} 的 as-of 快照：无法证明当日 universe 覆盖，按非 PIT 处理（fail-closed）。",
    en: "No as-of snapshot for {asOf}: that day's universe coverage cannot be proven, so it is treated as non-PIT (fail-closed).",
  },
  "validation.asof.uncoveredSymbol": {
    zh: "as-of 快照 {asOf}（universeHash {universeHash}）未覆盖 {symbol}，该标的的 PIT 覆盖无法由这张快照证明。",
    en: "The as-of snapshot {asOf} (universeHash {universeHash}) does not cover {symbol}; that symbol's PIT coverage cannot be proven by this snapshot.",
  },
  "validation.asof.lateBars": {
    zh: "窗口内有 {count} 根日线在 {asOf} 收盘后才摄入（ts 在窗口内但 ingestedAt 更晚），as-of 取数已将其排除；这些行属于事后摄入的数据，按非 PIT 处理。",
    en: "{count} daily bars in the window were ingested after the {asOf} close (ts inside the window but ingestedAt later); the as-of read excluded them and they count as back-filled data, non-PIT.",
  },
  "validation.asof.providerNotPit": {
    zh: 'DATA_PROVIDER="{source}" 本身声明非 PIT；as-of 判定只证明本库的摄入时间与快照覆盖，不改变上游供应商追溯重算的风险。',
    en: 'DATA_PROVIDER="{source}" itself declares non-PIT; the as-of verdict only proves this store\'s ingest times and snapshot coverage, and does not remove the risk of upstream retroactive recomputation.',
  },

  /* --- Portfolio derivation: as-of pricing evidence ---------------------- */
  "portfolioDerive.noSnapshot": {
    zh: "无 {asOf} 的 as-of 快照：无法证明当日数据覆盖，本次定价按非 PIT 处理（pricing=asof）。",
    en: "No as-of snapshot for {asOf}: that day's data coverage cannot be proven, so this pricing run is non-PIT (pricing=asof).",
  },
  "portfolioDerive.uncoveredSymbols": {
    zh: "as-of 快照 {asOf}（universeHash {universeHash}）未覆盖 {symbols}：这些标的的 PIT 覆盖无法由该快照证明。",
    en: "The as-of snapshot {asOf} (universeHash {universeHash}) does not cover {symbols}; these symbols' PIT coverage cannot be proven by that snapshot.",
  },
  "portfolioDerive.lateIngested": {
    zh: "窗口内有 {count} 根日线在 {asOf} 收盘后才摄入（ts 在窗口内但 ingestedAt 更晚），as-of 定价已将其排除；本次定价为非 PIT。",
    en: "{count} daily bars in the window were ingested after the {asOf} close (ts inside the window but ingestedAt later); as-of pricing excluded them and this run is non-PIT.",
  },
} as const satisfies Record<string, NoteMessageTemplate>;

export type NoteMessageKey = keyof typeof NOTE_MESSAGES;

const PLACEHOLDER = /\{([a-zA-Z0-9_]+)\}/g;

/**
 * Replaces `{name}` placeholders. Returns `null` when a placeholder has no
 * value, letting the caller fall back to the untranslated message instead of
 * shipping a half-rendered string.
 */
export function interpolate(template: string, params?: MessageParams): string | null {
  let missing = false;
  const rendered = template.replace(PLACEHOLDER, (_match: string, name: string) => {
    const value = params?.[name];
    if (value === undefined || value === null) {
      missing = true;
      return "";
    }
    return String(value);
  });
  return missing ? null : rendered;
}

/**
 * Renders a note/warning/caveat in `locale`, interpolating `{name}` params.
 *
 * The key is typed, so a missing entry is a compile error rather than a runtime
 * fallback. If a placeholder has no value the English source template is
 * returned instead of a half-rendered string (same rule as error messages).
 */
export function t(locale: Locale, key: NoteMessageKey, params?: MessageParams): string {
  const template = NOTE_MESSAGES[key][locale];
  return interpolate(template, params) ?? NOTE_MESSAGES[key].en;
}

function paramsFromDetails(details: unknown): MessageParams | undefined {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return undefined;
  const params: MessageParams = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === "string" || typeof value === "number") params[key] = value;
  }
  return params;
}

export interface LocalizeErrorInput {
  code: string;
  locale: Locale;
  /** The call-site (English) message; returned when no translation applies. */
  fallback: string;
  /** `HttpError.details`, used for `{placeholder}` interpolation. */
  details?: unknown;
  /** Extra request-scoped placeholders (for example the unmatched route path). */
  params?: MessageParams;
}

/**
 * Selects the localized copy for `code`.
 *
 * Fallbacks, in order: localized template (with interpolation) → the call-site
 * `fallback`. A code that is not in the table is intentionally NOT translated:
 * unknown/local-only errors must stay readable instead of turning into a
 * generic 500-style string.
 */
export function localizeErrorMessage(input: LocalizeErrorInput): string {
  const template = ERROR_MESSAGES[input.code];
  if (!template) return input.fallback;

  const params: MessageParams = {
    ...paramsFromDetails(input.details),
    ...input.params,
  };
  if (template.keepDetail && params.detail === undefined) {
    params.detail = input.fallback;
  }

  return interpolate(template[input.locale], params) ?? input.fallback;
}
