import { cnMarket, type MarketInstrumentSeed } from "../../markets";
import { type Candle, CandleSchema } from "../../schemas";
import { tail, utcMidnight } from "../../utils/time";
import type { CandleRequest, MarketDataProvider, ProviderCapabilities } from "../provider";

/**
 * Eastmoney (东方财富) public market-data adapter.
 *
 * The `push2his` kline endpoint is free, needs no token and returns full daily
 * history for A-shares, ETFs and indices. Prices are requested **forward
 * adjusted** (`fqt=1`): the vendor retroactively recomputes the whole series
 * whenever an instrument goes ex-dividend / ex-rights, which is why this feed
 * cannot be treated as point-in-time. Set `fqt: 0` for raw (unadjusted)
 * prices — those are never rewritten, but any return spanning an
 * ex-dividend/ex-rights date becomes unusable because the price gap is a
 * corporate action, not a market move.
 */

/** Historical kline endpoint. `klt=101` is the daily interval. */
export const EASTMONEY_KLINE_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get";

/** Envelope fields: code/name/decimal/dktotal etc. */
export const EASTMONEY_FIELDS1 = "f1,f2,f3,f4,f5,f6";

/**
 * Kline fields, in the exact order Eastmoney returns them inside each CSV row:
 * `date,open,close,high,low,volume(手),amount(元),amplitude(%)`.
 */
export const EASTMONEY_FIELDS2 = "f51,f52,f53,f54,f55,f56,f57,f58";

/** Daily bars. */
export const EASTMONEY_DAILY_KLT = 101;

/** Default request timeout. The endpoint is normally answered in < 1s. */
export const EASTMONEY_DEFAULT_TIMEOUT_MS = 15_000;

/** Universe list endpoint (`push2` clist). */
export const EASTMONEY_LIST_URL = "https://push2.eastmoney.com/api/qt/clist/get";

/**
 * Board filter for the A-share universe (`fs`):
 * `m:0+t:6` 深市主板A, `m:0+t:80` 创业板, `m:1+t:2` 沪市主板A, `m:1+t:23` 科创板.
 * B shares (`m:0+t:7` / `m:1+t:3`) are intentionally excluded upstream; the
 * code-prefix filter in `mapEastmoneyUniverseRows` is the second line of defence.
 */
export const EASTMONEY_LIST_FS = "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23";

/** Universe fields: code (f12), name (f14), latest price (f2), total cap (f20). */
export const EASTMONEY_LIST_FIELDS = "f12,f14,f2,f20";

/**
 * Hard cap the vendor applies to one `clist` response. Measured live (2026-12):
 * `pz=200` and `pz=500` both return exactly 100 rows, so the platform default
 * `pageSize` must be this value and 5566 A-shares need 56 pages.
 */
export const EASTMONEY_LIST_MAX_PAGE_SIZE = 100;

/** Default number of pages fetched by `listUniverse` (5566 rows → 56 pages). */
export const EASTMONEY_LIST_DEFAULT_MAX_PAGES = 60;

/** Pause between universe page requests, keeping the vendor off the rate limit. */
export const EASTMONEY_LIST_DEFAULT_SLEEP_MS = 120;

/** Retries for `listUniverse` page requests (429/5xx/network/timeout). */
export const EASTMONEY_LIST_DEFAULT_RETRIES = 3;

/** `fqt`: 0 = unadjusted, 1 = forward adjusted (default here), 2 = backward. */
export type EastmoneyAdjustment = 0 | 1 | 2;

/** Minimal structural contract of `fetch`; keeps this package free of DOM types. */
export interface EastmoneyFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type EastmoneyFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
) => Promise<EastmoneyFetchResponse>;

/** A numeric cell as the vendor sends it: number, numeric string or `"-"`/null. */
export type EastmoneyNumber = number | string | null;

/** One parsed `data.klines` entry. `volumeLots` is in 手 (1 手 = 100 shares). */
export interface EastmoneyKlineRow {
  date: string;
  open: EastmoneyNumber;
  close: EastmoneyNumber;
  high: EastmoneyNumber;
  low: EastmoneyNumber;
  /** Traded volume in lots (手), as published by Eastmoney. */
  volumeLots: EastmoneyNumber;
  /** Turnover in CNY; not part of the `Candle` contract. */
  amount: EastmoneyNumber;
  /** Amplitude in percent; not part of the `Candle` contract. */
  amplitude: EastmoneyNumber;
}

/** Parsed vendor payload: identity plus the daily bars. */
export interface EastmoneyKlineResult {
  /** Vendor display name, e.g. `贵州茅台`; null when absent. */
  name: string | null;
  /** Bare code, e.g. `600519`; null when absent. */
  code: string | null;
  rows: EastmoneyKlineRow[];
}

