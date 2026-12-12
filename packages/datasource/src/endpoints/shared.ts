/**
 * Shared plumbing for the built-in upstream interfaces.
 *
 * Every vendor payload is untrusted: these helpers turn `unknown` into
 * inspected records/arrays and report *where* the shape broke, so the layer
 * above classifies the failure as `decode_error` with a message that names the
 * vendor field instead of surfacing a bare `TypeError`.
 */

import type { FetchResponseLike } from "../transport";

/** Identifies Epoch to public exchange/vendor endpoints; required by SZSE/SSE. */
export const RESEARCH_USER_AGENT = "EpochResearch/0.1 (+https://github.com/epoch)";

/**
 * Headers for a public endpoint.
 *
 * `Referer` is not a nicety: szse.cn answers HTTP 403 without it, and
 * query.sse.com.cn behaves the same. `Accept` stays broad because some vendors
 * serve JSON under `text/html`.
 */
export function upstreamHeaders(referer: string): Record<string, string> {
  return {
    "User-Agent": RESEARCH_USER_AGENT,
    Referer: referer,
    Accept: "application/json, text/plain, */*",
  };
}

/** `charset=gbk`, `charset=GB2312`, `charset=gb18030` — the legacy Chinese labels. */
const LEGACY_GB_CHARSET = /charset\s*=\s*["']?\s*(?:gbk|gb2312|gb18030)/i;

/**
 * Decode a text response honouring the declared charset.
 *
 * Two public quote feeds (Sina `hq.sinajs.cn`, Tencent `qt.gtimg.cn`) answer
 * with `charset=GBK`/`GB18030` and a Chinese security name in the body. A plain
 * `Response.text()` decodes UTF-8 unconditionally, so the name would arrive as
 * mojibake while the numeric fields still parsed — a silent corruption that a
 * schema check cannot catch. Reading the bytes and decoding with the declared
 * charset fixes it; bodies that declare UTF-8 (or no charset) keep working.
 *
 * `arrayBuffer` is optional on the narrow transport contract (test doubles read
 * text only), so a transport without it falls back to `text()`.
 */
export async function readCharsetText(response: FetchResponseLike): Promise<string> {
  const contentType = response.headers?.get("content-type") ?? "";
  if (typeof response.arrayBuffer !== "function") return response.text();
  const bytes = new Uint8Array(await response.arrayBuffer());
  const primary = LEGACY_GB_CHARSET.test(contentType) ? "gb18030" : "utf-8";
  const decoded = decodeBytes(bytes, primary);
  if (decoded !== undefined) return decoded;
  // A Node build without full ICU cannot decode GB18030; UTF-8 is still worth a
  // try rather than throwing away an otherwise readable body.
  const fallback = decodeBytes(bytes, primary === "gb18030" ? "utf-8" : "gb18030");
  if (fallback !== undefined) return fallback;
  throw new Error(
    `cannot decode the upstream ${contentType || "text"} body (no usable TextDecoder)`,
  );
}

function decodeBytes(bytes: Uint8Array, label: string): string | undefined {
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return undefined;
  }
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Record or a thrown error naming the vendor field. */
export function expectRecord(value: unknown, what: string): Record<string, unknown> {
  const record = asRecord(value);
  if (!record) throw new Error(`expected ${what} to be an object, got ${describeValue(value)}`);
  return record;
}

export function expectArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected ${what} to be an array, got ${describeValue(value)}`);
  }
  return value;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function toTrimmedString(value: unknown): string | undefined {
  return isNonEmptyString(value) ? value.trim() : undefined;
}

/**
 * Vendor numbers arrive as numbers (`fltt=2`), numeric strings ("8.60") or the
 * placeholder "-" for a suspended/missing cell. Returns `undefined` when there
 * is no usable number so callers can decide between `null` and a thrown error.
 */
export function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim().replaceAll(",", "");
  if (text.length === 0 || text === "-" || text === "--") return undefined;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Collapse runs of whitespace so fixed-width vendor text fits one line. */
export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Unwrap a JSONP body (`cb({...});`) or accept a bare JSON body.
 *
 * Several exchange endpoints wrap their JSON in a configurable callback name;
 * tolerating both shapes keeps a server-side callback rename from turning into
 * a decode failure. Values that are not strings (a test double's parsed object)
 * pass through untouched.
 */
export function parseJsonp(raw: unknown, what: string): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim().replace(/;+\s*$/, "");
  const wrapped = /^[A-Za-z_$][\w$.]*\(\s*([\s\S]*)\)$/.exec(trimmed);
  const json = wrapped?.[1] ?? trimmed;
  try {
    return JSON.parse(json);
  } catch {
    throw new Error(`${what} is neither JSONP nor JSON: ${trimmed.slice(0, 80)}`);
  }
}

/**
 * Value of a named SZSE report condition (`metadata.conditions[]`).
 *
 * SZSE report tabs echo their query in `conditions` even when the page is empty,
 * which is how an empty response can still be attributed to the requested date.
 */
export function readConditionDefault(
  metadata: Record<string, unknown>,
  name: string,
): string | undefined {
  const conditions = metadata.conditions;
  if (!Array.isArray(conditions)) return undefined;
  for (const condition of conditions) {
    const record = asRecord(condition);
    if (record?.name === name) return toTrimmedString(record.defaultValue);
  }
  return undefined;
}

const SHANGHAI_PREFIXES = ["5", "6", "9"]; // funds/bonds, equities, B-shares
const SHENZHEN_PREFIXES = ["0", "1", "2", "3"]; // equities, funds, bonds
const BEIJING_PREFIXES = ["4", "8"];

/**
 * Exchange suffix for a bare 6-digit vendor code.
 *
 * Eastmoney/SZSE publish bare codes; the rest of Epoch keys instruments as
 * `600519.SH`. We normalise at this boundary so every certified payload has a
 * platform-shaped symbol. Unknown prefixes stay bare rather than guess.
 */
/**
 * Keeps a vendor's running average (VWAP) on the price's scale.
 *
 * Some feeds return 均价 a factor of 100 off (measured 2026-12-07 on `688146.SH`:
 * price 178.12 with an average of 1.781, from the Tencent minute fallback).
 * Plotted next to the price, that one series drags the chart's axis down through
 * zero, so:
 *
 * 1. an average within 50% of the price is taken as-is;
 * 2. a value that lands within 5% once scaled ×100 or ÷100 is corrected (the
 *    vendor's unit slip);
 * 3. anything else is dropped — a wrong average is worse than no average, and
 *    the client can fall back to VWAP from `amount`/`volume`.
 */
export function sanitiseAveragePrice(
  average: number | undefined,
  price: number | undefined,
): number | undefined {
  if (average === undefined || !Number.isFinite(average) || average <= 0) return undefined;
  if (price === undefined || !Number.isFinite(price) || price <= 0) return undefined;
  const ratio = average / price;
  if (ratio >= 0.5 && ratio <= 2) return average;
  for (const scaled of [average * 100, average / 100]) {
    const candidate = scaled / price;
    if (candidate >= 0.95 && candidate <= 1.05) return Number(scaled.toFixed(3));
  }
  return undefined;
}

export function exchangeOf(code: string): "SH" | "SZ" | "BJ" | undefined {
  const prefix = code.slice(0, 1);
  if (SHANGHAI_PREFIXES.includes(prefix)) return "SH";
  if (SHENZHEN_PREFIXES.includes(prefix)) return "SZ";
  if (BEIJING_PREFIXES.includes(prefix)) return "BJ";
  return undefined;
}

export function toExchangeSymbol(code: string): string {
  const suffix = exchangeOf(code);
  return suffix ? `${code}.${suffix}` : code;
}

/** Tencent kline code: `600519.SH` → `sh600519` (its `fqkline` `param` prefix). */
export function tencentSymbol(symbol: string): string {
  const match = /^(\d{6})(?:\.(SH|SZ|BJ))?$/i.exec(symbol.trim());
  if (!match) {
    throw new Error(`invalid A-share symbol "${symbol}" (expected 600519, 600519.SH or 000001.SZ)`);
  }
  const code = match[1] as string;
  const exchange = (match[2] ?? exchangeOf(code) ?? "").toUpperCase();
  if (exchange === "BJ") {
    throw new Error(`Beijing Stock Exchange symbol "${symbol}" is not supported by this endpoint`);
  }
  if (exchange !== "SH" && exchange !== "SZ") {
    throw new Error(`cannot resolve the exchange of "${symbol}" (expected .SH or .SZ)`);
  }
  return `${exchange.toLowerCase()}${code}`;
}

/**
 * Sina quote code: `600519.SH` → `sh600519`.
 *
 * Same mapping as {@link tencentSymbol} except that Beijing listings are
 * supported (`920000.BJ` → `bj920000`), because Sina's quote feeds cover 北交所.
 * A bare code is resolved by its prefix ranges, which are ambiguous for 9xxxxx
 * (SSE B-shares vs. BJ tickers), so BJ callers must send the `.BJ` suffix.
 */
export function sinaSymbol(symbol: string): string {
  const match = /^(\d{6})(?:\.(SH|SZ|BJ))?$/i.exec(symbol.trim());
  if (!match) {
    throw new Error(`invalid A-share symbol "${symbol}" (expected 600519, 600519.SH or 920000.BJ)`);
  }
  const code = match[1] as string;
  const exchange = (match[2] ?? exchangeOf(code) ?? "").toUpperCase();
  if (exchange !== "SH" && exchange !== "SZ" && exchange !== "BJ") {
    throw new Error(`cannot resolve the exchange of "${symbol}" (expected .SH, .SZ or .BJ)`);
  }
  return `${exchange.toLowerCase()}${code}`;
}

/**
 * Reverse of a vendor prefixed code: `sh600519`/`sz000001`/`bj920000` → platform
 * symbol (`600519.SH`). Returns `undefined` for anything that is not exactly a
 * two-letter exchange prefix plus six digits, so callers can fail loudly instead
 * of inventing a symbol.
 */
export function fromVendorSymbol(value: unknown): string | undefined {
  const text = toTrimmedString(value);
  if (!text) return undefined;
  const match = /^(sh|sz|bj)(\d{6})$/i.exec(text);
  if (!match) return undefined;
  return `${match[2]}.${(match[1] as string).toUpperCase()}`;
}

/** US ticker shape accepted by the non-CN endpoints: `AAPL`, `BRK.B`, `SPY`. */
const US_TICKER = /^[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)*$/;
/** HK numeric code: 1–5 digits, optionally already suffixed `.HK` (`0700.HK`). */
const HK_CODE = /^(\d{1,5})(?:\.HK)?$/i;

/**
 * Canonical US ticker: trimmed and upper-cased (`aapl` → `AAPL`).
 *
 * Sina's US daily endpoint keys on the upper-case ticker while the `gb_` quote
 * feed keys on the lower-case one, so the two conversions live together here
 * instead of each endpoint re-inventing a regex.
 */
export function usTicker(value: string): string {
  const ticker = value.trim().toUpperCase();
  if (ticker.length > 12 || !US_TICKER.test(ticker)) {
    throw new Error(`invalid US ticker "${value}" (expected e.g. "AAPL", "BRK.B" or "SPY")`);
  }
  return ticker;
}

/** Sina US quote list code: `AAPL` → `gb_aapl`. */
export function usSinaQuoteCode(value: string): string {
  return `gb_${usTicker(value).toLowerCase()}`;
}

/**
 * HK vendor code: zero-padded to the five digits HKEX publishes (`0700` →
 * `00700`), which is also the form Sina/Tencent accept (`hk00700`).
 *
 * The platform's seeded demo instruments carry four-digit symbols (`0700.HK`),
 * so callers that must match an existing row compare {@link hkTicker} outputs or
 * strip the leading zeros rather than assuming one width.
 */
export function hkStockCode(value: string): string {
  const match = HK_CODE.exec(value.trim());
  const digits = match?.[1];
  if (!digits) throw new Error(`invalid HK code "${value}" (expected e.g. "00700" or "0700.HK")`);
  return digits.padStart(5, "0");
}

/** Normalised HK symbol: `00700`, `0700.HK` and `700` all become `00700.HK`. */
export function hkTicker(value: string): string {
  return `${hkStockCode(value)}.HK`;
}

/** Eastmoney `secid` market id: 1 = Shanghai, 0 = Shenzhen/Beijing. */
export function eastmoneySecid(symbol: string): string {
  const match = /^(\d{6})(?:\.(SH|SZ|BJ))?$/.exec(symbol);
  if (!match) throw new Error(`invalid A-share symbol "${symbol}" (expected 600519 or 600519.SH)`);
  const code = match[1] as string;
  const exchange = match[2] ?? exchangeOf(code) ?? "";
  if (exchange === "BJ") {
    throw new Error(`Beijing Stock Exchange symbol "${symbol}" is not supported by this endpoint`);
  }
  // A suffix always wins; a bare code was already resolved by `exchangeOf`.
  const market = exchange === "SH" ? 1 : 0;
  return `${market}.${code}`;
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(${value.length})`;
  return typeof value;
}
