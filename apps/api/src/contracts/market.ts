import {
  AssetClassSchema,
  BacktestRequestSchema,
  BacktestResultSchema,
  CandleSchema,
  MarketOverviewSchema as CoreMarketOverviewSchema,
  IndicatorSeriesSchema,
  InstrumentDetailSchema,
  InstrumentSummarySchema,
  IntervalSchema,
} from "@epoch/core";
import { z } from "zod";

export {
  BacktestRequestSchema,
  BacktestResultSchema,
  CandleSchema,
  IndicatorSeriesSchema,
  InstrumentDetailSchema,
  InstrumentSummarySchema,
  IntervalSchema,
};

export const InstrumentListResponseSchema = z.object({
  instruments: z.array(InstrumentSummarySchema),
  total: z.number().int().nonnegative(),
  asOf: z.iso.datetime(),
});

export const CandleSeriesResponseSchema = z.object({
  symbol: z.string(),
  interval: IntervalSchema,
  candles: z.array(CandleSchema),
});

export const ListInstrumentsQuerySchema = z.object({
  q: z.string().trim().max(64).optional(),
  assetClass: AssetClassSchema.optional(),
  market: z.string().trim().max(32).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(200),
});

export const MarketQuerySchema = z.object({
  market: z.string().trim().max(32).default("cn"),
});

/* ------------------------------------------------------------------ */
/* Realtime index snapshot (`GET /api/v1/index/quotes`) and the        */
/* overview's freshness block.                                         */
/* ------------------------------------------------------------------ */

/** Public cap on one `/index/quotes` call (the vendor has no batch index feed). */
export const INDEX_QUOTE_MAX_SYMBOLS = 10;

/** Index codes need their exchange: `000001.SH`, `399001.SZ` (bare is ambiguous). */
const INDEX_SYMBOL = /^\d{6}\.(?:SH|SZ)$/i;

/**
 * Parse the comma-separated `symbols` query for the index snapshot.
 *
 * Trims, upper-cases the exchange suffix, rejects empty/bare/non-index entries
 * and enforces the 1–{@link INDEX_QUOTE_MAX_SYMBOLS} cap on the **sent** list
 * (before de-duplication), then de-duplicates preserving order. Throws with a
 * caller-fixable message; the route's zod schema turns that into the shared 400
 * envelope.
 */
export function parseIndexSymbols(raw: string): string[] {
  const parts = raw.split(",").map((entry) => entry.trim());
  if (parts.some((entry) => entry.length === 0)) {
    throw new Error("symbols must not contain empty entries (e.g. a trailing comma)");
  }
  const entries = parts.map((entry) => entry.toUpperCase());
  if (entries.length === 0) {
    throw new Error('symbols must contain at least one index code (e.g. "000001.SH")');
  }
  if (entries.length > INDEX_QUOTE_MAX_SYMBOLS) {
    throw new Error(
      `symbols accepts at most ${INDEX_QUOTE_MAX_SYMBOLS} comma-separated index codes per request`,
    );
  }
  for (const entry of entries) {
    if (!INDEX_SYMBOL.test(entry)) {
      throw new Error(
        `"${entry}" is not an index symbol: index codes need an exchange suffix (e.g. "000001.SH" or "399001.SZ")`,
      );
    }
  }
  return [...new Set(entries)];
}

/** `GET /api/v1/index/quotes` query: a comma-separated index symbol list. */
export const IndexQuotesQuerySchema = z.object({
  symbols: z
    .string({ error: "symbols is required" })
    .trim()
    .min(1, "symbols must not be empty")
    .max(200, "symbols is too long")
    .superRefine((value, context) => {
      try {
        parseIndexSymbols(value);
      } catch (error) {
        context.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "invalid symbols",
          path: ["symbols"],
        });
      }
    }),
});
export type IndexQuotesQuery = z.infer<typeof IndexQuotesQuerySchema>;

/**
 * One normalised index quote row.
 *
 * `time` is optional because the interface layer's declared fallback (the
 * certified Tencent line feed) prints price fields but **no snapshot clock**; a
 * row without `time` is a cached snapshot and must not be rendered as 实时.
 */
