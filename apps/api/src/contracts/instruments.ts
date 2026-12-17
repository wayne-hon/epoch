import { AssetClassSchema } from "@epoch/core";
import { z } from "zod";

/**
 * Wire contract for the aggregated symbol profile
 * (`GET /api/v1/instruments/{symbol}/profile`).
 *
 * The endpoint exists to render one symbol page with a single round trip, so the
 * body is a small federation of independent blocks rather than one flat record:
 *
 * ```text
 * { instrument, quote, history, stats, announcements }
 * ```
 *
 * Every data block is *degradable*. `status` says whether the block resolved;
 * `data` is present only for `ok`; `note` explains an `unavailable` block in
 * human-readable terms (diagnostic text, not localized copy — the web client
 * should render its own fallback message). A failing block never fails the
 * request: the envelope is always HTTP 200, and only an unknown `symbol` is a
 * 404.
 *
 * Field provenance (full table in `docs/subsystems/symbol-profile.md`):
 *
 * | block           | source                                                        |
 * | --------------- | ------------------------------------------------------------- |
 * | `instrument`    | `@epoch/db` `instruments` row                                 |
 * | `quote`         | interface layer `quote.snapshot.cn` (BJ: `quote.snapshot.bse.cn`) |
 * | `history`       | `@epoch/db` daily `candles`, latest 250 bars (60s TTL cache)  |
 * | `stats`         | same snapshot as quote (P/E, P/B, turnover, |
 * |                 | amplitude, caps) with `sharesOutstanding × price` as fallback  |
 * | `announcements` | interface layer `cn.equity.announcements` (60s TTL, ≤5 rows)  |
 */

/** `ok` = payload present; `unavailable` = block degraded, see `note`. */
export const ProfileBlockStatusSchema = z.enum(["ok", "unavailable"]);
export type ProfileBlockStatus = z.infer<typeof ProfileBlockStatusSchema>;

/**
 * The identity/profile half of the page, straight from the `instruments` row.
 *
 * `description` and `sector` are nullable in storage; `priceLimitPct` is a
 * ratio (0.1 = ±10%) and is null for instruments without a price limit.
 */
export const InstrumentProfileIdentitySchema = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  market: z.string().min(1),
  exchange: z.string().min(1),
  sector: z.string().nullable(),
  assetClass: AssetClassSchema,
  currency: z.string().length(3),
  lotSize: z.number().int().positive(),
  priceLimitPct: z.number().nonnegative().nullable(),
  description: z.string().nullable(),
});
export type InstrumentProfileIdentity = z.infer<typeof InstrumentProfileIdentitySchema>;

/**
 * Live quote snapshot from the configured quote capability.
 *
 * Deliberately close to the vendor's own field names (`prevClose`, `price`) so
 * a reader can trace each number back to the interface-layer payload.
 * `volume` is in shares (股) and `amount` in CNY (元) — both as the feed prints
 * them. `timestamp` is the vendor's last-tick clock (`date` + `time`, exchange
 * local time) normalised to ISO-8601 UTC; when the feed omits the clock the
 * snapshot time of the read is used instead (documented in the review doc).
 */
const feedProvenance = { usedId: z.string().optional(), degraded: z.boolean().optional() };
export const InstrumentProfileQuoteBlockSchema = z.object({
  ...feedProvenance,
  status: ProfileBlockStatusSchema,
  data: z
    .object({
      open: z.number().nonnegative(),
      prevClose: z.number().nonnegative(),
      price: z.number().nonnegative(),
      high: z.number().nonnegative(),
      low: z.number().nonnegative(),
      volume: z.number().nonnegative(),
      amount: z.number().nonnegative(),
      timestamp: z.iso.datetime({ offset: true }),
    })
    .optional(),
  note: z.string().optional(),
});
export type InstrumentProfileQuoteBlock = z.infer<typeof InstrumentProfileQuoteBlockSchema>;

