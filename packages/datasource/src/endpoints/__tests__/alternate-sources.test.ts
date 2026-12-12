import { describe, expect, it } from "vitest";
import { jsonResponse, stubFetch } from "../../__tests__/helpers";
import { ENDPOINT_ID_PATTERN, type EndpointDefinition } from "../../definition";
import { executeEndpoint } from "../../execute";
import type { FetchLike, FetchResponseLike } from "../../transport";
import { builtinEndpoints } from "..";
import { tencentSymbol } from "../shared";

/**
 * Offline contract tests for the two alternate sources.
 *
 * Fixtures are trimmed copies of real 2026-12-03 responses: Tencent's `fqkline`
 * (rows ordered date-open-close-high-low-volume, with a dividend object as the
 * seventh element on ex-dividend days) and Sina's `getHQNodeData` (bare JSON
 * array, `gbk`-declared but ASCII body, `trade`/`changepercent` fields).
 * Nothing here touches the network.
 */

const TENCENT_NORMAL = {
  code: 0,
  msg: "",
  data: {
    sh600519: {
      qfqday: [
        ["2024-01-02", "1580.661", "1550.671", "1583.851", "1543.761", "32156.000"],
        ["2024-01-03", "1550.000", "1540.000", "1560.000", "1530.000", "30000.000"],
      ],
      qt: { sh600519: [] },
      mx_price: {},
      prec: "",
      version: "16",
    },
  },
};

/** Out-of-order dates, a duplicate day, an ex-dividend 7-field row and junk rows. */
const TENCENT_MESSY = {
  code: 0,
  data: {
    sz000001: {
      qfqday: [
        [
          "2024-01-05",
          "100",
          "101",
          "102",
          "99",
          "1000.000",
          { nd: "2023", fh_sh: "10.00", djr: "2024-01-04", cqr: "2024-01-05" },
        ],
        ["2024-01-03", "100", "101", "102", "99", "1000.000"],
        ["2024-01-03", "100", "103", "104", "98", "2000.000"],
        ["2024-01-04", "0", "101", "102", "99", "1000.000"],
        ["2024-01-04", "100", "101", "102", "103", "1000.000"],
        ["2024-01-04", "100", "not-a-number", "102", "99", "1000.000"],
        ["2024-13-45", "100", "101", "102", "99", "1000.000"],
        ["2024-01-02", "100", "101", "102", "99"],
      ],
    },
  },
};

const TENCENT_DAY_ONLY = {
  code: 0,
  data: {
    sh600519: {
      day: [["2024-01-02", "1685.010", "1685.010", "1690.000", "1675.000", "28000.000"]],
    },
  },
};

const SINA_NORMAL = [
  {
    symbol: "sh600519",
    code: "600519",
    name: "贵州茅台",
    trade: "1512.500",
    pricechange: -3.2,
    changepercent: -0.211,
  },
  {
    symbol: "sz000001",
    code: "000001",
    name: "平安银行",
    trade: "-",
    pricechange: 0,
    changepercent: 0,
  },
  {
    symbol: "bj920000",
    code: "920000",
    name: "安徽凤凰",
    trade: "10.150",
    pricechange: 0.03,
    changepercent: 0.296,
  },
];

function endpointOf(id: string): EndpointDefinition {
  const definition = builtinEndpoints.find((candidate) => candidate.id === id);
  if (!definition) throw new Error(`missing built-in endpoint ${id}`);
  return definition;
}

async function run(id: string, fetchImpl: FetchLike) {
  const definition = endpointOf(id);
  return executeEndpoint(definition, definition.sampleParams, { fetchImpl });
}

function tencentFetch(payload: unknown): FetchLike {
  return stubFetch(() => jsonResponse(payload)).fetchImpl;
}

function sinaFetch(payload: unknown): FetchLike {
  return stubFetch(() => jsonResponse(payload)).fetchImpl;
}