export const IndexQuoteSchema = z.object({
  symbol: z.string().min(1),
  price: z.number().nonnegative(),
  prevClose: z.number().nonnegative(),
  change: z.number(),
  /** Ratio vs previous close (`-0.012372` = −1.2372%). */
  changePercent: z.number(),
  open: z.number().nonnegative().optional(),
  high: z.number().nonnegative().optional(),
  low: z.number().nonnegative().optional(),
  /** Traded volume in 股. */
  volume: z.number().nonnegative().optional(),
  /** Turnover in 元. */
  amount: z.number().nonnegative().optional(),
  /** Vendor print clock, ISO-8601 with the `+08:00` exchange offset. */
  time: z.iso.datetime({ offset: true }).optional(),
});
export type IndexQuote = z.infer<typeof IndexQuoteSchema>;

/** `ok` payload: the quotes plus the freshest print instant the call produced. */
export const IndexQuotesDataSchema = z.object({
  quotes: z.array(IndexQuoteSchema).max(INDEX_QUOTE_MAX_SYMBOLS),
  /**
   * Freshest vendor print instant across the returned quotes; the server clock
   * only when no source returned a clock (never a substitute for a print time
   * when one exists).
   */
  asOf: z.iso.datetime({ offset: true }),
  /** Requested symbols the interface layer could not answer. */
  skipped: z.number().int().nonnegative().optional(),
});
export type IndexQuotesData = z.infer<typeof IndexQuotesDataSchema>;

/** Degradable block returned by `GET /api/v1/index/quotes` (always HTTP 200). */
export const IndexQuotesBlockSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  data: IndexQuotesDataSchema.optional(),
  note: z.string().optional(),
});
export type IndexQuotesBlock = z.infer<typeof IndexQuotesBlockSchema>;

/**
 * Freshness of the overview's index rows.
 *
 * - `live`: at least one index row carries a realtime vendor print (with its
 *   clock) merged over the stored summary;
 * - `cached`: no realtime print was usable, so the rows are the stored DB
 *   summaries (a missing licence or an upstream failure lands here);
 * - `missing`: there are no index rows at all (neither stored nor live).
 *
 * `staleSymbols` names the index symbols that fell back to the stored summary
 * while their siblings were refreshed — the frontend downgrades only those rows.
 */
export const MarketIndicesLiveSchema = z.object({
  indices: z.enum(["live", "cached", "missing"]),
  /** Freshest quote instant behind the index rows (print clock, not request time). */
  asOf: z.iso.datetime({ offset: true }),
  staleSymbols: z.array(z.string()).optional(),
});
export type MarketIndicesLive = z.infer<typeof MarketIndicesLiveSchema>;

/**
 * Dashboard snapshot contract.
 *
 * Extends the core schema rather than editing it: the API layer owns the new
 * `live` freshness block while `@epoch/core` keeps describing the data shape
 * every consumer already shares.
 */
export const MarketOverviewSchema = CoreMarketOverviewSchema.extend({
  live: MarketIndicesLiveSchema,
});
export type MarketOverviewResponse = z.infer<typeof MarketOverviewSchema>;

export const MarketSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  shortName: z.string(),
  description: z.string(),
  currency: z.string(),
  timezone: z.string(),
  locale: z.string(),
  exchanges: z.array(z.object({ code: z.string(), name: z.string(), suffix: z.string() })),
  sessions: z.array(z.object({ start: z.string(), end: z.string(), label: z.string().optional() })),
  session: z.object({
    status: z.enum(["pre", "open", "post", "closed"]),
    label: z.string(),
    nextEventAt: z.string().nullable(),
    localTime: z.string(),
    timezone: z.string(),
  }),
  lotSize: z.number(),
  tPlusOne: z.boolean(),
  priceLimitPct: z.number().nullable(),
  indexSymbols: z.array(z.string()),
});

export const MarketsResponseSchema = z.object({
  markets: z.array(MarketSummarySchema),
});

export const SymbolParamsSchema = z.object({
  symbol: z.string().trim().min(1).max(32),
});

/**
 * Pool names of the interface-layer capability `equity.pool.cn`.
 *
 * Kept as an enum (rather than a free string) so the vendor path mapping stays
 * closed: the API cannot ask for an arbitrary `/hslt/*` path.
 */
export const PoolNameSchema = z.enum(["limit_up", "limit_down", "strong", "new", "broken"]);
export type PoolName = z.infer<typeof PoolNameSchema>;