/**
 * Rolling summary of the latest 250 stored daily bars (`@epoch/db` candles).
 *
 * - `lastClose` is the newest stored close (not the live price; the live price
 *   lives in `quote`).
 * - `changePct` is `lastClose / previousClose - 1` — a **ratio**, matching
 *   `QuoteSchema.changePercent` everywhere else in the platform (0.0123 =
 *   +1.23%), not percentage points.
 * - `high52w` / `low52w` are the max high / min low over those bars.
 * - `changeYtd` is `lastClose / previous year close − 1` when that base bar is
 *   inside the same window; a window that starts after the previous year end
 *   omits the field instead of inventing a base.
 *
 * No stored bars at all → `status: "unavailable"`, no `data`, never an error.
 */
export const InstrumentProfileHistoryBlockSchema = z.object({
  status: ProfileBlockStatusSchema,
  data: z
    .object({
      lastClose: z.number().nonnegative(),
      changePct: z.number(),
      high52w: z.number().nonnegative(),
      low52w: z.number().nonnegative(),
      /** Year-to-date change as a ratio (`0.12` = +12%); omitted without a base. */
      changeYtd: z.number().optional(),
    })
    .optional(),
  note: z.string().optional(),
});
export type InstrumentProfileHistoryBlock = z.infer<typeof InstrumentProfileHistoryBlockSchema>;

/**
 * Valuation figures for the symbol page.
 *
 * Two sources feed this block and each field remembers which one answered:
 *
 * - the stored instrument row (`sharesOutstanding × price`) can only produce a
 *   market cap, so it is the fallback;
 * - the interface layer endpoint `cn.equity.quote_biying` (Biying single-symbol
 *   snapshot, `quote.snapshot.cn`) prints `pe` (dynamic), `pb`, `hs` (turnover
 *   rate), `zf` (amplitude), `sz` (total market cap) and `lt` (free-float market
 *   cap) for A-shares. These are the vendor's own figures, not derivations.
 *
 * A field with no source is **omitted**, never zero-filled: static P/E, EPS and
 * dividend yield have no feed yet, so they do not appear here at all. Sizes such
 * as the share count are deliberately absent too — the web client derives
 * `marketCap / price` and labels it as inferred (`反推`), because guessing an
 * official share count would be worse than showing none.
 */
export const InstrumentProfileStatsBlockSchema = z.object({
  status: ProfileBlockStatusSchema,
  data: z
    .object({
      /** Total market capitalisation in the instrument's currency (CNY). */
      marketCap: z.number().nonnegative(),
      /** Free-float market capitalisation in CNY (Biying `lt`). */
      floatMarketCap: z.number().nonnegative().optional(),
      /** Dynamic P/E (Biying `pe`, vendor-defined). Static P/E has no source. */
      pe: z.number().optional(),
      /** Price/book (Biying `sjl`). */
      pb: z.number().optional(),
      /** Turnover rate as a ratio (`0.0046` = 0.46%), from Biying `hs` / 100. */
      turnoverRate: z.number().nonnegative().optional(),
      /** Session amplitude as a ratio (`0.0308` = 3.08%), from Biying `zf` / 100. */
      amplitude: z.number().nonnegative().optional(),
      /** Which source produced `marketCap`: the vendor's `sz`, or shares × price. */
      marketCapSource: z.enum(["vendor", "derived"]).optional(),
      /** Vendor snapshot clock (ISO-8601 with the `+08:00` exchange offset). */
      asOf: z.iso.datetime({ offset: true }).optional(),
    })
    .optional(),
  note: z.string().optional(),
});
export type InstrumentProfileStatsBlock = z.infer<typeof InstrumentProfileStatsBlockSchema>;

/** One disclosure row from `cn.equity.announcements` (CNINFO). */
export const InstrumentProfileAnnouncementSchema = z.object({
  title: z.string().min(1),
  /** Disclosure date as printed by CNINFO (`YYYY-MM-DD`, Asia/Shanghai). */
  publishedAt: z.iso.date(),
  /** Absolute PDF/HTML link; omitted when the vendor supplied no attachment. */
  url: z.url().optional(),
});
export type InstrumentProfileAnnouncement = z.infer<typeof InstrumentProfileAnnouncementSchema>;

