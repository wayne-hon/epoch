import { marketRegistry } from "@epoch/core";
import type { Db } from "@epoch/db";
import type { Logger } from "pino";
import { z } from "zod";
import { BacktestRequestSchema, ScreenerQuerySchema } from "../contracts";
import type { TtlCache } from "../lib/cache";
import type { Locale } from "../lib/i18n";
import { executeBacktest } from "../services/backtest";
import { computeBoards, loadBoardBars } from "../services/boards";
import { getInstrumentProfile as loadInstrumentProfile } from "../services/instrument-profile";
import { getCandleSeries, getOverview } from "../services/market";
import { recordValidationEvidence } from "../services/registry";
import { validateExperiment } from "../services/research";
import { queryScreener, resolveScreenerDatasourceClient } from "../services/screener";

/**
 * MCP action catalog: the single source of truth for what an external AI can do
 * with Epoch.
 *
 * The platform already has a REST surface, so this module is deliberately a
 * *catalog*, not a second implementation:
 *
 * - handlers call the same `services/*` functions the REST routes call
 *   (`getOverview`, `getCandleSeries`, `getInstrumentProfile`, `executeBacktest`,
 *   `validateExperiment`, …);
 * - the streaming quote/pool/intraday loaders live inside route modules and are
 *   not exported, so those actions dispatch a same-origin sub-request through
 *   `ToolContext.rest` instead of carrying a second copy that could drift. One
 *   source of truth for the response shape, two transports.
 *
 * Every entry carries Talyx-style side-effect tags (`effects`). They are the
 * client's approval signal, so they must be honest:
 *
 * - `read`     — reads platform data, no mutation;
 * - `write`    — persists a record (the only tag that triggers the approver gate);
 * - `external` — talks to a market-data vendor over the network;
 * - `code`     — runs the backtest/validation engine against stored history;
 * - `funds`    — moves money (no action declares it today; trading is out of scope).
 *
 * `schema` is the zod validator `tools/call` runs; `inputSchema` is its JSON
 * Schema rendering for `tools/list`. Deriving one from the other is what keeps
 * the advertised contract and the enforced one identical.
 */

/** Talyx side-effect vocabulary, in canonical (stable output) order. */
export const MCP_EFFECTS = ["read", "write", "external", "code", "funds"] as const;
export type McpEffect = (typeof MCP_EFFECTS)[number];

/** Where a failed MCP request failed; part of the unified error envelope. */
export type McpExecution = "transport" | "authorization" | "validation" | "tool" | "internal";

/**
 * A failure the caller can act on, raised by a handler or by the REST bridge.
 *
 * The server turns it into the unified error envelope (`code`/`message`/
 * `execution`/`effects`) either as a JSON-RPC error (validation) or as an
 * `isError: true` tool result (tool failure).
 */
export class McpToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly execution: McpExecution = "tool",
  ) {
    super(message);
    this.name = "McpToolError";
  }
}

/**
 * Everything an action handler may touch.
 *
 * `rest` is the bridge to the REST modules that keep their loaders private: it
 * performs a same-origin request and returns the parsed JSON body, throwing
 * {@link McpToolError} for a non-2xx answer so the caller sees the same
 * `code`/`message` the REST client would.
 */
export interface ToolContext {
  readonly db: Db;
  readonly cache: TtlCache;
  readonly locale: Locale;
  /** Code version of this API build (registry evidence, `serverInfo.version`). */
  readonly version: string;
  readonly requestId: string;
  /** Signed-in user id, or null for token/anonymous callers. */
  readonly userId: string | null;
  readonly logger: Logger;
  readonly rest: (path: string) => Promise<unknown>;
}

/** One catalog entry, with the zod validator and its JSON Schema rendering. */
export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly effects: readonly McpEffect[];
  readonly schema: z.ZodType;
  readonly inputSchema: Record<string, unknown>;
  readonly handle: (args: unknown, context: ToolContext) => Promise<unknown>;
}

interface ToolDefinition<S extends z.ZodType> {
  readonly name: string;
  readonly description: string;
  readonly effects: readonly McpEffect[];
  readonly schema: S;
  readonly handle: (args: z.infer<S>, context: ToolContext) => Promise<unknown>;
}

