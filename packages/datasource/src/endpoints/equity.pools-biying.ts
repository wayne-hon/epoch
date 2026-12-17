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
  exchangeOf,
  expectArray,
  expectRecord,
  fromVendorSymbol,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * Limit-up / limit-down / strong / newly-listed / broken-limit A-share pools from
 * Biying (必盈数据) `GET /hslt/{ztgc|dtgc|qsgc|cxgc|zbgc}/{date}/{licence}`.
 *
 * Contract (vendor docx plus live probes on 2026-12-04; see
 * `docs/subsystems/biying.md`):
 * - the licence travels in the **path**, so request URLs are secrets: nothing in
 *   this layer logs a URL and errors only name the endpoint;
 * - `date` is `YYYY-MM-DD` and must be a trading day (the vendor serves daily
 *   pools from 2019-11-28 onwards; a non-trading date answers an empty array);
 * - the body is a **bare JSON array** (no envelope), one row per stock. Field
 *   sets differ per pool (measured; the docx tables are close but not exact):
 *
 *   | pool        | path   | measured fields                                                          |
 *   | ----------- | ------ | ------------------------------------------------------------------------ |
 *   | limit_up    | ztgc   | dm mc p zf cje lt zsz hs lbc fbt lbt zj zbc tj hy                        |
 *   | limit_down  | dtgc   | dm mc p zf cje lt zsz pe hs zj lbt fba lbc zbc hy                        |
 *   | strong      | qsgc   | dm mc p ztp zf cje lt zsz hs zs nh lb tj rx hy                           |
 *   | new         | cxgc   | dm mc zf p ztp cje lt zsz hs kb od ipod nh tj hy                         |
 *   | broken      | zbgc   | dm mc zdf p ztp cje lt zsz hs zs fbt zbc tj zf hy                        |
 *
 * - **`broken` is the one pool where the change percent is `zdf`**, not `zf`:
 *   live rows carry both (`zdf: 8.03` / `zf: 4.44` for 002104 on 2026-12-04),
 *   and `zf` behaves as 振幅 there. The parser prefers `zdf` and falls back to
 *   `zf` only when `zdf` is absent (the docx labels `zf` as 涨跌幅), so a vendor
 *   change in either direction still maps to `changePercent`;
 * - the vendor date path is **`dtgc`**, not `dtg`: `/hslt/dtg/...` answers
 *   HTTP 502 `{"code":502,"message":"bypass miss; FastAPI removed"}` (measured),
 *   while `/hslt/dtgc/...` returns the pool;
 * - `fbt`/`lbt` are `HHmmss` live (`"092500"`) although the docx prints
 *   `HH:mm:ss`; both are normalised to `HH:MM:SS` and an unusable clock is
 *   omitted rather than invented;
 * - `zj` is 封板资金/封单资金 in 元, `zbc` is 炸板次数 (ztgc/zbgc) or 开板次数
 *   (dtgc), `lbc` is 连板数/连续跌停次数, `rx` is the strong-pool 入选理由;
 * - `dm` is a **bare 6-digit code** live (not `600519.SH`): it is normalised to
 *   the platform's suffixed symbol. Beijing's 920xxx range is mapped to `.BJ`
 *   before the generic prefix rule (which would read 9xxxxx as SSE B-shares);
 * - rows whose code/name/price/change percent are unusable are dropped and
 *   counted in `skipped`; if a non-empty payload has **no** usable row the call
 *   fails as `decode_error`. An empty array is a legitimate "no stocks in this
 *   pool on this date" answer (measured: a calm session can have an empty
 *   limit-down pool), so it is returned as `rows: []` instead of an error.
 *
 * Normalised shape: `{ rows: [{ symbol, name, price, changePercent, amount?,
 * turnoverRate?, boardCount?, firstSealTime?, lastSealTime?, sealAmount?,
 * brokenCount?, reason? }], skipped? }`. Percent cells are normalised from
 * vendor percent to the platform's ratio; `turnoverRate` (`hs`) is also a ratio;
 * `amount` (`cje`) and `sealAmount` (`zj`) stay in 元. Fields a pool does not
 * publish are omitted, never filled with zero.
 *
 * Fields deliberately **not** surfaced (no home in the shared pool row):
 * `lt`/`zsz` (市值的两种口径), `pe` (limit-down only), `ztp`, `zs`, `nh`,
 * `lb`, `kb`, `od`, `ipod`, `fba` and `hy`. A caller that needs a per-pool extra
 * should get a dedicated endpoint rather than a half-filled generic row.
 *
 * Credentials: the key is captured at construction and re-read from
 * `process.env.BY_API_KEY` at request time by the built-in instance (the secret
 * file is loaded after package imports). Without a key `buildRequest` throws
 * before any transport call, and capability resolution already excludes the
 * vendor (`requiresEnv`).
 */