/**
 * Latest disclosures, newest first, at most five.
 *
 * CNINFO needs an `orgId` that is not part of the instrument row; this API
 * derives it from the exchange suffix. When it cannot (non-A-share symbol), or
 * the vendor answers zero rows for the derived id (which usually means the
 * vendor's internal id differs), the block degrades with a `note` instead of
 * inventing one or claiming "no disclosures exist".
 */
export const InstrumentProfileAnnouncementsBlockSchema = z.object({
  status: ProfileBlockStatusSchema,
  data: z.array(InstrumentProfileAnnouncementSchema).max(5).optional(),
  note: z.string().optional(),
});
export type InstrumentProfileAnnouncementsBlock = z.infer<
  typeof InstrumentProfileAnnouncementsBlockSchema
>;

/** Full `GET /api/v1/instruments/{symbol}/profile` body. Always HTTP 200. */
export const InstrumentProfileResponseSchema = z.object({
  /**
   * `false` = 全市场覆盖的临时档案：代码合法但不在本地标的池，档案由接口层实时
   * 组装（无档案字段、无公告、行业未知），前端据此显示「未入库」并只渲染可证明的部分。
   */
  tracked: z.boolean(),
  /** The instrument itself; always present (an invalid symbol is a 404). */
  instrument: InstrumentProfileIdentitySchema,
  quote: InstrumentProfileQuoteBlockSchema,
  history: InstrumentProfileHistoryBlockSchema,
  stats: InstrumentProfileStatsBlockSchema,
  announcements: InstrumentProfileAnnouncementsBlockSchema,
});
export type InstrumentProfile = z.infer<typeof InstrumentProfileResponseSchema>;

/**
 * Intraday contracts: today's minute series and 5/15/30/60-minute bars.
 *
 * Both routes are **single-block degradable envelopes**, the same convention as
 * the profile blocks above: HTTP 200 always, with `status: "unavailable"` and a
 * human-readable `note` when the interface-layer chain (Eastmoney primary →
 * Tencent spare for the intraday series, Sina for minute bars) cannot serve the
 * data. Nothing here is invented from another block.
 *
 * Units throughout: prices/VWAP in the instrument's currency (CNY), `volume` in
 * **股 (shares)** — the Eastmoney feed prints 手 and the interface layer already
 * converts ×100 so every source is comparable — and `amount` in 元.
 *
 * Clocks: an intraday point carries only `HH:MM` (exchange local time, the two
 * continuous sessions 09:30–11:30 / 13:00–15:00); a minute bar carries the full
 * bar-end ISO datetime with the `+08:00` exchange offset.
 *
 * Provenance and failure semantics: `docs/subsystems/intraday-api.md`.
 */

/**
 * One auction-window book sample (09:15–09:25 or 14:57–15:00): during a call
 * auction the top-of-book sizes are the **未匹配余量** (买一 = unmatched buys,
 * 卖一 = unmatched sells). Live-sampled only; historical days without sampling
 * have no samples at all.
 */
export const AuctionBookSampleSchema = z.object({
  /** Sample time, ISO-8601 with offset. */
  at: z.iso.datetime({ offset: true }),
  bid1Price: z.number().positive().optional(),
  /** 买一量（股）——竞价期的未匹配买量余量。 */
  bid1Volume: z.number().nonnegative().optional(),
  ask1Price: z.number().positive().optional(),
  /** 卖一量（股）——竞价期的未匹配卖量余量。 */
  ask1Volume: z.number().nonnegative().optional(),
});
export type AuctionBookSample = z.infer<typeof AuctionBookSampleSchema>;