/** One normalised pool row (same shape the datasource layer emits). */
export const MarketPoolRowSchema = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  price: z.number().positive(),
  /** Change percent as a ratio (`0.1004` = +10.04%). */
  changePercent: z.number(),
  /** Turnover in 元. */
  amount: z.number().nonnegative().optional(),
  /** Turnover rate as a ratio. */
  turnoverRate: z.number().nonnegative().optional(),
  boardCount: z.number().int().nonnegative().optional(),
  consecutiveBoards: z.number().int().positive().optional(),
  /** `HH:MM:SS`, exchange local. */
  firstSealTime: z
    .string()
    .regex(/^\d{2}:\d{2}:\d{2}$/)
    .optional(),
  /** `HH:MM:SS`, exchange local. */
  lastSealTime: z
    .string()
    .regex(/^\d{2}:\d{2}:\d{2}$/)
    .optional(),
  /** Sealed funds in 元. */
  sealAmount: z.number().nonnegative().optional(),
  brokenCount: z.number().int().nonnegative().optional(),
  reason: z.string().min(1).optional(),
});

export const MarketPoolsQuerySchema = z.object({
  pool: PoolNameSchema.default("limit_up"),
  /** Trading date; omitted means today (Asia/Shanghai). */
  date: z.iso.date().optional(),
});

export const MarketPoolsDataSchema = z.object({
  pool: PoolNameSchema,
  date: z.iso.date(),
  rows: z.array(MarketPoolRowSchema),
});

/**
 * Degradable pool block: HTTP 200 always, `status: "unavailable"` carries a
 * diagnostic `note` (no licence, unknown pool date, non-trading day, upstream
 * failure). An empty pool is reported as unavailable-with-note rather than `ok`
 * with zero rows, so a consumer cannot mistake "not published" for "no limit-ups".
 */
export const MarketPoolsBlockSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  data: MarketPoolsDataSchema.optional(),
  note: z.string().optional(),
});

/** Board level of the interface-layer capability `equity.sector.cn`. */
export const SectorLevelSchema = z.enum(["primary", "detail"]);
export type SectorLevel = z.infer<typeof SectorLevelSchema>;

/**
 * `level=primary` lists the board catalog; `level=detail` requires the `sector`
 * token that the primary list publishes. The cross-field requirement is part of
 * the query contract so it fails as the shared 400 envelope, not as a degraded
 * block (it is a caller bug, not an upstream outage).
 */
export const MarketSectorsQuerySchema = z
  .object({
    level: SectorLevelSchema.default("primary"),
    sector: z.string().trim().min(1).max(64).optional(),
  })
  .superRefine((values, context) => {
    if (values.level === "detail" && values.sector === undefined) {
      context.addIssue({
        code: "custom",
        message: "sector is required when level=detail",
        path: ["sector"],
      });
    }
    if (values.level === "primary" && values.sector !== undefined) {
      context.addIssue({
        code: "custom",
        message: "sector is only accepted when level=detail",
        path: ["sector"],
      });
    }
  });

/** One board catalog row: `code` is the token the detail level accepts. */
export const SectorBoardRowSchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
});

/** One board constituent. */
export const SectorConstituentSchema = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
});

export const MarketSectorsDataSchema = z.discriminatedUnion("level", [
  z.object({
    level: z.literal("primary"),
    count: z.number().int().nonnegative(),
    rows: z.array(SectorBoardRowSchema),
  }),
  z.object({
    level: z.literal("detail"),
    sector: z.string().min(1),
    count: z.number().int().nonnegative(),
    rows: z.array(SectorConstituentSchema),
  }),
]);

export const MarketSectorsBlockSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  data: MarketSectorsDataSchema.optional(),
  note: z.string().optional(),
});

export const CandleQuerySchema = z.object({
  interval: IntervalSchema.default("1d"),
  limit: z.coerce.number().int().min(1).max(2_000).default(500),
});

export const IndicatorQuerySchema = z.object({
  interval: IntervalSchema.default("1d"),
  limit: z.coerce.number().int().min(200).max(2_000).default(320),
});

/* ------------------------------------------------------------------ */
/* Market cockpit: sector treemap and batched sparklines               */
/* ------------------------------------------------------------------ */

/** Universe the treemap aggregates: a watchlist, the three hot pools or the indices. */
export const TreemapUniverseSchema = z.enum(["watchlist", "pools", "index"]);
export type TreemapUniverse = z.infer<typeof TreemapUniverseSchema>;

/** Default / max nodes in one treemap response (the live path is capped at 3 batches). */
export const MARKET_TREEMAP_DEFAULT_LIMIT = 60;
export const MARKET_TREEMAP_MAX_LIMIT = 120;

export const MarketTreemapQuerySchema = z.object({
  universe: TreemapUniverseSchema.default("watchlist"),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MARKET_TREEMAP_MAX_LIMIT)
    .default(MARKET_TREEMAP_DEFAULT_LIMIT),
});
export type MarketTreemapQuery = z.infer<typeof MarketTreemapQuerySchema>;

