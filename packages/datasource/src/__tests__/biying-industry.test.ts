import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCapabilityChain } from "../capabilities";
import { describeEndpoint } from "../definition";
import { builtinEndpoints } from "../endpoints";
import {
  BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID,
  BIYING_INDUSTRY_MEMBERS_URL,
  createBiyingIndustryMembersEndpoint,
  parseBiyingIndustryMembers,
  toBiyingMemberSymbol,
} from "../endpoints/cn.sector-members-biying";
import {
  BIYING_INDUSTRY_ROOT_NAME,
  BIYING_INDUSTRY_TREE_ENDPOINT_ID,
  BIYING_INDUSTRY_TREE_URL,
  biyingIndustryDisplayName,
  biyingTopLevelIndustries,
  createBiyingIndustryTreeEndpoint,
  parseBiyingIndustryTree,
} from "../endpoints/cn.sector-tree-biying";
import { executeEndpoint } from "../execute";
import { EndpointRegistry } from "../registry";
import { BY_API_KEY_ENV } from "../vendors";
import { jsonResponse } from "./helpers";

/**
 * Offline tests for the thirteenth batch (2026-12-06): Biying 申万行业分类树
 * (`/hszg/list`) and 行业成分股 (`/hszg/gg`).
 *
 * Fixtures are trimmed copies of the live 2026-12-06 payloads. No test resolves
 * `api.biyingapi.com`: every request goes through an injected `fetchImpl`, and
 * the only licence is the fixture string `"fixture-key"` — never the real
 * `.epoch` secret. Because the licence travels in the URL path, the tests also
 * assert it never leaks through headers, descriptors or error messages.
 */

const KEY = "fixture-key";

afterEach(() => {
  vi.unstubAllEnvs();
});

/* ------------------------------------------------------------------ */
/* Fixtures (trimmed real responses)                                   */
/* ------------------------------------------------------------------ */

/** Real `/hszg/list` rows (root + two 一级行业 + one deeper node + two bad rows). */
const TREE_ROWS = [
  { name: "A股-申万行业", code: "swhy", level: 1, pcode: "", pname: "", isleaf: 0 },
  {
    name: "A股-申万行业-煤炭",
    code: "sw_mt",
    level: 2,
    pcode: "swhy",
    pname: "A股-申万行业",
    isleaf: 1,
  },
  {
    name: "A股-申万行业-银行",
    code: "sw_yh",
    level: 2,
    pcode: "swhy",
    pname: "A股-申万行业",
    isleaf: 1,
  },
  // Deeper node: parented by an industry, never a top-level classification.
  {
    name: "A股-申万行业-银行-国有大行",
    code: "sw_yh_gydh",
    level: 3,
    pcode: "sw_yh",
    pname: "A股-申万行业-银行",
    isleaf: 1,
  },
  // Unusable name and a duplicate code are counted in `skipped`.
  { name: "   ", code: "sw_bad", level: 2, pcode: "swhy", pname: "A股-申万行业", isleaf: 1 },
  {
    name: "煤炭（重复）",
    code: "sw_mt",
    level: 2,
    pcode: "swhy",
    pname: "A股-申万行业",
    isleaf: 1,
  },
];

/** Real `/hszg/gg/sw_mt` rows (three kept, three unusable). */
const MEMBER_ROWS = [
  { dm: "600519", mc: "贵州茅台", jys: "sh" },
  // Padded name (vendor column alignment) and Shenzhen exchange.
  { dm: "000001", mc: "平 安 银 行", jys: "sz" },
  { dm: "920319", mc: "星昊医药", jys: "bj" },
  // Duplicate symbol, non-numeric code, unknown exchange: all skipped.
  { dm: "600519", mc: "贵州茅台（重复）", jys: "sh" },
  { dm: "ABCDEF", mc: "坏代码", jys: "sh" },
  { dm: "600000", mc: "浦发银行", jys: "xx" },
];

function treeEndpoint() {
  return createBiyingIndustryTreeEndpoint({ apiKey: KEY });
}

function membersEndpoint() {
  return createBiyingIndustryMembersEndpoint({ apiKey: KEY });
}

/* ------------------------------------------------------------------ */
/* Tree parsing                                                        */
/* ------------------------------------------------------------------ */