export const BIYING_POOLS_PATH = "/hslt";
export const BIYING_POOLS_URL = `${BIYING_BASE_URL}${BIYING_POOLS_PATH}`;
export const BIYING_POOLS_ENDPOINT_ID = "cn.equity.pools_biying";

/** Vendor path segment per platform pool name (docx + live probe). */
export const BIYING_POOL_VENDOR_PATHS = {
  limit_up: "ztgc",
  limit_down: "dtgc",
  strong: "qsgc",
  new: "cxgc",
  broken: "zbgc",
} as const;

export type BiyingPoolName = keyof typeof BIYING_POOL_VENDOR_PATHS;

/** First trading day the vendor publishes pools for (docx). */
export const BIYING_POOL_MIN_DATE = "2019-11-28";

/** Beijing's new 6-digit range: `920000`–`920999` (BSE), not SSE B-shares. */
const BEIJING_920_PREFIX = /^920\d{3}$/;

const params = z
  .object({
    /** Which pool to read; maps to its vendor path segment. */
    pool: z.enum(["limit_up", "limit_down", "strong", "new", "broken"]),
    /** Trading date (`YYYY-MM-DD`); the vendor's pool history starts 2019-11-28. */
    date: z.iso.date(),
  })
  .superRefine((values, context) => {
    if (values.date < BIYING_POOL_MIN_DATE) {
      context.addIssue({
        code: "custom",
        message: `date must be on or after ${BIYING_POOL_MIN_DATE} (the vendor's pool history starts there)`,
        path: ["date"],
      });
    }
  });

const row = z.object({
  /** Platform symbol with the exchange suffix (`600519.SH`, `920319.BJ`). */
  symbol: z.string().min(1),
  name: z.string().min(1),
  /** Latest price in CNY. */
  price: z.number().positive(),
  /** Change percent as a ratio (`0.1004` = +10.04%). */
  changePercent: z.number(),
  /** Turnover in 元 (`cje`). */
  amount: z.number().nonnegative().optional(),
  /** Turnover rate as a ratio (`hs / 100`). */
  turnoverRate: z.number().nonnegative().optional(),
  /** Consecutive limit boards (`lbc`) or the board count from `tj` (`x天/y板`). */
  boardCount: z.number().int().nonnegative().optional(),
  /** Strict streak: `tj=5/3` describes three boards, not three consecutive days. */
  consecutiveBoards: z.number().int().positive().optional(),
  /** First seal time (`fbt`), exchange local, `HH:MM:SS`. */
  firstSealTime: z
    .string()
    .regex(/^\d{2}:\d{2}:\d{2}$/)
    .optional(),
  /** Last seal time (`lbt`), exchange local, `HH:MM:SS`. */
  lastSealTime: z
    .string()
    .regex(/^\d{2}:\d{2}:\d{2}$/)
    .optional(),
  /** Sealed/queued funds in 元 (`zj`). */
  sealAmount: z.number().nonnegative().optional(),
  /** Broken-open count (`zbc`). */
  brokenCount: z.number().int().nonnegative().optional(),
  /** Strong-pool selection reason (`rx`); other pools do not publish one. */
  reason: z.string().min(1).optional(),
});
export type BiyingPoolRow = z.infer<typeof row>;

const response = z.object({
  rows: z.array(row),
  /** Rows dropped by the parser (unusable code/name/price/change percent). */
  skipped: z.number().int().nonnegative().optional(),
});

/** Normalised payload; the requested pool/date are the caller's params, not echoed by the vendor. */
export interface BiyingPoolsBody {
  rows: BiyingPoolRow[];
  skipped?: number;
}

/** Vendor security names are padded for column alignment (`红 宝 丽`); strip that noise. */
export function normaliseBiyingPoolName(value: unknown): string | undefined {
  const name = toTrimmedString(value);
  return name === undefined ? undefined : name.replace(/\s+/g, "");
}