/** Identity + normalised candles, used by the ingestion script. */
export interface EastmoneyCandleSeries {
  name: string | null;
  code: string | null;
  /** Bars the vendor returned, before mapping dropped dirty rows. */
  rowsFetched: number;
  candles: Candle[];
}

export type EastmoneyErrorKind = "network" | "timeout" | "http" | "vendor" | "payload";

/**
 * Classified adapter failure. Callers can branch on `kind` instead of parsing
 * messages:
 * - `network`: transport threw (DNS, TLS, connection reset, …)
 * - `timeout`: the AbortSignal deadline elapsed
 * - `http`: non-2xx HTTP status
 * - `vendor`: HTTP 200 but `rc !== 0` (unknown secid, throttling, …)
 * - `payload`: the envelope/kline shape did not match the documented contract
 */
export class EastmoneyError extends Error {
  readonly kind: EastmoneyErrorKind;
  readonly status?: number;
  readonly rc?: number;

  constructor(
    kind: EastmoneyErrorKind,
    message: string,
    options: { cause?: unknown; status?: number; rc?: number } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "EastmoneyError";
    this.kind = kind;
    if (options.status !== undefined) this.status = options.status;
    if (options.rc !== undefined) this.rc = options.rc;
  }
}

/**
 * Field-level mapping notes and the point-in-time limitations of the endpoint.
 * Keep this next to the mapping so nobody mistakes it for a PIT source.
 */
export const EASTMONEY_FIELD_NOTES = {
  api: "东方财富 push2his 日线（GET https://push2his.eastmoney.com/api/qt/stock/kline/get，klt=101，fqt=1）。",
  secid:
    "secid = `<market>.<code>`：沪市 1.600519、深市 0.000001、北交所 0.830799；代码前缀 6/5/9 → market 1，0/1/2/3 → market 0，4/8 → market 0（北交所在东方财富沿用 0 前缀）。带 .SH/.SZ/.BJ 后缀时后缀优先，因为 `000001` 在沪市是上证指数、在深市是平安银行。",
  tradeDate:
    "klines 的日期是交易所交易日 → Candle.time 为 UTC 00:00:00.000Z，不是 15:00 Asia/Shanghai 收盘时刻（与 Tushare 适配器一致）。",
  volume:
    "volume 单位为「手」，1 手 = 100 股，Candle.volume = round(volume × 100)；缺失/0 视为停牌 0。",
  amount: "amount 单位为元；amplitude 为振幅百分比；两者都不进入 Candle 契约。",
  priceAdjustment:
    "默认 fqt=1 前复权：除权除息后整段历史会被**追溯重算**，因此不是 PIT。fqt=0 未复权价不追溯，但跨除权日的价格跳空是公司行为而不是行情，收益率不可直接使用。做真实回测应存下复权因子快照或按 as-of 重建。",
  pointInTime:
    "PIT 局限：没有公告/入库时间，历史行可能被事后修订；同一日期在不同时间抓取可能得到不同价格（前复权口径下尤其明显）。非 PIT 数据的样本外结论不可作为上线依据。",
  negativePrices:
    "长时间窗的前复权价可能为负（早期分红累计超过股价），这类行的 OHLC≤0，会被映射层直接丢弃而不是写库。",
  delayMinutes:
    "capabilities.delayMinutes=0 表示没有订阅级延迟；但日线 bar 只在收盘后才出现，盘中请求拿不到当日 bar。",
  suspensions: "停牌日没有 bar（或 volume=0），缺口无法与退市、数据源故障区分。",
} as const;

/**
 * Field notes for the universe (`clist`) endpoint, next to its mapping.
 * The list reflects **today's** universe: delisted symbols disappear, so it
 * cannot remove survivorship bias from a historical backtest by itself.
 */
export const EASTMONEY_LIST_FIELD_NOTES = {
  api: "东方财富 push2 clist（GET https://push2.eastmoney.com/api/qt/clist/get，pn 页码，pz 页长，fid=f12 按代码排序，po=1 降序）。",
  pageSize:
    "实测 2026-12：pz=200 与 pz=500 都只返回 100 行（服务端硬上限 100），全 A 股 5566 行需 56 页；翻过末页返回 {rc:0,data:null}。",
  fields: 'f12 代码、f14 名称、f2 最新价、f20 总市值（元）。fltt=2 时缺失值为 "-"。',
  symbol:
    "代码 → symbol：6/9 → .SH，0/3 → .SZ，4/8 → .BJ；900/200 开头为 B 股，直接剔除；1/2/5/7 开头不映射（非 A 股）。",
  filters:
    "剔除 B 股、名称含「退市」的行、f2 缺失（停牌/退市/未上市）的行；ST/*ST 默认剔除，includeSt=true 时保留并标 st。",
  sort: "结果按 f20 总市值降序（缺失市值的排最后），同市值按 symbol 升序，使 --limit 取到的是市值最大的 N 只。",
  pointInTime:
    "非 PIT：清单是当前快照，退市/改名/重组都不会回溯；历史生存偏差需另建 as-of 标的表。",
} as const;

