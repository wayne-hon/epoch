import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import type { FetchResponseLike } from "../transport";
import {
  assertNoBiyingEnvelopeError,
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  requireBiyingKey,
} from "./equity.daily-biying";
import {
  asRecord,
  expectRecord,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * Five-level order book from Biying (必盈数据)
 * `GET /hsstock/real/five/{code}/{licence}`.
 *
 * Contract (live probe 2026-12-06 for 600519; see `docs/subsystems/biying.md`):
 * - the **code carries no market suffix** here: `600519.SH` becomes `600519`
 *   (the endpoint is under `/hsstock/real`, unlike the history path);
 * - the licence travels in the **path** after the code, so a request URL is a
 *   secret and nothing in this layer logs one;
 * - the body is a **bare JSON object**:
 *   `{ ps: [卖一…卖五 价格, 升序], pb: [买一…买五 价格, 降序], vs: [卖量…],
 *   vb: [买量…], t: "YYYY-MM-DD HH:mm:ss" }`;
 * - the size arrays are in **手** and are converted ×100 to 股. Verified live:
 *   2026-12-06 the five levels were `vb=[5,2,1,2,1]` / `vs=[1,1,4,1,1]` while
 *   Sina's quote feed for the same session printed bid sizes of
 *   `464,200,100,200,100` shares at the same prices — an exact ×100 match on
 *   four of five levels (the first differs only because the two snapshots were
 *   minutes apart, 15:34:58 vs 15:30:10). 股-sizing would make 卖一 = 1 share,
 *   which is not how a 1,500 元 stock's book looks;
 * - `ps`/`pb` are already ordered 卖一→卖五 / 买一→买五 but the parser sorts
 *   anyway (asks ascending, bids descending) and drops a level whose price or
 *   volume cell is unusable, so a partially bad book still renders;
 * - `t` is the snapshot clock in exchange-local time → `time` as ISO-8601 with
 *   the `+08:00` offset. A missing clock is a `decode_error`: the book cannot
 *   be dated, and an undated "latest" quote is misleading.
 *
 * Normalised shape: `{ asks: [{ price, volume }], bids: [{ price, volume }],
 * time, skipped? }`. Each side has **at most five** levels; a side can be
 * empty (a limit-up session has no asks) but both sides empty is a
 * `decode_error` — that is the vendor's "no data" answer, not an order book.
 *
 * `tier: "probation"` like the other Biying endpoints. No `fallbacks` are
 * declared: no other registered source serves `quote.depth.cn` yet, and a
 * fallback must never be invented.
 */

export const BIYING_DEPTH_PATH = "/hsstock/real/five";
export const BIYING_DEPTH_URL = `${BIYING_BASE_URL}${BIYING_DEPTH_PATH}`;
export const BIYING_DEPTH_ENDPOINT_ID = "cn.equity.depth_biying";
/** One side of the book is always exactly this many levels. */
export const BIYING_DEPTH_LEVELS = 5;
/** Vendor sizes are in 手 (lots); the platform stores 股 (shares). */
export const BIYING_DEPTH_VOLUME_MULTIPLIER = 100;

/** Vendor clock cell: `2026-12-04 15:30:10` (space separator, verified). */
const VENDOR_CLOCK = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/;

const params = z.object({
  symbol: z
    .string()
    .regex(
      /^\d{6}(?:\.(?:SH|SZ))?$/i,
      'symbol must look like "600519", "600519.SH" or "000001.SZ" (A-share only)',
    ),
});

const level = z.object({
  price: z.number().positive(),
  /** Level size in 股 (converted from the vendor's 手). */
  volume: z.number().nonnegative(),
});
export type BiyingDepthLevel = z.infer<typeof level>;

const response = z.object({
  /** Sell side, best (lowest) price first; at most five levels. */
  asks: z.array(level).max(BIYING_DEPTH_LEVELS),
  /** Buy side, best (highest) price first; at most five levels. */
  bids: z.array(level).max(BIYING_DEPTH_LEVELS),
  /** Snapshot clock as ISO-8601 with the +08:00 exchange offset. */
  time: z.iso.datetime({ offset: true }),
  /** Levels dropped by the parser (unusable price/size cell). */
  skipped: z.number().int().nonnegative().optional(),
});
export type BiyingDepth = z.infer<typeof response>;

/**
 * `600519.SH` → vendor code `600519` (this endpoint ignores the market).
 *
 * The `.SH`/`.SZ` suffix is only a sanity check: the vendor keys the book on
 * the bare code. Beijing listings are served on the vendor's separate `/bj/*`
 * paths and are refused rather than sent down the Shanghai/Shenzhen path.
 */
export function toBiyingDepthCode(symbol: string): string {
  const value = symbol.trim().toUpperCase();
  const suffixed = /^(\d{6})\.(SH|SZ|BJ)$/.exec(value);
  if (suffixed !== null) {
    if (suffixed[2] === "BJ") {
      throw new Error(
        `Biying serves Beijing listings on different (/bj/*) paths; "${symbol}" is not wired for the five-level book.`,
      );
    }
    return suffixed[1] as string;
  }
  if (/^\d{6}$/.test(value)) return value;
  throw new Error(
    `Cannot map "${symbol}" to a Biying five-level code; expected "600519" or "600519.SH".`,
  );
}

/** Vendor clock cell → ISO-8601 with the exchange offset; `undefined` when unusable. */
export function parseBiyingDepthTime(value: unknown): string | undefined {
  const text = toTrimmedString(value);
  if (text === undefined) return undefined;
  const match = VENDOR_CLOCK.exec(text);
  const date = match?.[1];
  const clock = match?.[2];
  if (date === undefined || clock === undefined) return undefined;
  if (!z.iso.date().safeParse(date).success) return undefined;
  return `${date}T${clock}+08:00`;
}

/**
 * Read one side of the book.
 *
 * Prices and sizes are paired by index; a level with a non-numeric/non-positive
 * price or a negative size is dropped (counted in `skipped`). The vendor already
 * returns 卖一→卖五 / 买一→买五 but sorting makes the contract explicit and
 * survives a vendor ordering change.
 */
function readLevels(
  prices: unknown,
  sizes: unknown,
  direction: "asc" | "desc",
): { levels: BiyingDepthLevel[]; skipped: number } {
  const priceCells = Array.isArray(prices) ? prices : [];
  const sizeCells = Array.isArray(sizes) ? sizes : [];
  const levelCount = Math.min(BIYING_DEPTH_LEVELS, Math.max(priceCells.length, sizeCells.length));
  const levels: BiyingDepthLevel[] = [];
  let skipped = 0;
  for (let index = 0; index < levelCount; index += 1) {
    const price = toFiniteNumber(priceCells[index]);
    const volume = toFiniteNumber(sizeCells[index]);
    if (price === undefined || price <= 0 || volume === undefined || volume < 0) {
      skipped += 1;
      continue;
    }
    levels.push({ price, volume: Math.round(volume * BIYING_DEPTH_VOLUME_MULTIPLIER) });
  }
  levels.sort((left, right) =>
    direction === "asc" ? left.price - right.price : right.price - left.price,
  );
  return { levels, skipped };
}

/**
 * Parse the vendor's bare object into the normalised book.
 *
 * A body-level `{ code, message }` error served with HTTP 200 is mapped through
 * the shared Biying classifier. Missing arrays count as empty; if both sides end
 * up empty the payload is treated as "no data" (`decode_error`) instead of a
 * fabricated empty book.
 */
export function parseBiyingDepth(raw: unknown): BiyingDepth {
  const record = expectRecord(raw, `${BIYING_DEPTH_ENDPOINT_ID} body`);
  assertNoBiyingEnvelopeError(record, BIYING_DEPTH_ENDPOINT_ID);

  const time = parseBiyingDepthTime(record.t);
  if (time === undefined) {
    throw new Error(`${BIYING_DEPTH_ENDPOINT_ID} snapshot has no usable clock cell (t)`);
  }

  const asks = readLevels(record.ps, record.vs, "asc");
  const bids = readLevels(record.pb, record.vb, "desc");
  if (asks.levels.length === 0 && bids.levels.length === 0) {
    throw new Error(`${BIYING_DEPTH_ENDPOINT_ID} returned no usable order-book levels`);
  }

  const skipped = asks.skipped + bids.skipped;
  return {
    asks: asks.levels,
    bids: bids.levels,
    time,
    ...(skipped === 0 ? {} : { skipped }),
  };
}

async function readBiyingDepth(fetchResponse: FetchResponseLike): Promise<unknown> {
  const payload = await fetchResponse.json();
  // A 200-OK body that is actually the vendor's `{ code, message }` error object
  // must surface as its classified error, not as "unexpected shape".
  const record = asRecord(payload);
  if (record !== undefined) assertNoBiyingEnvelopeError(record, BIYING_DEPTH_ENDPOINT_ID);
  return payload;
}

export type CreateBiyingDepthEndpointOptions = BiyingCredentialOptions;

/**
 * Build the Biying five-level endpoint.
 *
 * A 3s cache TTL matches the freshness an order book needs (it is rendered next
 * to a 5s quote) while collapsing a page's repeated reads into one upstream
 * request.
 */
export function createBiyingDepthEndpoint(
  options: CreateBiyingDepthEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_DEPTH_ENDPOINT_ID,
    title: "个股五档盘口（必盈数据 real/five）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_DEPTH_URL,
    params,
    sampleParams: { symbol: "600519.SH" },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 3,
    authRequired: true,
    tier: "probation",
    capability: "quote.depth.cn",
    vendor: "biying",
    notes:
      "必盈数据五档盘口（licence 在 URL 路径：/hsstock/real/five/{code}/{licence}；**code 不带市场后缀**，600519.SH → 600519；不在 header、本层不打印 URL）。" +
      "响应是裸 JSON 对象 {ps:卖价升序, pb:买价降序, vs:卖量, vb:买量, t:'YYYY-MM-DD HH:mm:ss'}。" +
      "**量单位手 → ×100 为股**（2026-12-06 实测 600519 vb=[5,2,1,2,1]、vs=[1,1,4,1,1]；同场新浪 quote 五档买量 464/200/100/200/100 股，四个档位正好 ×100 吻合，首档差异来自两次快照相差 4 分钟；若按股理解则卖一仅 1 股，不合理）。" +
      "asks 按价格升序、bids 按价格降序（厂商本身已是卖一→卖五/买一→买五，解析器仍显式排序）；价格/量坏行丢弃并计入 skipped；单边可以为空（涨停无卖单），双边皆空 → decode_error（不伪造空盘口）。" +
      "t 不可解析 → decode_error（无时钟的“最新”盘口会误导）。北交所走厂商 /bj/* 路径，本端点拒绝 .BJ。" +
      "capability=quote.depth.cn；tier=probation；缓存 3s；不带 fallbacks（当前无第二个盘口源，不臆造备胎）。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_DEPTH_ENDPOINT_ID);
      return {
        url: `${BIYING_DEPTH_URL}/${toBiyingDepthCode(String(values.symbol))}/${key}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingDepth,
    parse: parseBiyingDepth,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingDepthEndpoint: EndpointDefinition = createBiyingDepthEndpoint();