/**
 * Vendor `dm` → platform symbol.
 *
 * Live pools print a bare six-digit code; an already-suffixed (or `sz300882`-
 * style) code is also accepted. A bare code gets its exchange suffix, with the
 * 920xxx Beijing range resolved first because the generic prefix rule maps `9`
 * to Shanghai (correct for 900xxx B-shares, wrong for BSE 920xxx).
 */
export function toBiyingPoolSymbol(value: unknown): string | undefined {
  const text = toTrimmedString(value);
  if (text === undefined) return undefined;
  const prefixed = fromVendorSymbol(text);
  if (prefixed !== undefined) return prefixed;
  const suffixed = /^(\d{6})\.(SH|SZ|BJ)$/i.exec(text);
  if (suffixed !== null) {
    return `${suffixed[1]}.${suffixed[2]?.toUpperCase()}`;
  }
  if (!/^\d{6}$/.test(text)) return undefined;
  if (BEIJING_920_PREFIX.test(text)) return `${text}.BJ`;
  const exchange = exchangeOf(text);
  return exchange === undefined ? undefined : `${text}.${exchange}`;
}

/**
 * Vendor seal clock (`092500`, `09:25:00`) → `HH:MM:SS`; `undefined` when the
 * cell is not a usable clock (the field is omitted, not invented).
 */
export function normaliseBiyingSealTime(value: unknown): string | undefined {
  const text = toTrimmedString(value);
  if (text === undefined) return undefined;
  const match = /^(\d{2}):?(\d{2}):?(\d{2})$/.exec(text);
  if (match === null) return undefined;
  const [hour, minute, second] = [match[1], match[2], match[3]] as [string, string, string];
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return undefined;
  return `${hour}:${minute}:${second}`;
}

/** 连板数: `lbc` when published, else the `y` of the vendor's `x天/y板` statistic. */
export function biyingBoardCount(cell: Record<string, unknown>): number | undefined {
  const consecutive = toFiniteNumber(cell.lbc);
  if (consecutive !== undefined && Number.isInteger(consecutive) && consecutive >= 0) {
    return consecutive;
  }
  const statistic = toTrimmedString(cell.tj);
  // Live rows print the statistic as `5/3`; the docx writes `x天/y板`. Both
  // forms are accepted and the board count is the second number.
  const match = statistic === undefined ? null : /(\d+)\s*天?\s*\/\s*(\d+)\s*板?/.exec(statistic);
  if (match === null) return undefined;
  const boards = Number(match[2]);
  return Number.isInteger(boards) && boards >= 0 ? boards : undefined;
}

/** Percent cell (vendor percent) → ratio; `undefined` when unusable. */
function toRatio(cell: unknown): number | undefined {
  const value = toFiniteNumber(cell);
  return value === undefined ? undefined : value / 100;
}

/**
 * Which pool a row came from, decided by its own field set.
 *
 * `parse(raw)` cannot see the request params, and the five pools share most
 * field names, so the pool is inferred from the cells that are unique to one
 * feed (measured 2026-12-04):
 *
 * - `zdf` → broken (`zbgc` is the only pool that prints it);
 * - `kb`/`od`/`ipod` → new (`cxgc` listing metadata);
 * - `rx`/`lb` (or a `ztp` without listing metadata) → strong (`qsgc`);
 * - `fbt` → limit-up (`ztgc`; `dtgc` has `lbt` but never `fbt`);
 * - `lbt` only → limit-down (`dtgc`).
 *
 * The inference only chooses which percent cell is the change percent; every
 * other mapping is shared, and the limit-up default is the docx's own field
 * definition (there `zf` is 涨跌幅), so a vendor dropping `zdf` still maps
 * `zf` correctly for the broken pool.
 */
export function detectBiyingPool(cell: Record<string, unknown>): BiyingPoolName {
  if (cell.zdf !== undefined && cell.zdf !== null) return "broken";
  if (cell.kb !== undefined || cell.od !== undefined || cell.ipod !== undefined) return "new";
  if (cell.rx !== undefined || cell.lb !== undefined) return "strong";
  if (cell.fbt !== undefined) return "limit_up";
  if (cell.lbt !== undefined) return "limit_down";
  if (cell.ztp !== undefined) return "strong";
  return "limit_up";
}

/**
 * Map one vendor row to the shared pool row.
 *
 * Required cells are symbol, name, a positive price and a change percent; every
 * other field is included only when its own cell is usable.
 */
