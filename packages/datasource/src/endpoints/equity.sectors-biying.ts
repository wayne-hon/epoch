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
  expectArray,
  expectRecord,
  RESEARCH_USER_AGENT,
  toTrimmedString,
} from "./shared";

/**
 * Biying (必盈数据) sector/board lists: the primary board catalog and one
 * board's constituents.
 *
 * Contract (vendor docx plus live probes on 2026-12-04; see
 * `docs/subsystems/biying.md`):
 * - `GET /hslt/primarylist/{licence}` returns a **bare JSON array** of
 *   `[{ mc }]` — one field only. The docx/partner docs describe a
 *   `{ dm, mc, jys }` row, but the live feed prints just `mc`, and `mc` is the
 *   板块指数名称 (`GN玻璃`, `1000SW1交通运输`, `DY1贵州省`, …) — the same token
 *   `/hslt/sectors/{name}` accepts. Measured: 8,637 rows, ≈174 KB, 142 ms;
 * - `GET /hslt/sectors/{板块指数名称}/{licence}` returns a **bare JSON object**
 *   `{ sector_name, count, stocks: [{ dm, mc, jys }] }`. Contrary to the docx
 *   field table (which labels `dm`/`mc` as the board's code/name), the rows are
 *   the board's **stocks**: `dm` is a suffixed symbol (`000012.SZ`) and `mc` the
 *   stock name. Measured: `GN玻璃` → 29 constituents, `000809` → 49. The docx
 *   also calls the `stocks` rows' `jys` "交易所"; live values are `SH`/`SZ`/`BJ`
 *   (upper case);
 * - `sector_name` is an **echo of the requested token**, not a resolved label:
 *   it does not turn a code-like token into a human name. This layer therefore
 *   never invents a display name from it;
 * - the licence travels in the **path**, so request URLs are secrets and this
 *   layer never logs one.
 *
 * Primary normalisation: `[{ code, name }]`. The vendor's single `mc` token is
 * both the board's published name and the identifier the detail path consumes,
 * so it fills both fields (`code === name` **by measurement**, not by guessing a
 * code that the feed does not provide). The two fields exist so a caller can
 * render (`name`) and drill down (`sector = code`) without re-parsing vendor
 * text.
 *
 * Detail normalisation: `{ level: "detail", sector, count, rows: [{ symbol,
 * name }] }`; `count` is the number of parsed rows (derived — the vendor's own
 * `count` is not trusted over what we actually return, and a mismatch is
 * reported through `skipped`). An **empty primary list is a `decode_error`**
 * (an empty board catalog is an outage, not a valid answer) and so is a detail
 * response with zero usable constituents (it usually means the `sector` token
 * does not exist), matching "no data must not look like success".
 *
 * `tier: "probation"` like the other Biying endpoints; no `fallbacks` are
 * declared because no other registered source serves `equity.sector.cn`.
 */

export const BIYING_SECTORS_PATH = "/hslt";
export const BIYING_SECTORS_URL = `${BIYING_BASE_URL}${BIYING_SECTORS_PATH}`;
export const BIYING_SECTOR_PRIMARY_URL = `${BIYING_SECTORS_URL}/primarylist`;
export const BIYING_SECTOR_DETAIL_URL = `${BIYING_SECTORS_URL}/sectors`;
export const BIYING_SECTORS_ENDPOINT_ID = "cn.equity.sectors_biying";

const params = z
  .object({
    /** `primary` = the board catalog; `detail` = one board's constituents. */
    level: z.enum(["primary", "detail"]).default("primary"),
    /** Board token from the primary list (`GN玻璃`); required for `detail`. */
    sector: z.string().trim().min(1).max(64).optional(),
  })
  .superRefine((values, context) => {
    if (values.level === "detail" && values.sector === undefined) {
      context.addIssue({
        code: "custom",
        message: "sector is required when level=detail (use a code from the primary list)",
        path: ["sector"],
      });
    }
    if (values.level === "primary" && values.sector !== undefined) {
      context.addIssue({
        code: "custom",
        message: "sector is only accepted when level=detail",
        path: ["sector"],
      });
    }
  });