/** Deduplicates and orders effects canonically, so `tools/list` is stable. */
function canonicalEffects(effects: readonly McpEffect[]): McpEffect[] {
  return MCP_EFFECTS.filter((effect) => effects.includes(effect));
}

/**
 * Renders the validator as the `inputSchema` an MCP client sees.
 *
 * Draft-07 is still the most widely accepted dialect among MCP clients; the
 * `$schema` marker is dropped (the field is already specified to hold a schema)
 * and `additionalProperties: false` makes the "unknown argument" contract
 * explicit rather than an implicit side effect of the zod object.
 */
function toInputSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<
    string,
    unknown
  >;
  delete json.$schema;
  return { ...json, additionalProperties: false };
}

function defineTool<S extends z.ZodType>(definition: ToolDefinition<S>): McpTool {
  const { name, description, schema } = definition;
  const effects = canonicalEffects(definition.effects);
  return {
    name,
    description,
    effects,
    schema,
    inputSchema: toInputSchema(schema),
    // The server validated `args` already; re-running the validator here is what
    // gives the handler a typed argument object without an `as` cast.
    handle: (args, context) => definition.handle(schema.parse(args) as z.infer<S>, context),
  };
}

/** Builds a query string from the provided (non-undefined) parameters. */
function queryString(params: Readonly<Record<string, string | number | undefined>>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const text = search.toString();
  return text.length > 0 ? `?${text}` : "";
}

/** Normalises a symbol for every stored-history/vendor service. */
function normalizeSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}

/** A-share stock code (`600519`, `600519.SH`, `000001.SZ`, `BJ` when bare). */
const A_SHARE_CODE = /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i;
/** Index code: the exchange suffix is required (a bare code is ambiguous). */
const INDEX_CODE = /^\d{6}\.(?:SH|SZ)$/i;

const symbolField = z.string().trim().min(1).max(32).describe("Platform symbol, e.g. 600519.SH");

const intervalField = z
  .enum(["1h", "1d", "1w", "1M"])
  .describe("Candle interval; weekly/monthly views are derived from daily bars");

const candlesLimitField = z
  .number()
  .int()
  .min(1)
  .max(2_000)
  .describe("Tail window in bars (default 500)");

/* ------------------------------------------------------------------ */
/* Market data (read; the vendor-backed ones are also `external`)      */
/* ------------------------------------------------------------------ */

const getQuotes = defineTool({
  name: "get_quotes",
  description:
    "Realtime batch quote snapshot for 1-20 A-share stocks, one upstream request for the whole batch. " +
    "Returns a degradable block: {status:'ok',data:{quotes:[{symbol,price,prevClose,change,changePercent,open?,high?,low?,volume,amount,time}],asOf,skipped?}} " +
    "or {status:'unavailable',note} when no quote source is configured. changePercent is a ratio (0.0188 = +1.88%), " +
    "volume is shares, amount is CNY, time is the vendor print clock with the +08:00 exchange offset. " +
    "Index codes are not covered by this batch feed; use get_index_quotes for them.",
  effects: ["read", "external"],
  schema: z.object({
    symbols: z
      .array(z.string().regex(A_SHARE_CODE).describe("A-share code, e.g. 600519.SH"))
      .min(1)
      .max(20)
      .describe("1-20 A-share symbols; the whole batch is one upstream call"),
  }),
  handle: ({ symbols }, context) =>
    context.rest(`/api/v1/quotes${queryString({ symbols: symbols.join(",") })}`),
});

const getIndexQuotes = defineTool({
  name: "get_index_quotes",
  description:
    "Realtime snapshot for 1-10 A-share indices (e.g. 000001.SH, 399001.SZ, 399006.SZ). " +
    "There is no batch upstream, so the API issues one capability call per symbol. " +
    "Returns a degradable block: {status:'ok',data:{quotes:[{symbol,price,prevClose,change,changePercent,open?,high?,low?,volume?,amount?,time?}],asOf,skipped?}} " +
    "or {status:'unavailable',note}. A row without time is a cached snapshot, not a live print.",
  effects: ["read", "external"],
  schema: z.object({
    symbols: z
      .array(
        z.string().regex(INDEX_CODE).describe("Index code with exchange suffix, e.g. 000001.SH"),
      )
      .min(1)
      .max(10)
      .describe("1-10 index codes; the exchange suffix is required"),
  }),
  handle: ({ symbols }, context) =>
    context.rest(`/api/v1/index/quotes${queryString({ symbols: symbols.join(",") })}`),
});

