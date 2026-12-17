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
 * in the payload, so the catalog key is semantic (`validation.unknownProvider`) and
 * lives only in the service layer — the wire contract stays `string[]`.
 */
export interface NoteMessageTemplate {
  zh: string;
  en: string;
}

/**
 * Bilingual copy for the validation notes.
 *
 * Services receive the request `locale` explicitly and render through
 * {@link t}; they never read the Hono context. `zh` is the default at every
 * call site so existing behaviour (and the tests that assert Chinese copy) is
 * unchanged. Every entry must provide both languages and the same
 * `{placeholder}` set — `i18n.test.ts` enforces both rules. The maintenance
 * rule lives in `docs/subsystems/api-i18n.md`.
 */
export const NOTE_MESSAGES = {
  /* --- Validation: data-quality declarations ----------------------------- */
  "validation.unknownProvider": {
    zh: '未知数据源 "{provider}"，无法确认 PIT 能力，按非 PIT 处理（fail-closed）。',
    en: 'Unknown data provider "{provider}"; its PIT capability cannot be confirmed, so it is treated as non-PIT (fail-closed).',
  },
  "validation.datasourceNotPit": {
    zh: "数据来自接口层 {usedId}（前复权；除权后历史价格会被追溯重算），非 PIT。",
    en: "Data comes from interface-layer endpoint {usedId} (forward-adjusted; historical prices are recomputed after corporate actions), non-PIT.",
  },
  "validation.datasourceRawNotPit": {
    zh: "数据来自接口层 {usedId}（不复权；除权可能产生价格跳变），非 PIT。",
    en: "Data comes from interface-layer endpoint {usedId} (unadjusted; corporate actions can cause price gaps), non-PIT.",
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