/**
 * Built-in A-share pool used while the real universe endpoint is not wired up.
 * Symbols already carry the exchange suffix (`600519.SH`).
 */
export const EASTMONEY_UNIVERSE: readonly string[] = cnMarket.instruments.map(
  (instrument) => instrument.symbol,
);

const SUFFIX_MARKET: Record<string, 0 | 1> = { SH: 1, SZ: 0, BJ: 0 };
const PREFIX_MARKET: Record<string, 0 | 1> = {
  "0": 0,
  "1": 0,
  "2": 0,
  "3": 0,
  "4": 0,
  "5": 1,
  "6": 1,
  "8": 0,
  "9": 1,
};

/**
 * Map an A-share symbol onto Eastmoney's `secid`.
 *
 * Exchange suffix wins when present: `000001.SH` (上证指数) and `000001.SZ`
 * (平安银行) share a code but live on different markets. Without a suffix the
 * code prefix decides per exchange convention. Verified live (2026-12):
 * `1.600519` → 贵州茅台, `0.000001` → 平安银行, `1.000001` → 上证指数,
 * `0.830799` → 艾融软件（北交所）.
 */
export function toEastmoneySecid(symbol: string): string {
  const value = symbol.trim().toUpperCase();
  const match = /^(\d{6})(?:\.(SH|SZ|BJ))?$/.exec(value);
  if (!match) {
    throw new Error(
      `Cannot map "${symbol}" to an Eastmoney secid; expected "600519.SH", "000001.SZ", "830799.BJ" or a bare 6-digit A-share code.`,
    );
  }

  const code = match[1]!;
  const suffix = match[2];
  if (suffix) return `${SUFFIX_MARKET[suffix]}.${code}`;

  const market = PREFIX_MARKET[code[0]!];
  if (market === undefined) {
    throw new Error(
      `Cannot infer the exchange for A-share code "${code}"; pass an explicit .SH/.SZ/.BJ suffix.`,
    );
  }
  return `${market}.${code}`;
}

/**
 * Map the built-in A-share pool onto `MarketInstrumentSeed`s, de-duplicated by
 * secid. Codes outside the pool are skipped: the kline endpoint can price any
 * secid, but only the built-in catalogue carries metadata (name, lot size,
 * price limit) that the database needs.
 */
export function mapEastmoneyUniverse(
  codes: readonly string[] = EASTMONEY_UNIVERSE,
): MarketInstrumentSeed[] {
  const bySecid = new Map(
    cnMarket.instruments.map((instrument) => [toEastmoneySecid(instrument.symbol), instrument]),
  );
  const mapped: MarketInstrumentSeed[] = [];
  const seen = new Set<string>();

  for (const code of codes) {
    const secid = toEastmoneySecid(code);
    if (seen.has(secid)) continue;
    const instrument = bySecid.get(secid);
    if (!instrument) continue;
    seen.add(secid);
    mapped.push({ ...instrument });
  }

  return mapped;
}

// ---------------------------------------------------------------------------
// A-share universe (clist)
// ---------------------------------------------------------------------------

/** One raw `data.diff[]` row from the universe list endpoint. */
export interface EastmoneyUniverseRow {
  /** Bare 6-digit code (f12), e.g. `600519`. */
  code: string;
  /** Vendor display name (f14), e.g. `贵州茅台`. */
  name: string;
  /** Latest price (f2); `"-"`/null for suspended or delisted instruments. */
  price: EastmoneyNumber;
  /** Total market capitalisation in CNY (f20). */
  marketCap: EastmoneyNumber;
}

/** A kept universe entry: canonical `.SH/.SZ/.BJ` symbol plus vendor metadata. */
export interface EastmoneyUniverseEntry {
  /** Canonical A-share symbol, e.g. `600519.SH`. */
  symbol: string;
  /** Bare 6-digit code. */
  code: string;
  name: string;
  /** Latest price; always > 0 because unpriced rows are filtered out. */
  price: number;
  /** Total market cap in CNY; null when the vendor omits f20. */
  marketCap: number | null;
  /** Vendor name carries an ST / *ST / S*ST risk marker (kept only on request). */
  st: boolean;
}