const getCandles = defineTool({
  name: "get_candles",
  description:
    "OHLCV candle series for one symbol from stored history (no network call). " +
    "Weekly/monthly intervals are derived on the fly from daily bars, so only 1d/1h need real stored rows. " +
    "Returns {symbol,interval,candles:[{time,open,high,low,close,volume}]}; limit is the tail window (default 500, max 2000). " +
    "An unknown symbol is a tool error with code NOT_FOUND.",
  effects: ["read"],
  schema: z.object({
    symbol: symbolField,
    interval: intervalField.optional(),
    limit: candlesLimitField.optional(),
  }),
  async handle({ symbol, interval, limit }, context) {
    const normalized = normalizeSymbol(symbol);
    const resolvedInterval = interval ?? "1d";
    const candles = await getCandleSeries(context.db, normalized, resolvedInterval, limit ?? 500);
    return { symbol: normalized, interval: resolvedInterval, candles };
  },
});

const getInstrumentProfile = defineTool({
  name: "get_instrument_profile",
  description:
    "One-round-trip symbol profile: identity, realtime quote, 52-week history summary, valuation stats and latest disclosures. " +
    "Returns {instrument,quote,history,stats,announcements} where every block is independently degradable ({status:'ok'|'unavailable',data?,note?}) " +
    "and a failing block never fails the call; only an unknown symbol is a tool error with code NOT_FOUND. quote and announcements come from the " +
    "interface-layer sources (quote.snapshot.cn or quote.snapshot.bse.cn, cn.equity.announcements); history is the latest 250 stored daily bars.",
  effects: ["read", "external"],
  schema: z.object({ symbol: symbolField }),
  handle: ({ symbol }, context) =>
    loadInstrumentProfile(context.db, normalizeSymbol(symbol), { cache: context.cache }),
});

const getIntraday = defineTool({
  name: "get_intraday",
  description:
    "Today's intraday minute series for one symbol: price line, running VWAP and per-minute volume. " +
    "Returns one degradable block {status:'ok',data:{symbol,date,prevClose?,points:[{time,price,avgPrice?,volume,amount?}]}} " +
    "or {status:'unavailable',note}. Only the most recent trading session is available (historical 1-minute data is a paid-vendor feature). " +
    "time is HH:MM exchange-local; volume is shares, amount is CNY.",
  effects: ["read", "external"],
  schema: z.object({ symbol: symbolField }),
  handle: ({ symbol }, context) =>
    context.rest(`/api/v1/instruments/${encodeURIComponent(normalizeSymbol(symbol))}/intraday`),
});

