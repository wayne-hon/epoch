import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  fromVendorSymbol,
  readCharsetText,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Index snapshot from Tencent's `qt.gtimg.cn` quote line (the same feed family
 * as the working `cn.equity.daily_tx`, but the real-time tick line instead of
 * the kline API).
 *
 * Request: `https://qt.gtimg.cn/q=sh000300`. Response is a GBK/GB18030 script
 * line: `v_sh000300="1~沪深300~000300~price~prevClose~open~…"`. The `~`-separated
 * cells used here are 1 name, 3 price, 4 prevClose, 5 open, 33 high, 34 low;
 * cells 30–32 carry the vendor timestamp/change/change% and are not normalised.
 *
 * Index codes are ambiguous without an exchange prefix (000300 is an SSE-published
 * CSI index while 399001 is SZSE), so the symbol must carry `sh`/`sz` either as a
 * vendor prefix or as a platform suffix (`000300.SH`). An unknown code answers
 * with `v_pv_none_match="1"` — rejected rather than reported as an empty quote.
 */

const TENCENT_QUOTE_URL = "https://qt.gtimg.cn/q=";
const TENCENT_REFERER = "https://gu.qq.com/";

/** `v_<sh|sz><6 digits>="<cells>"` — the only assignment a valid index returns. */
const ASSIGNMENT = /v_((?:sh|sz)\d{6})\s*=\s*"([^"]*)"/i;
const VENDOR_SYMBOL = /^(?:(?:sh|sz)\d{6}|\d{6}\.(?:SH|SZ))$/i;

/** Cell index → normalised field. */
const HIGH_CELL = 33;
const LOW_CELL = 34;

const params = z.object({
  symbol: z
    .string()
    .regex(
      VENDOR_SYMBOL,
      'symbol must look like "sh000300", "sz399001" or "000300.SH" (index codes need an exchange)',
    ),
});

const response = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  price: z.number().nonnegative(),
  prevClose: z.number().nonnegative(),
  open: z.number().nonnegative(),
  high: z.number().nonnegative().optional(),
  low: z.number().nonnegative().optional(),
});

/**
 * Normalise an index symbol to Tencent's `sh000300` form.
 *
 * Both `sh000300` and `000300.SH` are accepted; a bare six-digit code is **not**,
 * because the exchange cannot be inferred reliably for index codes.
 */
export function tencentIndexSymbol(symbol: string): string {
  const text = symbol.trim();
  const vendor = /^(sh|sz)(\d{6})$/i.exec(text);
  if (vendor) return `${(vendor[1] as string).toLowerCase()}${vendor[2] as string}`;
  const platform = /^(\d{6})\.(SH|SZ)$/i.exec(text);
  if (platform) return `${(platform[2] as string).toLowerCase()}${platform[1] as string}`;
  throw new Error(
    `invalid index symbol "${symbol}" (expected sh000300 / sz399001 or 000300.SH / 399001.SZ)`,
  );
}

export const indexQuoteTencentEndpoint = defineEndpoint({
  id: "cn.index.quote.tencent",
  title: "指数实时快照（腾讯 qt.gtimg.cn）",
  category: "index",
  provider: "tencent",
  sourceUrl: `${TENCENT_QUOTE_URL}sh000300`,
  params,
  sampleParams: { symbol: "sh000300" },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 5,
  authRequired: false,
  tier: "certified",
  notes:
    "腾讯实时指数快照（qt.gtimg.cn/q=sh000300），GBK/GB18030 文本，需按字节解码中文名。取 ~ 分隔的第 1/3/4/5/33/34 格为 name/price/prevClose/open/high/low；high/low 缺失时省略。指数无复权口径，但为**实时快照**（收盘后停在最后成交时点），不能当作当日收盘价的 PIT 记录。symbol 必须带交易所（sh000300/sz399001 或 000300.SH）：000300 与 399001 分属沪/深，裸 6 位无法判定。未知代码返回 v_pv_none_match → decode_error。2026-12-03 实测：sh000300 = 4059.93（昨收 4076.09 / 开 4058.42 / 高 4075.64 / 低 4045.48），467 bytes、~159ms；sz399001 = 11035.20，~40ms。",
  buildRequest: (values) => ({
    url: `${TENCENT_QUOTE_URL}${tencentIndexSymbol(String(values.symbol))}`,
    headers: upstreamHeaders(TENCENT_REFERER),
  }),
  read: (fetchResponse) => readCharsetText(fetchResponse),
  parse: (raw) => {
    const text = typeof raw === "string" ? raw : String(raw ?? "");
    const match = ASSIGNMENT.exec(text);
    if (!match) {
      if (text.includes("v_pv_none_match")) {
        throw new Error(
          "tencent quote returned v_pv_none_match (unknown or unsupported index code)",
        );
      }
      throw new Error("tencent quote response carried no v_<code> assignment (error page?)");
    }

    const vendorCode = match[1] as string;
    const symbol = fromVendorSymbol(vendorCode);
    if (!symbol) throw new Error(`tencent quote returned an unusable code key "${vendorCode}"`);

    const cells = (match[2] as string).split("~");
    if (cells.length < 6) {
      throw new Error(
        `tencent quote for ${vendorCode} has ${cells.length} cells, expected at least 6`,
      );
    }

    const name = toTrimmedString(cells[1]);
    if (!name) throw new Error(`tencent quote for ${vendorCode} is missing its name cell`);

    const readCell = (index: number, field: string): number => {
      const parsed = toFiniteNumber(cells[index]);
      if (parsed === undefined) {
        throw new Error(`tencent quote for ${vendorCode} has a non-numeric "${field}" cell`);
      }
      return parsed;
    };

    const high = toFiniteNumber(cells[HIGH_CELL]);
    const low = toFiniteNumber(cells[LOW_CELL]);
    return {
      symbol,
      name,
      price: readCell(3, "price"),
      prevClose: readCell(4, "prevClose"),
      open: readCell(5, "open"),
      ...(high === undefined ? {} : { high }),
      ...(low === undefined ? {} : { low }),
    };
  },
});
