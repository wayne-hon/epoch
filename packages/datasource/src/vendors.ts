import { defineEndpoint, type EndpointDefinition } from "./definition";
import { routeCapability, routeId, supplementalRoutes } from "./endpoints/biying-manifest";
import { type EndpointRegistry, endpointRegistry } from "./registry";

/**
 * Vendor metadata: *who* serves an endpoint, how it is paid for, and what it
 * needs before it can be used.
 *
 * The interface layer is deliberately split in three:
 *
 * - business code depends on a **capability** (`equity.daily.cn`), a statement
 *   about the data, not about a URL;
 * - a capability is served by one or more **endpoints**, each annotated with a
 *   vendor (`vendor: "tencent"`) and the capability it covers;
 * - this module describes the **vendors** themselves: free public feeds and paid
 *   APIs, their cost tier, and the env vars a paid source needs.
 *
 * That indirection is the whole point of the abstraction: buying a paid feed
 * means adding a vendor entry plus an endpoint definition, and the capability
 * chain starts prefering it — no call site changes.
 *
 * Everything here is declarative data. No vendor module performs I/O.
 */

/** How an upstream is paid for. `free` = public feed, `paid` = subscription/token. */
export const VENDOR_COST_TIERS = ["free", "paid"] as const;
export type VendorCostTier = (typeof VENDOR_COST_TIERS)[number];

/**
 * Readiness of a vendor:
 * - `active`: usable as-is (public feed, no credentials);
 * - `configured`: usable, and its `requiresEnv` credentials are present;
 * - `disabled`: not usable — explicitly disabled by `VENDOR_DISABLE`, or its
 *   `requiresEnv` credentials are missing. (The contract has no separate
 *   "unconfigured" state; `vendorStates()` reports the missing names.)
 */
export const VENDOR_STATUSES = ["active", "configured", "disabled"] as const;
export type VendorStatus = (typeof VENDOR_STATUSES)[number];

export interface Vendor {
  /** Stable vendor id: `eastmoney`, `tencent`, `tushare`. */
  id: string;
  /** Human-readable name (UI/attribution). */
  name: string;
  costTier: VendorCostTier;
  status: VendorStatus;
  /** Env vars that must all be set before this vendor can be used (paid sources). */
  requiresEnv?: string[];
  /** Public documentation / signup page (never fetched by this layer). */
  docsUrl?: string;
  /** Caveats: rate limits, licence, contract differences. */
  notes?: string;
}

/** Everything `VENDOR_*` env vars are read from; injectable for tests. */
export type VendorEnv = Record<string, string | undefined>;

/** Env var naming the credential of the Tushare paid placeholder. */
export const TUSHARE_TOKEN_ENV = "TUSHARE_TOKEN";

/**
 * Env var naming the Fuyao (同花顺) OpenAPI key.
 *
 * Loaded from `.epoch/secret.json` by `loadRootEnv()`; the value is only ever
 * read here and injected into the `X-api-key` request header.
 */
export const FUYAO_API_KEY_ENV = "FUYAO_API_KEY";

/**
 * Env var holding the Biying (必盈数据) licence.
 *
 * The vendor puts the licence in the request **path** (not a header), so this
 * value must never be logged, echoed in an error, or written to docs/fixtures.
 * Loaded from `.epoch/secret.json` by `loadRootEnv()`.
 */
export const BY_API_KEY_ENV = "BY_API_KEY";

/** Comma-separated explicit vendor order; overrides the default `paid` first. */
export const VENDOR_PRIORITY_ENV = "VENDOR_PRIORITY";

/**
 * Default intra-paid vendor order, applied when `VENDOR_PRIORITY` is unset.
 *
 * Product policy (2026-12-07): **Biying is the primary source** — realtime quotes
 * and any live read answer from Biying first, with Fuyao (同花顺) as the second
 * paid option and the free feeds as spares. This only orders vendors inside the
 * paid group; free sources keep their existing fallback order behind them. An
 * operator can still override the whole list with `VENDOR_PRIORITY`.
 */
export const DEFAULT_PAID_PRIORITY: readonly string[] = ["biying", "fuyao"];

/** Comma-separated vendor ids that must not be used at all. */
export const VENDOR_DISABLE_ENV = "VENDOR_DISABLE";

/**
 * Built-in vendor catalog.
 *
 * Free public upstreams are `active`; paid sources are `configured` because
 * using them requires credentials. The catalog is data: adding a paid vendor is
 * an entry here, not a code path elsewhere.
 */