describe("cn.sector.tree_biying parsing", () => {
  it("normalises the tree and derives the 申万一级行业 children of the root", () => {
    const parsed = parseBiyingIndustryTree(TREE_ROWS);

    expect(parsed.count).toBe(4);
    expect(parsed.skipped).toBe(2);
    expect(parsed.industries).toEqual([
      { code: "sw_mt", name: "煤炭" },
      { code: "sw_yh", name: "银行" },
    ]);
    // The root itself and the deeper node stay addressable but are not industries.
    expect(parsed.rows.map((row) => row.code)).toEqual(["swhy", "sw_mt", "sw_yh", "sw_yh_gydh"]);
    expect(parsed.rows[0]).toMatchObject({ code: "swhy", level: 1, isLeaf: false });
    expect(parsed.rows[3]).toMatchObject({
      code: "sw_yh_gydh",
      level: 3,
      parentCode: "sw_yh",
      parentName: "A股-申万行业-银行",
      isLeaf: true,
    });
    // Deriving from the parsed rows is idempotent and pure.
    expect(biyingTopLevelIndustries(parsed.rows)).toEqual(parsed.industries);
  });

  it("strips the vendor path prefix from the industry display name", () => {
    expect(biyingIndustryDisplayName("A股-申万行业-煤炭", BIYING_INDUSTRY_ROOT_NAME)).toBe("煤炭");
    expect(biyingIndustryDisplayName("煤炭", undefined)).toBe("煤炭");
    // A label that is not under the known root is left untouched.
    expect(biyingIndustryDisplayName("其他-煤炭", BIYING_INDUSTRY_ROOT_NAME)).toBe("其他-煤炭");
    expect(biyingIndustryDisplayName("A股-申万行业-", BIYING_INDUSTRY_ROOT_NAME)).toBe(
      "A股-申万行业-",
    );
  });

  it("fails as decode_error on an empty tree", () => {
    expect(() => parseBiyingIndustryTree([])).toThrow(/empty industry tree/);
    expect(() => parseBiyingIndustryTree({ data: [] })).toThrow(/empty industry tree/);
  });

  it("fails as decode_error when the 申万行业 root has disappeared (schema drift)", () => {
    const drifted = TREE_ROWS.filter((row) => row.pname !== BIYING_INDUSTRY_ROOT_NAME);
    expect(() => parseBiyingIndustryTree(drifted)).toThrow(/no 申万一级行业/);
  });

  it("accepts a defensive { data: [...] } wrapper and rejects non-array bodies", () => {
    expect(parseBiyingIndustryTree({ data: TREE_ROWS }).industries).toHaveLength(2);
    expect(() => parseBiyingIndustryTree({ hello: "world" })).toThrow(/neither a JSON array/);
    expect(() => parseBiyingIndustryTree("nope")).toThrow(/to be an object/);
  });
});

/* ------------------------------------------------------------------ */
/* Tree request contract                                               */
/* ------------------------------------------------------------------ */

