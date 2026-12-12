import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  assertNoBiyingEnvelopeError,
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  fromBiyingCode,
  requireBiyingKey,
} from "./equity.daily-biying";
import { asRecord, expectArray, expectRecord, toTrimmedString } from "./shared";

/**
 * A-share universe (沪深 A 股) from Biying `GET /hslt/list/{licence}`.
 *
 * Upstream: a bare JSON array (not an envelope), one record per listing:
 * `[{ dm: "000001.SZ", mc: "平安银行", jys: "SZ" }]`. Unlike Sina/Eastmoney
 * universe tables it carries **no price and no change percent** — this endpoint
 * therefore reports only `symbol` + `name` rather than inventing numbers or
 * emitting misleading nulls. The docx says `jys` is `"sh"`/`"sz"` while the live
 * feed prints upper-case `SH`/`SZ`; both are accepted, and the exchange suffix
 * already present in `dm` is preferred.
 *
 * The list is a **one-shot full snapshot** (verified 2026-12-06: 5,229 rows,
 * ≈250 KB, ~137 ms): no paging, no `total` field. `total` in the normalised
 * payload is the number of parsed rows (a derived count, documented), and the
 * vendor's 16:20 daily refresh is why the cache TTL is one hour. Beijing
 * listings live on a separate vendor list (`/bj/list/all`) and are not part of
 * this feed. A 200 OK empty array is treated as a decode failure: "the A-share
 * list is empty" is an outage, not a valid universe.
 *
 * The licence is a path segment (verified), so a request URL is a secret; this
 * layer never logs it.
 */

export const BIYING_LIST_PATH = "/hslt/list";
export const BIYING_UNIVERSE_URL = `${BIYING_BASE_URL}${BIYING_LIST_PATH}`;
export const BIYING_UNIVERSE_ENDPOINT_ID = "cn.equity.universe_biying";

/** One normalised universe row; `price`/`changePct` are absent because the feed omits them. */
export interface BiyingUniverseRow {
  symbol: string;
  name: string;
}

const params = z.object({});

const symbolRow = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
});

const response = z.object({
  /** Derived: number of parsed rows (the vendor feed carries no count). */
  total: z.number().int().nonnegative(),
  symbols: z.array(symbolRow),
});

/** Vendor security names are padded for column alignment (`万 科Ａ`); strip that noise. */
function normaliseName(value: unknown): string | undefined {
  const name = toTrimmedString(value);
  return name === undefined ? undefined : name.replace(/\s+/g, "");
}

/** `dm` (+ optional `jys`) → platform symbol, or `undefined` when unusable. */
function universeSymbol(dm: unknown, jys: unknown): string | undefined {
  const code = toTrimmedString(dm);
  if (code === undefined) return undefined;
  const withSuffix = fromBiyingCode(code);
  if (withSuffix !== undefined) return withSuffix;
  // Tolerate a bare code plus the exchange column (the docx prints dm with a
  // suffix, but a fallback keeps a vendor tweak from emptying the universe).
  if (!/^\d{6}$/.test(code)) return undefined;
  const exchange = toTrimmedString(jys)?.toUpperCase();
  return exchange === "SH" || exchange === "SZ" ? `${code}.${exchange}` : undefined;
}

/**
 * Parse the listing array into `{ total, symbols }`.
 *
 * Rows without a usable symbol or name are skipped; duplicate symbols collapse
 * (first wins, matching the vendor's `symbol`-ascending order); an empty or
 * entirely unusable non-empty payload fails as `decode_error` instead of
 * reporting "zero listed stocks".
 */