describe("builtin catalog registration", () => {
  it("registers the two alternative sources after the Eastmoney primaries", () => {
    const ids = builtinEndpoints.map((definition) => definition.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "cn.equity.universe",
        "cn.equity.daily",
        "cn.equity.universe_sina",
        "cn.equity.daily_tx",
      ]),
    );
    // Both new ids sit after the primary they replace; the probe sweep relies on
    // that order to keep the Eastmoney cooldown around the blocked calls.
    expect(ids.indexOf("cn.equity.universe_sina")).toBeGreaterThan(
      ids.indexOf("cn.equity.universe"),
    );
    expect(ids.indexOf("cn.equity.daily_tx")).toBeGreaterThan(ids.indexOf("cn.equity.daily"));
    for (const id of ["cn.equity.universe_sina", "cn.equity.daily_tx"]) {
      expect(id).toMatch(ENDPOINT_ID_PATTERN);
    }
  });

  it("declares non-Eastmoney sources with permissive rate limits and tiers", () => {
    const sina = endpointOf("cn.equity.universe_sina");
    expect(sina.provider).toBe("sina");
    expect(sina.rateLimitClass).toBe("none");
    expect(sina.cacheTtlSec).toBe(30);
    expect(sina.tier).toBe("certified");

    const tx = endpointOf("cn.equity.daily_tx");
    expect(tx.provider).toBe("tencent");
    expect(tx.rateLimitClass).toBe("none");
    expect(tx.cacheTtlSec).toBe(60);
    expect(tx.tier).toBe("certified");
  });
});

