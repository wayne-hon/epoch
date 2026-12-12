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
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * Biying (必盈数据) 申万行业分类树: `GET /hszg/list/{licence}`.
 *
 * Contract (live probe on 2026-12-06; see `docs/subsystems/biying.md`):
 * - the body is a **bare JSON array** of
 *   `[{ name: "A股-申万行业-煤炭", code: "sw_mt", level: 2, pcode: "swhy",
 *   pname: "A股-申万行业", isleaf: 1 }, …]` (≈223 KB);
 * - the tree is rooted at `pcode: "swhy"` / `pname: "A股-申万行业"`; its
 *   `isleaf: 1` children are the 31 申万一级行业 the market board groups by.
 *   Those children are leaves in this feed (the vendor does not publish a third
 *   industry level under them);
 * - the licence travels in the **path**, so request URLs are secrets: nothing
 *   here logs a URL and errors only name the endpoint.
 *
 * Normalised shape: `{ count, industries: [{ code, name }], rows: [{ code,
 * name, level, parentCode?, parentName?, isLeaf }], skipped? }` where `count`
 * is the number of parsed tree rows and `industries` is derived from them
 * ({@link biyingTopLevelIndustries}): the `isleaf: 1` rows whose parent is the
 * 申万行业 root, in vendor order, with the vendor's path prefix stripped so the
 * board shows `煤炭` rather than `A股-申万行业-煤炭`. Keeping the derivation here
 * (rather than in the sync script) means only one layer knows the vendor's root
 * token.
 *
 * A body that parses to **no tree row at all** is a `decode_error`, and so is a
 * non-empty tree with **no 申万一级行业** root child: an empty classification is
 * an outage, and a missing root is schema drift that must not silently wipe the
 * industry table. Duplicate codes collapse (first wins) and are counted in
 * `skipped`; a code with no usable name is skipped too. `level` falls back to
 * `0` when the cell is not an integer, which keeps the row addressable without
 * inventing a level.
 *
 * `tier: "probation"` like the other Biying endpoints; no `fallbacks` are
 * declared because no other registered source serves `equity.industry.cn`.
 */

export const BIYING_INDUSTRY_TREE_PATH = "/hszg/list";
export const BIYING_INDUSTRY_TREE_URL = `${BIYING_BASE_URL}${BIYING_INDUSTRY_TREE_PATH}`;
export const BIYING_INDUSTRY_TREE_ENDPOINT_ID = "cn.sector.tree_biying";

/**
 * `pname` of the 申万行业 root row.
 *
 * The vendor publishes a display name, not a stable root id (`pcode` is
 * `swhy` and is empty on the root itself in the measured payload), so the name
 * is the measured discriminator. It is declared once here and asserted by the
 * parser: if the vendor renames the root, the endpoint fails as schema drift
 * instead of returning zero industries.
 */
export const BIYING_INDUSTRY_ROOT_NAME = "A股-申万行业";

/** Input schema: the tree feed takes no parameters. */
const params = z.object({});

/** One normalised tree row. */
const treeRow = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  /** Vendor depth (`2` for the 申万一级行业 children); `0` when omitted. */
  level: z.number().int().nonnegative(),
  parentCode: z.string().min(1).optional(),
  parentName: z.string().min(1).optional(),
  isLeaf: z.boolean(),
});
export type BiyingIndustryTreeRow = z.infer<typeof treeRow>;

/** One 申万一级行业 reference, the only part the market board consumes. */
const industry = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
});
export type BiyingIndustry = z.infer<typeof industry>;

const response = z.object({
  count: z.number().int().nonnegative(),
  /** 申万一级行业 (root children), in vendor order. */
  industries: z.array(industry),
  rows: z.array(treeRow),
  /** Tree rows dropped by the parser (unusable or duplicate code). */
  skipped: z.number().int().nonnegative().optional(),
});
export type BiyingIndustryTreeBody = z.infer<typeof response>;

