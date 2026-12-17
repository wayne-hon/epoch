import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCapabilityChain } from "../capabilities";
import { describeEndpoint } from "../definition";
import { builtinEndpoints, registerBuiltinEndpoints } from "../endpoints";
import {
  biyingBoardCount,
  createBiyingPoolsEndpoint,
  detectBiyingPool,
  normaliseBiyingSealTime,
  parseBiyingPools,
  toBiyingPoolSymbol,
} from "../endpoints/equity.pools-biying";
import {
  createBiyingSectorsEndpoint,
  parseBiyingSectors,
} from "../endpoints/equity.sectors-biying";
import { executeEndpoint } from "../execute";
import { EndpointRegistry } from "../registry";
import { BY_API_KEY_ENV } from "../vendors";
import { jsonResponse } from "./helpers";

/**
 * Offline tests for the tenth batch (2026-12-06): the third Biying batch —
 * limit-up / limit-down / strong / new-listing / broken-limit pools and the
 * board catalog + board constituents.
 *
 * Fixtures are trimmed copies of the live 2026-12-04 responses; the wire shapes
 * and the per-pool field differences pinned here were measured against the real
 * API (see `docs/subsystems/biying.md`). No test reaches
 * `api.biyingapi.com`: every request runs through an injected `fetchImpl`, and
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

/** Real `/hslt/ztgc/2026-12-04` rows (37 live; two kept). `zf` is 涨幅. */
const LIMIT_UP_ROWS = [
  {
    dm: "000555",
    mc: "神州信息",
    zf: 9.972041130065918,
    p: 11.8,
    cje: 208_107_290,
    lt: 11_504_019_266.6,
    zsz: 11_514_138_297.6,
    hs: 1.808996319770813,
    zj: 251_135_860,
    fbt: "092500",
    lbt: "092500",
    zbc: 0,
    tj: "6/3",
    lbc: 2,
    hy: "IT服务Ⅱ",
  },
  {
    dm: "002226",
    mc: "江南化工",
    zf: 10.029498100280762,
    p: 7.46,
    cje: 1_422_989_248,
    lt: 19_760_929_697.4,
    zsz: 19_760_964_446.079998,
    hs: 7.201023578643799,
    zj: 252_034_496,
    fbt: "092500",
    lbt: "092500",
    zbc: 0,
    tj: "2/2",
    lbc: 2,
    hy: "化学制品",
  },
];

/** Real `/hslt/dtgc/2026-12-04` rows (57 live; two kept). `zf` is 跌幅. */
const LIMIT_DOWN_ROWS = [
  {
    dm: "002199",
    mc: "东晶电子",
    zf: -10.009443283081055,
    p: 9.53,
    cje: 214_745_324,
    lt: 2_200_496_946.29,
    zsz: 2_320_005_719.39,
    pe: -69.45396423339844,
    hs: 9.395036697387695,
    zj: 50_509,
    lbt: "143906",
    fba: 18_046_961,
    lbc: 1,
    zbc: 1,
    hy: "元件",
  },
  {
    dm: "000668",
    mc: "荣丰控股",
    zf: -10.014204978942871,
    p: 12.67,
    cje: 119_335_677,
    lt: 1_860_486_746.3,
    zsz: 1_904_181_509.23,
    pe: -42.502098083496094,
    hs: 6.00918436050415,
    zj: 68_418,
    lbt: "145409",
    fba: 11_396_665,
    lbc: 1,
    zbc: 25,
    hy: "房地产开",
  },
];

/** Real `/hslt/qsgc/2026-12-04` rows (137 live; two kept). `rx` is 入选理由. */
const STRONG_ROWS = [
  {
    dm: "688489",
    mc: "三未信安",
    zf: 20.004837036132812,
    p: 49.61,
    ztp: 49.61,
    cje: 1_296_869_184,
    lt: 8_348_244_145.67,
    zsz: 8_412_791_617.45,
    hs: 15.938899040222168,
    zs: 0,
    nh: "是",
    lb: 9.52231216430664,
    tj: "5/3",
    rx: "60日新高且近期多次涨停",
    hy: "计算机设",
  },
  {
    dm: "300366",
    mc: "创意信息",
    zf: 20,
    p: 8.28,
    ztp: 8.28,
    cje: 1_424_244_976,
    lt: 4_182_827_538.24,
    zsz: 5_030_730_472.32,
    hs: 37.33537673950195,
    zs: 0,
    nh: "是",
    lb: 35.91466522216797,
    tj: "3/2",
    rx: "60日新高且近期多次涨停",
    hy: "软件开发",
  },
];