/** Why rows were dropped while building the universe. */
export interface EastmoneyUniverseFiltered {
  /** B shares (200xxx SZ / 900xxx SH): not part of the A-share universe. */
  bShare: number;
  /** Names with a delisting marker (退市/退): not tradable. */
  delisted: number;
  /** f2 price missing (`"-"`): suspended, delisted or not yet listed. */
  noPrice: number;
  /** ST / *ST names dropped because `includeSt` was not set. */
  st: number;
  /** Codes outside the A-share prefix rules (1/2/5/7 prefixes, non-numeric). */
  unmapped: number;
  /** Same symbol returned twice across pages (vendor-side pagination drift). */
  duplicate: number;
}

/** Result of one universe listing: `{ total, symbols, … }`. */
export interface EastmoneyUniverse {
  /** Vendor-reported A-share total **before** filtering (5566 on 2026-12). */
  total: number;
  /** Kept entries, sorted by market cap descending (unknown caps last). */
  symbols: EastmoneyUniverseEntry[];
  /** How many rows the vendor returned across all fetched pages. */
  rowsFetched: number;
  /** Pages actually fetched. */
  pagesFetched: number;
  /** True when `maxPages` stopped the walk before the vendor total was reached. */
  truncated: boolean;
  filtered: EastmoneyUniverseFiltered;
}

/** Progress callback payload, emitted once per fetched page. */
export interface EastmoneyUniversePage {
  page: number;
  /** Rows on this page. */
  rows: number;
  /** Rows collected so far (before filtering). */
  collected: number;
  /** Vendor total, once known. */
  total: number;
}

export interface EastmoneyUniverseOptions {
  /**
   * Rows requested per page (`pz`). The vendor caps the response at
   * `EASTMONEY_LIST_MAX_PAGE_SIZE` (100) regardless; defaults to 100.
   */
  pageSize?: number;
  /** Page budget; defaults to 60, i.e. enough for the whole 5566-row universe. */
  maxPages?: number;
  /** Injected transport; overrides the provider transport for this call. */
  fetchImpl?: EastmoneyFetch;
  /** Pause between page requests (default 120ms; use 0 in tests). */
  sleepMs?: number;
  /** Keep ST/*ST names (marked `st: true`) instead of dropping them. */
  includeSt?: boolean;
  /** Retries for 429/5xx/network/timeout responses (default 3). */
  retries?: number;
  /** Base delay for exponential backoff between retries (default 500ms). */
  retryBaseDelayMs?: number;
  /** Per-request abort deadline; defaults to the provider timeout. */
  timeoutMs?: number;
  /** Called after every fetched page (progress logging / tests). */
  onPage?: (page: EastmoneyUniversePage) => void;
}

/**
 * Canonical A-share symbol from a bare code, following the exchange prefixes:
 * `6`/`9` → `.SH`, `0`/`3` → `.SZ`, `4`/`8` → `.BJ`. B shares (900/200) are
 * mapped by the same prefix rules; they are dropped by name/code filters rather
 * than here so the mapping stays a pure exchange rule.
 */
export function aShareSymbolFromCode(code: string): string | null {
  const value = code.trim();
  if (!/^\d{6}$/.test(value)) return null;
  const suffix =
    value[0] === "6" || value[0] === "9"
      ? "SH"
      : value[0] === "0" || value[0] === "3"
        ? "SZ"
        : value[0] === "4" || value[0] === "8"
          ? "BJ"
          : null;
  return suffix === null ? null : `${value}.${suffix}`;
}

/** `200xxx` (SZ) and `900xxx` (SH) are B shares, not A shares. */
export function isBShareCode(code: string): boolean {
  return /^(200|900)/.test(code.trim());
}

const ST_NAME_PATTERN = /\bST\b|\*ST|S\*ST|^ST/i;
const DELISTED_NAME_PATTERN = /退市|^退|退$/;

/**
 * Parse a `clist` envelope.
 *
 * `rc !== 0` is a vendor failure; a null `data` means "page past the end" and
 * returns an empty row list (the endpoint answers `{"rc":0,"data":null}` once
 * `pn` exceeds the last page). `data.diff` is an array today but is normalised
 * from the object form too, because the vendor has shipped both shapes.
 */