export function parseBiyingUniverse(raw: unknown): {
  total: number;
  symbols: BiyingUniverseRow[];
} {
  let rows: unknown[];

  if (Array.isArray(raw)) {
    rows = raw;
  } else {
    const body = expectRecord(raw, `${BIYING_UNIVERSE_ENDPOINT_ID} body`);
    assertNoBiyingEnvelopeError(body, BIYING_UNIVERSE_ENDPOINT_ID);
    if (Array.isArray(body.data)) rows = body.data;
    else if (Array.isArray(body.rows)) rows = body.rows;
    else {
      throw new Error(
        `${BIYING_UNIVERSE_ENDPOINT_ID} body is neither a JSON array nor an error object`,
      );
    }
  }

  const items = expectArray(rows, `${BIYING_UNIVERSE_ENDPOINT_ID} rows`);
  if (items.length === 0) {
    throw new Error(
      `${BIYING_UNIVERSE_ENDPOINT_ID} returned an empty listing array; the A-share universe cannot be empty`,
    );
  }

  const bySymbol = new Map<string, BiyingUniverseRow>();
  let skipped = 0;
  for (const item of items) {
    const row = asRecord(item);
    if (row === undefined) {
      skipped += 1;
      continue;
    }
    const symbol = universeSymbol(row.dm, row.jys);
    const name = normaliseName(row.mc);
    if (symbol === undefined || name === undefined) {
      skipped += 1;
      continue;
    }
    if (!bySymbol.has(symbol)) bySymbol.set(symbol, { symbol, name });
  }

  if (bySymbol.size === 0) {
    throw new Error(
      `${BIYING_UNIVERSE_ENDPOINT_ID} returned ${items.length} listing rows but none were usable (${skipped} skipped)`,
    );
  }

  const symbols = [...bySymbol.values()];
  return { total: symbols.length, symbols };
}

export type CreateBiyingUniverseEndpointOptions = BiyingCredentialOptions;

/**
 * Build the Biying universe endpoint.
 *
 * `tier: "probation"` like the other Biying sources: the payload shape has one
 * measured probe so far. It declares no `fallbacks` and is registered after
 * `cn.equity.universe_sina`, so the default `equity.universe.cn` chain is
 * unchanged; `VENDOR_PRIORITY=biying` moves it to the front explicitly.
 */
export function createBiyingUniverseEndpoint(
  options: CreateBiyingUniverseEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_UNIVERSE_ENDPOINT_ID,
    title: "A 股列表（必盈数据 hslt/list，一次全量）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_UNIVERSE_URL,
    params,
    sampleParams: {},
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 3_600,
    authRequired: true,
    tier: "probation",
    capability: "equity.universe.cn",
    vendor: "biying",
    notes:
      "必盈数据股票列表（licence 在 URL 路径：/hslt/list/{licence}）。一次返回沪深全量（2026-12-06 实测 5,229 条、约 250KB、137ms），无分页、无 total 字段；归一化 total=解析出的条数（派生值）。" +
      "字段 dm/mc/jys：dm 已带 .SH/.SZ 后缀，jys 实测为大写 SH/SZ（docx 写小写，两种都接受）；名称中的对齐空格被去掉（如 '万 科Ａ'→'万科Ａ'）。" +
      "不含价格/涨跌幅 → 不输出 price/changePct（不伪造也不发 null 冒充已取到）。不含北交所（/hslt/list 仅沪深；京市是另一个 /bj/list/all 接口，未接入）。" +
      "200+空数组按 decode_error 处理（A 股列表为空是故障，不是合法结果）；列表每日 16:20 更新，故缓存 1 小时。" +
      "链路优先级：必盈默认排最前（preferred bucket），tier=probation 仅表示证据等级；host 侧串行 500ms、日预算 5000。",
    buildRequest: () => {
      const key = requireBiyingKey(resolveKey, BIYING_UNIVERSE_ENDPOINT_ID);
      return {
        url: `${BIYING_UNIVERSE_URL}/${key}`,
        headers: { Accept: "application/json" },
      };
    },
    parse: parseBiyingUniverse,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingUniverseEndpoint: EndpointDefinition = createBiyingUniverseEndpoint();