/** One persisted auction match (09:25 opening / 15:00 closing). */
export const IntradayAuctionPrintSchema = z.object({
  /** Exchange-local clock, `HH:MM:SS`. */
  time: z.string().regex(/^\d{2}:\d{2}:\d{2}$/),
  /** Matched auction price. */
  price: z.number().positive(),
  /** Matched auction volume in 股 (shares). */
  volume: z.number().nonnegative(),
  /** 竞价盘口采样（未匹配余量）；没有采样的日期缺省。 */
  book: z.array(AuctionBookSampleSchema).optional(),
  /**
   * 开盘竞价的指示性序列（09:15–09:25 的 ts=0 行）。`volume` 是当时累计可成交量，
   * 可撤回、不可求和；只在 opening print 上出现。
   */
  curve: z
    .array(
      z.object({
        time: z.string().regex(/^\d{2}:\d{2}:\d{2}$/),
        price: z.number().positive(),
        volume: z.number().nonnegative(),
      }),
    )
    .optional(),
});
export type IntradayAuctionPrint = z.infer<typeof IntradayAuctionPrintSchema>;

/** Auction prints captured for the series' trading day (absent until captured). */
export const IntradayAuctionSchema = z.object({
  date: z.iso.date(),
  source: z.string().min(1),
  /** 竞价窗口内实时拉取（未落库），随分时轮询刷新；落库后缺省。 */
  live: z.boolean().optional(),
  open: IntradayAuctionPrintSchema.optional(),
  close: IntradayAuctionPrintSchema.optional(),
});
export type IntradayAuction = z.infer<typeof IntradayAuctionSchema>;

/** One minute of the intraday series. */
export const IntradayPointSchema = z.object({
  /** `HH:MM` exchange-local clock. */
  time: z.string().regex(/^\d{2}:\d{2}$/),
  /** Close of that minute (the plotted price line). */
  price: z.number().positive(),
  /** Running VWAP (均价线); omitted when the vendor did not print one. */
  avgPrice: z.number().positive().optional(),
  /** Volume of that minute in 股. */
  volume: z.number().nonnegative(),
  /** Turnover of that minute in 元; omitted when the vendor cell is unusable. */
  amount: z.number().nonnegative().optional(),
});
export type IntradayPoint = z.infer<typeof IntradayPointSchema>;

/** Today's intraday series (`cn.equity.intraday_today` / `…_tx`). */
export const IntradaySeriesSchema = z.object({
  symbol: z.string().min(1),
  /** Vendor security name, when the feed supplies one. */
  name: z.string().min(1).optional(),
  /** Trading day of the series (`YYYY-MM-DD`, exchange local). */
  date: z.iso.date(),
  /** Previous close — the reference line the chart draws. */
  prevClose: z.number().positive().optional(),
  /**
   * Persisted opening/closing auction prints for the same day, when the daily
   * capture has run. Optional: a day without capture must not fake values.
   */
  auction: IntradayAuctionSchema.optional(),
  /** Minute points, ascending by `time`. */
  points: z.array(IntradayPointSchema),
});
export type IntradaySeries = z.infer<typeof IntradaySeriesSchema>;

/** `GET /api/v1/instruments/{symbol}/intraday` body. Always HTTP 200. */
export const IntradayBlockSchema = z.object({
  status: ProfileBlockStatusSchema,
  data: IntradaySeriesSchema.optional(),
  note: z.string().optional(),
});
export type IntradayBlock = z.infer<typeof IntradayBlockSchema>;

/** Supported minute-bar periods; the mapping to Sina's `scale` is interface-layer. */
export const MINUTE_BAR_INTERVALS = ["5m", "15m", "30m", "60m"] as const;
export const MinuteBarIntervalSchema = z.enum(MINUTE_BAR_INTERVALS);
export type MinuteBarInterval = z.infer<typeof MinuteBarIntervalSchema>;

/** One minute bar (`equity.minute_bars.cn`). */
export const MinuteBarSchema = z.object({
  /** Bar-end clock as ISO-8601 with the `+08:00` exchange offset. */
  time: z.iso.datetime({ offset: true }),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  /** Bar volume in 股 (shares). */
  volume: z.number().nonnegative(),
  /** Bar turnover in 元; omitted when the vendor cell is missing. */
  amount: z.number().nonnegative().optional(),
});
export type MinuteBar = z.infer<typeof MinuteBarSchema>;