export const BUILTIN_VENDORS: readonly Vendor[] = [
  {
    id: "eastmoney",
    name: "东方财富",
    costTier: "free",
    status: "active",
    docsUrl: "https://quote.eastmoney.com/",
    notes: "push2/push2his 会按出口 IP 封禁；rateLimitClass=eastmoney_push2 的接口必须串行。",
  },
  {
    id: "tencent",
    name: "腾讯证券",
    costTier: "free",
    status: "active",
    docsUrl: "https://gu.qq.com/",
    notes: "fqkline 前复权，日线上限 640 根；行情延迟约 15 分钟。",
  },
  {
    id: "sina",
    name: "新浪财经",
    costTier: "free",
    status: "active",
    docsUrl: "https://finance.sina.com.cn/",
    notes: "getKLineData 不复权；quote 行使用 GBK/GB18030 编码，需按 charset 解码。",
  },
  {
    id: "szse",
    name: "深圳证券交易所",
    costTier: "free",
    status: "active",
    docsUrl: "https://www.szse.cn/",
    notes: "官方 JSON 接口；必须带 Referer，否则 403。",
  },
  {
    id: "sse",
    name: "上海证券交易所",
    costTier: "free",
    status: "active",
    docsUrl: "https://www.sse.com.cn/",
    notes: "官方接口多为 JSONP/文本且较慢（秒级）。",
  },
  {
    id: "csi",
    name: "中证指数公司",
    costTier: "free",
    status: "active",
    docsUrl: "https://www.csindex.com.cn/",
    notes: "指数成分/估值以中证发布为准。",
  },
  {
    id: "cninfo",
    name: "巨潮资讯",
    costTier: "free",
    status: "active",
    docsUrl: "https://www.cninfo.com.cn/",
    notes: "公告检索为 POST 表单；分页由调用方负责。",
  },
  {
    id: "tushare",
    name: "Tushare Pro",
    costTier: "paid",
    status: "configured",
    requiresEnv: [TUSHARE_TOKEN_ENV],
    docsUrl: "https://tushare.pro/document/2",
    notes:
      "付费占位源：POST api.tushare.pro，token 通过 TUSHARE_TOKEN 注入；未配置 token 时不可用且不进入 capability 链。daily 为不复权数据。",
  },
  {
    id: "fuyao",
    name: "同花顺 Fuyao",
    // 免费额度 + `X-api-key` 鉴权（不是订阅付费源）：保持 free 是为了不参与
    // “付费源优先”排序——默认主源顺序不变，需要前移时用 VENDOR_PRIORITY=fuyao。
    costTier: "free",
    status: "configured",
    requiresEnv: [FUYAO_API_KEY_ENV],
    docsUrl: "https://fuyao.aicubes.cn/",
    notes:
      "同花顺金融数据 API（fuyao.aicubes.cn，X-api-key）。日线 historical 单标的、窗口 ≤10 年，adjust=forward|none|backward；快照 snapshot 支持 thscodes 批量。未配置 FUYAO_API_KEY 时解析期排除（vendor_unconfigured），不进入 capability 链，也不联网。",
  },
  {
    id: "biying",
    name: "必盈数据",
    // 付费订阅源（licence 档位决定限流与可用接口）。2026-12-09 起产品策略是
    // 「付费源优先」：`paid` 让它自动进入 paidReady 桶排在最前；tier 仍是
    // probation 只表示证据等级。VENDOR_PRIORITY 可整体改写顺序。
    costTier: "paid",
    status: "configured",
    requiresEnv: [BY_API_KEY_ENV],
    docsUrl: "https://www.biyingapi.com/doc-center#api-docs",
    notes:
      "必盈数据（api.biyingapi.com，licence 在 URL 路径、不在 header）：日线历史 /hsstock/history、分钟线 /hsstock/history/{level}/n、实时快照 /hsrl/ssjy、多股实时快照 /hsrl/ssjy_more（一次 ≤20 个裸 6 位码，只计 1 次请求）、五档盘口 /hsstock/real/five、指数日线 /hsindex/history、股票列表 /hslt/list、涨跌股池 /hslt/{ztgc,dtgc,qsgc,cxgc,zbgc}、板块列表 /hslt/primarylist、板块明细 /hslt/sectors、申万行业分类树 /hszg/list、行业成分股 /hszg/gg。限流按证书档位（基础 300 次/分钟），普通主机串行 500ms，VIP 全市场独立限速至少 21 秒，按主机日预算 5000。未配置 BY_API_KEY 时解析期排除（vendor_unconfigured），不进入 capability 链，也不联网。",
  },
];