export function parseEastmoneyUniverseResponse(payload: unknown): {
  total: number | null;
  rows: EastmoneyUniverseRow[];
} {
  if (!isRecord(payload)) {
    throw new EastmoneyError("payload", "Malformed Eastmoney list response: expected an object.");
  }
  const rc = Number(payload.rc ?? Number.NaN);
  if (!Number.isFinite(rc)) {
    throw new EastmoneyError("payload", "Malformed Eastmoney list response: missing numeric `rc`.");
  }
  if (rc !== 0) {
    throw new EastmoneyError("vendor", `Eastmoney list API error rc=${rc}.`, { rc });
  }

  const data = payload.data;
  if (data == null) return { total: null, rows: [] };
  if (!isRecord(data)) {
    throw new EastmoneyError(
      "payload",
      "Malformed Eastmoney list response: `data` is not an object.",
    );
  }

  const totalValue = Number(data.total);
  const total = Number.isFinite(totalValue) ? totalValue : null;
  const diff = data.diff;
  const list = Array.isArray(diff) ? diff : isRecord(diff) ? Object.values(diff) : [];
  const rows = list.map((item, index) => {
    if (!isRecord(item)) {
      throw new EastmoneyError(
        "payload",
        `Malformed Eastmoney list response: diff[${index}] is not an object.`,
      );
    }
    const rawCode = item.f12;
    const code =
      typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode).trim() : "";
    if (!/^\d{6}$/.test(code)) {
      throw new EastmoneyError(
        "payload",
        `Malformed Eastmoney list response: diff[${index}].f12 is not a 6-digit code.`,
      );
    }
    const rawName = item.f14;
    return {
      code,
      name: typeof rawName === "string" ? rawName.trim() : "",
      price: toVendorNumber(item.f2),
      marketCap: toVendorNumber(item.f20),
    } satisfies EastmoneyUniverseRow;
  });

  return { total, rows };
}

/**
 * Pure row → universe mapping: filters B shares, delisted/in-pause rows and ST
 * names, de-duplicates by symbol and sorts by market cap descending.
 *
 * A row is kept only when it has a mapped A-share code, a positive latest price
 * (so suspended/delisted rows are excluded) and, unless `includeSt` is set, a
 * name without an ST marker. Market cap may be missing; those entries sort last.
 */
export function mapEastmoneyUniverseRows(
  rows: readonly EastmoneyUniverseRow[],
  options: { includeSt?: boolean } = {},
): { symbols: EastmoneyUniverseEntry[]; filtered: EastmoneyUniverseFiltered } {
  const filtered: EastmoneyUniverseFiltered = {
    bShare: 0,
    delisted: 0,
    noPrice: 0,
    st: 0,
    unmapped: 0,
    duplicate: 0,
  };
  const bySymbol = new Map<string, EastmoneyUniverseEntry>();

  for (const row of rows) {
    const code = row.code.trim();
    if (isBShareCode(code)) {
      filtered.bShare += 1;
      continue;
    }
    const symbol = aShareSymbolFromCode(code);
    if (symbol === null) {
      filtered.unmapped += 1;
      continue;
    }
    const name = row.name.trim() || code;
    if (DELISTED_NAME_PATTERN.test(name)) {
      filtered.delisted += 1;
      continue;
    }
    const price = toFiniteNumber(row.price);
    if (price === null || price <= 0) {
      filtered.noPrice += 1;
      continue;
    }
    const st = ST_NAME_PATTERN.test(name);
    if (st && options.includeSt !== true) {
      filtered.st += 1;
      continue;
    }
    if (bySymbol.has(symbol)) {
      filtered.duplicate += 1;
      continue;
    }
    bySymbol.set(symbol, {
      symbol,
      code,
      name,
      price,
      marketCap: toFiniteNumber(row.marketCap),
      st,
    });
  }

  const symbols = [...bySymbol.values()].sort((a, b) => {
    const capA = a.marketCap ?? -1;
    const capB = b.marketCap ?? -1;
    if (capA !== capB) return capB - capA;
    return a.symbol.localeCompare(b.symbol);
  });

  return { symbols, filtered };
}

/** `f2`/`f20` as the vendor sends them: a number, a numeric string or `"-"`. */
function toVendorNumber(value: unknown): EastmoneyNumber {
  if (typeof value === "number" || typeof value === "string") return value;
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Retry only failures the vendor/network can recover from. */
function isRetriableListError(error: unknown): boolean {
  if (!(error instanceof EastmoneyError)) return false;
  if (error.kind === "network" || error.kind === "timeout") return true;
  return error.kind === "http" && (error.status === 429 || (error.status ?? 0) >= 500);
}

/** Split one `data.klines` CSV row into named cells without interpreting them. */
export function parseEastmoneyKlineRow(kline: string, index = 0): EastmoneyKlineRow {
  const fields = kline.split(",");
  if (fields.length < 8) {
    throw new EastmoneyError(
      "payload",
      `Malformed Eastmoney kline at index ${index}: expected 8 comma-separated fields (date,open,close,high,low,volume,amount,amplitude), got ${fields.length}.`,
    );
  }

  const [date, open, close, high, low, volumeLots, amount, amplitude] = fields as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    date: date.trim(),
    open: toNumberOrNull(open),
    close: toNumberOrNull(close),
    high: toNumberOrNull(high),
    low: toNumberOrNull(low),
    volumeLots: toNumberOrNull(volumeLots),
    amount: toNumberOrNull(amount),
    amplitude: toNumberOrNull(amplitude),
  };
}

