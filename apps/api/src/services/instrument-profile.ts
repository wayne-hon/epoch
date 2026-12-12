import {
  createDatasourceClient,
  DatasourceError,
  registerBuiltinEndpoints,
} from "@epoch/datasource";
import { type Db, findInstrumentBySymbol, getCandles } from "@epoch/db";
import { z } from "zod";
import type {
  InstrumentProfile,
  InstrumentProfileAnnouncementsBlock,
  InstrumentProfileHistoryBlock,
  InstrumentProfileQuoteBlock,
  InstrumentProfileStatsBlock,
} from "../contracts";
import type { TtlCache } from "../lib/cache";
import { notFound } from "../lib/errors";

/**
 * Aggregated symbol profile: everything the symbol page needs in one read.
 *
 * Composition rules:
 *
 * - **Federated, not transactional.** The five blocks resolve independently;
 *   only an unknown symbol is an error (404). Any block that cannot resolve
 *   degrades to `{ status: "unavailable", note }`, so one blocked upstream never
 *   takes the whole page down.
 * - **No second cache.** Quote and announcements ride on the interface layer's
 *   own TTL cache (`cn.quote.sina` = 5s, `cn.equity.announcements` = 60s, keys
 *   derived from normalised params). Only the DB read for `history` is wrapped
 *   in the request cache (60s), because candles are not an interface-layer call.
 * - **No invented numbers.** Fields without a source (`pe`, `pb`, …) are simply
 *   absent; an announcement `orgId` that cannot be derived degrades the block
 *   instead of being guessed further.
 */

/** Interface-layer quote snapshot; 2s TTL lives on the endpoint definition. */
const QUOTE_ENDPOINT = "cn.quote.sina";
/**
 * Biying single-symbol snapshot (`canonical quote.snapshot.cn` member) — the only
 * registered source that prints valuation fields for one stock: `pe`, `sjl`
 * (P/B), `hs` (turnover rate), `zf` (amplitude), `sz` (total cap), `lt`
 * (free-float cap). The endpoint id is used directly because the capability
 * resolver keeps the cheaper certified Sina feed as the default primary; if
 * Biying later becomes primary, this call can move to the capability unchanged.
 */
const VALUATION_ENDPOINT = "cn.equity.quote_biying";
/** CNINFO announcement search; 60s TTL lives on the endpoint definition. */
const ANNOUNCEMENTS_ENDPOINT = "cn.equity.announcements";
/** Daily bars summarised into the 52-week block (≈ 52 trading weeks). */
export const PROFILE_HISTORY_BARS = 250;
/** How long a history summary may be reused; candles only change on ingest. */
const HISTORY_TTL_MS = 60_000;
/** Per-upstream deadline: the page renders skeleton blocks instead of hanging. */
const UPSTREAM_TIMEOUT_MS = 5_000;
/** Trailing window for disclosures: the latest 5 are what the page shows. */
const ANNOUNCEMENT_WINDOW_DAYS = 366;
/** Contract cap on announced rows (`max(5)` in the schema). */
export const PROFILE_ANNOUNCEMENT_LIMIT = 5;
const DAY_MS = 86_400_000;
/** Asia/Shanghai is UTC+8 year round (no DST). */
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1_000;
/** CNINFO orgId = exchange prefix + 6-digit code (`gssh0` + `600519`). */
const CNINFO_ORG_PREFIXES: Readonly<Record<string, string>> = {
  SH: "gssh0",
  SZ: "gssz0",
  BJ: "gfbj0",
};
const HISTORY_CACHE_PREFIX = "instrument:profile:history";

/**
 * The slice of `DatasourceClient` this module needs.
 *
 * Declared structurally exactly like `apps/api/src/datasource/daily.ts`, so
 * tests inject a fake client and never touch the network while a real
 * `DatasourceClient` satisfies it without adaptation.
 */
export interface InstrumentProfileClient {
  run(
    id: string,
    params?: Record<string, unknown>,
    options?: { cache?: boolean; timeoutMs?: number },
  ): Promise<{ data: unknown }>;
}