export function parseBiyingPoolRow(raw: unknown): BiyingPoolRow | undefined {
  const cell = asRecord(raw);
  if (cell === undefined) return undefined;

  const pool = detectBiyingPool(cell);
  const symbol = toBiyingPoolSymbol(cell.dm);
  const name = normaliseBiyingPoolName(cell.mc);
  const price = toFiniteNumber(cell.p);
  // The broken-board pool publishes the change percent as `zdf` (live) while the
  // docx calls `zf` 涨跌幅; prefer `zdf`, fall back to `zf` when it is absent.
  const changePercent = pool === "broken" ? toRatio(cell.zdf ?? cell.zf) : toRatio(cell.zf);
  if (
    symbol === undefined ||
    name === undefined ||
    price === undefined ||
    price <= 0 ||
    changePercent === undefined
  ) {
    return undefined;
  }

  const amount = toFiniteNumber(cell.cje);
  const turnoverRate = toRatio(cell.hs);
  const boardCount = biyingBoardCount(cell);
  const streak = toFiniteNumber(cell.lbc);
  const firstSealTime = normaliseBiyingSealTime(cell.fbt);
  const lastSealTime = normaliseBiyingSealTime(cell.lbt);
  const sealAmount = toFiniteNumber(cell.zj);
  const brokenCountValue = toFiniteNumber(cell.zbc);
  const brokenCount =
    brokenCountValue !== undefined && Number.isInteger(brokenCountValue) && brokenCountValue >= 0
      ? brokenCountValue
      : undefined;
  const reason = toTrimmedString(cell.rx);

  return {
    symbol,
    name,
    price,
    changePercent,
    ...(amount === undefined || amount < 0 ? {} : { amount }),
    ...(turnoverRate === undefined || turnoverRate < 0 ? {} : { turnoverRate }),
    ...(boardCount === undefined ? {} : { boardCount }),
    ...(streak !== undefined && Number.isInteger(streak) && streak > 0
      ? { consecutiveBoards: streak }
      : {}),
    ...(firstSealTime === undefined ? {} : { firstSealTime }),
    ...(lastSealTime === undefined ? {} : { lastSealTime }),
    ...(sealAmount === undefined || sealAmount < 0 ? {} : { sealAmount }),
    ...(brokenCount === undefined ? {} : { brokenCount }),
    ...(reason === undefined ? {} : { reason }),
  };
}

/**
 * Parse the pool payload into the shared row shape.
 *
 * Accepts the bare array (measured) plus a defensive `{ data: [...] }` wrapper.
 * A body-level `{ code, message }` error served with HTTP 200 is mapped through
 * the shared Biying classifier. Empty array = legitimate empty pool; a non-empty
 * array with no usable row = `decode_error`.
 */
export function parseBiyingPools(raw: unknown): BiyingPoolsBody {
  let rows: unknown[];

  if (Array.isArray(raw)) {
    rows = raw;
  } else {
    const body = expectRecord(raw, `${BIYING_POOLS_ENDPOINT_ID} body`);
    assertNoBiyingEnvelopeError(body, BIYING_POOLS_ENDPOINT_ID);
    if (Array.isArray(body.data)) rows = body.data;
    else if (Array.isArray(body.rows)) rows = body.rows;
    else {
      throw new Error(
        `${BIYING_POOLS_ENDPOINT_ID} body is neither a JSON array nor an error object`,
      );
    }
  }

  const items = expectArray(rows, `${BIYING_POOLS_ENDPOINT_ID} rows`);
  const parsed: BiyingPoolRow[] = [];
  let skipped = 0;
  for (const item of items) {
    const mapped = parseBiyingPoolRow(item);
    if (mapped === undefined) skipped += 1;
    else parsed.push(mapped);
  }

  if (parsed.length === 0 && items.length > 0) {
    throw new Error(
      `${BIYING_POOLS_ENDPOINT_ID} returned ${items.length} rows but none were usable (${skipped} skipped)`,
    );
  }

  return { rows: parsed, ...(skipped === 0 ? {} : { skipped }) };
}

async function readBiyingPools(fetchResponse: FetchResponseLike): Promise<unknown> {
  const payload = await fetchResponse.json();
  // A 200-OK body that is actually the vendor's `{ code, message }` error object
  // must surface as its classified error, not as "unexpected shape".
  const record = asRecord(payload);
  if (record !== undefined) assertNoBiyingEnvelopeError(record, BIYING_POOLS_ENDPOINT_ID);
  return payload;
}

