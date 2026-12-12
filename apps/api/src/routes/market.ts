import { getMarketSessionStatus, marketRegistry } from "@epoch/core";
import {
  createDatasourceClient,
  DatasourceError,
  registerBuiltinEndpoints,
} from "@epoch/datasource";
import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import {
  MarketMapBlockSchema,
  MarketMapQuerySchema,
  MarketOverviewSchema,
  MarketPoolRowSchema,
  MarketPoolsBlockSchema,
  MarketPoolsQuerySchema,
  MarketQuerySchema,
  MarketSectorsBlockSchema,
  MarketSectorsDataSchema,
  MarketSectorsQuerySchema,
  MarketSparklineBlockSchema,
  MarketSparklineQuerySchema,
  MarketsResponseSchema,
  MarketTreemapBlockSchema,
  MarketTreemapQuerySchema,
  type PoolName,
  parseSparklineSymbols,
} from "../contracts";
import { HttpError } from "../lib/errors";
import { computeBoards, loadBoardBars } from "../services/boards";
import { getOverview } from "../services/market";
import { getSparkline, getTreemap } from "../services/market-board";
import { getMarketMap } from "../services/market-map";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

const BoardRowSchema = z.object({
  symbol: z.string(),
  name: z.string(),
  price: z.number(),
  changePct: z.number(),
  limitPct: z.number(),
  limitPrice: z.number(),
  consecutive: z.number().int().nonnegative(),
});

const BoardsResponseSchema = z.object({
  asOf: z.iso.datetime(),
  tradingDate: z.string(),
  universe: z.number().int().nonnegative(),
  limitUp: z.array(BoardRowSchema),
  nearLimit: z.array(BoardRowSchema),
  broken: z.array(BoardRowSchema),
});

const boardsRoute = createRoute({
  method: "get",
  path: "/api/v1/market/boards",
  tags: ["market"],
  summary: "Limit-up / near-limit / broken boards derived from daily candles",
  operationId: "getMarketBoards",
  request: {
    query: z.object({ market: z.string().trim().max(32).default("cn") }),
  },
  responses: {
    200: jsonContent(BoardsResponseSchema, "Board statistics"),
    400: errorContent("Unsupported market"),
  },
});

/* ------------------------------------------------------------------ */
/* Pool / sector blocks (interface layer capability `equity.pool.cn`,  */
/* `equity.sector.cn`).                                               */
/* ------------------------------------------------------------------ */

/** Interface-layer capability for the five涨跌股池 (currently Biying). */
const POOL_CAPABILITY = "equity.pool.cn";
/** Interface-layer capability for the board catalog + board constituents. */
const SECTOR_CAPABILITY = "equity.sector.cn";
/** Per-upstream deadline: a degraded block renders instead of hanging the page. */
const BLOCK_TIMEOUT_MS = 5_000;
/** Asia/Shanghai is UTC+8 all year (no DST). */
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;

/**
 * The slice of `DatasourceClient` this module needs.
 *
 * Declared structurally like `services/instrument-profile.ts`, so tests inject a
 * fake client (no network) while a real `DatasourceClient` satisfies it without
 * adaptation.
 */
export interface MarketDatasourceClient {
  run(
    id: string,
    params?: Record<string, unknown>,
    options?: { cache?: boolean; timeoutMs?: number },
  ): Promise<{ data: unknown }>;
}

let defaultClient: MarketDatasourceClient | null = null;

/**
 * Process-wide interface-layer client.
 *
 * `registerBuiltinEndpoints()` is idempotent (it only adds missing ids), so this
 * lazy fallback is safe next to the datasource routes that register the same
 * catalog at import time.
 */
export function resolveMarketDatasourceClient(): MarketDatasourceClient {
  if (defaultClient === null) {
    registerBuiltinEndpoints();
    defaultClient = createDatasourceClient();
  }
  return defaultClient;
}

/** Test seam. `null` restores the lazy process-wide client. */
export function configureMarketDatasourceClient(
  client: MarketDatasourceClient | null = null,
): void {
  defaultClient = client;
}

/** Diagnostic suffix for a degraded block; never leaks URLs or the licence. */
function datasourceNote(label: string, error: unknown): string {
  if (error instanceof DatasourceError) return `${label} unavailable (${error.code}).`;
  return `${label} unavailable.`;
}