/** Real `/hslt/cxgc/2026-12-04` rows (155 live; two kept, one is BSE 920xxx). */
const NEW_ROWS = [
  {
    dm: "920319",
    mc: "天广实",
    zf: -11.074058532714844,
    p: 64,
    ztp: 93.56,
    cje: 243_738_469,
    lt: 703_142_272,
    zsz: 5_105_586_624,
    hs: 33.563175201416016,
    kb: 2,
    od: "2026-12-03",
    ipod: "2026-12-03",
    nh: "否",
    tj: "0/0",
    hy: "生物制品",
  },
  {
    dm: "688845",
    mc: "C傲拓",
    zf: 3.8608338832855225,
    p: 70.75,
    ztp: null,
    cje: 1_069_349_712,
    lt: 2_008_251_131.25,
    zsz: 10_685_608_380.5,
    hs: 53.55302429199219,
    kb: 3,
    od: "2026-12-02",
    ipod: "2026-12-02",
    nh: "否",
    tj: "0/0",
    hy: "自动化设",
  },
];

/** Real `/hslt/zbgc/2026-12-04` rows (27 live; two kept). `zdf` is 涨跌幅, `zf` 振幅. */
const BROKEN_ROWS = [
  {
    dm: "002104",
    mc: "恒宝股份",
    zdf: 8.02534294128418,
    p: 10.23,
    ztp: 10.42,
    cje: 1_511_933_024,
    lt: 6_215_969_438.58,
    zsz: 7_246_422_136.8,
    hs: 24.079660415649414,
    zs: 0,
    fbt: "092500",
    zbc: 4,
    tj: "2/1",
    zf: 4.435058116912842,
    hy: "通信设备",
  },
  {
    dm: "002246",
    mc: "北化股份",
    zdf: -0.6063055992126465,
    p: 24.59,
    ztp: 27.21,
    cje: 3_453_336_064,
    lt: 13_500_765_584.46,
    zsz: 13_500_765_732,
    hs: 23.95934295654297,
    zs: 0,
    fbt: "092500",
    zbc: 3,
    tj: "2/1",
    zf: 10.630558013916016,
    hy: "化学制品",
  },
];

/** Real `/hslt/primarylist` rows (8,637 live; three kept plus two unusable). */
const PRIMARY_ROWS = [
  { mc: "000809" },
  { mc: "GN玻璃" },
  { mc: "1000SW1交通运输" },
  {},
  { mc: "   " },
];

/** Real `/hslt/sectors/GN玻璃` body (29 live; two kept). */
const DETAIL_BODY = {
  sector_name: "GN玻璃",
  count: 2,
  stocks: [
    { dm: "000012.SZ", mc: "南 玻Ａ", jys: "SZ" },
    { dm: "600207.SH", mc: "安彩高科", jys: "SH" },
  ],
};

function poolsEndpoint() {
  return createBiyingPoolsEndpoint({ apiKey: KEY, env: {} });
}

function sectorsEndpoint() {
  return createBiyingSectorsEndpoint({ apiKey: KEY, env: {} });
}

/* ------------------------------------------------------------------ */
/* Field mapping helpers                                               */
/* ------------------------------------------------------------------ */