/** One primary board row; `code` is the token the detail path accepts. */
const sectorRow = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
});
export type BiyingSectorRow = z.infer<typeof sectorRow>;

/** One board constituent; `symbol` is the platform-shaped A-share symbol. */
const constituentRow = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
});
export type BiyingSectorConstituent = z.infer<typeof constituentRow>;

/**
 * Normalised payload, discriminated by `level`.
 *
 * `count` is always derived from the returned rows: the vendor's `count` is a
 * claim about its own snapshot, while the caller consumes the rows we hand it.
 */
const response = z.discriminatedUnion("level", [
  z.object({
    level: z.literal("primary"),
    count: z.number().int().nonnegative(),
    rows: z.array(sectorRow),
    /** Primary rows dropped by the parser (unusable token). */
    skipped: z.number().int().nonnegative().optional(),
  }),
  z.object({
    level: z.literal("detail"),
    sector: z.string().min(1),
    count: z.number().int().nonnegative(),
    rows: z.array(constituentRow),
    /** Constituent rows dropped by the parser (unusable symbol/name). */
    skipped: z.number().int().nonnegative().optional(),
  }),
]);
export type BiyingSectorsBody = z.infer<typeof response>;

/** Vendor security names are padded for column alignment (`罗 牛 山`); strip that noise. */
export function normaliseBiyingSectorName(value: unknown): string | undefined {
  const name = toTrimmedString(value);
  return name === undefined ? undefined : name.replace(/\s+/g, "");
}

/**
 * `dm` from a detail row → platform symbol.
 *
 * Detail rows are already suffixed live (`000012.SZ`); a bare six-digit code is
 * accepted defensively through the same prefix rules the pool endpoint uses.
 */
export function toBiyingConstituentSymbol(value: unknown): string | undefined {
  const text = toTrimmedString(value);
  if (text === undefined) return undefined;
  const suffixed = /^(\d{6})\.(SH|SZ|BJ)$/i.exec(text);
  if (suffixed !== null) return `${suffixed[1]}.${suffixed[2]?.toUpperCase()}`;
  if (!/^\d{6}$/.test(text)) return undefined;
  if (/^920\d{3}$/.test(text)) return `${text}.BJ`;
  const prefix = text.slice(0, 1);
  if (prefix === "6" || prefix === "5" || prefix === "9") return `${text}.SH`;
  if (prefix === "0" || prefix === "1" || prefix === "2" || prefix === "3") return `${text}.SZ`;
  if (prefix === "4" || prefix === "8") return `${text}.BJ`;
  return undefined;
}

/**
 * Parse the primary board catalog: bare array of `{ mc }` → `{ code, name }`.
 *
 * Accepts a defensive `{ data: [...] }` wrapper too, and maps a 200-OK
 * `{ code, message }` error object through the shared classifier. Duplicate
 * tokens collapse (first wins) — the vendor list is already unique in practice,
 * but a repeat would otherwise render twice in a picker.
 */