describe("cn.equity.daily_tx (Tencent)", () => {
  it("maps 开-收-高-低 rows to OHLC and converts volume 手→股", async () => {
    const execution = await run("cn.equity.daily_tx", tencentFetch(TENCENT_NORMAL));
    expect(execution.httpStatus).toBe(200);
    expect(execution.data).toEqual({
      symbol: "600519.SH",
      bars: [
        {
          date: "2024-01-02",
          open: 1580.661,
          high: 1583.851,
          low: 1543.761,
          close: 1550.671,
          volume: 3_215_600,
        },
        {
          date: "2024-01-03",
          open: 1550,
          high: 1560,
          low: 1530,
          close: 1540,
          volume: 3_000_000,
        },
      ],
    });
  });

  it("sorts, de-duplicates and drops invalid rows instead of failing the series", async () => {
    const execution = await run("cn.equity.daily_tx", tencentFetch(TENCENT_MESSY));
    const data = execution.data as { symbol: string; bars: Array<Record<string, number | string>> };
    expect(data.symbol).toBe("000001.SZ");
    // 2024-01-03 appears twice (later row wins), 2024-01-05 keeps its 7-field
    // dividend row, everything else in the fixture is junk.
    expect(data.bars).toEqual([
      { date: "2024-01-03", open: 100, high: 104, low: 98, close: 103, volume: 200_000 },
      { date: "2024-01-05", open: 100, high: 102, low: 99, close: 101, volume: 100_000 },
    ]);
  });

  it("accepts an empty window as an empty series", async () => {
    const empty = await run(
      "cn.equity.daily_tx",
      tencentFetch({ code: 0, data: { sh600519: { qfqday: [] } } }),
    );
    expect(empty.data).toEqual({ symbol: "600519.SH", bars: [] });
  });

  it("fails as decode_error when `.data` identifies no stock at all", async () => {
    await expect(
      run("cn.equity.daily_tx", tencentFetch({ code: 0, data: {} })),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("falls back to the unadjusted `day` array when `qfqday` is absent", async () => {
    const execution = await run("cn.equity.daily_tx", tencentFetch(TENCENT_DAY_ONLY));
    expect((execution.data as { bars: unknown[] }).bars).toHaveLength(1);
  });

  it("fails as decode_error when the block has no day array at all", async () => {
    await expect(
      run("cn.equity.daily_tx", tencentFetch({ code: 0, data: { sh600519: { qt: {} } } })),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("fails as decode_error when every row is unusable", async () => {
    await expect(
      run(
        "cn.equity.daily_tx",
        tencentFetch({
          code: 0,
          data: { sh600519: { qfqday: [["2024-01-02", "0", "1", "1", "0", "10"]] } },
        }),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("maps platform symbols to Tencent codes and always sends a count", () => {
    const definition = endpointOf("cn.equity.daily_tx");
    const request = definition.buildRequest({
      symbol: "600519.SH",
      from: "2024-01-01",
      to: "2024-12-31",
      limit: 5,
    });
    const decoded = decodeURIComponent(request.url);
    expect(decoded).toContain("param=sh600519,day,2024-01-01,2024-12-31,5,qfq");
    expect(request.headers?.Referer).toBe("https://gu.qq.com/");

    expect(
      decodeURIComponent(definition.buildRequest({ symbol: "000001.SZ", limit: 120 }).url),
    ).toContain("param=sz000001,day,1990-01-01,2099-12-31,120,qfq");
    expect(decodeURIComponent(definition.buildRequest({ symbol: "600519" }).url)).toContain(
      "param=sh600519,",
    );
  });

  it("rejects Beijing symbols and inverted windows", async () => {
    expect(() => tencentSymbol("920000.BJ")).toThrow(/not supported/);
    const definition = endpointOf("cn.equity.daily_tx");
    expect(() => definition.buildRequest({ symbol: "920000.BJ" })).toThrow(/not supported/);
    await expect(
      executeEndpoint(definition, { symbol: "600519.SH", from: "2024-02-01", to: "2024-01-01" }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});

describe("cn.equity.universe_sina (Sina)", () => {
  it("maps vendor-prefixed symbols to exchange suffixes and parses quote fields", async () => {
    const execution = await run("cn.equity.universe_sina", sinaFetch(SINA_NORMAL));
    expect(execution.data).toEqual({
      symbols: [
        { symbol: "600519.SH", name: "贵州茅台", price: 1512.5, changePct: -0.211 },
        { symbol: "000001.SZ", name: "平安银行", price: null, changePct: 0 },
        { symbol: "920000.BJ", name: "安徽凤凰", price: 10.15, changePct: 0.296 },
      ],
    });
  });

  it("returns an empty list for the empty page and for a null body", async () => {
    const empty = await run("cn.equity.universe_sina", sinaFetch([]));
    expect(empty.data).toEqual({ symbols: [] });

    const nullBody = await run("cn.equity.universe_sina", sinaFetch(null));
    expect(nullBody.data).toEqual({ symbols: [] });
  });

  it("derives the exchange from the code when the vendor omits its prefix", async () => {
    const execution = await run(
      "cn.equity.universe_sina",
      sinaFetch([{ code: "600519", name: "贵州茅台", trade: "1512.500", changepercent: 0.1 }]),
    );
    expect((execution.data as { symbols: Array<{ symbol: string }> }).symbols).toEqual([
      { symbol: "600519.SH", name: "贵州茅台", price: 1512.5, changePct: 0.1 },
    ]);
  });

  it("fails as decode_error when a row is missing name", async () => {
    await expect(
      run("cn.equity.universe_sina", sinaFetch([{ symbol: "sh600519", code: "600519" }])),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("builds a paged hs_a request with a Referer", () => {
    const request = endpointOf("cn.equity.universe_sina").buildRequest({ page: 2, pageSize: 50 });
    expect(request.url).toContain("page=2");
    expect(request.url).toContain("num=50");
    expect(request.url).toContain("node=hs_a");
    expect(request.url).toContain("sort=symbol");
    expect(request.headers?.Referer).toBe("https://finance.sina.com.cn/");
  });

  it("rejects a page size beyond the vendor cap at validation time", async () => {
    await expect(
      executeEndpoint(endpointOf("cn.equity.universe_sina"), { page: 1, pageSize: 101 }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});

describe("offline fixtures exercise both parsers through executeEndpoint", () => {
  it("keeps request URL building pure and vendor-shaped", async () => {
    const fetchCalls: string[] = [];
    const recordingFetch: FetchLike = async (url): Promise<FetchResponseLike> => {
      fetchCalls.push(url);
      return jsonResponse(TENCENT_NORMAL);
    };
    await run("cn.equity.daily_tx", recordingFetch);
    expect(fetchCalls[0]).toContain("web.ifzq.gtimg.cn/appstock/app/fqkline/get");
    expect(fetchCalls[0]).toContain("qfq");
  });
});