/** Vendor security/industry names may be padded; strip the alignment noise. */
export function normaliseBiyingIndustryName(value: unknown): string | undefined {
  const name = toTrimmedString(value);
  return name === undefined ? undefined : name.replace(/\s+/g, "");
}

/** `isleaf` is `1`/`0` live; booleans are accepted defensively. */
function isLeafCell(value: unknown): boolean {
  return value === 1 || value === true || value === "1";
}

/**
 * Vendor tree labels are path-style (`A股-申万行业-煤炭`): the useful display
 * name of an industry is the leaf part after its parent's label. The rule is
 * deterministic (strip the known parent label + `-`) and only applies to the
 * derived `industries` list — `rows` keep the vendor's full label untouched.
 */
export function biyingIndustryDisplayName(name: string, parentName: string | undefined): string {
  if (parentName === undefined) return name;
  const prefix = `${parentName}-`;
  if (!name.startsWith(prefix)) return name;
  const leaf = name.slice(prefix.length).trim();
  return leaf.length > 0 ? leaf : name;
}

/**
 * 申万一级行业 of a parsed tree: the leaf rows parented by the 申万行业 root.
 *
 * Pure and exported so the sync/API layers (and their tests) can derive the same
 * list from a parsed body without re-implementing the vendor root rule.
 */
export function biyingTopLevelIndustries(rows: readonly BiyingIndustryTreeRow[]): BiyingIndustry[] {
  return rows
    .filter((row) => row.isLeaf && row.parentName === BIYING_INDUSTRY_ROOT_NAME)
    .map((row) => ({
      code: row.code,
      // `煤炭` instead of the vendor's path label `A股-申万行业-煤炭`.
      name: biyingIndustryDisplayName(row.name, row.parentName),
    }));
}

/** Bare array plus the defensive `{ data: [...] }` wrapper. */
function treeItems(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const body = expectRecord(raw, `${BIYING_INDUSTRY_TREE_ENDPOINT_ID} body`);
  assertNoBiyingEnvelopeError(body, BIYING_INDUSTRY_TREE_ENDPOINT_ID);
  if (Array.isArray(body.data)) return body.data;
  if (Array.isArray(body.rows)) return body.rows;
  throw new Error(
    `${BIYING_INDUSTRY_TREE_ENDPOINT_ID} body is neither a JSON array nor an error object`,
  );
}

/**
 * Parse the industry tree.
 *
 * Empty tree = `decode_error`; a tree without a 申万一级行业 child = schema drift
 * (`decode_error`) so a renamed root can never wipe `instrument_industries`.
 */
export function parseBiyingIndustryTree(raw: unknown): BiyingIndustryTreeBody {
  const items = expectArray(treeItems(raw), `${BIYING_INDUSTRY_TREE_ENDPOINT_ID} rows`);
  if (items.length === 0) {
    throw new Error(
      `${BIYING_INDUSTRY_TREE_ENDPOINT_ID} returned an empty industry tree; the classification cannot be empty`,
    );
  }

  const rows: BiyingIndustryTreeRow[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const item of items) {
    const cell = asRecord(item);
    const code = cell === undefined ? undefined : toTrimmedString(cell.code);
    const name = cell === undefined ? undefined : normaliseBiyingIndustryName(cell.name);
    if (code === undefined || name === undefined || seen.has(code)) {
      skipped += 1;
      continue;
    }
    seen.add(code);
    const level = toFiniteNumber(cell?.level);
    const parentCode = cell === undefined ? undefined : toTrimmedString(cell.pcode);
    const parentName = cell === undefined ? undefined : toTrimmedString(cell.pname);
    rows.push({
      code,
      name,
      level: level !== undefined && Number.isInteger(level) && level >= 0 ? level : 0,
      ...(parentCode === undefined ? {} : { parentCode }),
      ...(parentName === undefined ? {} : { parentName }),
      isLeaf: isLeafCell(cell?.isleaf),
    });
  }

  if (rows.length === 0) {
    throw new Error(
      `${BIYING_INDUSTRY_TREE_ENDPOINT_ID} returned ${items.length} tree rows but none were usable (${skipped} skipped)`,
    );
  }

  const industries = biyingTopLevelIndustries(rows);
  if (industries.length === 0) {
    throw new Error(
      `${BIYING_INDUSTRY_TREE_ENDPOINT_ID} returned ${rows.length} tree rows but no 申万一级行业 child of "${BIYING_INDUSTRY_ROOT_NAME}"; the vendor root may have been renamed`,
    );
  }

  return {
    count: rows.length,
    industries,
    rows,
    ...(skipped === 0 ? {} : { skipped }),
  };
}

