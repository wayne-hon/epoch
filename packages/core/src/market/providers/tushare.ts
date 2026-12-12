import { cnMarket, type MarketInstrumentSeed } from "../../markets";
import type { Candle } from "../../schemas";
import { tail } from "../../utils/time";
import type { CandleRequest, MarketDataProvider, ProviderCapabilities } from "../provider";

/**
 * Tushare Pro adapter skeleton.
 *
 * This module is deliberately inert: it imports no networking code and never
 * calls `fetch` unless a transport is injected. That keeps tests, builds and
 * browser bundles honest while the vendor contract is being wired up.
 */

export const TUSHARE_API_URL = "https://api.tushare.pro";

/** Columns requested from the `daily` endpoint, in Tushare's own order. */
export const TUSHARE_DAILY_FIELDS =
  "ts_code,trade_date,open,high,low,close,pre_close,change,pct_chg,vol,amount";

/** Tushare returns most numeric columns as a number, a numeric string or null. */
export type TushareDailyValue = number | string | null | undefined;

/** One row of the Tushare `daily` endpoint, already keyed by column name. */
export interface TushareDailyRow {
  trade_date: TushareDailyValue;
  open: TushareDailyValue;
  high: TushareDailyValue;
  low: TushareDailyValue;
  close: TushareDailyValue;
  vol?: TushareDailyValue;
  amount?: TushareDailyValue;
}

/** Minimal structural contract of `fetch`; keeps this package free of DOM types. */
export interface TushareFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type TushareFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<TushareFetchResponse>;

export interface TushareProviderOptions {
  /** Tushare Pro token; required before any request can be made. */
  token?: string;
  /**
   * Injected transport (global `fetch` is structurally compatible). There is
   * deliberately no default: importing this module must not enable networking.
   */
  fetchImpl?: TushareFetch;
  /** Freeze the capability declaration timestamp for reproducible snapshots. */
  asOf?: Date;
}

/**
 * Field-level mapping notes and the point-in-time limitations of the `daily`
 * feed. Keep this next to the mapping so nobody mistakes it for a PIT source.
 */
export const TUSHARE_FIELD_NOTES = {
  api: 'Tushare Pro `daily`（POST https://api.tushare.pro，api_name="daily"）。',
  tradeDate:
    "trade_date（YYYYMMDD）→ Candle.time：交易所交易日 00:00:00.000Z，不是 15:00 Asia/Shanghai 收盘时刻。",
  volume: "vol 单位为「手」，1 手 = 100 股，Candle.volume = round(vol × 100)；缺失视为 0。",
  amount: "amount 单位为千元，不进入 Candle 契约。",
  priceAdjustment:
    "返回未复权价；复权需 adj_factor / pro_bar，且复权因子会在分红送转后被追溯重算。",
  pointInTime:
    "PIT 局限：只有交易日、没有公告/入库时间；历史行可能被事后修订，无法区分「收盘后可见」与「后来重算」。接入真实回测前需要 as-of 快照或 revisions 日志。",
  suspensions: "停牌日没有 bar 或 vol=0，缺口无法与退市、数据源故障区分。",
} as const;

/**
 * Built-in A-share stock pool used while the real universe endpoint is not
 * wired up. Symbols already match Tushare's `ts_code` shape (`600519.SH`).
 */
export const TUSHARE_UNIVERSE: readonly string[] = cnMarket.instruments
  .filter((instrument) => instrument.assetClass === "equity")
  .map((instrument) => instrument.symbol);

/**
 * Map the built-in stock pool onto `MarketInstrumentSeed`s. Codes are
 * normalised through `toTushareCode` and de-duplicated; codes that are not in
 * the built-in pool are skipped (the real adapter will fetch the universe).
 */
export function mapTushareUniverse(
  codes: readonly string[] = TUSHARE_UNIVERSE,
): MarketInstrumentSeed[] {
  const bySymbol = new Map(
    cnMarket.instruments.map((instrument) => [instrument.symbol, instrument]),
  );
  const mapped: MarketInstrumentSeed[] = [];
  const seen = new Set<string>();

  for (const code of codes) {
    const tsCode = toTushareCode(code);
    if (seen.has(tsCode)) continue;
    const instrument = bySymbol.get(tsCode);
    if (!instrument) continue;
    seen.add(tsCode);
    mapped.push({ ...instrument });
  }

  return mapped;
}

/** Normalise a symbol to a Tushare `ts_code` (`600519` → `600519.SH`). */
export function toTushareCode(symbol: string): string {
  const value = symbol.trim().toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(value)) return value;
  if (!/^\d{6}$/.test(value)) {
    throw new Error(
      `Cannot map "${symbol}" to a Tushare ts_code; expected "600519.SH" or "600519".`,
    );
  }

  const first = value[0];
  if (first === "6" || first === "9" || first === "5") return `${value}.SH`;
  if (first === "0" || first === "1" || first === "2" || first === "3") return `${value}.SZ`;
  if (first === "4" || first === "8") return `${value}.BJ`;
  throw new Error(`Cannot infer the exchange for A-share code "${value}".`);
}

/**
 * Pure `daily` → `Candle` mapping: sorts ascending, de-duplicates by trade date
 * (last row wins, matching revision semantics), drops rows with unusable trade
 * date or OHLC, converts `vol` from lots to shares and treats missing volume as
 * a zero-volume session.
 */