const getMinuteBars = defineTool({
  name: "get_minute_bars",
  description:
    "5/15/30/60-minute OHLCV bars with multi-day look-back. " +
    "Returns one degradable block {status:'ok',data:{symbol,interval,bars:[{time,open,high,low,close,volume,amount?}]}} " +
    "or {status:'unavailable',note}. limit is the tail window (default 240, max 1000): at 5m ~20.8 trading days, " +
    "15m ~41, 30m ~83, 60m ~166. time is a full ISO-8601 datetime with the +08:00 exchange offset.",
  effects: ["read", "external"],
  schema: z.object({
    symbol: symbolField,
    interval: z
      .enum(["5m", "15m", "30m", "60m"])
      .optional()
      .describe("Bar period in minutes (default 5m)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1_000)
      .optional()
      .describe("Tail window in bars (default 240)"),
  }),
  handle: ({ symbol, interval, limit }, context) =>
    context.rest(
      `/api/v1/instruments/${encodeURIComponent(normalizeSymbol(symbol))}/minute-bars${queryString({
        interval,
        limit,
      })}`,
    ),
});

const getDepth = defineTool({
  name: "get_depth",
  description:
    "Five-level A-share order book snapshot. " +
    "Returns one degradable block {status:'ok',data:{asks:[{price,volume}],bids:[{price,volume}],time}} or {status:'unavailable',note}. " +
    "asks are ordered best (lowest) price first and bids best (highest) first, at most five levels per side; " +
    "price is CNY, volume is shares, time is the vendor snapshot clock (+08:00). A limit-up/down session can have an empty side; " +
    "a non-A-share symbol degrades to unavailable.",
  effects: ["read", "external"],
  schema: z.object({ symbol: symbolField }),
  handle: ({ symbol }, context) =>
    context.rest(`/api/v1/instruments/${encodeURIComponent(normalizeSymbol(symbol))}/depth`),
});

const getMarketOverview = defineTool({
  name: "get_market_overview",
  description:
    "Dashboard snapshot for one market: session state, index rows with a live/cached freshness marker, the featured watchlist, " +
    "top gainers/losers, breadth and totals. Returns {asOf,market,session,indices,watchlist,movers,breadth,totals,live}. market defaults to cn. " +
    "When a licensed realtime index feed is configured this may make one upstream call per index; otherwise it serves the stored summaries.",
  effects: ["read", "external"],
  schema: z.object({
    market: z.string().trim().min(1).max(32).optional().describe("Market id (default cn)"),
  }),
  async handle({ market }, context) {
    const resolved = market ?? "cn";
    if (!marketRegistry.has(resolved)) {
      throw new McpToolError("UNKNOWN_MARKET", `Unknown market "${resolved}"`, "validation");
    }
    return getOverview(context.db, context.cache, resolved);
  },
});

const getMarketBoards = defineTool({
  name: "get_market_boards",
  description:
    "Limit-up / near-limit / broken-limit board statistics derived from the latest stored daily candles (cn only). " +
    "Returns {asOf,tradingDate,universe,limitUp:[row],nearLimit:[row],broken:[row]} where each row is " +
    "{symbol,name,price,changePct,limitPct,limitPrice,consecutive}. Limited to rows whose limit rules are tracked.",
  effects: ["read"],
  schema: z.object({
    market: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .optional()
      .describe("Market id (only cn is supported)"),
  }),
  async handle({ market }, context) {
    const resolved = market ?? "cn";
    if (resolved !== "cn") {
      throw new McpToolError(
        "UNSUPPORTED_MARKET",
        "Board statistics are only available for cn",
        "validation",
      );
    }
    const bars = await loadBoardBars(context.db);
    return computeBoards(bars, { asOf: new Date().toISOString() });
  },
});

const getMarketPools = defineTool({
  name: "get_market_pools",
  description:
    "One of the five A-share stock pools for a trading date: limit_up (涨停), limit_down (跌停), strong (强势), new (新股) or broken (炸板). " +
    "Returns a degradable block {status:'ok',data:{pool,date,rows:[{symbol,name,price,changePercent,amount?,turnoverRate?,boardCount?,firstSealTime?,lastSealTime?,sealAmount?,brokenCount?,reason?}]}} " +
    "or {status:'unavailable',note}. date defaults to today (Asia/Shanghai); a non-trading day or an unpublished pool is unavailable-with-note, " +
    "never an empty ok (so 'not published' cannot be mistaken for 'no limit-ups').",
  effects: ["read", "external"],
  schema: z.object({
    pool: z
      .enum(["limit_up", "limit_down", "strong", "new", "broken"])
      .optional()
      .describe("Pool name (default limit_up)"),
    date: z.iso
      .date()
      .optional()
      .describe("Trading date YYYY-MM-DD (default today, Asia/Shanghai)"),
  }),
  handle: ({ pool, date }, context) =>
    context.rest(`/api/v1/market/pools${queryString({ pool, date })}`),
});

const getMarketSectors = defineTool({
  name: "get_market_sectors",
  description:
    "Board catalog or board constituents. level='primary' (default) lists the catalog and level='detail' lists one board's constituents using the sector token published by the catalog. " +
    "Returns a degradable block: {status:'ok',data:{level:'primary',count,rows:[{code,name}]}} or {status:'ok',data:{level:'detail',sector,count,rows:[{symbol,name}]}}, " +
    "or {status:'unavailable',note} on upstream failure. level='detail' requires sector; level='primary' rejects it.",
  effects: ["read", "external"],
  schema: z
    .object({
      level: z.enum(["primary", "detail"]).optional().describe("Board level (default primary)"),
      sector: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .optional()
        .describe("Board token from level='primary'; required when level='detail'"),
    })
    .superRefine((values, context) => {
      if ((values.level ?? "primary") === "detail" && values.sector === undefined) {
        context.addIssue({
          code: "custom",
          message: "sector is required when level=detail",
          path: ["sector"],
        });
      }
      if ((values.level ?? "primary") === "primary" && values.sector !== undefined) {
        context.addIssue({
          code: "custom",
          message: "sector is only accepted when level=detail",
          path: ["sector"],
        });
      }
    }),
  handle: ({ level, sector }, context) =>
    context.rest(`/api/v1/market/sectors${queryString({ level, sector })}`),
});

/* ------------------------------------------------------------------ */
/* Screening (whole-market snapshot, storage fallback)                 */
/* ------------------------------------------------------------------ */

const screenStocks = defineTool({
  name: "screen_stocks",
  description:
    "One-pass A-share stock screen with a closed filter whitelist over the whole-market realtime snapshot " +
    "(the interface layer's `quote.all.cn`; falls back to stored daily closes when the vendor is unavailable). " +
    "Every filter in `filters` must hold (AND). `op` is gt/gte/lt/lte/between/eq/in/contains; `between` is inclusive and needs `value2`; " +
    "range operators and `contains` are type-restricted (numeric metrics vs text fields). Fields: symbol, name, industry, board, price, changePercent, " +
    "amount, volume, turnoverRate, pe, pb, marketCap, floatMarketCap, volumeRatio, amplitude, pct60, pctYtd (ratios are decimals: 0.0321 = 3.21%). " +
    "universe is 'cn' (whole market), 'industry:<name>' or 'watchlist'; limit (1-200) truncates only the returned rows. " +
    "Returns {status:'ok',data:{rows:[{symbol,name?,industry?,board?,price?,changePercent?,...}],total,matched,universe,asOf,source,fieldsAvailable}} " +
    "or {status:'unavailable',note}. `total` is the universe size before filtering and `matched` the rows satisfying every condition; " +
    "a field the source did not print NEVER participates in a condition (it is neither 0 nor a match), so fieldsAvailable tells you which conditions the source can answer. " +
    "`source` is 'live' (vendor print clock in asOf) or 'stored' (newest stored bar date), never the request clock.",
  effects: ["read", "external"],
  schema: ScreenerQuerySchema,
  handle: (args, context) =>
    queryScreener(context.db, args, {
      client: resolveScreenerDatasourceClient(),
      userId: context.userId,
    }),
});

/* ------------------------------------------------------------------ */
/* Research / compute                                                  */
/* ------------------------------------------------------------------ */

const researchValidate = defineTool({
  name: "research_validate",
  description:
    "Walk-forward validation of one registered experiment (purging, deflated Sharpe, PBO and A-share frictions) " +
    "that APPENDS the run to the experiment's trial ledger. This is a write: every call consumes a degree of freedom, " +
    "so the persisted trial records source='agent'. Requires an existing experimentId (create hypotheses/experiments " +
    "through the web UI or REST first) plus optional parameter overrides. " +
    "Returns {report,trial,trialCount}; report.dataQuality declares whether the bars were point-in-time. " +
    "Requires an approver session or the MCP bearer token.",
  effects: ["read", "write"],
  schema: z.object({
    experimentId: z.uuid().describe("Experiment to validate (registered hypothesis test)"),
    symbol: z.string().trim().min(1).max(32).optional().describe("Override the experiment symbol"),
    fastPeriods: z
      .array(z.number().int().min(2).max(200))
      .min(1)
      .max(8)
      .optional()
      .describe("Fast SMA grid (default from the experiment spec)"),
    slowPeriods: z
      .array(z.number().int().min(3).max(400))
      .min(1)
      .max(8)
      .optional()
      .describe("Slow SMA grid (default from the experiment spec)"),
    folds: z.number().int().min(3).max(10).optional().describe("Walk-forward folds"),
    capital: z.number().positive().max(1_000_000_000).optional().describe("Start capital"),
    calibrate: z.boolean().optional().describe("Run the calibration step (default true)"),
    dataSource: z
      .enum(["db", "datasource"])
      .optional()
      .describe("db = stored history (default); datasource = interface-layer daily bars (non-PIT)"),
    asOf: z.iso.date().optional().describe("Point-in-time cut-off YYYY-MM-DD"),
  }),
  async handle(args, context) {
    const { experimentId, ...overrides } = args;
    const result = await validateExperiment(
      context.db,
      experimentId,
      overrides,
      { source: "agent" },
      context.locale,
    );
    /**
     * Same bookkeeping the HTTP route performs: register the content-addressed
     * run and audit `experiment.validate`. A bookkeeping failure must not turn a
     * successful validation (whose trial is already persisted) into an error —
     * the client would retry and consume a second degree of freedom.
     */
    try {
      await recordValidationEvidence(context.db, {
        experimentId,
        trial: result.trial,
        report: result.report,
        overrides,
        codeVersion: context.version,
        actorId: context.userId,
        requestId: context.requestId,
      });
    } catch (error) {
      context.logger.warn({ error }, "failed to record MCP validation evidence");
    }
    return result;
  },
});

const runBacktest = defineTool({
  name: "run_backtest",
  description:
    "Run a long-only SMA-crossover backtest on stored daily history. Nothing is persisted and no money moves (code execution over stored data). " +
    "strategy.fast must be shorter than strategy.slow (defaults 20/50). Returns {symbol,currency,interval,strategy,period,metrics,equityCurve,trades}. " +
    "Insufficient history is a tool error with code UNPROCESSABLE_ENTITY.",
  effects: ["read", "code"],
  schema: z
    .object({
      symbol: symbolField,
      interval: intervalField.optional(),
      strategy: z
        .object({
          type: z.literal("sma_cross").optional(),
          fast: z
            .number()
            .int()
            .min(2)
            .max(200)
            .optional()
            .describe("Fast SMA period (default 20)"),
          slow: z
            .number()
            .int()
            .min(3)
            .max(400)
            .optional()
            .describe("Slow SMA period (default 50)"),
        })
        .optional()
        .describe("SMA crossover parameters"),
      initialCapital: z.number().positive().max(1_000_000_000).optional(),
      feeBps: z.number().min(0).max(100).optional(),
      slippageBps: z.number().min(0).max(100).optional(),
    })
    .superRefine((values, context) => {
      const fast = values.strategy?.fast ?? 20;
      const slow = values.strategy?.slow ?? 50;
      if (fast >= slow) {
        context.addIssue({
          code: "custom",
          message: "strategy.fast must be shorter than strategy.slow",
          path: ["strategy", "fast"],
        });
      }
    }),
  async handle(args, context) {
    // `BacktestRequestSchema.parse` applies the shared defaults and re-checks the
    // cross-field rule, so the catalog schema is a friendly view, not a fork.
    const request = BacktestRequestSchema.parse({
      ...args,
      strategy: { type: "sma_cross", ...args.strategy },
    });
    return executeBacktest(context.db, request);
  },
});

/* ------------------------------------------------------------------ */

/**
 * The advertised catalog. Hand-maintained on purpose: an action is only exposed
 * after someone wrote its description and side-effect tags, which is the review
 * gate that keeps a machine-readable catalog from becoming a surface nobody
 * curated.
 */
export const MCP_TOOLS: readonly McpTool[] = Object.freeze([
  getQuotes,
  getIndexQuotes,
  getCandles,
  getInstrumentProfile,
  getIntraday,
  getMinuteBars,
  getDepth,
  getMarketOverview,
  getMarketBoards,
  getMarketPools,
  getMarketSectors,
  screenStocks,
  researchValidate,
  runBacktest,
]);

/** Number of actions in the catalog (asserted by tests and documented). */
export const MCP_ACTION_COUNT = MCP_TOOLS.length;

/** Looks up one action by its wire name. */
export function findTool(name: string): McpTool | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}