/**
 * One treemap tile.
 *
 * `weight` is what the rectangle area is sized by: turnover (`amount`, 元) when
 * the quote carries it, otherwise `abs(changePercent)` — a percent move has no
 * currency unit, so a mixed-weight board would be dimensionally wrong and the
 * fallback is documented per node instead.
 */
export const MarketTreemapNodeSchema = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  /** `instruments.sector`; instruments without a sector are grouped under `其他`. */
  sector: z.string().min(1),
  price: z.number().nonnegative(),
  /** Ratio vs previous close (`0.1004` = +10.04%). */
  changePercent: z.number(),
  /** Turnover in 元; only the live batch feed prints it. */
  amount: z.number().nonnegative().optional(),
  weight: z.number().nonnegative(),
  /** True for index symbols (they come from `index.quote.cn`, not the stock batch). */
  isIndex: z.boolean().optional(),
  /**
   * True when the tile is the stored daily close rather than a live print: the
   * price/change come from the newest candles and the tint is not a live move.
   */
  cached: z.boolean().optional(),
});
export type MarketTreemapNode = z.infer<typeof MarketTreemapNodeSchema>;

export const MarketTreemapGroupSchema = z.object({
  sector: z.string().min(1),
  /** Sum of the group's node weights (the group rectangle area). */
  weight: z.number().nonnegative(),
  nodes: z.array(MarketTreemapNodeSchema),
});
export type MarketTreemapGroup = z.infer<typeof MarketTreemapGroupSchema>;

export const MarketTreemapDataSchema = z.object({
  /**
   * `live`: freshest vendor print clock behind the tiles.
   * `cached`: newest stored daily bar (the actual data date, not the request
   * clock) when no realtime print could be used.
   */
  asOf: z.iso.datetime({ offset: true }),
  universe: TreemapUniverseSchema,
  source: z.enum(["live", "cached"]),
  groups: z.array(MarketTreemapGroupSchema),
  /** Requested universe symbols that had neither a live quote nor a stored close. */
  skipped: z.number().int().nonnegative().optional(),
  /** Partial-degradation note (some tiles use stored closes; data date included). */
  note: z.string().optional(),
});
export type MarketTreemapData = z.infer<typeof MarketTreemapDataSchema>;

export const MarketTreemapBlockSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  data: MarketTreemapDataSchema.optional(),
  note: z.string().optional(),
});
export type MarketTreemapBlock = z.infer<typeof MarketTreemapBlockSchema>;

/* ------------------------------------------------------------------ */
/* Batched sparkline (`GET /api/v1/market/sparkline`)                  */
/* ------------------------------------------------------------------ */

/** Public cap on one sparkline call; each symbol costs one storage read. */
export const MARKET_SPARKLINE_MAX_SYMBOLS = 50;
/** Public cap on the point count (matches the 30-bar dashboard sparkline plus headroom). */
export const MARKET_SPARKLINE_MAX_POINTS = 60;
export const MARKET_SPARKLINE_DEFAULT_POINTS = 40;

/** Platform symbol: upper-case alphanumerics, `.`, `-` (e.g. `600519.SH`). */
const SPARKLINE_SYMBOL = /^[A-Z0-9][A-Z0-9.-]*$/;

/**
 * Parse the comma-separated `symbols` query for the sparkline block.
 *
 * Trims, upper-cases, rejects empty/invalid entries and enforces the
 * 1–{@link MARKET_SPARKLINE_MAX_SYMBOLS} cap on the **sent** list (before
 * de-duplication), then de-duplicates preserving order. Throws with a
 * caller-fixable message; the route's zod schema turns that into the shared 400
 * envelope.
 */
export function parseSparklineSymbols(raw: string): string[] {
  const parts = raw.split(",").map((entry) => entry.trim());
  if (parts.some((entry) => entry.length === 0)) {
    throw new Error("symbols must not contain empty entries (e.g. a trailing comma)");
  }
  const entries = parts.map((entry) => entry.toUpperCase());
  if (entries.length === 0) {
    throw new Error('symbols must contain at least one symbol (e.g. "600519.SH")');
  }
  if (entries.length > MARKET_SPARKLINE_MAX_SYMBOLS) {
    throw new Error(
      `symbols accepts at most ${MARKET_SPARKLINE_MAX_SYMBOLS} comma-separated symbols per request`,
    );
  }
  for (const entry of entries) {
    if (entry.length > 32 || !SPARKLINE_SYMBOL.test(entry)) {
      throw new Error(
        `"${entry}" is not a platform symbol (expected e.g. "600519.SH" or "000001.SH")`,
      );
    }
  }
  return [...new Set(entries)];
}