/**
 * Parse the `{ rc, data: { name, code, klines } }` envelope.
 *
 * Failure classes are kept distinct: non-zero `rc` (unknown secid, throttling)
 * is a *vendor* error, a missing `data` object is a *payload* error, and a
 * `klines: []` answer is a legitimate empty result for a range without bars.
 */
export function parseEastmoneyKlineResponse(payload: unknown): EastmoneyKlineResult {
  if (!isRecord(payload)) {
    throw new EastmoneyError("payload", "Malformed Eastmoney response: expected a JSON object.");
  }

  const rc = Number(payload.rc ?? Number.NaN);
  if (!Number.isFinite(rc)) {
    throw new EastmoneyError("payload", "Malformed Eastmoney response: missing numeric `rc`.");
  }
  if (rc !== 0) {
    const hint = rc === 100 ? " (unknown secid or unsupported instrument)" : "";
    throw new EastmoneyError("vendor", `Eastmoney API error rc=${rc}${hint}.`, { rc });
  }

  const data = payload.data;
  if (!isRecord(data)) {
    throw new EastmoneyError(
      "payload",
      "Malformed Eastmoney response: rc=0 but no `data` object (delisted or unsupported symbol?).",
    );
  }

  const klines = data.klines;
  if (klines == null) return { name: toName(data.name), code: toName(data.code), rows: [] };
  if (!Array.isArray(klines)) {
    throw new EastmoneyError(
      "payload",
      "Malformed Eastmoney response: `data.klines` is not an array.",
    );
  }

  return {
    name: toName(data.name),
    code: toName(data.code),
    rows: klines.map((kline, index) => {
      if (typeof kline !== "string") {
        throw new EastmoneyError(
          "payload",
          `Malformed Eastmoney response: kline ${index} is not a string.`,
        );
      }
      return parseEastmoneyKlineRow(kline, index);
    }),
  };
}

/**
 * Pure `data.klines` → `Candle[]` mapping.
 *
 * Rows are sorted ascending and de-duplicated by trade date (last row wins,
 * matching revision semantics). Rows with an unusable date, non-finite OHLC,
 * non-positive OHLC (possible for deeply forward-adjusted history) or
 * `high < low` are dropped rather than stored: a corrupt bar is worse than a
 * gap. `volumeLots` is converted from lots to shares; missing volume becomes a
 * zero-volume session. Every emitted candle is validated by `CandleSchema`.
 */
export function mapEastmoneyKlines(rows: readonly EastmoneyKlineRow[]): Candle[] {
  const byTime = new Map<string, Candle>();

  for (const row of rows) {
    const time = tradeDateToIso(row.date);
    if (time === null) continue;

    const open = toFiniteNumber(row.open);
    const high = toFiniteNumber(row.high);
    const low = toFiniteNumber(row.low);
    const close = toFiniteNumber(row.close);
    if (open === null || high === null || low === null || close === null) continue;
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0) continue;
    if (high < low) continue;

    const volumeLots = toFiniteNumber(row.volumeLots);
    const candle: Candle = {
      time,
      open,
      high,
      low,
      close,
      volume: volumeLots === null || volumeLots <= 0 ? 0 : Math.round(volumeLots * 100),
    };
    byTime.set(time, CandleSchema.parse(candle));
  }

  return [...byTime.values()].sort((a, b) => a.time.localeCompare(b.time));
}

export interface EastmoneyProviderOptions {
  /**
   * Injected transport (global `fetch` is structurally compatible). Defaults to
   * `globalThis.fetch` when available; inject a fake to keep tests offline.
   */
  fetchImpl?: EastmoneyFetch;
  /** Freeze the capability declaration timestamp for reproducible snapshots. */
  asOf?: Date;
  /** Abort deadline per request; defaults to 15s. */
  timeoutMs?: number;
  /** Price adjustment: 0 raw, 1 forward (default), 2 backward. */
  fqt?: EastmoneyAdjustment;
}