export function parseBiyingSectorsPrimary(raw: unknown): BiyingSectorsBody {
  let rows: unknown[];

  if (Array.isArray(raw)) {
    rows = raw;
  } else {
    const body = expectRecord(raw, `${BIYING_SECTORS_ENDPOINT_ID} primary body`);
    assertNoBiyingEnvelopeError(body, BIYING_SECTORS_ENDPOINT_ID);
    if (Array.isArray(body.data)) rows = body.data;
    else if (Array.isArray(body.rows)) rows = body.rows;
    else {
      throw new Error(
        `${BIYING_SECTORS_ENDPOINT_ID} primary body is neither a JSON array nor an error object`,
      );
    }
  }

  const items = expectArray(rows, `${BIYING_SECTORS_ENDPOINT_ID} primary rows`);
  if (items.length === 0) {
    throw new Error(
      `${BIYING_SECTORS_ENDPOINT_ID} returned an empty board catalog; the primary list cannot be empty`,
    );
  }

  const byCode = new Map<string, BiyingSectorRow>();
  let skipped = 0;
  for (const item of items) {
    const cell = asRecord(item);
    const token = cell === undefined ? undefined : toTrimmedString(cell.mc);
    if (token === undefined) {
      skipped += 1;
      continue;
    }
    if (!byCode.has(token)) byCode.set(token, { code: token, name: token });
  }

  if (byCode.size === 0) {
    throw new Error(
      `${BIYING_SECTORS_ENDPOINT_ID} returned ${items.length} board rows but none were usable (${skipped} skipped)`,
    );
  }

  const parsed = [...byCode.values()];
  return {
    level: "primary",
    count: parsed.length,
    rows: parsed,
    ...(skipped === 0 ? {} : { skipped }),
  };
}

/**
 * Parse one board's constituents: `{ sector_name, count, stocks: [{dm,mc,jys}] }`.
 *
 * The vendor echoes the requested token in `sector_name`; that echo is the only
 * honest source of the sector label, and an empty/unknown `stocks` array is a
 * `decode_error` (normally it means the `sector` token is unknown).
 */
export function parseBiyingSectorsDetail(raw: unknown): BiyingSectorsBody {
  const body = expectRecord(raw, `${BIYING_SECTORS_ENDPOINT_ID} detail body`);
  assertNoBiyingEnvelopeError(body, BIYING_SECTORS_ENDPOINT_ID);

  const sector = toTrimmedString(body.sector_name);
  const items = expectArray(body.stocks, `${BIYING_SECTORS_ENDPOINT_ID} detail stocks`);
  if (sector === undefined) {
    throw new Error(`${BIYING_SECTORS_ENDPOINT_ID} detail body carries no sector_name`);
  }

  const bySymbol = new Map<string, BiyingSectorConstituent>();
  let skipped = 0;
  for (const item of items) {
    const cell = asRecord(item);
    const symbol = cell === undefined ? undefined : toBiyingConstituentSymbol(cell.dm);
    const name = cell === undefined ? undefined : normaliseBiyingSectorName(cell.mc);
    if (symbol === undefined || name === undefined) {
      skipped += 1;
      continue;
    }
    if (!bySymbol.has(symbol)) bySymbol.set(symbol, { symbol, name });
  }

  if (bySymbol.size === 0) {
    throw new Error(
      `${BIYING_SECTORS_ENDPOINT_ID} returned ${items.length} constituent rows for "${sector}" but none were usable (${skipped} skipped); the sector token may be unknown`,
    );
  }

  const parsed = [...bySymbol.values()];
  return {
    level: "detail",
    sector,
    count: parsed.length,
    rows: parsed,
    ...(skipped === 0 ? {} : { skipped }),
  };
}

/**
 * Parse a sector payload; the two feeds are distinguishable by shape (a bare
 * array is the primary catalog, an object with `stocks` is a board detail).
 */
export function parseBiyingSectors(raw: unknown): BiyingSectorsBody {
  if (Array.isArray(raw)) return parseBiyingSectorsPrimary(raw);
  const body = asRecord(raw);
  if (body === undefined) {
    throw new Error(`${BIYING_SECTORS_ENDPOINT_ID} body is not a JSON value`);
  }
  if (Array.isArray(body.stocks) || "sector_name" in body) {
    return parseBiyingSectorsDetail(body);
  }
  assertNoBiyingEnvelopeError(body, BIYING_SECTORS_ENDPOINT_ID);
  if (Array.isArray(body.data)) return parseBiyingSectorsPrimary(body.data);
  if (Array.isArray(body.rows)) return parseBiyingSectorsPrimary(body.rows);
  throw new Error(
    `${BIYING_SECTORS_ENDPOINT_ID} body is neither a board catalog array nor a board detail object`,
  );
}