describe("pool symbol, seal clock and board-count mapping", () => {
  it("maps a bare vendor code to a suffixed platform symbol", () => {
    expect(toBiyingPoolSymbol("000555")).toBe("000555.SZ");
    expect(toBiyingPoolSymbol("600519")).toBe("600519.SH");
    expect(toBiyingPoolSymbol("688489")).toBe("688489.SH");
    expect(toBiyingPoolSymbol("000012.SZ")).toBe("000012.SZ");
    expect(toBiyingPoolSymbol("sz300882")).toBe("300882.SZ");
    // 920xxx is Beijing's new range; the generic 9→SH rule must not claim it.
    expect(toBiyingPoolSymbol("920319")).toBe("920319.BJ");
    expect(toBiyingPoolSymbol("430047")).toBe("430047.BJ");
    expect(toBiyingPoolSymbol("not-a-code")).toBeUndefined();
  });

  it("normalises HHmmss and HH:mm:ss seal clocks, rejecting unusable cells", () => {
    expect(normaliseBiyingSealTime("092500")).toBe("09:25:00");
    expect(normaliseBiyingSealTime("09:25:00")).toBe("09:25:00");
    expect(normaliseBiyingSealTime("143906")).toBe("14:39:06");
    expect(normaliseBiyingSealTime("246000")).toBeUndefined();
    expect(normaliseBiyingSealTime("n/a")).toBeUndefined();
    expect(normaliseBiyingSealTime(undefined)).toBeUndefined();
  });

  it("derives the board count from lbc, falling back to the x天/y板 statistic", () => {
    expect(biyingBoardCount({ lbc: 2 })).toBe(2);
    expect(biyingBoardCount({ tj: "5/3" })).toBe(3);
    expect(biyingBoardCount({ tj: "0/0" })).toBe(0);
    expect(biyingBoardCount({ lbc: -1, tj: "2/1" })).toBe(1);
    expect(biyingBoardCount({})).toBeUndefined();
  });

  it("detects each pool from its own field set", () => {
    expect(detectBiyingPool(LIMIT_UP_ROWS[0] as Record<string, unknown>)).toBe("limit_up");
    expect(detectBiyingPool(LIMIT_DOWN_ROWS[0] as Record<string, unknown>)).toBe("limit_down");
    expect(detectBiyingPool(STRONG_ROWS[0] as Record<string, unknown>)).toBe("strong");
    expect(detectBiyingPool(NEW_ROWS[0] as Record<string, unknown>)).toBe("new");
    expect(detectBiyingPool(BROKEN_ROWS[0] as Record<string, unknown>)).toBe("broken");
  });
});

/* ------------------------------------------------------------------ */
/* Pool parsing                                                        */
/* ------------------------------------------------------------------ */

