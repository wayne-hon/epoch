import { DatasourceError } from "@epoch/datasource";
import {
  type Db,
  findInstrumentBySymbol,
  latestAuctionDateAtOrBefore,
  listInstrumentCatalog,
  readAuctionBookSnapshots,
  readAuctionPrints,
} from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import {
  CandleQuerySchema,
  CandleSeriesResponseSchema,
  type DepthBlock,
  DepthBlockSchema,
  DepthDataSchema,
  IndicatorQuerySchema,
  IndicatorSeriesSchema,
  InstrumentCatalogQuerySchema,
  InstrumentCatalogResponseSchema,
  InstrumentDetailSchema,
  InstrumentListResponseSchema,
  InstrumentProfileResponseSchema,
  type IntradayBlock,
  IntradayBlockSchema,
  IntradaySeriesSchema,
  ListInstrumentsQuerySchema,
  type MinuteBarsBlock,
  MinuteBarsBlockSchema,
  MinuteBarsPayloadSchema,
  type MinuteBarsQuery,
  MinuteBarsQuerySchema,
  SymbolParamsSchema,
} from "../contracts";
import { type AuctionLivePhase, auctionLivePhaseAt } from "../services/auction-live-window";
import { buildIndicatorSeries } from "../services/indicators";
import {
  getInstrumentProfile,
  resolveInstrumentProfileClient,
} from "../services/instrument-profile";
import { getCandleSeries, getInstrumentDetail, getSummaries } from "../services/market";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/instruments",
  tags: ["instruments"],
  summary: "List tracked instruments with the latest quote",
  operationId: "listInstruments",
  request: { query: ListInstrumentsQuerySchema },
  responses: {
    200: jsonContent(InstrumentListResponseSchema, "Instrument summaries"),
    400: errorContent("Invalid query"),
  },
});

const detailRoute = createRoute({
  method: "get",
  path: "/api/v1/instruments/{symbol}",
  tags: ["instruments"],
  summary: "Instrument profile, quote and rolling statistics",
  operationId: "getInstrument",
  request: { params: SymbolParamsSchema },
  responses: {
    200: jsonContent(InstrumentDetailSchema, "Instrument detail"),
    404: errorContent("Instrument not found"),
  },
});

/**
 * Aggregate profile for the symbol page: identity + quote + 52-week history +
 * valuation + latest disclosures in one round trip.
 *
 * Every data block is independently degradable (`{ status, data?, note? }`) and
 * an unavailable block never fails the request — only an unknown symbol is a
 * 404. Quote and announcement freshness is owned by the interface layer (5s /
 * 60s TTL); the DB-backed history block is cached by the request cache (60s).
 */
const profileRoute = createRoute({
  method: "get",
  path: "/api/v1/instruments/{symbol}/profile",
  tags: ["instruments"],
  summary: "Aggregated symbol profile (identity, quote, valuations, disclosures)",
  description:
    'One-round-trip aggregate for the symbol detail page. Returns `instrument` (from the instruments row), `quote` (interface layer `cn.quote.sina`, 2s TTL), `history` (latest 250 stored daily bars: lastClose/changePct/high52w/low52w plus changeYtd when a previous-year base sits inside the window, 60s TTL), `stats` (valuation: marketCap, floatMarketCap, pe, pb, turnoverRate, amplitude and the snapshot clock from the interface layer `cn.equity.quote_biying`; marketCap falls back to shares × price and is tagged `marketCapSource: "derived"`; fields without a source are omitted, never zero-filled), and `announcements` (CNINFO `cn.equity.announcements`, 60s TTL, at most 5). Each block is `{ status: "ok" | "unavailable", data?, note? }`: a failing block degrades on its own and the response stays 200. Announcements degrade with a note when no CNINFO orgId can be derived for the symbol. 全市场覆盖：合法 A 股代码即使不在本地标的池也返回 200，`tracked: false` 表示档案由接口层临时组装（行情/日线/估值来自数据源，档案与公告暂缺）；只有**不是 A 股代码**的符号才是 404。',
  operationId: "getInstrumentProfile",
  request: { params: SymbolParamsSchema },
  responses: {
    200: jsonContent(InstrumentProfileResponseSchema, "Aggregated symbol profile"),
    404: errorContent("Instrument not found"),
  },
});