export function mapTushareDaily(rows: readonly TushareDailyRow[]): Candle[] {
  const byTime = new Map<string, Candle>();

  for (const row of rows) {
    const time = tradeDateToIso(row.trade_date);
    if (time === null) continue;

    const open = toFiniteNumber(row.open);
    const high = toFiniteNumber(row.high);
    const low = toFiniteNumber(row.low);
    const close = toFiniteNumber(row.close);
    if (open === null || high === null || low === null || close === null) continue;
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0) continue;

    const vol = toFiniteNumber(row.vol);
    byTime.set(time, {
      time,
      open,
      high,
      low,
      close,
      volume: vol === null || vol <= 0 ? 0 : Math.round(vol * 100),
    });
  }

  return [...byTime.values()].sort((a, b) => a.time.localeCompare(b.time));
}

/**
 * Parse the Tushare envelope `{ code, msg, data: { fields, items } }` into rows
 * keyed by column name. Column order is taken from `fields`, not position, so a
 * vendor adding a column cannot silently shift the mapping.
 */
export function parseTushareDailyResponse(payload: unknown): TushareDailyRow[] {
  if (!isRecord(payload)) {
    throw new Error("Malformed Tushare response: expected a JSON object.");
  }

  const code = Number(payload.code ?? 0);
  if (!Number.isFinite(code) || code !== 0) {
    const message =
      typeof payload.msg === "string" && payload.msg.length > 0 ? payload.msg : "unknown error";
    throw new Error(`Tushare API error ${code}: ${message}`);
  }

  const data = payload.data;
  if (!isRecord(data)) {
    throw new Error("Malformed Tushare response: missing `data` object.");
  }

  const fields = data.fields;
  const items = data.items;
  if (
    !Array.isArray(fields) ||
    !fields.every((field): field is string => typeof field === "string")
  ) {
    throw new Error("Malformed Tushare response: `data.fields` must be an array of strings.");
  }
  if (!Array.isArray(items)) {
    throw new Error("Malformed Tushare response: `data.items` must be an array.");
  }

  return items.map((item, index) => {
    if (!Array.isArray(item)) {
      throw new Error(`Malformed Tushare response: item ${index} is not an array.`);
    }
    return toDailyRow(fields, item);
  });
}

/** Zero-network Tushare adapter skeleton; inject `fetchImpl` to actually call it. */
export class TushareProvider implements MarketDataProvider {
  readonly id = "tushare";

  /** Daily vendor bars are published after the close and are not PIT. */
  readonly capabilities: ProviderCapabilities;

  private readonly token: string | undefined;
  private readonly fetchImpl: TushareFetch | undefined;
  private readonly instruments: readonly MarketInstrumentSeed[];

  constructor(options: TushareProviderOptions = {}) {
    this.token = options.token;
    this.fetchImpl = options.fetchImpl;
    this.instruments = mapTushareUniverse();
    this.capabilities = {
      pointInTime: false,
      delayMinutes: 15,
      source: "tushare",
      asOf: (options.asOf ?? new Date()).toISOString(),
    };
  }

  async listInstruments(): Promise<MarketInstrumentSeed[]> {
    return [...this.instruments];
  }

  async getCandles(request: CandleRequest): Promise<Candle[]> {
    const fetchImpl = this.fetchImpl;
    if (!fetchImpl) {
      throw new Error(
        "TushareProvider has no transport: pass `fetchImpl` to the constructor (e.g. `{ fetchImpl: fetch }`). The adapter never touches the network on its own.",
      );
    }

    const token = this.token;
    if (!token) {
      throw new Error(
        "TushareProvider needs a Tushare Pro token: pass `{ token }` (TUSHARE_TOKEN).",
      );
    }

    if (request.interval !== "1d") {
      throw new Error(
        `TushareProvider only serves daily bars ("1d"); got "${request.interval}". Aggregate locally or add another Tushare endpoint.`,
      );
    }

    const params: { ts_code: string; start_date?: string; end_date?: string } = {
      ts_code: toTushareCode(request.symbol),
    };
    if (request.from) params.start_date = formatTushareDate(request.from);
    if (request.to) params.end_date = formatTushareDate(request.to);

    const response = await fetchImpl(TUSHARE_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_name: "daily",
        token,
        params,
        fields: TUSHARE_DAILY_FIELDS,
      }),
    });
    if (!response.ok) {
      throw new Error(`Tushare request failed with HTTP ${response.status}.`);
    }

    let candles = mapTushareDaily(parseTushareDailyResponse(await response.json()));
    if (request.from) {
      const from = request.from.getTime();
      candles = candles.filter((candle) => new Date(candle.time).getTime() >= from);
    }
    if (request.to) {
      const to = request.to.getTime();
      candles = candles.filter((candle) => new Date(candle.time).getTime() <= to);
    }
    if (request.limit != null) candles = tail(candles, request.limit);
    return candles;
  }
}

export function createTushareProvider(options: TushareProviderOptions = {}): MarketDataProvider {
  return new TushareProvider(options);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toDailyRow(fields: readonly string[], item: readonly unknown[]): TushareDailyRow {
  const lookup = new Map<string, TushareDailyValue>();
  fields.forEach((field, index) => {
    const value = item[index];
    lookup.set(field, typeof value === "number" || typeof value === "string" ? value : null);
  });

  const pick = (field: string): TushareDailyValue => lookup.get(field) ?? null;
  return {
    trade_date: pick("trade_date"),
    open: pick("open"),
    high: pick("high"),
    low: pick("low"),
    close: pick("close"),
    vol: pick("vol"),
    amount: pick("amount"),
  };
}

function toFiniteNumber(value: TushareDailyValue): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** `YYYYMMDD` → ISO instant at UTC midnight, or null for anything unusable. */
function tradeDateToIso(value: TushareDailyValue): string | null {
  if (typeof value !== "string") return null;
  const digits = value.trim();
  if (!/^\d{8}$/.test(digits)) return null;

  const year = Number(digits.slice(0, 4));
  const month = Number(digits.slice(4, 6));
  const day = Number(digits.slice(6, 8));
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

function formatTushareDate(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}