export type CreateBiyingPoolsEndpointOptions = BiyingCredentialOptions;

/**
 * Build the Biying pool endpoint.
 *
 * `tier: "probation"` and no `fallbacks`: no other registered source serves
 * `equity.pool.cn`, and a fallback must never be invented. The 60s cache matches
 * the vendor's 10-minute pool refresh during the session while collapsing a
 * page's repeated reads into one upstream request.
 */
export function createBiyingPoolsEndpoint(
  options: CreateBiyingPoolsEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_POOLS_ENDPOINT_ID,
    title: "涨跌股池（必盈数据 ztgc/dtgc/qsgc/cxgc/zbgc）",
    category: "equity",
    provider: "biying",
    sourceUrl: `${BIYING_POOLS_URL}/ztgc`,
    params,
    sampleParams: { pool: "limit_up", date: "2026-12-04" },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 60,
    authRequired: true,
    tier: "probation",
    capability: "equity.pool.cn",
    vendor: "biying",
    notes:
      "必盈涨跌股池（licence 在 URL 路径：/hslt/{ztgc|dtgc|qsgc|cxgc|zbgc}/{yyyy-MM-dd}/{licence}，不在 header、本层不打印 URL、错误不回显 licence）。" +
      "pool 映射：limit_up→ztgc（涨停池）、limit_down→**dtgc**（跌停池；docx 路径是 dtgc，实测 /hslt/dtg 返回 HTTP 502 bypass miss、/hslt/dtgc 返回 57 行）、strong→qsgc、new→cxgc、broken→zbgc。" +
      "date 为 YYYY-MM-DD 交易日，厂商池历史从 2019-11-28 起（更早按参数错误拒绝）；非交易日/未发布返回空数组，本层按合法空池返回 rows: []（不伪造，也不当成故障）。" +
      "响应是裸 JSON 数组，各行字段随池不同（实测 2026-12-04：ztgc 37 行 / dtgc 57 / qsgc 137 / cxgc 155 / zbgc 27）：" +
      "dm=裸 6 位代码（补 .SH/.SZ；920xxx 归 .BJ，先于 9→沪的通用前缀规则）、mc=名称（去对齐空格）、p=价格、cje=成交额(元)、hs=换手率(%)÷100、" +
      "lbc=连板数（跌停池为连续跌停次数）、zj=封板/封单资金(元)、zbc=炸板/开板次数、fbt/lbt=首/末封板时间、tj='x天/y板'。" +
      "**broken 池的涨跌幅是 zdf 而非 zf**（实测 002104 zdf=8.03 而 zf=4.44 是振幅；docx 把 zf 标为涨跌幅 → 解析优先 zdf、缺失时回退 zf）；" +
      "fbt/lbt 实测为 HHmmss('092500')，docx 写 HH:mm:ss → 两种都归一化为 HH:MM:SS，不可用则省略。" +
      "boardCount 优先 lbc，缺失时取 tj 的 y（如 '5/3'→3）；strong 池的 rx 映射 reason；缺失字段省略、不补 0。" +
      "lt/zsz/pe/ztp/zs/nh/lb/kb/od/ipod/fba/hy 不进入统一行（无归属字段），需要时另开专用端点。" +
      "坏行（代码/名称/价格/涨跌幅不可用）丢弃并计 skipped，全坏才 decode_error；200+{code} 按共享错误映射分类。" +
      "capability=equity.pool.cn；tier=probation；缓存 60s；不带 fallbacks（当前无第二个池数据源，不臆造备胎）。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_POOLS_ENDPOINT_ID);
      const pool = values.pool as BiyingPoolName;
      const segment = BIYING_POOL_VENDOR_PATHS[pool];
      return {
        url: `${BIYING_POOLS_URL}/${segment}/${String(values.date)}/${key}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingPools,
    parse: parseBiyingPools,
  });
}

/**
 * Built-in instance, configured from the process environment at request time.
 *
 * The pool is inferred per row from its field set (`detectBiyingPool`), because
 * `parse` receives only the body — the executed params are not passed to it.
 * That keeps one instance usable for all five pools and makes a broken-pool
 * request map `zdf` correctly instead of reading 振幅 as the change percent.
 */
export const biyingPoolsEndpoint: EndpointDefinition = createBiyingPoolsEndpoint();