describe("cn.sector.tree_biying request contract", () => {
  it("targets /hszg/list with the licence in the path and never in a header", () => {
    const request = treeEndpoint().buildRequest({});
    expect(request.url).toBe(`${BIYING_INDUSTRY_TREE_URL}/${KEY}`);
    expect(JSON.stringify(request.headers)).not.toContain(KEY);
    expect(treeEndpoint().params.safeParse({}).success).toBe(true);
  });

  it("maps a 200 + { code, message } body to the shared error without echoing the licence", async () => {
    const failure = await executeEndpoint(
      treeEndpoint(),
      {},
      {
        fetchImpl: async () =>
          jsonResponse({ code: 429, message: "too many requests", licence: KEY }),
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("rate_limited");
    expect((failure as Error).message).not.toContain(KEY);
  });

  it("never touches the transport without a licence", async () => {
    const endpoint = createBiyingIndustryTreeEndpoint({ env: {} });
    const calls: string[] = [];
    const failure = await executeEndpoint(
      endpoint,
      {},
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(TREE_ROWS);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });

  it("executes a live-shaped tree end to end", async () => {
    const execution = await executeEndpoint(
      treeEndpoint(),
      {},
      { fetchImpl: async () => jsonResponse(TREE_ROWS) },
    );
    const data = execution.data as { count: number; industries: Array<{ code: string }> };
    expect(data.count).toBe(4);
    expect(data.industries.map((industry) => industry.code)).toEqual(["sw_mt", "sw_yh"]);
  });
});

/* ------------------------------------------------------------------ */
/* Member parsing                                                      */
/* ------------------------------------------------------------------ */

describe("cn.sector.members_biying parsing", () => {
  it("normalises constituents from dm + jys and strips padded names", () => {
    const parsed = parseBiyingIndustryMembers(MEMBER_ROWS);
    expect(parsed).toEqual({
      count: 3,
      rows: [
        { symbol: "600519.SH", name: "贵州茅台" },
        { symbol: "000001.SZ", name: "平安银行" },
        { symbol: "920319.BJ", name: "星昊医药" },
      ],
      skipped: 3,
    });
  });

  it("maps each vendor exchange and prefers an explicit suffix on dm", () => {
    expect(toBiyingMemberSymbol("600519", "sh")).toBe("600519.SH");
    expect(toBiyingMemberSymbol("000001", "SZ")).toBe("000001.SZ");
    expect(toBiyingMemberSymbol("920319", "bj")).toBe("920319.BJ");
    expect(toBiyingMemberSymbol("600519.SH", "sz")).toBe("600519.SH");
    // The exchange cell is the authority: no prefix-based guessing.
    expect(toBiyingMemberSymbol("900901", "sh")).toBe("900901.SH");
    expect(toBiyingMemberSymbol("600519", "xx")).toBeUndefined();
    expect(toBiyingMemberSymbol("600519", undefined)).toBeUndefined();
    expect(toBiyingMemberSymbol("60051", "sh")).toBeUndefined();
    expect(toBiyingMemberSymbol(undefined, "sh")).toBeUndefined();
  });

  it("fails as decode_error when an industry returns no usable constituent", () => {
    expect(() => parseBiyingIndustryMembers([])).toThrow(/industry code may be unknown/);
    expect(() => parseBiyingIndustryMembers([{ dm: "ABCDEF", mc: "坏代码", jys: "sh" }])).toThrow(
      /none were usable/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* Member request contract                                             */
/* ------------------------------------------------------------------ */

describe("cn.sector.members_biying request contract", () => {
  it("targets /hszg/gg/{sectorCode} with the licence in the path", () => {
    const request = membersEndpoint().buildRequest({ sectorCode: "sw_mt" });
    expect(request.url).toBe(`${BIYING_INDUSTRY_MEMBERS_URL}/sw_mt/${KEY}`);
    expect(JSON.stringify(request.headers)).not.toContain(KEY);
  });

  it("requires a non-empty sectorCode", () => {
    const params = membersEndpoint().params;
    expect(params.safeParse({}).success).toBe(false);
    expect(params.safeParse({ sectorCode: "   " }).success).toBe(false);
    expect(params.safeParse({ sectorCode: "x".repeat(33) }).success).toBe(false);
    expect(params.safeParse({ sectorCode: "sw_mt" }).success).toBe(true);
  });

  it("executes a live-shaped members payload end to end", async () => {
    const execution = await executeEndpoint(
      membersEndpoint(),
      { sectorCode: "sw_mt" },
      { fetchImpl: async () => jsonResponse(MEMBER_ROWS) },
    );
    const data = execution.data as { count: number; rows: Array<{ symbol: string }> };
    expect(data.count).toBe(3);
    expect(data.rows.map((row) => row.symbol)).toEqual(["600519.SH", "000001.SZ", "920319.BJ"]);
  });
});

/* ------------------------------------------------------------------ */
/* Endpoint metadata / capabilities                                    */
/* ------------------------------------------------------------------ */

describe("industry classification endpoints metadata", () => {
  it("declares probation, the industry capabilities and no invented fallback", () => {
    const tree = builtinEndpoints.find(
      (definition) => definition.id === BIYING_INDUSTRY_TREE_ENDPOINT_ID,
    );
    expect(tree).toMatchObject({
      provider: "biying",
      vendor: "biying",
      capability: "equity.industry.cn",
      tier: "probation",
      cacheTtlSec: 3_600,
      authRequired: true,
      rateLimitClass: "vendor",
    });
    expect(tree?.fallbacks).toEqual([]);

    const members = builtinEndpoints.find(
      (definition) => definition.id === BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID,
    );
    expect(members).toMatchObject({
      provider: "biying",
      vendor: "biying",
      capability: "equity.industry.members.cn",
      tier: "probation",
      authRequired: true,
      rateLimitClass: "vendor",
    });
    expect(members?.fallbacks).toEqual([]);
  });

  it("resolves both capabilities through the licensed vendor and excludes it without a key", () => {
    const registry = new EndpointRegistry();
    for (const endpoint of [treeEndpoint(), membersEndpoint()]) registry.register(endpoint);

    const licensed = resolveCapabilityChain("equity.industry.cn", {
      registry,
      env: { [BY_API_KEY_ENV]: KEY },
    });
    expect(licensed.runnable).toBe(true);
    expect(licensed.primary).toBe(BIYING_INDUSTRY_TREE_ENDPOINT_ID);

    const unlicensed = resolveCapabilityChain("equity.industry.members.cn", {
      registry,
      env: {},
    });
    expect(unlicensed.runnable).toBe(false);
    expect(unlicensed.excluded).toEqual([
      { id: BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID, vendor: "biying", reason: "vendor_unconfigured" },
    ]);
  });

  it("never leaks the licence through the serialisable descriptors", () => {
    for (const endpoint of [treeEndpoint(), membersEndpoint()]) {
      const serialised = JSON.stringify(describeEndpoint(endpoint));
      expect(serialised).not.toContain(KEY);
      expect(serialised).not.toContain("BY_API_KEY=");
    }
  });
});