/**
 * Central endpoint → vendor/capability annotation.
 *
 * Keeping the mapping in one table (instead of editing every endpoint file)
 * makes the migration incremental: an endpoint without a capability keeps
 * working through its id, and annotating it is a one-line diff here.
 */
export interface EndpointAnnotation {
  vendor: string;
  capability: string;
}

export const ENDPOINT_ANNOTATIONS: Readonly<Record<string, EndpointAnnotation>> = {
  ...Object.fromEntries(
    supplementalRoutes.map((route) => [
      routeId(route),
      { vendor: "biying", capability: routeCapability(route) },
    ]),
  ),
  "cn.calendar.trade_dates": { vendor: "szse", capability: "calendar.trade_dates.cn" },
  "cn.lhb.szse": { vendor: "szse", capability: "lhb.daily.cn" },
  "cn.lhb.sse": { vendor: "sse", capability: "lhb.daily.cn" },
  "cn.index.constituents": { vendor: "csi", capability: "index.constituents.cn" },
  "cn.index.quote.tencent": { vendor: "tencent", capability: "index.quote.cn" },
  "cn.index.valuation.csi": { vendor: "csi", capability: "index.valuation.cn" },
  "cn.equity.universe": { vendor: "eastmoney", capability: "equity.universe.cn" },
  "cn.fund.universe_eastmoney": { vendor: "eastmoney", capability: "fund.universe.cn" },
  "cn.futures.universe_eastmoney": {
    vendor: "eastmoney",
    capability: "futures.universe.cn",
  },
  "cn.equity.universe_sina": { vendor: "sina", capability: "equity.universe.cn" },
  "cn.equity.daily": { vendor: "eastmoney", capability: "equity.daily.cn" },
  "cn.equity.daily_tx": { vendor: "tencent", capability: "equity.daily.cn" },
  "cn.equity.kline_sina": { vendor: "sina", capability: "equity.daily.cn" },
  "cn.equity.daily_tushare": { vendor: "tushare", capability: "equity.daily.cn" },
  // Seventh batch (2026-12-06): Fuyao (同花顺) OpenAPI — daily bars and quote
  // snapshot. costTier=free, so these stay behind the existing free chain
  // unless the operator sets `VENDOR_PRIORITY=fuyao`.
  "cn.equity.daily_fuyao": { vendor: "fuyao", capability: "equity.daily.cn" },
  "cn.equity.quote_fuyao": { vendor: "fuyao", capability: "quote.snapshot.cn" },
  // BY is first by default when configured; eligibility and explicit priorities still apply.
  "cn.equity.daily_biying": { vendor: "biying", capability: "equity.daily.cn" },
  "cn.equity.weekly_biying": { vendor: "biying", capability: "equity.weekly.cn" },
  "cn.equity.monthly_biying": { vendor: "biying", capability: "equity.monthly.cn" },
  "cn.equity.yearly_biying": { vendor: "biying", capability: "equity.yearly.cn" },
  "cn.equity.moneyflow_biying": { vendor: "biying", capability: "equity.moneyflow.cn" },
  "cn.equity.quote_realtime_biying": { vendor: "biying", capability: "quote.snapshot.cn" },
  "cn.bse.universe_biying": { vendor: "biying", capability: "equity.universe.bse.cn" },
  "cn.bse.quote_biying": { vendor: "biying", capability: "quote.snapshot.bse.cn" },
  "cn.bse.depth_biying": { vendor: "biying", capability: "quote.depth.bse.cn" },
  "cn.equity.macd_biying": { vendor: "biying", capability: "equity.indicator.macd.cn" },
  "cn.equity.kdj_biying": { vendor: "biying", capability: "equity.indicator.kdj.cn" },
  "cn.equity.ma_biying": { vendor: "biying", capability: "equity.indicator.ma.cn" },
  "cn.equity.boll_biying": { vendor: "biying", capability: "equity.indicator.boll.cn" },
  "cn.equity.profile_biying": { vendor: "biying", capability: "equity.profile.cn" },
  "cn.equity.forecast_biying": { vendor: "biying", capability: "equity.forecast.cn" },
  "cn.equity.financial_metrics_biying": {
    vendor: "biying",
    capability: "equity.financial_metrics.cn",
  },
  "cn.equity.ticks_biying": { vendor: "biying", capability: "equity.ticks.cn" },
  "cn.equity.stopprice_biying": { vendor: "biying", capability: "equity.stopprice.cn" },
  "cn.market.lhb_biying": { vendor: "biying", capability: "market.lhb.cn" },
  "cn.market.lhb_stock_rank_biying": { vendor: "biying", capability: "market.lhb.stock.cn" },
  "cn.market.lhb_branch_rank_biying": { vendor: "biying", capability: "market.lhb.branch.cn" },
  "cn.market.lhb_institution_biying": { vendor: "biying", capability: "market.lhb.institution.cn" },
  "cn.market.lhb_institution_trades_biying": {
    vendor: "biying",
    capability: "market.lhb.trades.cn",
  },
  "cn.market.tips_biying": { vendor: "biying", capability: "market.tips.cn" },
  "cn.market.new_listings_biying": { vendor: "biying", capability: "market.new_listings.cn" },
  "cn.equity.quote_biying": { vendor: "biying", capability: "quote.snapshot.cn" },
  "cn.equity.universe_biying": { vendor: "biying", capability: "equity.universe.cn" },
  // Ninth batch (2026-12-06): second Biying batch — minute bars (heads the
  // chain through its declared Sina fallback), the five-level order book and
  // index daily history.
  "cn.equity.minute_bars_biying": { vendor: "biying", capability: "equity.minute_bars.cn" },
  "cn.equity.depth_biying": { vendor: "biying", capability: "quote.depth.cn" },
  "cn.index.daily_biying": { vendor: "biying", capability: "index.daily.cn" },
  // Tenth batch (2026-12-06): Biying涨跌股池 and板块列表/明细, each the first
  // member of a new capability. No fallbacks are declared because no second
  // registered source serves `equity.pool.cn` / `equity.sector.cn` yet.
  "cn.equity.pools_biying": { vendor: "biying", capability: "equity.pool.cn" },
  "cn.equity.sectors_biying": { vendor: "biying", capability: "equity.sector.cn" },
  // Twelfth batch (2026-12-06): realtime index snapshot. It joins the existing
  // `index.quote.cn` capability (Tencent already serves it) and declares the
  // certified Tencent line as its fallback, so with a licence the richer feed
  // heads the chain and without one the chain is unchanged.
  "cn.index.quote_biying": { vendor: "biying", capability: "index.quote.cn" },
  // Eleventh batch (2026-12-06): multi-symbol realtime snapshot — the first
  // member of the new `quote.batch.cn` capability (1–20 bare codes per request).
  "cn.quote.batch_biying": { vendor: "biying", capability: "quote.batch.cn" },
  "cn.quote.all_biying": { vendor: "biying", capability: "quote.all.cn" },
  // Thirteenth batch (2026-12-06): 申万行业分类树 and 行业成分股, each the first
  // member of a new capability. Only the `db:sync-industries` script consumes
  // them (they populate `instrument_industries`); no fallbacks are declared
  // because no second industry-classification source is registered.
  "cn.sector.tree_biying": { vendor: "biying", capability: "equity.industry.cn" },
  "cn.sector.members_biying": { vendor: "biying", capability: "equity.industry.members.cn" },
  "cn.equity.intraday_today": { vendor: "eastmoney", capability: "equity.intraday.cn" },
  "cn.equity.intraday_today_tx": { vendor: "tencent", capability: "equity.intraday.cn" },
  "cn.equity.minute_bars": { vendor: "sina", capability: "equity.minute_bars.cn" },
  "cn.equity.announcements": { vendor: "cninfo", capability: "equity.announcements.cn" },
  "cn.quote.sina": { vendor: "sina", capability: "quote.snapshot.cn" },
  // Sixth batch (2026-12-05): non-CN markets. Business code asks for the
  // capability (`us.equity.daily`) so a paid US/HK feed can replace the free
  // Sina/Tencent sources without touching call sites.
  "us.equity.daily_sina": { vendor: "sina", capability: "us.equity.daily" },
  "hk.equity.daily_tx": { vendor: "tencent", capability: "hk.equity.daily" },
  "us.quote.sina": { vendor: "sina", capability: "us.quote" },
  "hk.quote.sina": { vendor: "sina", capability: "hk.quote" },
  "cn.margin.szse": { vendor: "szse", capability: "margin.detail.cn" },
  "cn.margin.sse": { vendor: "sse", capability: "margin.detail.cn" },
  "cn.market.hsgt_deal": { vendor: "eastmoney", capability: "connect.turnover.cn" },
};