export const MarketSparklineQuerySchema = z.object({
  symbols: z
    .string({ error: "symbols is required" })
    .trim()
    .min(1, "symbols must not be empty")
    .max(2_000, "symbols is too long")
    .superRefine((value, context) => {
      try {
        parseSparklineSymbols(value);
      } catch (error) {
        context.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "invalid symbols",
          path: ["symbols"],
        });
      }
    }),
  points: z.coerce
    .number()
    .int()
    .min(1)
    .max(MARKET_SPARKLINE_MAX_POINTS)
    .default(MARKET_SPARKLINE_DEFAULT_POINTS),
});
export type MarketSparklineQuery = z.infer<typeof MarketSparklineQuerySchema>;

/** One symbol's stored close series; `from`/`to` are the first/last bar clocks. */
export const MarketSparklineSeriesSchema = z.object({
  symbol: z.string().min(1),
  closes: z.array(z.number()).min(1).max(MARKET_SPARKLINE_MAX_POINTS),
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
});
export type MarketSparklineSeries = z.infer<typeof MarketSparklineSeriesSchema>;

export const MarketSparklineDataSchema = z.object({
  series: z.array(MarketSparklineSeriesSchema),
  /** Requested symbols with no stored daily close (unknown or not yet ingested). */
  missing: z.array(z.string()).optional(),
});
export type MarketSparklineData = z.infer<typeof MarketSparklineDataSchema>;

export const MarketSparklineBlockSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  data: MarketSparklineDataSchema.optional(),
  note: z.string().optional(),
});
export type MarketSparklineBlock = z.infer<typeof MarketSparklineBlockSchema>;

/* ------------------------------------------------------------------ */
/* 全市场行业地图（GET /api/v1/market/map）                             */
/* ------------------------------------------------------------------ */

/**
 * 地图口径：当前只有 A 股（`instruments.market = "cn"`）被行业分类覆盖，所以
 * `universe` 只接受 `cn`——其它值在参数层就是 400，而不是悄悄换成别的市场。
 */
export const MarketMapUniverseSchema = z.enum(["cn"]);
export type MarketMapUniverse = z.infer<typeof MarketMapUniverseSchema>;

/** Area basis of a market-map tile: market capitalisation or turnover. */
export const MarketMapWeightSchema = z.enum(["marketCap", "amount"]);
export type MarketMapWeight = z.infer<typeof MarketMapWeightSchema>;

/**
 * What the tile areas are actually proportional to.
 *
 * `volume` is the stored-data fallback: the candle table carries traded shares
 * but neither turnover nor market cap, and the block reports that rather than
 * disguising volume as turnover. `equal` means no weight cell was usable.
 */
export const MarketMapWeightBasisSchema = z.enum(["marketCap", "amount", "volume", "equal"]);
export type MarketMapWeightBasis = z.infer<typeof MarketMapWeightBasisSchema>;

export const MarketMapQuerySchema = z.object({
  universe: MarketMapUniverseSchema.default("cn"),
  /** Area basis: market cap (default) or turnover. */
  weight: MarketMapWeightSchema.default("marketCap"),
  /** Node count (100-800, default 300); breadth always covers the whole market. */
  limit: z.coerce.number().int().min(100).max(800).default(300),
});
export type MarketMapQuery = z.infer<typeof MarketMapQuerySchema>;

/** One stock tile of the map. */
export const MarketMapNodeSchema = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  /** Latest price (CNY): live snapshot price, or the newest stored close. */
  price: z.number().positive(),
  /** Ratio vs previous close (`0.1004` = +10.04%). */
  changePercent: z.number(),
  /**
   * Turnover in 元 when the source prints it. The stored daily candles carry
   * volume but no turnover, so this field is currently never emitted — it stays
   * in the contract for a future source rather than being filled with a guess.
   */
  amount: z.number().nonnegative().optional(),
  /** Total market capitalisation in 元 (live snapshot only). */
  marketCap: z.number().nonnegative().optional(),
  /** Free-float market capitalisation in 元 (live snapshot only). */
  floatMarketCap: z.number().nonnegative().optional(),
});
export type MarketMapNode = z.infer<typeof MarketMapNodeSchema>;