async function readBiyingSectors(fetchResponse: FetchResponseLike): Promise<unknown> {
  const payload = await fetchResponse.json();
  // A 200-OK body that is actually the vendor's `{ code, message }` error object
  // must surface as its classified error, not as "unexpected shape".
  const record = asRecord(payload);
  if (record !== undefined) assertNoBiyingEnvelopeError(record, BIYING_SECTORS_ENDPOINT_ID);
  return payload;
}

export type CreateBiyingSectorsEndpointOptions = BiyingCredentialOptions;

/**
 * Build the Biying sector endpoint.
 *
 * Cache TTL is 60s even though the vendor refreshes boards daily (16:20): the
 * API contract for `/market/sectors` is a 60s cache, and a shorter TTL never
 * serves older data than promised.
 */
export function createBiyingSectorsEndpoint(
  options: CreateBiyingSectorsEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_SECTORS_ENDPOINT_ID,
    title: "板块列表与成分股（必盈数据 primarylist/sectors）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_SECTOR_PRIMARY_URL,
    params,
    sampleParams: { level: "primary" },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 60,
    authRequired: true,
    tier: "probation",
    capability: "equity.sector.cn",
    vendor: "biying",
    notes:
      "必盈板块列表/板块明细（licence 在 URL 路径，本层不打印 URL、错误不回显 licence）。" +
      "level=primary → GET /hslt/primarylist/{licence}，裸 JSON 数组，实测 2026-12-04 **8,637 行 / ≈174KB / 142ms**，每行只有 **mc 一个字段**（如 GN玻璃、1000SW1交通运输、000809）；" +
      "docx/合作方文档写的是 {dm,mc,jys} 三字段，实测不存在 dm/jys —— 归一化为 {code,name}，同一 token 同时填两栏（厂商文档称 mc 为板块指数名称，且该 token 正是 detail 路径参数；不臆造第二个标识符）。" +
      "level=detail（必须传 sector，取自 primary 的 code）→ GET /hslt/sectors/{sector}/{licence}，裸 JSON 对象 {sector_name,count,stocks:[{dm,mc,jys}]}；" +
      "实测 sector_name 只是**回显请求 token**（000809→'000809'，GN玻璃→'GN玻璃'），不是解析后的名称；stocks 是成分股（dm 带 .SH/.SZ 后缀、mc 是股票名、jys 实测大写 SH/SZ/BJ），docx 字段表把 dm/mc 写成板块代码/名称，与实测不符。" +
      "primary 返回 {level:'primary',count,rows:[{code,name}]}；detail 返回 {level:'detail',sector,count,rows:[{symbol,name}]}（count 为解析行数派生值，不信任厂商 count），名字去对齐空格、坏行计 skipped。" +
      "primary 空数组=decode_error（板块目录为空是故障）；detail 空成分股=decode_error（通常意味着 sector token 不存在），都不伪造成功。" +
      "200+{code} 按共享错误映射分类。capability=equity.sector.cn；tier=probation；缓存 60s（厂商每日 16:20 更新，60s 只会更不陈旧）；无 fallbacks（当前无第二个板块源）。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_SECTORS_ENDPOINT_ID);
      if (values.level === "detail") {
        const sector = String(values.sector);
        return {
          url: `${BIYING_SECTOR_DETAIL_URL}/${encodeURIComponent(sector)}/${key}`,
          headers: {
            Accept: "application/json",
            "User-Agent": RESEARCH_USER_AGENT,
          },
        };
      }
      return {
        url: `${BIYING_SECTOR_PRIMARY_URL}/${key}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingSectors,
    parse: parseBiyingSectors,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingSectorsEndpoint: EndpointDefinition = createBiyingSectorsEndpoint();