/**
 * Whole-profile cache TTL.
 *
 * The profile is a one-round-trip aggregate of four blocks: two of them are
 * interface-layer calls (quote ~120ms, valuation/announcements similar) and the
 * DB history read. Uncached it measured ~185ms p95 on a cold page load; caching
 * the assembled block for 10s makes the dashboard's data-source strip and the
 * symbol page cheap without pretending the quote is fresher than it is.
 */
const PROFILE_CACHE_TTL_MS = 10_000;

export interface InstrumentProfileDeps {
  /** Interface layer; defaults to the lazy process-wide client. */
  client?: InstrumentProfileClient;
  /** Request cache used only for the DB-backed history block. */
  cache?: TtlCache;
  /** Injectable clock (disclosure window, quote timestamp fallback). */
  now?: () => number;
}

/** Normalised quote payload, a defensive copy of the endpoint's response shape. */
const SinaQuoteSchema = z.object({
  open: z.number().nonnegative(),
  prevClose: z.number().nonnegative(),
  price: z.number().nonnegative(),
  high: z.number().nonnegative(),
  low: z.number().nonnegative(),
  volume: z.number().nonnegative(),
  amount: z.number().nonnegative(),
  /** Vendor quote date (`YYYY-MM-DD`, exchange local). */
  date: z.iso.date().optional(),
  /** Vendor quote clock (`HH:MM:SS`, exchange local). */
  time: z.string().optional(),
});

/**
 * Normalised Biying snapshot, narrowed to the valuation fields this block uses.
 *
 * Every field is optional: the vendor has been observed to omit individual
 * cells, and a missing cell must stay missing instead of becoming a zero.
 */
const BiyingValuationSchema = z.object({
  pe: z.number().optional(),
  pb: z.number().optional(),
  turnoverRate: z.number().nonnegative().optional(),
  amplitude: z.number().nonnegative().optional(),
  marketCap: z.number().nonnegative().optional(),
  floatMarketCap: z.number().nonnegative().optional(),
  timestamp: z.iso.datetime({ offset: true }).optional(),
});

/** The vendor-sourced valuation fields, before they are merged into `stats`. */
type ValuationSnapshot = z.infer<typeof BiyingValuationSchema>;

/** Normalised CNINFO payload, narrowed to the fields this API exposes. */
const CninfoAnnouncementsSchema = z.object({
  total: z.number().int().nonnegative(),
  announcements: z.array(
    z.object({
      title: z.string().min(1),
      publishedAt: z.iso.date(),
      url: z.url().nullable(),
    }),
  ),
});

let defaultClient: InstrumentProfileClient | null = null;

/**
 * Process-wide interface-layer client.
 *
 * `registerBuiltinEndpoints()` is idempotent (it only adds missing ids), so this
 * lazy fallback is safe next to the API boot path that registers the same
 * catalog when the datasource routes are imported.
 */
export function resolveInstrumentProfileClient(): InstrumentProfileClient {
  if (defaultClient === null) {
    registerBuiltinEndpoints();
    defaultClient = createDatasourceClient();
  }
  return defaultClient;
}

/** True once a caller substituted the client (tests / probe runs). */
let clientConfiguredExternally = false;

/** Test seam. `null` restores the lazy process-wide client. */
export function configureInstrumentProfileClient(
  client: InstrumentProfileClient | null = null,
): void {
  defaultClient = client;
  clientConfiguredExternally = client !== null;
}

/**
 * CNINFO organisation id for an A-share symbol, or `null` when unknown.
 *
 * The vendor requires `<code>,<orgId>`; a bare code answers HTTP 200 with zero
 * rows (measured), so passing no orgId would silently produce an empty block.
 * The mapping is the documented static rule (exchange prefix + code, e.g.
 * `600519.SH` → `gssh0600519`); symbols without an `.SH`/`.SZ`/`.BJ` suffix are
 * left unresolved rather than guessed.
 */
export function resolveCninfoOrgId(symbol: string): string | null {
  const match = /^(\d{6})\.(SH|SZ|BJ)$/.exec(symbol.trim().toUpperCase());
  if (!match) return null;
  const code = match[1];
  const exchange = match[2];
  const prefix = exchange === undefined ? undefined : CNINFO_ORG_PREFIXES[exchange];
  return prefix === undefined || code === undefined ? null : `${prefix}${code}`;
}