/**
 * Eastmoney daily-bar provider.
 *
 * `capabilities.pointInTime === false` because forward-adjusted prices are
 * retroactively recomputed after every corporate action; `delayMinutes` is 0
 * because there is no subscription-level delay (bars still only appear after
 * the close).
 */
export class EastmoneyProvider implements MarketDataProvider {
  readonly id = "eastmoney";

  readonly capabilities: ProviderCapabilities;

  private readonly fetchImpl: EastmoneyFetch | undefined;
  private readonly timeoutMs: number;
  private readonly fqt: EastmoneyAdjustment;
  private readonly instruments: readonly MarketInstrumentSeed[];

  constructor(options: EastmoneyProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs = options.timeoutMs ?? EASTMONEY_DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error(
        `EastmoneyProvider timeoutMs must be a positive number, got ${this.timeoutMs}.`,
      );
    }
    this.fqt = options.fqt ?? 1;
    this.instruments = mapEastmoneyUniverse();
    this.capabilities = {
      pointInTime: false,
      delayMinutes: 0,
      source: "eastmoney",
      asOf: (options.asOf ?? new Date()).toISOString(),
    };
  }

  async listInstruments(): Promise<MarketInstrumentSeed[]> {
    return [...this.instruments];
  }

  /**
   * Same as `getCandles` but also returns the vendor's display name/code, which
   * the ingestion script needs when it has to create an unknown instrument.
   */
  async getCandleSeries(request: CandleRequest): Promise<EastmoneyCandleSeries> {
    if (request.interval !== "1d") {
      throw new Error(
        `EastmoneyProvider only serves daily bars ("1d"); got "${request.interval}". Request hourly data elsewhere or aggregate locally.`,
      );
    }

    const secid = toEastmoneySecid(request.symbol);
    const payload = await this.request(buildKlineUrl(secid, this.fqt, request));
    const parsed = parseEastmoneyKlineResponse(payload);
    let candles = mapEastmoneyKlines(parsed.rows);

    if (request.from) {
      const from = utcMidnight(request.from).getTime();
      candles = candles.filter((candle) => Date.parse(candle.time) >= from);
    }
    if (request.to) {
      const to = utcMidnight(request.to).getTime();
      candles = candles.filter((candle) => Date.parse(candle.time) <= to);
    }
    if (request.limit != null) candles = tail(candles, request.limit);

    return { name: parsed.name, code: parsed.code, rowsFetched: parsed.rows.length, candles };
  }

  async getCandles(request: CandleRequest): Promise<Candle[]> {
    return (await this.getCandleSeries(request)).candles;
  }

  /**
   * Enumerate the real A-share universe (`{ total, symbols, … }`).
   *
   * Pages through the `clist` endpoint with the configured `pageSize` (the
   * vendor caps one response at 100 rows), pauses `sleepMs` between pages and
   * retries 429/5xx/network/timeout failures with exponential backoff. Rows are
   * filtered and sorted by market cap in `mapEastmoneyUniverseRows`.
   *
   * This is a *current* universe snapshot, not a point-in-time one: a symbol
   * delisted last year is simply absent, so a historical backtest that needs
   * survivorship-bias control cannot use this list on its own.
   */
  async listUniverse(options: EastmoneyUniverseOptions = {}): Promise<EastmoneyUniverse> {
    const pageSize = requirePositiveInt(options.pageSize, EASTMONEY_LIST_MAX_PAGE_SIZE, "pageSize");
    const maxPages = requirePositiveInt(
      options.maxPages,
      EASTMONEY_LIST_DEFAULT_MAX_PAGES,
      "maxPages",
    );
    const sleepMs = options.sleepMs ?? EASTMONEY_LIST_DEFAULT_SLEEP_MS;
    const retries = options.retries ?? EASTMONEY_LIST_DEFAULT_RETRIES;
    const retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const fetchImpl = options.fetchImpl ?? this.resolveTransport();

    let total: number | null = null;
    const rows: EastmoneyUniverseRow[] = [];
    let pagesFetched = 0;
    let truncated = false;

    for (let page = 1; page <= maxPages; page += 1) {
      const payload = await this.requestWithRetry(buildListUrl(page, pageSize), fetchImpl, {
        retries,
        retryBaseDelayMs,
        timeoutMs,
      });
      const parsed = parseEastmoneyUniverseResponse(payload);
      pagesFetched += 1;
      if (total === null && parsed.total !== null) total = parsed.total;
      if (parsed.rows.length === 0) break;
      rows.push(...parsed.rows);
      options.onPage?.({
        page,
        rows: parsed.rows.length,
        collected: rows.length,
        total: total ?? rows.length,
      });
      if (total !== null && rows.length >= total) break;
      if (page === maxPages) truncated = total !== null && rows.length < total;
      else if (sleepMs > 0) await sleep(sleepMs);
    }

    const { symbols, filtered } = mapEastmoneyUniverseRows(rows, {
      includeSt: options.includeSt,
    });
    return {
      total: total ?? rows.length,
      symbols,
      rowsFetched: rows.length,
      pagesFetched,
      truncated,
      filtered,
    };
  }

  /** Fetch one page, retrying recoverable failures with exponential backoff. */
  private async requestWithRetry(
    url: string,
    fetchImpl: EastmoneyFetch,
    options: { retries: number; retryBaseDelayMs: number; timeoutMs: number },
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.request(url, fetchImpl, options.timeoutMs);
      } catch (error) {
        if (attempt >= options.retries || !isRetriableListError(error)) throw error;
        const delay = options.retryBaseDelayMs * 2 ** attempt;
        if (delay > 0) await sleep(delay);
      }
    }
  }

  /** Fetch + decode one payload, mapping every failure to a classified error. */
  private async request(
    url: string,
    fetchImpl: EastmoneyFetch = this.resolveTransport(),
    timeoutMs: number = this.timeoutMs,
  ): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: EastmoneyFetchResponse;
    try {
      response = await fetchImpl(url, { method: "GET", signal: controller.signal });
    } catch (error) {
      const timedOut = controller.signal.aborted;
      throw new EastmoneyError(
        timedOut ? "timeout" : "network",
        timedOut
          ? `Eastmoney request timed out after ${timeoutMs}ms.`
          : `Eastmoney request failed: ${describeError(error)}`,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new EastmoneyError("http", `Eastmoney request failed with HTTP ${response.status}.`, {
        status: response.status,
      });
    }

    try {
      return await response.json();
    } catch (error) {
      throw new EastmoneyError(
        "payload",
        `Eastmoney response was not valid JSON: ${describeError(error)}`,
        { cause: error },
      );
    }
  }

  private resolveTransport(): EastmoneyFetch {
    if (this.fetchImpl) return this.fetchImpl;
    const candidate = (globalThis as unknown as { fetch?: unknown }).fetch;
    if (typeof candidate !== "function") {
      throw new EastmoneyError(
        "network",
        "No transport available: pass `fetchImpl` (e.g. `{ fetchImpl: fetch }`) to EastmoneyProvider.",
      );
    }
    return candidate as EastmoneyFetch;
  }
}