/** Today on the exchange calendar (`YYYY-MM-DD`, Asia/Shanghai). */
export function shanghaiToday(nowMs: number = Date.now()): string {
  return new Date(nowMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

/** Normalised datasource pool payload; the API re-validates it defensively. */
const PoolRowsPayloadSchema = z.object({
  rows: z.array(MarketPoolRowSchema),
});

/**
 * One pool as a degradable block.
 *
 * The interface layer owns the vendor mapping, the 60s cache and the host
 * throttle; this loader only validates the normalised payload and turns a
 * failure or an empty pool into `{ status: "unavailable", note }` — never an
 * HTTP error. An empty pool is reported as unavailable because the vendor
 * publishes nothing for a non-trading day and has not published intraday yet;
 * `ok` with zero rows would read like "there were no limit-ups".
 */
async function loadPools(
  pool: PoolName,
  date: string,
): Promise<z.infer<typeof MarketPoolsBlockSchema>> {
  try {
    const run = await resolveMarketDatasourceClient().run(
      POOL_CAPABILITY,
      { pool, date },
      { timeoutMs: BLOCK_TIMEOUT_MS },
    );
    const parsed = PoolRowsPayloadSchema.safeParse(run.data);
    if (!parsed.success) {
      return { status: "unavailable", note: "Pool payload failed validation." };
    }
    if (parsed.data.rows.length === 0) {
      return {
        status: "unavailable",
        note: `No ${pool} pool rows for ${date}: non-trading day or the vendor has not published the pool yet.`,
      };
    }
    return { status: "ok", data: { pool, date, rows: parsed.data.rows } };
  } catch (error) {
    return { status: "unavailable", note: datasourceNote("Pool", error) };
  }
}

/**
 * Board catalog or one board's constituents, as a degradable block.
 *
 * Both levels share `equity.sector.cn`; the `level`/`sector` cross-field rule is
 * enforced by the query schema (a 400), so a valid request that still fails
 * upstream degrades with a note instead of a 5xx.
 */
async function loadSectors(
  level: "primary" | "detail",
  sector: string | undefined,
): Promise<z.infer<typeof MarketSectorsBlockSchema>> {
  try {
    const params = level === "detail" ? { level, sector } : { level };
    const run = await resolveMarketDatasourceClient().run(SECTOR_CAPABILITY, params, {
      timeoutMs: BLOCK_TIMEOUT_MS,
    });
    const parsed = MarketSectorsDataSchema.safeParse(run.data);
    if (!parsed.success) {
      return { status: "unavailable", note: "Sector payload failed validation." };
    }
    return { status: "ok", data: parsed.data };
  } catch (error) {
    return { status: "unavailable", note: datasourceNote("Sector", error) };
  }
}

const poolsRoute = createRoute({
  method: "get",
  path: "/api/v1/market/pools",
  tags: ["market"],
  summary: "Limit-up / limit-down / strong / new-listing / broken-limit pools",
  description:
    'One degradable block per pool from the interface layer capability `equity.pool.cn` (currently Biying `cn.equity.pools_biying`, 60s cache). `pool` selects limit_up (`ztgc`), limit_down (`dtgc`), strong (`qsgc`), new (`cxgc`) or broken (`zbgc`); `date` defaults to today (Asia/Shanghai). Rows carry `symbol`, `name`, `price`, `changePercent` (ratio), `amount` (元), `turnoverRate` (ratio) and, when the pool publishes them, `boardCount`, `firstSealTime`/`lastSealTime` (`HH:MM:SS`), `sealAmount` (元), `brokenCount` and `reason`. A non-trading date or an empty pool returns `status: "unavailable"` with a note (never an empty `ok`); the envelope stays 200. An unknown pool name or a malformed date is the shared 400 envelope.',
  operationId: "getMarketPools",
  request: { query: MarketPoolsQuerySchema },
  responses: {
    200: jsonContent(MarketPoolsBlockSchema, "Pool block (degradable)"),
    400: errorContent("Invalid pool or date"),
  },
});

const sectorsRoute = createRoute({
  method: "get",
  path: "/api/v1/market/sectors",
  tags: ["market"],
  summary: "Board catalog and board constituents",
  description:
    'Degradable block from the interface layer capability `equity.sector.cn` (currently Biying `cn.equity.sectors_biying`, 60s cache). `level=primary` returns the board catalog as `rows: [{ code, name }]`: the vendor publishes a single board token per row, so `code` (the value `level=detail` accepts) and `name` are the same vendor token, never a re-derived label. `level=detail` requires `sector` and returns the board constituents as `rows: [{ symbol, name }]` with `count` derived from the returned rows. A missing sector for `level=detail` is a 400; an upstream failure is `status: "unavailable"` with a note and the envelope stays 200.',
  operationId: "getMarketSectors",
  request: { query: MarketSectorsQuerySchema },
  responses: {
    200: jsonContent(MarketSectorsBlockSchema, "Sector block (degradable)"),
    400: errorContent("Invalid level or sector"),
  },
});

const marketsRoute = createRoute({
  method: "get",
  path: "/api/v1/markets",
  tags: ["market"],
  summary: "Registered market modules, calendars and current session state",
  operationId: "listMarkets",
  responses: {
    200: jsonContent(MarketsResponseSchema, "Market modules"),
  },
});

/* ------------------------------------------------------------------ */
/* Market cockpit: sector treemap and batched sparkline.               */
/* ------------------------------------------------------------------ */

/** The live treemap is a 2s snapshot; the browser may reuse it for the same window. */
const TREEMAP_CACHE_CONTROL = "public, max-age=2";
/** The sparkline is a storage read with a 60s server-side cache. */
const SPARKLINE_CACHE_CONTROL = "public, max-age=60";

const treemapRoute = createRoute({
  method: "get",
  path: "/api/v1/market/treemap",
  tags: ["market"],
  summary: "Sector treemap for the watchlist, hot pools or the index strip",
  description:
    "Layout-ready sector treemap for the cockpit. `universe` picks the symbols: `watchlist` (a signed-in user's own watchlists, otherwise the featured watchlist, falling back to the market module's `featuredSymbols` when none is seeded; at most 60), `pools` (the `limit_up` / `strong` / `broken` pools, de-duplicated in that order, at most 40) or `index` (the market module's 3-5 index codes). Stock tiles are fetched through the interface layer capability `quote.batch.cn` in batches of at most 20 symbols and at most **3 upstream batches per request**; index tiles use `index.quote.cn` (no batch upstream exists for indices). Each tile carries `symbol`, `name`, `sector` (from `instruments.sector`; instruments without a sector are grouped under `其他`), `price`, `changePercent` (ratio), `amount` (元, when the feed prints it), `weight` (turnover when available, otherwise `abs(changePercent)`) and `isIndex` for index rows. Tiles are sorted by `weight`, truncated to `limit` (default 60, max 120), grouped by sector, and the groups are ordered by their summed weight. `data.asOf` is the freshest vendor print clock when `source` is `live`, and the actual newest stored bar date when the live feeds could not answer. Every tile the realtime feeds missed falls back to the newest stored daily close (`changePercent` from the last two closes), is flagged `cached: true`, and the note states how many tiles and which data date were used — the response never invents a live price or a request-time stamp. A dead pool or a missing `BY_API_KEY` degrades with a note and the envelope stays 200; an unknown `universe` or an out-of-range `limit` is the shared 400 envelope. `Cache-Control: public, max-age=2`.",
  operationId: "getMarketTreemap",
  request: { query: MarketTreemapQuerySchema },
  responses: {
    200: jsonContent(MarketTreemapBlockSchema, "Treemap block (degradable)"),
    400: errorContent("Invalid universe or limit"),
  },
});

const sparklineRoute = createRoute({
  method: "get",
  path: "/api/v1/market/sparkline",
  tags: ["market"],
  summary: "Batched stored daily-close sparklines for 1-50 symbols",
  description:
    'Inline-chart series for the cockpit, read **only from storage**: `symbols` is a comma-separated list of 1-50 platform symbols (e.g. `600519.SH,000001.SZ`) and `points` (1-60, default 40) is the number of newest daily closes per symbol. `data.series` keeps the requested symbol order and each entry carries `symbol`, `closes` (oldest to newest, at most `points` values), `from` and `to` (the first/last bar clock). Symbols with no stored daily bar are listed in `data.missing` instead of being returned as an empty series; when nothing at all is found the block is `status: "unavailable"` with a note. No datasource is called, so a missing licence cannot affect this endpoint; an invalid symbol list, more than 50 symbols, or out-of-range `points` is the shared 400 envelope. `Cache-Control: public, max-age=60`.',
  operationId: "getMarketSparkline",
  request: { query: MarketSparklineQuerySchema },
  responses: {
    200: jsonContent(MarketSparklineBlockSchema, "Sparkline block (degradable)"),
    400: errorContent("Invalid symbols list or points"),
  },
});

const overviewRoute = createRoute({
  method: "get",
  path: "/api/v1/market/overview",
  tags: ["market"],
  summary: "Dashboard snapshot: indices, watchlist, movers and breadth",
  operationId: "getMarketOverview",
  request: { query: MarketQuerySchema },
  responses: {
    200: jsonContent(MarketOverviewSchema, "Market overview"),
    400: errorContent("Unknown market"),
  },
});

/* ------------------------------------------------------------------ */
/* 全市场行业地图（GET /api/v1/market/map）                             */
/* ------------------------------------------------------------------ */

/** The map is a storage read recomputed at most once a minute. */
const MARKET_MAP_CACHE_CONTROL = "public, max-age=60";

const marketMapRoute = createRoute({
  method: "get",
  path: "/api/v1/market/map",
  tags: ["market"],
  summary: "Whole-market industry map: groups, breadth and industry leaders",
  description:
    "A **stored-data** industry map for the whole A-share market: `universe` only accepts `cn` (any other value is the shared 400 envelope). Every cn instrument with **two** stored daily closes becomes a node — `symbol`, `name`, `price` (latest close), `changePercent` (ratio vs the previous close) — grouped by its `instrument_industries.industry` (populated by `pnpm db:sync-industries`; instruments without a classification, including index/ETF rows, are grouped under `其他`). `groups[]` carries the nodes sorted by `changePercent` (desc, then `symbol`), the group order is node count (desc), then weighted `changePercent` (desc); a group's `changePercent` is the **volume-weighted** average (latest daily volume in 股; equal weights when no volume is available — the candle store carries no turnover, so no `amount` is invented). `industries[]` mirrors the groups with `nodes` count and a `leader` (the group's strongest node). `breadth.bins` is a nine-bucket partition of the change percent (`≤-7`, `-7~-5`, `-5~-3`, `-3~-1`, `-1~1` flat, `1~3`, `3~5`, `5~7`, `≥7`), with `up`/`down`/`flat` counts. `asOf` is the **data date of the newest stored bar**, never the request clock; `source` is always `stored` and no datasource is called. Instruments with fewer than two usable closes are counted in `note` instead of being plotted as 0% tiles. No stored closes at all returns 200 + `status: \"unavailable\"` with a note. `Cache-Control: public, max-age=60`.",
  operationId: "getMarketMap",
  request: { query: MarketMapQuerySchema },
  responses: {
    200: jsonContent(MarketMapBlockSchema, "Market map block (stored, degradable)"),
    400: errorContent("Invalid universe"),
  },
});

export function registerMarketRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(marketsRoute, async (c) => {
      const markets = marketRegistry.list().map(({ definition }) => {
        const session = getMarketSessionStatus(definition.id);
        return {
          id: definition.id,
          name: definition.name,
          shortName: definition.shortName,
          description: definition.description,
          currency: definition.currency,
          timezone: definition.timezone,
          locale: definition.locale,
          exchanges: definition.exchanges,
          sessions: definition.sessions,
          session,
          lotSize: definition.lotSize,
          tPlusOne: definition.tPlusOne,
          priceLimitPct: definition.defaultPriceLimitPct,
          indexSymbols: definition.indexSymbols,
        };
      });
      return c.json({ markets }, 200);
    })
    .openapi(overviewRoute, async (c) => {
      const { market } = c.req.valid("query");
      if (!marketRegistry.has(market)) {
        throw new HttpError(400, "UNKNOWN_MARKET", `Unknown market "${market}"`);
      }
      const overview = await getOverview(c.get("db"), c.get("cache"), market);
      return c.json(overview, 200);
    })
    .openapi(boardsRoute, async (c) => {
      const { market } = c.req.valid("query");
      if (market !== "cn") {
        throw new HttpError(
          400,
          "UNSUPPORTED_MARKET",
          "Board statistics are only available for cn",
        );
      }
      const bars = await loadBoardBars(c.get("db"));
      return c.json(computeBoards(bars, { asOf: new Date().toISOString() }), 200);
    })
    .openapi(poolsRoute, async (c) => {
      const { pool, date } = c.req.valid("query");
      return c.json(await loadPools(pool, date ?? shanghaiToday()), 200);
    })
    .openapi(sectorsRoute, async (c) => {
      const { level, sector } = c.req.valid("query");
      return c.json(await loadSectors(level, sector), 200);
    })
    .openapi(treemapRoute, async (c) => {
      const { universe, limit } = c.req.valid("query");
      // The 2s freshness window lives in the service cache; the header lets an
      // identical browser request reuse the same window instead of re-asking.
      c.header("cache-control", TREEMAP_CACHE_CONTROL);
      const userId = c.get("user")?.id;
      return c.json(
        await getTreemap(c.get("db"), c.get("cache"), {
          universe,
          limit,
          ...(userId === undefined ? {} : { userId }),
        }),
        200,
      );
    })
    .openapi(sparklineRoute, async (c) => {
      const { symbols: raw, points } = c.req.valid("query");
      // The query schema already ran the parser; run it again for the canonical
      // (trimmed/upper-cased/de-duplicated) list the storage read consumes.
      const symbols = parseSparklineSymbols(raw);
      c.header("cache-control", SPARKLINE_CACHE_CONTROL);
      return c.json(await getSparkline(c.get("db"), c.get("cache"), { symbols, points }), 200);
    })
    .openapi(marketMapRoute, async (c) => {
      // `universe` is validated by the query schema (`cn` only); the block is
      // always 200 and carries its own degradation note.
      c.header("cache-control", MARKET_MAP_CACHE_CONTROL);
      const { universe, weight, limit } = c.req.valid("query");
      return c.json(
        await getMarketMap(c.get("db"), c.get("cache"), {
          universe,
          weight,
          limit,
          client: resolveMarketDatasourceClient(),
        }),
        200,
      );
    });
}