/** Inclusive trailing-12-month disclosure window, as the endpoint expects it. */
export function announcementWindow(nowMs: number): { from: string; to: string } {
  // Disclosure dates are Beijing calendar dates; formatting with UTC would shift
  // the window one day back for every request between 00:00 and 08:00 +08.
  const to = beijingDate(nowMs);
  const from = beijingDate(nowMs - ANNOUNCEMENT_WINDOW_DAYS * DAY_MS);
  return { from, to };
}

/** `YYYY-MM-DD` of the Beijing calendar day containing `epochMs`. */
function beijingDate(epochMs: number): string {
  return new Date(epochMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

type InstrumentRow = NonNullable<Awaited<ReturnType<typeof findInstrumentBySymbol>>>;

/** Diagnostic suffix shared by every degraded block; never leaks URLs. */
function failureNote(label: string, error: unknown): string {
  if (error instanceof DatasourceError) return `${label} unavailable (${error.code}).`;
  return `${label} unavailable.`;
}

/**
 * Vendor clock → ISO-8601 UTC.
 *
 * Sina prints `date` and `time` as exchange-local (Asia/Shanghai) cells; when
 * either is missing the snapshot time of this read is used, which is the moment
 * the feed was polled rather than a fabricated market time.
 */
function quoteTimestamp(
  quote: { date?: string | undefined; time?: string | undefined },
  fallbackMs: number,
): string {
  if (quote.date !== undefined && quote.time !== undefined) {
    const parsed = Date.parse(`${quote.date}T${quote.time}+08:00`);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

async function loadQuote(
  client: InstrumentProfileClient,
  symbol: string,
  nowMs: number,
): Promise<InstrumentProfileQuoteBlock> {
  try {
    // Default `cache: true` reuses the endpoint's 2s TTL entry (and its
    // in-flight coalescing), which is exactly the freshness a quote needs.
    const run = await client.run(QUOTE_ENDPOINT, { symbol }, { timeoutMs: UPSTREAM_TIMEOUT_MS });
    const parsed = SinaQuoteSchema.safeParse(run.data);
    if (!parsed.success) {
      return { status: "unavailable", note: "Realtime quote payload failed validation." };
    }
    const quote = parsed.data;
    return {
      status: "ok",
      data: {
        open: quote.open,
        prevClose: quote.prevClose,
        price: quote.price,
        high: quote.high,
        low: quote.low,
        volume: quote.volume,
        amount: quote.amount,
        timestamp: quoteTimestamp(quote, nowMs),
      },
    };
  } catch (error) {
    return { status: "unavailable", note: failureNote("Realtime quote", error) };
  }
}

/** Reads the newest daily bars, optionally through the request cache. */
async function readDailyBars(
  db: Db,
  instrumentId: string,
  symbol: string,
  cache: TtlCache | undefined,
): Promise<Awaited<ReturnType<typeof getCandles>>> {
  const read = () => getCandles(db, { instrumentId, interval: "1d", limit: PROFILE_HISTORY_BARS });
  if (!cache) return read();
  return cache.wrap(`${HISTORY_CACHE_PREFIX}:${symbol}`, HISTORY_TTL_MS, read);
}

/**
 * Year-to-date change from the stored bars, or `undefined` when the window has
 * no usable base.
 *
 * The base is the last close of the previous calendar year (`YYYY-12-31`, or the
 * last session before it). When the 250-bar window starts after that session —
 * or when the newest stored bar is not from the current year — there is no base
 * to divide by, and the field is omitted rather than approximated. Daily bars
 * are stamped at UTC midnight, so `slice(0, 10)` is the exchange trading date.
 */
export function changeYtd(candles: readonly { time: string; close: number }[], nowMs: number) {
  const latest = candles.at(-1);
  if (latest === undefined) return undefined;
  const currentYear = beijingDate(nowMs).slice(0, 4);
  if (latest.time.slice(0, 4) !== currentYear) return undefined;
  for (let index = candles.length - 1; index >= 0; index -= 1) {
    const candle = candles[index];
    if (candle === undefined) continue;
    if (candle.time.slice(0, 4) === currentYear) continue;
    return candle.close > 0 ? latest.close / candle.close - 1 : undefined;
  }
  return undefined;
}

/**
 * Rolling summary of the newest 250 daily bars.
 *
 * `changePct` is a ratio (`lastClose / previousClose - 1`), matching
 * `QuoteSchema.changePercent` elsewhere in the platform. With fewer than two
 * bars the change is `0`; with no bars at all the block degrades instead of
 * fabricating a price.
 */
async function loadHistory(
  db: Db,
  instrumentId: string,
  symbol: string,
  cache: TtlCache | undefined,
  nowMs: number,
): Promise<InstrumentProfileHistoryBlock> {
  try {
    const candles = await readDailyBars(db, instrumentId, symbol, cache);
    const latest = candles.at(-1);
    if (!latest) {
      return { status: "unavailable", note: "No stored daily bars for this symbol yet." };
    }
    const previous = candles.at(-2);
    const changePct =
      previous !== undefined && previous.close !== 0 ? latest.close / previous.close - 1 : 0;
    const ytd = changeYtd(candles, nowMs);
    return {
      status: "ok",
      data: {
        lastClose: latest.close,
        changePct,
        high52w: Math.max(...candles.map((candle) => candle.high)),
        low52w: Math.min(...candles.map((candle) => candle.low)),
        ...(ytd === undefined ? {} : { changeYtd: ytd }),
      },
    };
  } catch {
    return { status: "unavailable", note: "Stored price history could not be read." };
  }
}

/**
 * Valuation snapshot from Biying's single-symbol feed.
 *
 * A failure (no licence, vendor blocked, malformed payload) returns `undefined`
 * and the stats block falls back to the stored share count; it never fails the
 * profile. Fields the vendor omits stay omitted.
 */
async function loadValuation(
  client: InstrumentProfileClient,
  symbol: string,
): Promise<ValuationSnapshot | undefined> {
  try {
    const run = await client.run(
      VALUATION_ENDPOINT,
      { symbol },
      { timeoutMs: UPSTREAM_TIMEOUT_MS },
    );
    const parsed = BiyingValuationSchema.safeParse(run.data);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Valuation block: merge the vendor snapshot with the stored share count.
 *
 * `marketCap` prefers Biying's `sz` (the vendor's own total cap) and falls back
 * to `sharesOutstanding × price`, which is tagged `marketCapSource: "derived"`.
 * The vendor fields (P/E, P/B, turnover rate, amplitude, free-float cap) are
 * passed through untouched; no field is ever filled with a placeholder.
 *
 * Price preference for the derived path: live quote, then the newest stored
 * close (with a note so a consumer knows the valuation is based on stale data).
 */
/** 未入库标的的估值块：只有厂商快照给出的字段，缺的一律 unavailable。 */
function deriveAdhocStats(valuation: ValuationSnapshot | undefined): InstrumentProfileStatsBlock {
  if (valuation?.marketCap === undefined) {
    return {
      status: "unavailable",
      note: "未入库标的没有股本记录，实时快照也未提供市值。",
    };
  }
  return {
    status: "ok",
    data: {
      marketCap: valuation.marketCap,
      marketCapSource: "vendor",
      ...(valuation.floatMarketCap === undefined
        ? {}
        : { floatMarketCap: valuation.floatMarketCap }),
      ...(valuation.pe === undefined ? {} : { pe: valuation.pe }),
      ...(valuation.pb === undefined ? {} : { pb: valuation.pb }),
      ...(valuation.turnoverRate === undefined ? {} : { turnoverRate: valuation.turnoverRate }),
      ...(valuation.amplitude === undefined ? {} : { amplitude: valuation.amplitude }),
      ...(valuation.timestamp === undefined ? {} : { asOf: valuation.timestamp }),
    },
  };
}

function deriveStats(
  row: InstrumentRow,
  quote: InstrumentProfileQuoteBlock,
  history: InstrumentProfileHistoryBlock,
  valuation: ValuationSnapshot | undefined,
): InstrumentProfileStatsBlock {
  const livePrice = quote.status === "ok" ? quote.data?.price : undefined;
  const storedClose = history.status === "ok" ? history.data?.lastClose : undefined;
  const price = livePrice ?? storedClose;
  const shares = row.sharesOutstanding;

  const derivedCap =
    shares != null && shares > 0 && price !== undefined && price > 0 ? shares * price : undefined;
  const marketCap = valuation?.marketCap ?? derivedCap;

  if (marketCap === undefined) {
    return {
      status: "unavailable",
      note: "Shares outstanding are not tracked for this instrument.",
    };
  }

  const notes: string[] = [];
  if (valuation?.marketCap === undefined && livePrice === undefined) {
    notes.push("Market cap uses the last stored close because the realtime quote is unavailable.");
  }
  if (valuation?.marketCap === undefined) {
    notes.push("Valuation ratios are unavailable; market cap is derived from shares outstanding.");
  }

  return {
    status: "ok",
    data: {
      marketCap,
      marketCapSource: valuation?.marketCap === undefined ? "derived" : "vendor",
      ...(valuation?.floatMarketCap === undefined
        ? {}
        : { floatMarketCap: valuation.floatMarketCap }),
      ...(valuation?.pe === undefined ? {} : { pe: valuation.pe }),
      ...(valuation?.pb === undefined ? {} : { pb: valuation.pb }),
      ...(valuation?.turnoverRate === undefined ? {} : { turnoverRate: valuation.turnoverRate }),
      ...(valuation?.amplitude === undefined ? {} : { amplitude: valuation.amplitude }),
      ...(valuation?.timestamp === undefined ? {} : { asOf: valuation.timestamp }),
    },
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  };
}

async function loadAnnouncements(
  client: InstrumentProfileClient,
  symbol: string,
  nowMs: number,
): Promise<InstrumentProfileAnnouncementsBlock> {
  const orgId = resolveCninfoOrgId(symbol);
  if (orgId === null) {
    return {
      status: "unavailable",
      note: "No CNINFO organisation id can be derived for this symbol.",
    };
  }
  try {
    const { from, to } = announcementWindow(nowMs);
    // 60s TTL on the endpoint definition; params (incl. the window) are part of
    // the cache key, so this is one upstream call per symbol per minute.
    const run = await client.run(
      ANNOUNCEMENTS_ENDPOINT,
      { symbol, orgId, from, to, pageSize: PROFILE_ANNOUNCEMENT_LIMIT, page: 1 },
      { timeoutMs: UPSTREAM_TIMEOUT_MS },
    );
    const parsed = CninfoAnnouncementsSchema.safeParse(run.data);
    if (!parsed.success) {
      return { status: "unavailable", note: "Disclosure payload failed validation." };
    }
    const data = parsed.data.announcements.slice(0, PROFILE_ANNOUNCEMENT_LIMIT).map((row) => ({
      title: row.title,
      publishedAt: row.publishedAt,
      ...(row.url === null ? {} : { url: row.url }),
    }));
    // A listed A-share almost always discloses *something* within 12 months, so
    // zero rows usually means the symbol-derived orgId is not the one CNINFO
    // stores (measured: 300750.SZ → `GD165627`, not `gssz0300750`). Degrade
    // rather than report "no announcements" for a lookup we cannot verify.
    if (parsed.data.total === 0) {
      return {
        status: "unavailable",
        note: "CNINFO returned no disclosures for the symbol-derived orgId; the vendor id may differ for this instrument.",
      };
    }
    return { status: "ok", data };
  } catch (error) {
    return { status: "unavailable", note: failureNote("Disclosures", error) };
  }
}

/**
 * Builds the aggregated profile for one instrument.
 *
 * @param db     storage for the instrument row and its daily bars
 * @param symbol platform symbol (`600519.SH`); case-insensitive
 * @param deps   injectable interface client, request cache and clock
 * @throws HttpError 404 when the symbol is not tracked
 */
/** A-share code shape the ad-hoc path accepts: six digits + exchange suffix. */
const A_SHARE_SYMBOL = /^\d{6}\.(SH|SZ|BJ)$/;

/** Board price limit by code prefix (STAR 688 / ChiNext 300 = 20%, BSE 8/9 = 30%). */
export function adhocPriceLimit(symbol: string): number {
  const code = symbol.slice(0, 6);
  if (symbol.endsWith(".BJ")) return 0.3;
  if (code.startsWith("688") || code.startsWith("689")) return 0.2;
  if (code.startsWith("300") || code.startsWith("301")) return 0.2;
  return 0.1;
}

/** Vendor name cache for ad-hoc symbols (the vendor list is a whole-market call). */
const NAME_CACHE_TTL_MS = 60 * 60_000;
let nameCache: { at: number; map: Map<string, string> } | null = null;

/**
 * 全市场标的名称：一次取整张清单并缓存一小时。
 *
 * 接口层的单标的实时快照**不返回中文名**（见 `equity.quote-biying` 的 notes），
 * 所以未入库标的的名字只能从全市场清单里查。清单失败不影响页面：名称回退成代码，
 * 并在档案 note 里说明，而不是编造一个名字。
 */
async function resolveAdhocName(
  client: InstrumentProfileClient,
  symbol: string,
  nowMs: number,
): Promise<string> {
  if (nameCache !== null && nowMs - nameCache.at < NAME_CACHE_TTL_MS) {
    return nameCache.map.get(symbol) ?? symbol;
  }
  const map = new Map<string, string>();
  const collect = (payload: unknown): void => {
    const rows = (payload as { symbols?: unknown } | null)?.symbols;
    for (const raw of Array.isArray(rows) ? rows : []) {
      if (typeof raw !== "object" || raw === null) continue;
      const row = raw as Record<string, unknown>;
      const code = typeof row.symbol === "string" ? row.symbol.toUpperCase() : undefined;
      const name = typeof row.name === "string" ? row.name.trim() : undefined;
      if (code !== undefined && name !== undefined && name.length > 0) map.set(code, name);
    }
  };
  for (const endpoint of ["equity.universe.cn", "cn.equity.universe_biying"]) {
    try {
      const run = await client.run(endpoint, {}, { timeoutMs: 25_000 });
      collect(run.data);
      if (map.has(symbol)) break;
    } catch {
      // Try the next source; the name is cosmetic, the page must still render.
    }
  }
  if (map.size > 0) nameCache = { at: nowMs, map };
  return map.get(symbol) ?? symbol;
}

/** 未入库标的的日线：量化窗口内的收盘/高低点摘要。 */
async function loadVendorHistory(
  client: InstrumentProfileClient,
  symbol: string,
  nowMs: number,
): Promise<InstrumentProfileHistoryBlock> {
  try {
    const run = await client.run(
      "equity.daily.cn",
      { symbol, limit: PROFILE_HISTORY_BARS + 50 },
      { timeoutMs: 20_000 },
    );
    const payload = run.data as { bars?: unknown } | null;
    const rawBars = payload !== null && Array.isArray(payload.bars) ? payload.bars : [];
    const bars = rawBars
      .map((raw) => {
        if (typeof raw !== "object" || raw === null) return null;
        const row = raw as Record<string, unknown>;
        const time = typeof row.date === "string" ? row.date : null;
        const close = typeof row.close === "number" ? row.close : null;
        const high = typeof row.high === "number" ? row.high : null;
        const low = typeof row.low === "number" ? row.low : null;
        if (time === null || close === null || high === null || low === null) return null;
        return { time, close, high, low };
      })
      .filter(
        (bar): bar is { time: string; close: number; high: number; low: number } => bar !== null,
      )
      .sort((left, right) => left.time.localeCompare(right.time));
    const latest = bars.at(-1);
    if (latest === undefined) {
      return { status: "unavailable", note: "No vendor daily bars for this symbol yet." };
    }
    const previous = bars.at(-2);
    const changePct =
      previous !== undefined && previous.close !== 0 ? latest.close / previous.close - 1 : 0;
    const ytd = changeYtd(
      bars.map((bar) => ({ time: bar.time, close: bar.close })),
      nowMs,
    );
    return {
      status: "ok",
      data: {
        lastClose: latest.close,
        changePct,
        high52w: Math.max(...bars.map((bar) => bar.high)),
        low52w: Math.min(...bars.map((bar) => bar.low)),
        ...(ytd === undefined ? {} : { changeYtd: ytd }),
      },
    };
  } catch {
    return { status: "unavailable", note: "Vendor daily history could not be read." };
  }
}

/** 未入库标的的完整档案：身份来自代码与清单，行情/估值/历史来自接口层。 */
async function getAdhocProfile(
  symbol: string,
  client: InstrumentProfileClient,
  nowMs: number,
): Promise<InstrumentProfile> {
  const [name, quote, history, announcements, valuation] = await Promise.all([
    resolveAdhocName(client, symbol, nowMs),
    loadQuote(client, symbol, nowMs),
    loadVendorHistory(client, symbol, nowMs),
    Promise.resolve({
      status: "unavailable" as const,
      note: "未入库标的没有机构代码（orgId），公告暂不可取；入库后自动出现。",
    }),
    loadValuation(client, symbol),
  ]);

  const exchange = symbol.endsWith(".SH") ? "SSE" : symbol.endsWith(".SZ") ? "SZSE" : "BSE";
  const stats = deriveAdhocStats(valuation);

  return {
    tracked: false,
    instrument: {
      symbol,
      name,
      market: "cn",
      exchange,
      sector: null,
      assetClass: "equity",
      currency: "CNY",
      lotSize: 100,
      priceLimitPct: adhocPriceLimit(symbol),
      description: null,
    },
    quote,
    history,
    stats,
    announcements,
  };
}

export async function getInstrumentProfile(
  db: Db,
  symbol: string,
  deps: InstrumentProfileDeps = {},
): Promise<InstrumentProfile> {
  // Only the production path (no injected client/clock) is cached.
  // An explicitly configured client (tests, datasource probes) means "call the
  // interface as configured now": caching would serve another caller's fake
  // payload. Only the plain production path is cached.
  const cacheable =
    deps.cache !== undefined && deps.client === undefined && !clientConfiguredExternally;
  const cacheKey = `profile:${symbol.trim().toUpperCase()}`;
  if (cacheable) {
    const cached = deps.cache?.get<InstrumentProfile>(cacheKey);
    if (cached !== undefined) return cached;
  }
  const profile = await buildInstrumentProfile(db, symbol, deps);
  if (cacheable) deps.cache?.set(cacheKey, profile, PROFILE_CACHE_TTL_MS);
  return profile;
}

async function buildInstrumentProfile(
  db: Db,
  symbol: string,
  deps: InstrumentProfileDeps,
): Promise<InstrumentProfile> {
  const normalized = symbol.trim().toUpperCase();
  const client = deps.client ?? resolveInstrumentProfileClient();
  const nowMs = (deps.now ?? Date.now)();
  const row = await findInstrumentBySymbol(db, normalized);
  if (!row) {
    // 全市场覆盖：代码合法但未入库 → 临时档案（tracked:false），不是 404。
    if (!A_SHARE_SYMBOL.test(normalized)) {
      throw notFound(`Unknown instrument "${normalized}"`);
    }
    return getAdhocProfile(normalized, client, nowMs);
  }

  // The four sources are independent: fan out, then assemble. `Promise.all` is
  // safe because each loader catches its own failures (history included).
  const [quote, history, announcements, valuation] = await Promise.all([
    loadQuote(client, row.symbol, nowMs),
    loadHistory(db, row.id, row.symbol, deps.cache, nowMs),
    loadAnnouncements(client, row.symbol, nowMs),
    loadValuation(client, row.symbol),
  ]);

  return {
    tracked: true,
    instrument: {
      symbol: row.symbol,
      name: row.name,
      market: row.market,
      exchange: row.exchange,
      sector: row.sector,
      assetClass: row.assetClass,
      currency: row.currency,
      lotSize: row.lotSize,
      priceLimitPct: row.priceLimitPct,
      description: row.description,
    },
    quote,
    history,
    stats: deriveStats(row, quote, history, valuation),
    announcements,
  };
}