/** The process environment, or `{}` where there is no `process` global. */
export function defaultVendorEnv(): VendorEnv {
  const candidate = (globalThis as { process?: { env?: VendorEnv } }).process;
  return candidate?.env ?? {};
}

/**
 * Parse a comma/whitespace separated env list (`VENDOR_PRIORITY`, `VENDOR_DISABLE`).
 * Lower-cases and de-duplicates, preserving order; empty entries are dropped.
 */
export function parseVendorList(raw: string | undefined): string[] {
  if (typeof raw !== "string") return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[,\s]+/)) {
    const id = part.trim().toLowerCase();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** Vendor ids named by `VENDOR_DISABLE`. */
export function disabledVendorIds(env: VendorEnv = defaultVendorEnv()): Set<string> {
  return new Set(parseVendorList(env[VENDOR_DISABLE_ENV]));
}

/** Vendor ids named by `VENDOR_PRIORITY`, in the operator's explicit order. */
export function priorityVendorIds(env: VendorEnv = defaultVendorEnv()): string[] {
  return parseVendorList(env[VENDOR_PRIORITY_ENV]);
}

/** Env vars a vendor still needs; empty when it is fully configured. */
export function vendorMissingEnv(vendor: Vendor, env: VendorEnv = defaultVendorEnv()): string[] {
  const required = vendor.requiresEnv ?? [];
  return required.filter((name) => {
    const value = env[name];
    return typeof value !== "string" || value.trim().length === 0;
  });
}

/** A vendor is usable when it is not disabled and all its credentials exist. */
export function vendorIsUsable(vendor: Vendor, env: VendorEnv = defaultVendorEnv()): boolean {
  return resolveVendorStatus(vendor, env) !== "disabled";
}

/** Readiness detail, for diagnostics and `GET /vendors` style surfaces. */
export interface VendorState extends Vendor {
  /** True when the vendor can serve requests right now. */
  usable: boolean;
  /** Required env vars that are missing (empty when configured). */
  missingEnv: string[];
  /** True when `VENDOR_DISABLE` names this vendor. */
  disabledByEnv: boolean;
}

/**
 * Resolve the effective status of one vendor.
 *
 * `disabled` wins over everything (an explicit operator kill switch must never
 * be overridden by a credential appearing); a missing `requiresEnv` entry also
 * resolves to `disabled`, because a paid source without a token cannot serve a
 * request. A configured vendor that declares credentials reports `configured`.
 */
export function resolveVendorStatus(
  vendor: Vendor,
  env: VendorEnv = defaultVendorEnv(),
): VendorStatus {
  if (vendor.status === "disabled") return "disabled";
  if (disabledVendorIds(env).has(vendor.id)) return "disabled";
  if (vendorMissingEnv(vendor, env).length > 0) return "disabled";
  if ((vendor.requiresEnv ?? []).length > 0) return "configured";
  return vendor.status;
}

/** Full readiness state of one vendor. */
export function vendorState(vendor: Vendor, env: VendorEnv = defaultVendorEnv()): VendorState {
  const missingEnv = vendorMissingEnv(vendor, env);
  const disabledByEnv = disabledVendorIds(env).has(vendor.id);
  const status = resolveVendorStatus(vendor, env);
  return {
    ...vendor,
    status,
    usable: status !== "disabled",
    missingEnv,
    disabledByEnv,
  };
}

/** All known vendors with their env-resolved status (async-free, cheap). */
export function listVendors(env: VendorEnv = defaultVendorEnv()): Vendor[] {
  return BUILTIN_VENDORS.map((vendor) => ({
    ...vendor,
    status: resolveVendorStatus(vendor, env),
  }));
}

/** Rich per-vendor readiness rows: what is configured, what is missing. */
export function vendorStates(env: VendorEnv = defaultVendorEnv()): VendorState[] {
  return BUILTIN_VENDORS.map((vendor) => vendorState(vendor, env));
}

/** Look up one vendor by id, with its env-resolved status. */
export function getVendor(id: string, env: VendorEnv = defaultVendorEnv()): Vendor | undefined {
  const vendor = BUILTIN_VENDORS.find((candidate) => candidate.id === id);
  return vendor === undefined ? undefined : { ...vendor, status: resolveVendorStatus(vendor, env) };
}

/** True when a vendor id is part of the built-in catalog. */
export function isKnownVendor(id: string): boolean {
  return BUILTIN_VENDORS.some((vendor) => vendor.id === id);
}

/**
 * Vendor order used by capability resolution.
 *
 * Explicit `VENDOR_PRIORITY` entries come first in the operator's order; the
 * rest keep the default: paid vendors before free ones, then catalog order.
 * Disabled vendors still appear (so callers can report on them); resolution
 * filters them out separately.
 */
export function vendorOrder(env: VendorEnv = defaultVendorEnv()): string[] {
  const configured = priorityVendorIds(env);
  // No explicit operator order → apply the product default (Biying first).
  const explicit = configured.length > 0 ? configured : [...DEFAULT_PAID_PRIORITY];
  const explicitSet = new Set(explicit);
  const remaining = [...BUILTIN_VENDORS]
    .sort((left, right) => {
      const paidDelta = (right.costTier === "paid" ? 1 : 0) - (left.costTier === "paid" ? 1 : 0);
      if (paidDelta !== 0) return paidDelta;
      return BUILTIN_VENDORS.indexOf(left) - BUILTIN_VENDORS.indexOf(right);
    })
    .map((vendor) => vendor.id)
    .filter((id) => !explicitSet.has(id));
  return [...explicit, ...remaining];
}

/**
 * Priority index of a vendor: lower wins. Unknown vendors sort after every
 * known one so a hand-written endpoint cannot accidentally outrank the catalog.
 */
export function vendorPriorityIndex(vendorId: string, env: VendorEnv = defaultVendorEnv()): number {
  const order = vendorOrder(env);
  const index = order.indexOf(vendorId);
  return index === -1 ? order.length : index;
}

/** Vendor id of an endpoint (definition field first, central table second). */
export function vendorIdOf(
  endpointId: string,
  options: {
    registry?: EndpointRegistry;
    annotations?: Readonly<Record<string, EndpointAnnotation>>;
  } = {},
): string | undefined {
  const definition = (options.registry ?? endpointRegistry).get(endpointId);
  if (definition?.vendor !== undefined) return definition.vendor;
  const annotations = options.annotations ?? ENDPOINT_ANNOTATIONS;
  return annotations[endpointId]?.vendor;
}

/** Capability of an endpoint (definition field first, central table second). */
export function capabilityOf(
  endpointId: string,
  options: {
    registry?: EndpointRegistry;
    annotations?: Readonly<Record<string, EndpointAnnotation>>;
  } = {},
): string | undefined {
  const definition = (options.registry ?? endpointRegistry).get(endpointId);
  if (definition?.capability !== undefined) return definition.capability;
  const annotations = options.annotations ?? ENDPOINT_ANNOTATIONS;
  return annotations[endpointId]?.capability;
}

/**
 * Vendor serving an endpoint, with env-resolved status.
 *
 * Returns `undefined` for an unannotated endpoint rather than inventing a
 * vendor: "who serves this" must be declared, not guessed.
 */
export function vendorOf(
  endpointId: string,
  options: {
    registry?: EndpointRegistry;
    env?: VendorEnv;
    annotations?: Readonly<Record<string, EndpointAnnotation>>;
  } = {},
): Vendor | undefined {
  const id = vendorIdOf(endpointId, options);
  if (id === undefined) return undefined;
  const env = options.env ?? defaultVendorEnv();
  return getVendor(id, env) ?? { id, name: id, costTier: "free", status: "active" };
}

/**
 * Apply the central annotation table to one definition.
 *
 * Explicit fields on the definition win over the table, so an endpoint file may
 * carry its own annotation when it is vendor-specific (the Tushare placeholder
 * does). An unknown endpoint passes through unchanged — annotations are
 * additive metadata, never a registration gate.
 */
export function annotateEndpoint(definition: EndpointDefinition): EndpointDefinition {
  const annotation = ENDPOINT_ANNOTATIONS[definition.id];
  const vendor = definition.vendor ?? annotation?.vendor;
  const capability = definition.capability ?? annotation?.capability;
  if (vendor === undefined || capability === undefined) return definition;
  if (definition.vendor === vendor && definition.capability === capability) return definition;
  // Re-validate through `defineEndpoint`: annotations are validated metadata, and
  // a typo must fail at import time exactly like a hand-written definition.
  return defineEndpoint({ ...definition, vendor, capability });
}

/** Annotate a whole catalog; returns annotated copies in the same order. */
export function annotateEndpoints(
  definitions: readonly EndpointDefinition[],
): readonly EndpointDefinition[] {
  return definitions.map((definition) => annotateEndpoint(definition));
}
