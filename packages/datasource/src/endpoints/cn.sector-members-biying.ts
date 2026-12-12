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
 * Biying (必盈数据) 申万行业成分股: `GET /hszg/gg/{sectorCode}/{licence}`.
 *
 * Contract (live probe on 2026-12-06; see `docs/subsystems/biying.md`):
 * - `sectorCode` is the code the industry tree publishes (`sw_mt`, `sw_yh`, …),
 *   i.e. a row's `code` from `cn.sector.tree_biying`, never its display name;
 * - the body is a **bare JSON array** of `[{ dm: "600519", mc: "贵州茅台",
 *   jys: "sh" }]`: a **bare six-digit** code, the stock name, and the exchange
 *   in lower case (`sh` / `sz` / `bj`);
 * - the licence travels in the **path**, so request URLs are secrets: nothing
 *   here logs a URL and errors only name the endpoint;
 * - the vendor does not echo the requested code in the body, so the normalised
 *   payload cannot carry it back: the caller already knows which industry it
 *   asked for (the sync script tags the rows with the tree's name/code).
 *
 * Normalised shape: `{ count, rows: [{ symbol, name }], skipped? }` where
 * `symbol` is the platform symbol built from `dm` + `jys`
 * ({@link toBiyingMemberSymbol}: `600519` + `sh` → `600519.SH`). `jys` is the
 * authority for the exchange — a bare code is **not** re-derived from its prefix
 * ranges, because the vendor already stated the market and the prefix rules are
 * ambiguous for 9xxxxx (SSE B-shares vs. BSE).
 *
 * A body that parses to **no usable constituent** is a `decode_error`: an empty
 * array normally means the industry code does not exist (or the vendor changed
 * its path), and "industry with no members" must not look like a successful
 * sync. Duplicate symbols collapse (first wins) and unusable rows are counted
 * in `skipped`.
 *
 * `tier: "probation"` like the other Biying endpoints; no `fallbacks` are
 * declared because no other registered source serves `equity.industry.members.cn`.
 */

export const BIYING_INDUSTRY_MEMBERS_PATH = "/hszg/gg";
export const BIYING_INDUSTRY_MEMBERS_URL = `${BIYING_BASE_URL}${BIYING_INDUSTRY_MEMBERS_PATH}`;
export const BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID = "cn.sector.members_biying";

/**
 * Vendor `jys` → platform exchange suffix.
 *
 * Live values are lower case (`sh`, `sz`, `bj`); upper case is accepted
 * defensively. Anything else means the row cannot be addressed on this platform,
 * so it is skipped rather than guessed from the code prefix.
 */
const MEMBER_EXCHANGE_SUFFIXES: Readonly<Record<string, "SH" | "SZ" | "BJ">> = {
  sh: "SH",
  sz: "SZ",
  bj: "BJ",
};

const params = z.object({
  /** Industry code from `cn.sector.tree_biying` (`sw_mt`, `sw_yh`, …). */
  sectorCode: z.string().trim().min(1).max(32),
});

/** One industry constituent in platform shape. */
const row = z.object({
  /** Platform symbol with exchange suffix (`600519.SH`, `920319.BJ`). */
  symbol: z.string().min(1),
  name: z.string().min(1),
});
export type BiyingIndustryMember = z.infer<typeof row>;

const response = z.object({
  count: z.number().int().nonnegative(),
  rows: z.array(row),
  /** Constituent rows dropped by the parser (unusable code/name/exchange). */
  skipped: z.number().int().nonnegative().optional(),
});
export type BiyingIndustryMembersBody = z.infer<typeof response>;

/** Vendor security names are padded for column alignment (`罗 牛 山`); strip that noise. */
export function normaliseBiyingIndustryMemberName(value: unknown): string | undefined {
  const name = toTrimmedString(value);
  return name === undefined ? undefined : name.replace(/\s+/g, "");
}

/**
 * Vendor constituent (`dm`, `jys`) → platform symbol.
 *
 * `dm` is a bare six-digit code live; an already-suffixed `600519.SH` is
 * accepted defensively (the suffix then wins). `jys` decides the exchange for a
 * bare code — `sh`/`sz`/`bj` → `.SH`/`.SZ`/`.BJ`; an unknown or missing `jys`
 * makes the row unusable instead of guessing from the code.
 */
export function toBiyingMemberSymbol(dm: unknown, jys: unknown): string | undefined {
  const code = toTrimmedString(dm);
  if (code === undefined) return undefined;
  const suffixed = /^(\d{6})\.(SH|SZ|BJ)$/i.exec(code);
  if (suffixed !== null) return `${suffixed[1]}.${suffixed[2]?.toUpperCase()}`;
  if (!/^\d{6}$/.test(code)) return undefined;
  const exchange = toTrimmedString(jys)?.toLowerCase();
  const suffix = exchange === undefined ? undefined : MEMBER_EXCHANGE_SUFFIXES[exchange];
  return suffix === undefined ? undefined : `${code}.${suffix}`;
}

/**
 * Parse one industry's constituents.
 *
 * Accepts the bare array (measured) plus a defensive `{ data: [...] }` wrapper;
 * a body-level `{ code, message }` error served with HTTP 200 is mapped through
 * the shared Biying classifier. An empty array is a `decode_error` (normally an
 * unknown industry code), and a non-empty payload with no usable row is too.
 */
export function parseBiyingIndustryMembers(raw: unknown): BiyingIndustryMembersBody {
  let items: unknown[];

  if (Array.isArray(raw)) {
    items = raw;
  } else {
    const body = expectRecord(raw, `${BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID} body`);
    assertNoBiyingEnvelopeError(body, BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID);
    if (Array.isArray(body.data)) items = body.data;
    else if (Array.isArray(body.rows)) items = body.rows;
    else {
      throw new Error(
        `${BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID} body is neither a JSON array nor an error object`,
      );
    }
  }

  expectArray(items, `${BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID} rows`);
  const parsed: BiyingIndustryMember[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const item of items) {
    const cell = asRecord(item);
    const symbol = cell === undefined ? undefined : toBiyingMemberSymbol(cell.dm, cell.jys);
    const name = cell === undefined ? undefined : normaliseBiyingIndustryMemberName(cell.mc);
    if (symbol === undefined || name === undefined || seen.has(symbol)) {
      skipped += 1;
      continue;
    }
    seen.add(symbol);
    parsed.push({ symbol, name });
  }

  if (parsed.length === 0) {
    throw new Error(
      `${BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID} returned ${items.length} constituent rows but none were usable (${skipped} skipped); the industry code may be unknown`,
    );
  }

  return {
    count: parsed.length,
    rows: parsed,
    ...(skipped === 0 ? {} : { skipped }),
  };
}

async function readBiyingIndustryMembers(fetchResponse: FetchResponseLike): Promise<unknown> {
  const payload = await fetchResponse.json();
  const record = asRecord(payload);
  if (record !== undefined) {
    assertNoBiyingEnvelopeError(record, BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID);
  }
  return payload;
}

export type CreateBiyingIndustryMembersEndpointOptions = BiyingCredentialOptions;

/**
 * Build the Biying industry-constituents endpoint.
 *
 * Industry membership changes only when the vendor rebalances its
 * classification (a handful of times a year), so the TTL is ten minutes: a sync
 * run fetches each industry once, and an immediate re-run is cheap without
 * making the read stale for a whole session.
 */
export function createBiyingIndustryMembersEndpoint(
  options: CreateBiyingIndustryMembersEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID,
    title: "申万行业成分股（必盈数据 hszg/gg）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_INDUSTRY_MEMBERS_URL,
    params,
    sampleParams: { sectorCode: "sw_mt" },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 600,
    authRequired: true,
    tier: "probation",
    capability: "equity.industry.members.cn",
    vendor: "biying",
    notes:
      "必盈申万行业成分股（licence 在 URL 路径：/hszg/gg/{sectorCode}/{licence}，本层不打印 URL、错误不回显 licence）。" +
      "sectorCode 必须取 cn.sector.tree_biying 的行业 code（如 sw_mt），不是行业显示名。" +
      "实测 2026-12-06：裸 JSON 数组 [{dm:'600519',mc:'贵州茅台',jys:'sh'}]；dm 为裸 6 位代码，jys 为小写交易所（sh/sz/bj）。" +
      "归一化为 {count, rows:[{symbol,name}], skipped?}：symbol 由 dm+jys 拼成 .SH/.SZ/.BJ（jys 是交易所权威，裸代码不再按前缀推断——9xxxxx 在沪 B 与北交所间有歧义）；" +
      "已带后缀的 dm 也接受（后缀优先）；name 去对齐空格；jys 缺失/未知的行丢弃计 skipped；重复 symbol 首次保留。" +
      "厂商不在 body 里回显请求的行业代码，故载荷不带 sectorCode（调用方本就知道请求的是哪个行业）。" +
      "空数组=decode_error（通常意味着行业 code 不存在或路径变更，绝不当成“该行业没有成分股”的成功）；非空但无可用行同样 decode_error。" +
      "200+{code} 按共享错误映射分类。capability=equity.industry.members.cn；tier=probation；缓存 600s；无 fallbacks（当前无第二个行业成分源）。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID);
      const sectorCode = String(values.sectorCode);
      return {
        url: `${BIYING_INDUSTRY_MEMBERS_URL}/${encodeURIComponent(sectorCode)}/${key}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingIndustryMembers,
    parse: parseBiyingIndustryMembers,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingIndustryMembersEndpoint: EndpointDefinition =
  createBiyingIndustryMembersEndpoint();