/** One industry group; `changePercent` is the group's weighted average. */
export const MarketMapGroupSchema = z.object({
  industry: z.string().min(1),
  changePercent: z.number(),
  nodes: z.array(MarketMapNodeSchema),
});
export type MarketMapGroup = z.infer<typeof MarketMapGroupSchema>;

/**
 * Breadth buckets, in display order.
 *
 * Executable definition (percent = ratio × 100):
 * `≤-7` = `p ≤ -7`; `-7~-5` = `-7 < p ≤ -5`; `-5~-3` = `-5 < p ≤ -3`;
 * `-3~-1` = `-3 < p ≤ -1`; `-1~1` = `-1 < p < 1` (flat); `1~3` = `1 ≤ p < 3`;
 * `3~5` = `3 ≤ p < 5`; `5~7` = `5 ≤ p < 7`; `≥7` = `p ≥ 7`.
 * The buckets are a partition of the real line (no gap, no overlap), and their
 * order is the wire order of `breadth.bins`.
 */
export const MARKET_MAP_BREADTH_BUCKETS = [
  "≤-7",
  "-7~-5",
  "-5~-3",
  "-3~-1",
  "-1~1",
  "1~3",
  "3~5",
  "5~7",
  "≥7",
] as const;
export type MarketMapBreadthBucket = (typeof MARKET_MAP_BREADTH_BUCKETS)[number];

export const MarketMapBreadthBinSchema = z.object({
  bucket: z.enum(MARKET_MAP_BREADTH_BUCKETS),
  count: z.number().int().nonnegative(),
});
export type MarketMapBreadthBin = z.infer<typeof MarketMapBreadthBinSchema>;

/** Market breadth: the nine buckets plus the signed up/down/flat counts. */
export const MarketMapBreadthSchema = z.object({
  bins: z.array(MarketMapBreadthBinSchema).length(MARKET_MAP_BREADTH_BUCKETS.length),
  up: z.number().int().nonnegative(),
  down: z.number().int().nonnegative(),
  flat: z.number().int().nonnegative(),
});
export type MarketMapBreadth = z.infer<typeof MarketMapBreadthSchema>;

/** Per-industry summary with its leader (the strongest node). */
export const MarketMapIndustrySchema = z.object({
  industry: z.string().min(1),
  changePercent: z.number(),
  nodes: z.number().int().nonnegative(),
  leader: MarketMapNodeSchema,
});
export type MarketMapIndustry = z.infer<typeof MarketMapIndustrySchema>;

export const MarketMapDataSchema = z.object({
  /** Data date of the newest daily close behind the map (`YYYY-MM-DD`). */
  asOf: z.iso.date(),
  /** `live` = whole-market realtime snapshot; `stored` = latest stored closes. */
  source: z.enum(["live", "stored"]),
  /** What tile areas are proportional to; `equal` when no weight cell was usable. */
  weightBasis: MarketMapWeightBasisSchema,
  /** Snapshot print clock (ISO-8601, `+08:00`); present only when `source` is `live`. */
  updatedAt: z.iso.datetime({ offset: true }).optional(),
  /** Classified stocks drawn on the map (the reachable subset of `total`). */
  covered: z.number().int().nonnegative(),
  /** Node cap this block was built with. */
  limit: z.number().int().positive(),
  groups: z.array(MarketMapGroupSchema),
  breadth: MarketMapBreadthSchema,
  industries: z.array(MarketMapIndustrySchema),
  /** Number of nodes in the map (= breadth denominator). */
  total: z.number().int().nonnegative(),
});
export type MarketMapData = z.infer<typeof MarketMapDataSchema>;

/** Degradable block: HTTP 200 always; malformed params are the shared 400. */
export const MarketMapBlockSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  data: MarketMapDataSchema.optional(),
  note: z.string().optional(),
});
export type MarketMapBlock = z.infer<typeof MarketMapBlockSchema>;

/** Catalog row without a quote (fund/futures have no candle-driven summary). */
export const CatalogInstrumentSchema = z.object({
  symbol: z.string(),
  name: z.string(),
  market: z.string(),
  exchange: z.string(),
  currency: z.string(),
  assetClass: z.string(),
  board: z.string().nullable(),
});

export const InstrumentCatalogQuerySchema = z.object({
  q: z.string().trim().max(64).optional(),
  assetClass: z.string().trim().max(32).optional(),
  market: z.string().trim().max(32).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(200),
  offset: z.coerce.number().int().min(0).default(0),
});

export const InstrumentCatalogResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  instruments: z.array(CatalogInstrumentSchema),
});