/** Normalised payload of the minute-bars interface. */
export const MinuteBarsDataSchema = z.object({
  symbol: z.string().min(1),
  interval: MinuteBarIntervalSchema,
  bars: z.array(MinuteBarSchema),
});
export type MinuteBarsData = z.infer<typeof MinuteBarsDataSchema>;

/**
 * Lenient view of the interface-layer payload.
 *
 * The Sina body carries neither the symbol nor the interval — the interface
 * layer recovers both from the request URL (`Response.url`). A transport that
 * cannot expose the URL (offline replay) therefore yields no `symbol`, which is
 * filled from the route parameter rather than rejected: the bars are still
 * exactly what the caller asked for.
 */
export const MinuteBarsPayloadSchema = MinuteBarsDataSchema.extend({
  symbol: z.string().min(1).optional(),
});
export type MinuteBarsPayload = z.infer<typeof MinuteBarsPayloadSchema>;

/** `GET /api/v1/instruments/{symbol}/minute-bars` body. Always HTTP 200. */
export const MinuteBarsBlockSchema = z.object({
  ...feedProvenance,
  status: ProfileBlockStatusSchema,
  data: MinuteBarsDataSchema.optional(),
  note: z.string().optional(),
});
export type MinuteBarsBlock = z.infer<typeof MinuteBarsBlockSchema>;

/**
 * Query of the minute-bars route.
 *
 * `limit` is the vendor `datalen` tail length, capped at the measured upstream
 * maximum (1000 bars; at 5m that is ≈20.8 trading days). The default 240 equals
 * five 5m sessions, which is what the chart's "recent" view needs.
 */
export const MinuteBarsQuerySchema = z.object({
  interval: MinuteBarIntervalSchema.default("5m"),
  limit: z.coerce.number().int().min(1).max(1_000).default(240),
});
export type MinuteBarsQuery = z.infer<typeof MinuteBarsQuerySchema>;

/**
 * Five-level order book contracts (`GET /api/v1/instruments/{symbol}/depth`).
 *
 * One degradable block, the same envelope convention as the profile/intraday
 * routes above: HTTP 200 always, with `status: "unavailable"` and a note when no
 * source could serve it (missing vendor credential, non-A-share symbol, upstream
 * failure). The payload is the interface layer's `quote.depth.cn` shape:
 * `asks` best (lowest) price first, `bids` best (highest) price first, at most
 * five levels per side, prices in the instrument's currency and sizes in
 * **股 (shares)** — the vendor prints 手 and the interface layer already
 * converts ×100 so the book is comparable with the quote/tape volumes.
 *
 * `time` is the vendor's snapshot clock (Asia/Shanghai) rendered as ISO-8601
 * with the `+08:00` exchange offset; it is the moment the book was captured,
 * not the request time. A limit-up/limit-down session can legitimately have an
 * empty side.
 *
 * Provenance and the measured unit cross-check: `docs/subsystems/biying.md`.
 */
export const DepthLevelSchema = z.object({
  /** Level price in the instrument's currency (CNY for A-shares). */
  price: z.number().positive(),
  /** Level size in 股 (shares). */
  volume: z.number().nonnegative(),
});
export type DepthLevel = z.infer<typeof DepthLevelSchema>;

/** Normalised payload of the depth interface (`quote.depth.cn`). */
export const DepthDataSchema = z.object({
  /** Sell side, best (lowest) price first; at most five levels. */
  asks: z.array(DepthLevelSchema).max(5),
  /** Buy side, best (highest) price first; at most five levels. */
  bids: z.array(DepthLevelSchema).max(5),
  /** Snapshot clock as ISO-8601 with the `+08:00` exchange offset. */
  time: z.iso.datetime({ offset: true }),
});
export type DepthData = z.infer<typeof DepthDataSchema>;

/** `GET /api/v1/instruments/{symbol}/depth` body. Always HTTP 200. */
export const DepthBlockSchema = z.object({
  ...feedProvenance,
  status: ProfileBlockStatusSchema,
  data: DepthDataSchema.optional(),
  note: z.string().optional(),
});
export type DepthBlock = z.infer<typeof DepthBlockSchema>;