describe("cn.equity.pools_biying parsing", () => {
  it("normalises the limit-up pool into the shared row", () => {
    const parsed = parseBiyingPools(LIMIT_UP_ROWS);
    expect(parsed.skipped).toBeUndefined();
    expect(parsed.rows).toHaveLength(2);
    const [first] = parsed.rows;
    expect(first).toMatchObject({
      symbol: "000555.SZ",
      name: "神州信息",
      price: 11.8,
      amount: 208_107_290,
      boardCount: 2,
      consecutiveBoards: 2,
      firstSealTime: "09:25:00",
      lastSealTime: "09:25:00",
      sealAmount: 251_135_860,
      brokenCount: 0,
    });
    expect(first?.changePercent).toBeCloseTo(0.0997204113, 8);
    expect(first?.turnoverRate).toBeCloseTo(0.0180899632, 8);
    // The industry cell (`hy`) has no home in the shared row and is not surfaced.
    expect(first).not.toHaveProperty("reason");
    expect(first).not.toHaveProperty("hy");
  });

  it("never promotes a days/boards statistic into a consecutive streak", () => {
    const [item] = parseBiyingPools([{ ...LIMIT_UP_ROWS[0], lbc: undefined, tj: "5/3" }]).rows;
    expect(item?.boardCount).toBe(3);
    expect(item?.consecutiveBoards).toBeUndefined();
  });

  it("reads the broken pool's change percent from zdf, not the amplitude in zf", () => {
    const [first, second] = parseBiyingPools(BROKEN_ROWS).rows;
    expect(first?.symbol).toBe("002104.SZ");
    expect(first?.changePercent).toBeCloseTo(0.0802534294, 8);
    // `zf` is 4.435058… for the same row; using it would be the amplitude.
    expect(first?.changePercent).not.toBeCloseTo(0.0443505812, 8);
    expect(first?.firstSealTime).toBe("09:25:00");
    expect(first?.brokenCount).toBe(4);
    expect(first?.boardCount).toBe(1);
    expect(second?.changePercent).toBeCloseTo(-0.006063056, 8);
  });

  it("maps the limit-down pool: negative change, last seal clock, sealed funds", () => {
    const [first, second] = parseBiyingPools(LIMIT_DOWN_ROWS).rows;
    expect(first?.symbol).toBe("002199.SZ");
    expect(first?.changePercent).toBeCloseTo(-0.1000944328, 8);
    expect(first?.lastSealTime).toBe("14:39:06");
    expect(first).not.toHaveProperty("firstSealTime");
    expect(first?.sealAmount).toBe(50_509);
    expect(first?.brokenCount).toBe(1);
    expect(second?.brokenCount).toBe(25);
    expect(second?.boardCount).toBe(1);
  });

  it("maps the strong pool's selection reason and board statistic", () => {
    const [first] = parseBiyingPools(STRONG_ROWS).rows;
    expect(first).toMatchObject({
      symbol: "688489.SH",
      name: "三未信安",
      price: 49.61,
      boardCount: 3,
      reason: "60日新高且近期多次涨停",
    });
    expect(first?.changePercent).toBeCloseTo(0.2000483704, 8);
    expect(first).not.toHaveProperty("firstSealTime");
    expect(first).not.toHaveProperty("sealAmount");
  });

  it("maps the new-listing pool and resolves BSE 920xxx codes", () => {
    const [first, second] = parseBiyingPools(NEW_ROWS).rows;
    expect(first?.symbol).toBe("920319.BJ");
    expect(first?.changePercent).toBeCloseTo(-0.1107405853, 8);
    // Listing metadata (kb/od/ipod/nh) is not part of the shared row.
    expect(first).not.toHaveProperty("listedDate");
    expect(second?.symbol).toBe("688845.SH");
    expect(second?.changePercent).toBeCloseTo(0.0386083388, 8);
    // ztp=null is simply absent, never zero-filled.
    expect(second).not.toHaveProperty("limitPrice");
  });

  it("skips bad rows, keeps usable ones and reports the skipped count", () => {
    const parsed = parseBiyingPools([
      LIMIT_UP_ROWS[0],
      "not a row",
      { dm: "000555", mc: " ", zf: 1, p: 10, cje: 1 },
      { dm: "000555", mc: "名", zf: 1, p: 0, cje: 1 },
      { dm: "000555", mc: "名", zf: null, p: 10, cje: 1 },
    ]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.skipped).toBe(4);
  });

  it("returns an empty row list for an empty pool (a calm session is valid)", () => {
    expect(parseBiyingPools([])).toEqual({ rows: [] });
  });

  it("fails as decode_error when every returned row is unusable", () => {
    expect(() => parseBiyingPools([{ dm: "000555", mc: "名", p: 0, zf: 1 }])).toThrow(
      /none were usable/,
    );
    expect(() => parseBiyingPools({ code: 502, message: "bypass miss" })).toThrow(/502/);
  });

  it("accepts a defensive { data: [...] } wrapper", () => {
    const parsed = parseBiyingPools({ data: LIMIT_UP_ROWS });
    expect(parsed.rows).toHaveLength(2);
  });

  it("maps a body-level error object without echoing the licence", async () => {
    const failure = await executeEndpoint(
      poolsEndpoint(),
      { pool: "limit_up", date: "2026-12-04" },
      {
        fetchImpl: async () =>
          jsonResponse({ code: 404, message: "Licence证书不存在", licence: KEY }),
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("upstream_blocked");
    expect((failure as Error).message).not.toContain(KEY);
  });
});

/* ------------------------------------------------------------------ */
/* Pool endpoint params / request building                             */
/* ------------------------------------------------------------------ */

describe("cn.equity.pools_biying request contract", () => {
  it("targets the vendor path segment for each pool and keeps the licence in the path", () => {
    const endpoint = poolsEndpoint();
    const segments = {
      limit_up: "ztgc",
      limit_down: "dtgc",
      strong: "qsgc",
      new: "cxgc",
      broken: "zbgc",
    } as const;
    for (const [pool, segment] of Object.entries(segments)) {
      const request = endpoint.buildRequest({ pool, date: "2026-12-04" });
      const url = new URL(request.url);
      expect(url.origin + url.pathname).toBe(
        `https://api.biyingapi.com/hslt/${segment}/2026-12-04/${KEY}`,
      );
      // The licence is a URL secret, never a header.
      expect(JSON.stringify(request.headers)).not.toContain(KEY);
    }
  });

  it("rejects an unknown pool, a malformed date and a pre-history date", () => {
    const params = poolsEndpoint().params;
    expect(params.safeParse({ pool: "suspended", date: "2026-12-04" }).success).toBe(false);
    expect(params.safeParse({ pool: "limit_up", date: "2026/12/04" }).success).toBe(false);
    expect(params.safeParse({ pool: "limit_up", date: "2026-02-30" }).success).toBe(false);
    expect(params.safeParse({ pool: "limit_up", date: "2019-11-27" }).success).toBe(false);
    expect(params.safeParse({ pool: "limit_up", date: "2019-11-28" }).success).toBe(true);
  });

  it("declares probation, a 60s cache, the pool capability and no invented fallback", () => {
    const endpoint = builtinEndpoints.find(
      (definition) => definition.id === "cn.equity.pools_biying",
    );
    expect(endpoint).toMatchObject({
      provider: "biying",
      vendor: "biying",
      capability: "equity.pool.cn",
      tier: "probation",
      cacheTtlSec: 60,
      authRequired: true,
      rateLimitClass: "vendor",
    });
    expect(endpoint?.fallbacks).toEqual([]);
  });

  it("never touches the transport without a licence", async () => {
    const endpoint = createBiyingPoolsEndpoint({ env: {} });
    expect(() => endpoint.buildRequest({ pool: "limit_up", date: "2026-12-04" })).toThrow(
      /BY_API_KEY/,
    );

    const calls: string[] = [];
    const failure = await executeEndpoint(
      endpoint,
      { pool: "limit_up", date: "2026-12-04" },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(LIMIT_UP_ROWS);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });

  it("never leaks the licence through the serialisable descriptor", () => {
    const serialised = JSON.stringify(describeEndpoint(poolsEndpoint()));
    expect(serialised).not.toContain(KEY);
    expect(serialised).not.toContain("BY_API_KEY=");
  });

  it("executes a live-shaped limit-up payload end to end", async () => {
    const execution = await executeEndpoint(
      poolsEndpoint(),
      { pool: "limit_up", date: "2026-12-04" },
      { fetchImpl: async () => jsonResponse(LIMIT_UP_ROWS) },
    );
    const data = execution.data as { rows: Array<{ symbol: string }> };
    expect(data.rows.map((row) => row.symbol)).toEqual(["000555.SZ", "002226.SZ"]);
  });
});

/* ------------------------------------------------------------------ */
/* Sector parsing                                                      */
/* ------------------------------------------------------------------ */

describe("cn.equity.sectors_biying parsing", () => {
  it("normalises the primary board catalog (single vendor field → code + name)", () => {
    const parsed = parseBiyingSectors(PRIMARY_ROWS);
    expect(parsed).toEqual({
      level: "primary",
      count: 3,
      rows: [
        { code: "000809", name: "000809" },
        { code: "GN玻璃", name: "GN玻璃" },
        { code: "1000SW1交通运输", name: "1000SW1交通运输" },
      ],
      skipped: 2,
    });
  });

  it("fails as decode_error on an empty board catalog", () => {
    expect(() => parseBiyingSectors([])).toThrow(/empty board catalog/);
  });

  it("normalises one board's constituents", () => {
    expect(parseBiyingSectors(DETAIL_BODY)).toEqual({
      level: "detail",
      sector: "GN玻璃",
      count: 2,
      rows: [
        { symbol: "000012.SZ", name: "南玻Ａ" },
        { symbol: "600207.SH", name: "安彩高科" },
      ],
    });
  });

  it("maps a body-level error object without echoing the licence", async () => {
    const failure = await executeEndpoint(
      sectorsEndpoint(),
      { level: "primary" },
      {
        fetchImpl: async () =>
          jsonResponse({ code: 429, message: "too many requests", licence: KEY }),
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("rate_limited");
    expect((failure as Error).message).not.toContain(KEY);
  });

  it("fails when the detail body has no usable constituent", () => {
    expect(() => parseBiyingSectors({ sector_name: "GN玻璃", count: 0, stocks: [] })).toThrow(
      /sector token may be unknown/,
    );
    expect(() =>
      parseBiyingSectors({
        sector_name: "GN玻璃",
        count: 1,
        stocks: [{ dm: "n/a", mc: "名" }],
      }),
    ).toThrow(/none were usable/);
    expect(() => parseBiyingSectors({ count: 1, stocks: [] })).toThrow(/sector_name/);
  });
});

/* ------------------------------------------------------------------ */
/* Sector endpoint params / request building                           */
/* ------------------------------------------------------------------ */

describe("cn.equity.sectors_biying request contract", () => {
  it("targets primarylist and the URL-encoded board token", () => {
    const endpoint = sectorsEndpoint();
    expect(endpoint.buildRequest({ level: "primary" }).url).toBe(
      `https://api.biyingapi.com/hslt/primarylist/${KEY}`,
    );
    const detail = endpoint.buildRequest({ level: "detail", sector: "GN玻璃" });
    expect(detail.url).toBe(
      `https://api.biyingapi.com/hslt/sectors/${encodeURIComponent("GN玻璃")}/${KEY}`,
    );
    expect(JSON.stringify(detail.headers)).not.toContain(KEY);
  });

  it("requires a sector for detail and rejects it for primary", () => {
    const params = sectorsEndpoint().params;
    expect(params.safeParse({ level: "primary" }).success).toBe(true);
    expect(params.safeParse({}).success).toBe(true);
    expect(params.safeParse({ level: "detail" }).success).toBe(false);
    expect(params.safeParse({ level: "detail", sector: "  " }).success).toBe(false);
    expect(params.safeParse({ level: "primary", sector: "GN玻璃" }).success).toBe(false);
    expect(params.safeParse({ level: "detail", sector: "GN玻璃" }).success).toBe(true);
  });

  it("declares probation, a 60s cache, the sector capability and no invented fallback", () => {
    const endpoint = builtinEndpoints.find(
      (definition) => definition.id === "cn.equity.sectors_biying",
    );
    expect(endpoint).toMatchObject({
      provider: "biying",
      vendor: "biying",
      capability: "equity.sector.cn",
      tier: "probation",
      cacheTtlSec: 60,
      authRequired: true,
      rateLimitClass: "vendor",
    });
    expect(endpoint?.fallbacks).toEqual([]);
  });

  it("never touches the transport without a licence", async () => {
    const endpoint = createBiyingSectorsEndpoint({ env: {} });
    expect(() => endpoint.buildRequest({ level: "primary" })).toThrow(/BY_API_KEY/);

    const calls: string[] = [];
    const failure = await executeEndpoint(
      endpoint,
      { level: "primary" },
      {
        fetchImpl: async (url) => {
          calls.push(url);
          return jsonResponse(PRIMARY_ROWS);
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* Catalog and capability wiring                                       */
/* ------------------------------------------------------------------ */

describe("Biying batch-3 catalog wiring", () => {
  const credentialEnv = { [BY_API_KEY_ENV]: KEY };

  it("registers both endpoints as annotated biying probation members", () => {
    const expected: Array<[string, string]> = [
      ["cn.equity.pools_biying", "equity.pool.cn"],
      ["cn.equity.sectors_biying", "equity.sector.cn"],
    ];
    const ids = builtinEndpoints.map((definition) => definition.id);
    for (const [id, capability] of expected) {
      expect(ids).toContain(id);
      const definition = builtinEndpoints.find((candidate) => candidate.id === id);
      expect(definition).toMatchObject({
        tier: "probation",
        vendor: "biying",
        provider: "biying",
        capability,
      });
    }
  });

  it("keeps both new capabilities unavailable without a licence", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);
    for (const capability of ["equity.pool.cn", "equity.sector.cn"] as const) {
      const chain = resolveCapabilityChain(capability, { registry, env: {} });
      expect(chain.runnable).toBe(false);
      expect(chain.excluded.map((skip) => skip.reason)).toContain("vendor_unconfigured");
    }
  });

  it("resolves the Biying endpoint as primary once a licence is configured", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);
    expect(resolveCapabilityChain("equity.pool.cn", { registry, env: credentialEnv }).primary).toBe(
      "cn.equity.pools_biying",
    );
    expect(
      resolveCapabilityChain("equity.sector.cn", { registry, env: credentialEnv }).primary,
    ).toBe("cn.equity.sectors_biying");
  });

  it("declares no fallbacks because no second source serves these capabilities", () => {
    const registry = new EndpointRegistry();
    registerBuiltinEndpoints(registry);
    expect(
      resolveCapabilityChain("equity.pool.cn", { registry, env: credentialEnv }).spares,
    ).toEqual([]);
    expect(
      resolveCapabilityChain("equity.sector.cn", { registry, env: credentialEnv }).spares,
    ).toEqual([]);
  });
});