const candlesRoute = createRoute({
  method: "get",
  path: "/api/v1/instruments/{symbol}/candles",
  tags: ["instruments"],
  summary: "OHLCV series, weekly and monthly views are derived on the fly",
  operationId: "getCandles",
  request: { params: SymbolParamsSchema, query: CandleQuerySchema },
  responses: {
    200: jsonContent(CandleSeriesResponseSchema, "Candle series"),
    404: errorContent("Instrument not found"),
  },
});

const indicatorsRoute = createRoute({
  method: "get",
  path: "/api/v1/instruments/{symbol}/indicators",
  tags: ["instruments"],
  summary: "Moving averages, RSI and MACD aligned to the candle series",
  operationId: "getIndicators",
  request: { params: SymbolParamsSchema, query: IndicatorQuerySchema },
  responses: {
    200: jsonContent(IndicatorSeriesSchema, "Indicator series"),
    404: errorContent("Instrument not found"),
  },
});

/** Interface-layer endpoint for today's intraday series (2s TTL on the endpoint). */
const INTRADAY_ENDPOINT = "cn.equity.intraday_today";
/**
 * Interface-layer capability for 5/15/30/60-minute bars (30s TTL on the primary).
 *
 * Resolving the capability (not the endpoint id) makes the route follow vendor
 * priority: with a `BY_API_KEY` the chain is Biying
 * (`cn.equity.minute_bars_biying`, `probation`) → Sina
 * (`cn.equity.minute_bars`, `certified`, declared as Biying's fallback), and
 * `VENDOR_PRIORITY=biying` pins that order explicitly. Without a licence the
 * vendor is excluded and Sina serves exactly as before.
 */
const MINUTE_BARS_CAPABILITY = "equity.minute_bars.cn";
/**
 * Sina's minute endpoint, used directly for one edge case: Biying caps its tail
 * window at 500 bars while the public contract allows 1000. A request beyond
 * Biying's cap is served by the certified Sina feed, whose measured cap is 1000,
 * instead of degrading the whole block with `invalid_params`.
 */
const MINUTE_BARS_SINA_ENDPOINT = "cn.equity.minute_bars";
/** Biying's parameter cap on `limit` (tail rows); above it Sina is the only source. */
const MINUTE_BARS_BIYING_LIMIT = 500;
/**
 * Interface-layer capability for the five-level A-share order book
 * (`cn.equity.depth_biying`, `probation`, 3s TTL). Missing credentials and
 * non-A-share symbols both resolve to a degradable block.
 */
const DEPTH_CAPABILITY = "quote.depth.cn";
/** Per-upstream deadline: a degraded block renders instead of hanging the chart. */
const INTRADAY_TIMEOUT_MS = 5_000;

/**
 * Minute-bars target for a request.
 *
 * The capability chain is the normal path (so vendor priority is honoured); a
 * tail window longer than Biying can express goes straight to the certified
 * Sina endpoint, whose cap matches the public contract.
 */
function minuteBarsTarget(limit: number): string {
  return limit > MINUTE_BARS_BIYING_LIMIT ? MINUTE_BARS_SINA_ENDPOINT : MINUTE_BARS_CAPABILITY;
}

/** Diagnostic suffix for a degraded intraday block; never leaks URLs. */
function datasourceNote(label: string, error: unknown): string {
  if (error instanceof DatasourceError) return `${label} unavailable (${error.code}).`;
  return `${label} unavailable.`;
}

/**
 * Today's intraday series, one degradable block.
 *
 * The interface-layer chain (Eastmoney `trends2` → Tencent minute feed) owns the
 * fallback, the 5s cache and the host throttle/breaker, so this loader only
 * validates the normalised payload and converts a failure into
 * `{ status: "unavailable", note }` — never an HTTP error.
 */
async function loadIntraday(db: Db, symbol: string): Promise<IntradayBlock> {
  try {
    const run = await resolveInstrumentProfileClient().run(
      INTRADAY_ENDPOINT,
      { symbol },
      { timeoutMs: INTRADAY_TIMEOUT_MS },
    );
    const parsed = IntradaySeriesSchema.safeParse(run.data);
    if (!parsed.success) {
      return { status: "unavailable", note: "Intraday series payload failed validation." };
    }
    // The series itself is live; the auction prints come from our own capture
    // table (the vendor only serves the latest session's tick tape). A missing
    // capture is omitted — never filled with a guess.
    const auction = await readStoredAuction(db, symbol, parsed.data.date);
    return { status: "ok", data: auction === null ? parsed.data : { ...parsed.data, auction } };
  } catch (error) {
    return { status: "unavailable", note: datasourceNote("Intraday series", error) };
  }
}