async function readBiyingIndustryTree(fetchResponse: FetchResponseLike): Promise<unknown> {
  const payload = await fetchResponse.json();
  const record = asRecord(payload);
  if (record !== undefined) assertNoBiyingEnvelopeError(record, BIYING_INDUSTRY_TREE_ENDPOINT_ID);
  return payload;
}

export type CreateBiyingIndustryTreeEndpointOptions = BiyingCredentialOptions;

/**
 * Build the Biying industry-tree endpoint.
 *
 * The response changes once a day at most (vendor classification updates are
 * manual events), so the TTL is one hour: repeated sync attempts in a session
 * reuse one 223 KB read, and `--force` still forces a live read.
 */
export function createBiyingIndustryTreeEndpoint(
  options: CreateBiyingIndustryTreeEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_INDUSTRY_TREE_ENDPOINT_ID,
    title: "申万行业分类树（必盈数据 hszg/list）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_INDUSTRY_TREE_URL,
    params,
    sampleParams: {},
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 3_600,
    authRequired: true,
    tier: "probation",
    capability: "equity.industry.cn",
    vendor: "biying",
    notes:
      "必盈申万行业分类树（licence 在 URL 路径：/hszg/list/{licence}，本层不打印 URL、错误不回显 licence）。" +
      "实测 2026-12-06：裸 JSON 数组，约 223KB，行形如 {name:'A股-申万行业-煤炭',code:'sw_mt',level:2,pcode:'swhy',pname:'A股-申万行业',isleaf:1}；" +
      "根节点 pcode=swhy / pname='A股-申万行业'，其 isleaf:1 子节点即 31 个申万一级行业（本数据源不再下钻三级；children 为叶子）。" +
      "归一化 {count, industries:[{code,name}], rows:[{code,name,level,parentCode?,parentName?,isLeaf}], skipped?}；count 为解析行数，" +
      "industries 由 rows 派生（唯一知道厂商根名的层）：parentName='A股-申万行业' 且 isLeaf 的行，按厂商顺序，name 去掉父级前缀（A股-申万行业-煤炭 → 煤炭）。level 非整数时记 0（不臆造层级）；" +
      "重复 code 首次保留并计 skipped，无可用 name/code 的行丢弃计 skipped。" +
      "空数组=decode_error（行业分类为空是故障）；非空树但没有任何申万一级行业子节点=decode_error（厂商根名漂移，绝不清空行业表）。" +
      "200+{code} 按共享错误映射分类。capability=equity.industry.cn；tier=probation；缓存 3600s（行业分类至多每日变更，--force 仍可强制实时读）；无 fallbacks（当前无第二个行业分类源）。",
    buildRequest: () => {
      const key = requireBiyingKey(resolveKey, BIYING_INDUSTRY_TREE_ENDPOINT_ID);
      return {
        url: `${BIYING_INDUSTRY_TREE_URL}/${key}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingIndustryTree,
    parse: parseBiyingIndustryTree,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingIndustryTreeEndpoint: EndpointDefinition = createBiyingIndustryTreeEndpoint();