export function createEastmoneyProvider(options: EastmoneyProviderOptions = {}): EastmoneyProvider {
  return new EastmoneyProvider(options);
}

/** `clist` URL for one universe page. `fid=f12&po=1` sorts by code, desc. */
function buildListUrl(page: number, pageSize: number): string {
  const params: Array<[string, string]> = [
    ["pn", String(page)],
    ["pz", String(pageSize)],
    ["po", "1"],
    ["np", "1"],
    ["fltt", "2"],
    ["invt", "2"],
    ["fid", "f12"],
    ["fs", EASTMONEY_LIST_FS],
    ["fields", EASTMONEY_LIST_FIELDS],
  ];
  return `${EASTMONEY_LIST_URL}?${params.map(([key, value]) => `${key}=${value}`).join("&")}`;
}

function requirePositiveInt(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new Error(`Eastmoney listUniverse ${name} must be a positive integer, got ${resolved}.`);
  }
  return resolved;
}

function buildKlineUrl(secid: string, fqt: EastmoneyAdjustment, request: CandleRequest): string {
  const params: Array<[string, string]> = [
    ["secid", secid],
    ["fields1", EASTMONEY_FIELDS1],
    ["fields2", EASTMONEY_FIELDS2],
    ["klt", String(EASTMONEY_DAILY_KLT)],
    ["fqt", String(fqt)],
  ];
  if (request.from) params.push(["beg", formatEastmoneyDate(request.from)]);
  if (request.to) params.push(["end", formatEastmoneyDate(request.to)]);
  return `${EASTMONEY_KLINE_URL}?${params.map(([key, value]) => `${key}=${value}`).join("&")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toName(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function toNumberOrNull(value: string | undefined): EastmoneyNumber {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "-") return null;
  return trimmed;
}

function toFiniteNumber(value: EastmoneyNumber): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** `YYYY-MM-DD` → ISO instant at UTC midnight, or null for anything unusable. */
function tradeDateToIso(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date.toISOString();
}

/** `Date` → Eastmoney `YYYYMMDD` (UTC calendar day, matching Candle.time). */
export function formatEastmoneyDate(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new Error("Cannot format an invalid Date for Eastmoney.");
  }
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