/**
 * Stored auction prints for one trading day, shaped for the intraday payload.
 *
 * Reads the capture table (filled by the daily `capture:auction` job). Returns
 * null when nothing was captured — the caller then omits the block instead of
 * inventing a price/volume.
 */
/** DB book row → wire sample (ISO time; prices/sizes stay optional). */
function mapBookSample(row: {
  at: number;
  bid1Price: number | null;
  bid1Volume: number | null;
  ask1Price: number | null;
  ask1Volume: number | null;
}) {
  return {
    at: new Date(row.at).toISOString(),
    ...(row.bid1Price === null ? {} : { bid1Price: row.bid1Price }),
    ...(row.bid1Volume === null ? {} : { bid1Volume: row.bid1Volume }),
    ...(row.ask1Price === null ? {} : { ask1Price: row.ask1Price }),
    ...(row.ask1Volume === null ? {} : { ask1Volume: row.ask1Volume }),
  };
}

/** Decode the stored indicative sequence; malformed JSON is dropped, never faked. */
function parseAuctionCurve(
  raw: string | null,
): Array<{ time: string; price: number; volume: number }> | null {
  if (raw === null || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const points: Array<{ time: string; price: number; volume: number }> = [];
    for (const item of parsed) {
      if (item === null || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const time = typeof record.time === "string" ? record.time : null;
      const price = typeof record.price === "number" ? record.price : null;
      const volume = typeof record.volume === "number" ? record.volume : null;
      if (time === null || price === null || volume === null || price <= 0 || volume < 0) continue;
      points.push({ time, price, volume });
    }
    return points.length === 0 ? null : points;
  } catch {
    return null;
  }
}

const LIVE_TICKS_ENDPOINT = "cn.equity.ticks_biying";
const LIVE_TICKS_TIMEOUT_MS = 6_000;

/**
 * 竞价窗口内的实时报价：直接向厂商拉最新逐笔，返回**未落库**的当前撮合价/量
 * （09:15–09:25 为指示性的最后一笔，09:25 后为撮合结果）。窗口外返回 null，
 * 由落库数据（或上一交易日的回退）接管。失败也返回 null，不影响分时主图。
 */
async function loadLiveAuction(
  db: Db,
  symbol: string,
  phase: AuctionLivePhase,
): Promise<import("../contracts").IntradayAuction | null> {
  try {
    const run = await resolveInstrumentProfileClient().run(
      LIVE_TICKS_ENDPOINT,
      { symbol },
      { timeoutMs: LIVE_TICKS_TIMEOUT_MS },
    );
    const payload = run.data as {
      date?: unknown;
      auction?: {
        open?: { time: string; price: number; volume: number };
        close?: { time: string; price: number; volume: number };
        openCurve?: Array<{ time: string; price: number; volume: number }>;
      };
    };
    const date = typeof payload.date === "string" ? payload.date : null;
    const open = payload.auction?.open;
    const close = payload.auction?.close;
    if (date === null || (open === undefined && close === undefined)) return null;
    if (phase === "open" && open === undefined) return null;
    if (phase === "close" && close === undefined) return null;

    const instrument = await findInstrumentBySymbol(db, symbol);
    const openBook =
      instrument === null ? [] : await readAuctionBookSnapshots(db, instrument.id, date, "open");
    const closeBook =
      instrument === null ? [] : await readAuctionBookSnapshots(db, instrument.id, date, "close");
    return {
      date,
      source: "biying-live",
      live: true,
      ...(open === undefined
        ? {}
        : {
            open: {
              ...open,
              ...(payload.auction?.openCurve === undefined
                ? {}
                : { curve: payload.auction.openCurve }),
              ...(openBook.length === 0 ? {} : { book: openBook.map(mapBookSample) }),
            },
          }),
      ...(close === undefined
        ? {}
        : {
            close: {
              ...close,
              ...(closeBook.length === 0 ? {} : { book: closeBook.map(mapBookSample) }),
            },
          }),
    };
  } catch {
    return null;
  }
}

async function readStoredAuction(
  db: Db,
  symbol: string,
  date: string,
): Promise<import("../contracts").IntradayAuction | null> {
  try {
    // Inside the auction window the live tape wins: the panel must update as the
    // matching progresses, not wait for the 09:31/15:01 capture jobs.
    const phase = auctionLivePhaseAt(new Date());
    if (phase !== null) {
      const live = await loadLiveAuction(db, symbol, phase);
      if (live !== null) return live;
    }

    const instrument = await findInstrumentBySymbol(db, symbol);
    if (instrument === null) return null;
    // The panel follows the trading session, not the calendar day: before a new
    // session's auction is captured (00:30, 09:00 next morning, or during the
    // 09:15–09:25 window itself) the previous session's prints are the correct
    // ones. Only when no earlier capture exists is the block omitted.
    let auctionDate = date;
    let prints = await readAuctionPrints(db, instrument.id, { from: date, to: date });
    if (prints.length === 0) {
      const fallback = await latestAuctionDateAtOrBefore(db, instrument.id, date);
      if (fallback === null) return null;
      auctionDate = fallback;
      prints = await readAuctionPrints(db, instrument.id, { from: fallback, to: fallback });
    }
    const openBook = await readAuctionBookSnapshots(db, instrument.id, auctionDate, "open");
    const closeBook = await readAuctionBookSnapshots(db, instrument.id, auctionDate, "close");
    const open = prints.find((print) => print.session === "open");
    const close = prints.find((print) => print.session === "close");
    if (open === undefined && close === undefined) return null;
    return {
      date: auctionDate,
      source: open?.source ?? close?.source ?? "biying",
      ...(open === undefined
        ? {}
        : {
            open: {
              time: open.time,
              price: open.price,
              volume: open.volume,
              ...(openBook.length === 0 ? {} : { book: openBook.map(mapBookSample) }),
              ...(parseAuctionCurve(open.curve) === null
                ? {}
                : {
                    curve: parseAuctionCurve(open.curve) as NonNullable<
                      ReturnType<typeof parseAuctionCurve>
                    >,
                  }),
            },
          }),
      ...(close === undefined
        ? {}
        : {
            close: {
              time: close.time,
              price: close.price,
              volume: close.volume,
              ...(closeBook.length === 0 ? {} : { book: closeBook.map(mapBookSample) }),
            },
          }),
    };
  } catch {
    // An auction read failure must never degrade the live chart.
    return null;
  }
}

/**
 * 5/15/30/60-minute bars, one degradable block.
 *
 * `symbol` is filled from the route parameter when the interface payload omits
 * it (the Sina body has no symbol; it is recovered from `Response.url` there).
 */
async function loadMinuteBars(
  symbol: string,
  interval: MinuteBarsQuery["interval"],
  limit: number,
): Promise<MinuteBarsBlock> {
  try {
    const run = await resolveInstrumentProfileClient().run(
      minuteBarsTarget(limit),
      { symbol, interval, limit },
      { timeoutMs: INTRADAY_TIMEOUT_MS },
    );
    const parsed = MinuteBarsPayloadSchema.safeParse(run.data);
    if (!parsed.success) {
      return { status: "unavailable", note: "Minute bars payload failed validation." };
    }
    return {
      status: "ok",
      data: {
        symbol: parsed.data.symbol ?? symbol,
        interval: parsed.data.interval,
        bars: parsed.data.bars,
      },
    };
  } catch (error) {
    return { status: "unavailable", note: datasourceNote("Minute bars", error) };
  }
}

/**
 * Five-level order book, one degradable block.
 *
 * Runs the interface-layer `quote.depth.cn` chain (currently Biying
 * `cn.equity.depth_biying`, 3s TTL on the endpoint) and validates the normalised
 * payload. A non-A-share symbol fails parameter validation inside the interface
 * layer, and a missing `BY_API_KEY` excludes the vendor at capability
 * resolution: both become `status: "unavailable"` with a note, never an HTTP
 * error, because the quote/chart blocks next to it keep working.
 */
async function loadDepth(symbol: string): Promise<DepthBlock> {
  try {
    const run = await resolveInstrumentProfileClient().run(
      DEPTH_CAPABILITY,
      { symbol },
      { timeoutMs: INTRADAY_TIMEOUT_MS },
    );
    const parsed = DepthDataSchema.safeParse(run.data);
    if (!parsed.success) {
      return { status: "unavailable", note: "Order book payload failed validation." };
    }
    return { status: "ok", data: parsed.data };
  } catch (error) {
    return { status: "unavailable", note: datasourceNote("Order book", error) };
  }
}

/**
 * Intraday Tab data for the symbol page.
 *
 * Same shape as the profile's degradable blocks: HTTP 200 always. A blocked or
 * rate-limited upstream degrades to `status: "unavailable"` with a note instead
 * of a 5xx, because the daily K-line tab next to it still works.
 */
const intradayRoute = createRoute({
  method: "get",
  path: "/api/v1/instruments/{symbol}/intraday",
  tags: ["instruments"],
  summary: "Today's intraday minute series (price, VWAP, per-minute volume)",
  description:
    'One degradable block for the intraday chart of a symbol page. The interface layer runs `cn.equity.intraday_today` (Eastmoney push2his `trends2`, rate-limited and breaker-guarded, 2s TTL) and falls back to `cn.equity.intraday_today_tx` (Tencent minute feed) when Eastmoney is blocked. `data.points` carries `time` (`HH:MM`, exchange local, continuous sessions only), `price` (minute close), `avgPrice` (running VWAP when the vendor prints it), `volume` in 股 and `amount` in 元; rows outside 09:30–11:30 / 13:00–15:00 and malformed rows are dropped by the interface layer. Only the most recent trading session is available — historical 1-minute data is a paid-vendor feature (see `docs/subsystems/intraday-api.md`). `status: "unavailable"` (with `note`) means no source could serve it; the envelope stays 200.',
  operationId: "getInstrumentIntraday",
  request: { params: SymbolParamsSchema },
  responses: {
    200: jsonContent(IntradayBlockSchema, "Intraday series (degradable block)"),
  },
});

/**
 * 5/15/30/60-minute bars for the same Tab (multi-day look-back).
 *
 * `limit` maps to the vendor `datalen` tail window (max 1000 bars); see
 * `docs/subsystems/intraday-api.md` for the measured look-back per interval.
 */
const minuteBarsRoute = createRoute({
  method: "get",
  path: "/api/v1/instruments/{symbol}/minute-bars",
  tags: ["instruments"],
  summary: "5/15/30/60-minute OHLCV bars (multi-day look-back)",
  description:
    'Minute bars from the interface layer capability `equity.minute_bars.cn`: Biying `cn.equity.minute_bars_biying` (history `/{level}/n`, 30s TTL) when its licence is configured, with the certified Sina `cn.equity.minute_bars` (`getKLineData`, `scale=5|15|30|60`) as the declared fallback. `time` is a full ISO-8601 datetime with the `+08:00` exchange offset; `volume` is in 股 and `amount` in 元; prices are unadjusted. `limit` is the tail window (default 240, max 1000): at 5m ≈20.8 trading days, 15m ≈41, 30m ≈83, 60m ≈166. A tail beyond Biying\'s 500-row cap is served by Sina, whose measured cap is 1000. An empty `bars` array is a valid answer; `status: "unavailable"` (with `note`) means no source could serve it and the envelope stays 200.',
  operationId: "getInstrumentMinuteBars",
  request: { params: SymbolParamsSchema, query: MinuteBarsQuerySchema },
  responses: {
    200: jsonContent(MinuteBarsBlockSchema, "Minute bars (degradable block)"),
  },
});

/**
 * Five-level order book for the symbol page.
 *
 * One degradable block: HTTP 200 always, `status: "unavailable"` with a note
 * when the source cannot serve it (no licence, non-A-share symbol, upstream
 * failure). Backed by the interface layer capability `quote.depth.cn`
 * (`cn.equity.depth_biying`, 3s TTL), so swapping the depth vendor later needs
 * no API change.
 */
const depthRoute = createRoute({
  method: "get",
  path: "/api/v1/instruments/{symbol}/depth",
  tags: ["instruments"],
  summary: "Five-level A-share order book snapshot",
  description:
    'Five-level order book from the interface layer capability `quote.depth.cn` (currently Biying `cn.equity.depth_biying`, 3s TTL). `data.asks` is ordered best (lowest) price first and `data.bids` best (highest) first, at most five levels per side; `price` is in CNY and `volume` in 股 (shares — the vendor prints 手 and the interface layer converts ×100). `data.time` is the vendor snapshot clock as ISO-8601 with the `+08:00` exchange offset (the moment the book was captured, not the request time). A limit-up/limit-down session can have an empty side. `status: "unavailable"` (with `note`) means no source could serve it, or the symbol is not an A-share: the envelope stays 200 so the rest of the symbol page keeps rendering.',
  operationId: "getInstrumentDepth",
  request: { params: SymbolParamsSchema },
  responses: {
    200: jsonContent(DepthBlockSchema, "Order book (degradable block)"),
  },
});

const catalogRoute = createRoute({
  method: "get",
  path: "/api/v1/instruments/catalog",
  tags: ["instruments"],
  summary: "Browse instruments without quotes (funds / futures)",
  operationId: "listInstrumentCatalog",
  request: { query: InstrumentCatalogQuerySchema },
  responses: {
    200: jsonContent(InstrumentCatalogResponseSchema, "Instrument catalog"),
    400: errorContent("Invalid query"),
  },
});

export function registerInstrumentRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(catalogRoute, async (c) => {
      const query = c.req.valid("query");
      const catalog = await listInstrumentCatalog(c.get("db"), {
        market: query.market,
        assetClass: query.assetClass,
        q: query.q,
        limit: query.limit,
        offset: query.offset,
      });
      return c.json(
        {
          total: catalog.total,
          instruments: catalog.rows.map((row) => ({
            symbol: row.symbol,
            name: row.name,
            market: row.market,
            exchange: row.exchange,
            currency: row.currency,
            assetClass: row.assetClass,
            board: row.board,
          })),
        },
        200,
      );
    })
    .openapi(listRoute, async (c) => {
      const { q, assetClass, market, limit } = c.req.valid("query");
      const summaries =
        market === "all"
          ? await getSummaries(c.get("db"), c.get("cache"))
          : await getSummaries(c.get("db"), c.get("cache"), market ?? "cn");
      const needle = q?.toLowerCase();

      const filtered = summaries.filter((summary) => {
        if (assetClass && summary.assetClass !== assetClass) return false;
        if (!needle) return true;
        return (
          summary.symbol.toLowerCase().includes(needle) ||
          summary.name.toLowerCase().includes(needle)
        );
      });

      return c.json(
        {
          instruments: filtered.slice(0, limit),
          total: filtered.length,
          asOf: new Date().toISOString(),
        },
        200,
      );
    })
    .openapi(detailRoute, async (c) => {
      const { symbol } = c.req.valid("param");
      const detail = await getInstrumentDetail(c.get("db"), c.get("cache"), symbol.toUpperCase());
      return c.json(detail, 200);
    })
    .openapi(profileRoute, async (c) => {
      const { symbol } = c.req.valid("param");
      return c.json(
        await getInstrumentProfile(c.get("db"), symbol, { cache: c.get("cache") }),
        200,
      );
    })
    .openapi(candlesRoute, async (c) => {
      const { symbol } = c.req.valid("param");
      const { interval, limit } = c.req.valid("query");
      const normalized = symbol.toUpperCase();
      const candles = await getCandleSeries(c.get("db"), normalized, interval, limit);
      return c.json({ symbol: normalized, interval, candles }, 200);
    })
    .openapi(indicatorsRoute, async (c) => {
      const { symbol } = c.req.valid("param");
      const { interval, limit } = c.req.valid("query");
      const normalized = symbol.toUpperCase();
      const candles = await getCandleSeries(c.get("db"), normalized, interval, limit);
      return c.json(buildIndicatorSeries(candles, normalized, interval), 200);
    })
    .openapi(intradayRoute, async (c) => {
      const { symbol } = c.req.valid("param");
      // Upper-casing keeps `.SH`/`.SZ` canonical; a bare code stays bare and the
      // interface layer resolves its exchange.
      return c.json(await loadIntraday(c.get("db"), symbol.trim().toUpperCase()), 200);
    })
    .openapi(minuteBarsRoute, async (c) => {
      const { symbol } = c.req.valid("param");
      const { interval, limit } = c.req.valid("query");
      return c.json(await loadMinuteBars(symbol.trim().toUpperCase(), interval, limit), 200);
    })
    .openapi(depthRoute, async (c) => {
      const { symbol } = c.req.valid("param");
      // Upper-casing keeps `.SH`/`.SZ` canonical; a bare code stays bare and the
      // interface layer resolves its exchange from the six digits.
      return c.json(await loadDepth(symbol.trim().toUpperCase()), 200);
    });
}
