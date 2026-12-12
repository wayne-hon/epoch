import { describe, expect, it } from "vitest";
import { jsonResponse } from "../../__tests__/helpers";
import { ENDPOINT_PROVIDERS, type EndpointDefinition } from "../../definition";
import { executeEndpoint } from "../../execute";
import type { FetchLike, FetchResponseLike } from "../../transport";
import { builtinEndpoints } from "..";
import { defaultSseMarginDate } from "../margin.sse";

/**
 * Offline contract tests for the third batch (2026-12-04):
 * `cn.market.hsgt_deal` (Eastmoney datacenter turnover history),
 * `cn.margin.sse` (SSE margin detail, JSONP + compact date) and
 * `cn.equity.announcements` (CNINFO announcement search, POST form).
 *
 * Fixtures are trimmed copies of real responses. The two traps that the live
 * probing found are pinned here: the SSE endpoint only matches a *compact*
 * `detailsDate` (`YYYYMMDD`), and CNINFO's `announcementTime` is Beijing
 * midnight expressed in epoch milliseconds — formatting it as UTC shifts the
 * disclosure date back one day.
 */

/* ------------------------------------------------------------------ */
/* Fixtures and transport doubles                                      */
/* ------------------------------------------------------------------ */

function endpointOf(id: string): EndpointDefinition {
  const definition = builtinEndpoints.find((candidate) => candidate.id === id);
  if (!definition) throw new Error(`missing built-in endpoint ${id}`);
  return definition;
}

async function run(id: string, fetchImpl: FetchLike) {
  const definition = endpointOf(id);
  return executeEndpoint(definition, definition.sampleParams, { fetchImpl });
}

/** Text response for JSONP/plain bodies (the transport contract's `text()`). */
function textResponse(
  text: string,
  contentType = "application/javascript; charset=UTF-8",
): FetchResponseLike {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name) => (name.toLowerCase() === "content-type" ? contentType : null),
    },
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

/** A body that is not JSON/JSONP at all (vendor HTML error page). */
function htmlResponse(
  html = "<!DOCTYPE html><html><body>blocked</body></html>",
): FetchResponseLike {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "text/html" },
    json: async () => {
      throw new SyntaxError(`Unexpected token '<' in ${html.slice(0, 20)}`);
    },
    text: async () => html,
  };
}

/** Record the init passed by `executeEndpoint` (POST method/body assertions). */
function captureFetch(payload: unknown): {
  fetchImpl: FetchLike;
  seen: Array<{ url: string; method?: string; body?: string; headers?: Record<string, string> }>;
} {
  const seen: Array<{
    url: string;
    method?: string;
    body?: string;
    headers?: Record<string, string>;
  }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push({ url, method: init?.method, body: init?.body, headers: init?.headers });
    return jsonResponse(payload);
  };
  return { fetchImpl, seen };
}

/* ------------------------------- HSGT ------------------------------- */

/** Two real-shaped rows of one trading day (different flow aggregates). */
const HSGT_ROWS = [
  {
    MUTUAL_TYPE: "001",
    TRADE_DATE: "2026-12-03 00:00:00",
    FUND_INFLOW: null,
    NET_DEAL_AMT: null,
    QUOTA_BALANCE: null,
    ACCUM_DEAL_AMT: null,
    BUY_AMT: null,
    SELL_AMT: null,
    LEAD_STOCKS_CODE: "600378.SH",
    LEAD_STOCKS_NAME: "昊华科技",
    LS_CHANGE_RATE: 9.99,
    INDEX_CLOSE_PRICE: 3664.02,
    INDEX_CHANGE_RATE: -0.1,
    HOLD_MARKET_CAP: null,
    DEAL_AMT: 101_104.59,
    QUOTA_BALANCE_TEXT: "额度充足",
    DEAL_NUM: 5_257_273,
  },
  {
    MUTUAL_TYPE: "005",
    TRADE_DATE: "2026-12-03 00:00:00",
    FUND_INFLOW: null,
    NET_DEAL_AMT: null,
    QUOTA_BALANCE: null,
    ACCUM_DEAL_AMT: null,
    BUY_AMT: null,
    SELL_AMT: null,
    LEAD_STOCKS_CODE: "002037.SZ",
    LEAD_STOCKS_NAME: "保利联合",
    LS_CHANGE_RATE: 10.01,
    INDEX_CLOSE_PRICE: 3664.02,
    INDEX_CHANGE_RATE: -0.1,
    HOLD_MARKET_CAP: 0,
    DEAL_AMT: 208_828.87,
    QUOTA_BALANCE_TEXT: "额度充足",
    DEAL_NUM: 11_007_714,
  },
  {
    MUTUAL_TYPE: "006",
    TRADE_DATE: "2026-12-03 00:00:00",
    NET_DEAL_AMT: 1_211.99,
    ACCUM_DEAL_AMT: 5_536_434.84,
    BUY_AMT: 36_277.67,
    SELL_AMT: 35_065.68,
    LEAD_STOCKS_CODE: "02617.HK",
    LEAD_STOCKS_NAME: "药捷安康-B",
    LS_CHANGE_RATE: 23.38,
    DEAL_AMT: 71_343.35,
    QUOTA_BALANCE_TEXT: "额度充足",
    DEAL_NUM: 2_005_562,
  },
];

function hsgtPayload(rows: unknown[] = HSGT_ROWS): unknown {
  return { version: "test", result: { pages: 1, count: rows.length, data: rows } };
}

function hsgtFetch(payload: unknown = hsgtPayload()): FetchLike {
  return async () => jsonResponse(payload);
}

/* ----------------------------- SSE margin ---------------------------- */

const SSE_MARGIN_ROWS = [
  {
    ROWNUM_: null,
    opDate: "20261202",
    rqchl: 1_425_600,
    rqmcl: 300_500,
    rqyl: 33_789_640,
    rqylje: null,
    rw: null,
    rzche: 63_285_169,
    rzmre: 116_596_119,
    rzrqjyzl: null,
    rzye: 1_523_800_208,
    securityAbbr: "50ETF",
    stockCode: "510050",
  },
  {
    ROWNUM_: null,
    opDate: "20261202",
    rqchl: 400,
    rqmcl: 500,
    rqyl: 10_000,
    rqylje: null,
    rw: null,
    rzche: 9_000_000,
    rzmre: 10_000_000,
    rzrqjyzl: null,
    rzye: 1_000_000_000,
    securityAbbr: "贵州茅台",
    stockCode: "600519",
  },
];

function sseMarginPayload(
  options: {
    data?: unknown[];
    total?: number;
    pageNo?: number;
    pageCount?: number;
    detailsDate?: string;
  } = {},
): string {
  const payload = {
    actionErrors: [],
    jsonCallBack: "cb",
    tabType: "mxtype",
    detailsDate: options.detailsDate ?? "20261202",
    pageHelp: {
      beginPage: 1,
      cacheSize: 1,
      pageNo: options.pageNo ?? 1,
      pageCount: options.pageCount ?? 1,
      pageSize: 20,
      total: options.total ?? (options.data ?? SSE_MARGIN_ROWS).length,
      data: options.data ?? SSE_MARGIN_ROWS,
    },
    result: [],
  };
  return `cb(${JSON.stringify(payload)});`;
}

function sseMarginFetch(body: string): FetchLike {
  return async () => textResponse(body);
}

/* ------------------------------ CNINFO ------------------------------- */

const CNINFO_ROW = {
  id: null,
  secCode: "600519",
  secName: "贵州茅台",
  orgId: "gssh0600519",
  announcementId: "1222168020",
  announcementTitle: "贵州茅台关于实施2024年中期权益分派后调整回购股份价格上限的公告",
  announcementTime: 1_735_315_200_000, // 2024-12-27T16:00:00Z = 2024-12-28 00:00 +08
  adjunctUrl: "finalpage/2024-12-28/1222168020.PDF",
  adjunctType: "PDF",
  announcementTypeName: null,
};

function cninfoPayload(announcements: unknown[] | null, total = 1): unknown {
  return {
    classifiedAnnouncements: null,
    totalSecurities: 0,
    totalAnnouncement: total,
    totalRecordNum: total,
    announcements,
  };
}

const CNINFO_SAMPLE = {
  symbol: "600519.SH",
  orgId: "gssh0600519",
  from: "2024-01-01",
  to: "2024-12-31",
  pageSize: 5,
  page: 1,
};

async function runCninfo(fetchImpl: FetchLike) {
  return executeEndpoint(endpointOf("cn.equity.announcements"), CNINFO_SAMPLE, { fetchImpl });
}

/* ------------------------------------------------------------------ */
/* Catalog contract                                                    */
/* ------------------------------------------------------------------ */

describe("third-batch catalog registration", () => {
  it("registers the three new ids with honest providers and cheap rate limits", () => {
    const ids = builtinEndpoints.map((definition) => definition.id);
    expect(ids).toEqual(
      expect.arrayContaining(["cn.market.hsgt_deal", "cn.margin.sse", "cn.equity.announcements"]),
    );

    const hsgt = endpointOf("cn.market.hsgt_deal");
    expect(hsgt.provider).toBe("eastmoney");
    expect(hsgt.category).toBe("market");
    expect(hsgt.rateLimitClass).toBe("none");
    expect(hsgt.cacheTtlSec).toBe(300);
    expect(hsgt.tier).toBe("certified");

    const margin = endpointOf("cn.margin.sse");
    expect(margin.provider).toBe("sse");
    expect(margin.category).toBe("market");
    expect(margin.rateLimitClass).toBe("none");
    expect(margin.cacheTtlSec).toBe(600);
    expect(margin.tier).toBe("certified");

    const announcements = endpointOf("cn.equity.announcements");
    // CNINFO is its own provider, not an alias of an exchange.
    expect(ENDPOINT_PROVIDERS).toContain("cninfo");
    expect(announcements.provider).toBe("cninfo");
    expect(announcements.category).toBe("equity");
    expect(announcements.rateLimitClass).toBe("none");
    expect(announcements.cacheTtlSec).toBe(60);
    expect(announcements.tier).toBe("certified");
  });
});

/* ------------------------------------------------------------------ */
/* cn.market.hsgt_deal                                                 */
/* ------------------------------------------------------------------ */

describe("cn.market.hsgt_deal", () => {
  it("builds the datacenter request with the documented sort and paging", () => {
    const request = endpointOf("cn.market.hsgt_deal").buildRequest({ pageSize: 5, page: 2 });
    const url = new URL(request.url);
    expect(url.origin).toBe("https://datacenter-web.eastmoney.com");
    expect(url.pathname).toBe("/api/data/v1/get");
    expect(url.searchParams.get("reportName")).toBe("RPT_MUTUAL_DEAL_HISTORY");
    expect(url.searchParams.get("columns")).toBe("ALL");
    expect(url.searchParams.get("pageNumber")).toBe("2");
    expect(url.searchParams.get("pageSize")).toBe("5");
    expect(url.searchParams.get("sortColumns")).toBe("TRADE_DATE");
    expect(url.searchParams.get("sortTypes")).toBe("-1");
    expect(url.searchParams.get("filter")).toBeNull();
    expect(request.headers?.Referer).toBe("https://data.eastmoney.com/");
  });

  it("can restrict the sweep to one flow aggregate (northbound = 005)", () => {
    const request = endpointOf("cn.market.hsgt_deal").buildRequest({ mutualType: "005" });
    const filter = new URL(request.url).searchParams.get("filter");
    expect(filter).toBe('(MUTUAL_TYPE="005")');
  });

  it("normalises northbound turnover and southbound flows with type labels", async () => {
    const execution = await run("cn.market.hsgt_deal", hsgtFetch());
    expect(execution.httpStatus).toBe(200);
    expect(execution.data).toEqual({
      rows: [
        {
          date: "2026-12-03",
          mutualType: "001",
          mutualTypeName: "沪股通",
          netBuy: null,
          buyAmount: null,
          sellAmount: null,
          dealAmount: 101_104.59,
          dealCount: 5_257_273,
          accumNetBuy: null,
          leadStockSymbol: "600378.SH",
          leadStockName: "昊华科技",
          leadStockChangePct: 9.99,
          quotaText: "额度充足",
        },
        {
          date: "2026-12-03",
          mutualType: "005",
          mutualTypeName: "北向资金",
          netBuy: null,
          buyAmount: null,
          sellAmount: null,
          dealAmount: 208_828.87,
          dealCount: 11_007_714,
          accumNetBuy: null,
          leadStockSymbol: "002037.SZ",
          leadStockName: "保利联合",
          leadStockChangePct: 10.01,
          quotaText: "额度充足",
        },
        {
          date: "2026-12-03",
          mutualType: "006",
          mutualTypeName: "南向资金",
          netBuy: 1_211.99,
          buyAmount: 36_277.67,
          sellAmount: 35_065.68,
          dealAmount: 71_343.35,
          dealCount: 2_005_562,
          accumNetBuy: 5_536_434.84,
          leadStockSymbol: "02617.HK",
          leadStockName: "药捷安康-B",
          leadStockChangePct: 23.38,
          quotaText: "额度充足",
        },
      ],
    });
  });

  it("maps a null result (no data for the window) to an empty row list", async () => {
    const execution = await run("cn.market.hsgt_deal", hsgtFetch({ result: null }));
    expect(execution.data).toEqual({ rows: [] });
  });

  it("maps an empty data array to an empty row list", async () => {
    const execution = await run("cn.market.hsgt_deal", hsgtFetch(hsgtPayload([])));
    expect(execution.data).toEqual({ rows: [] });
  });

  it("fails as decode_error on an unknown MUTUAL_TYPE or unusable date", async () => {
    const unknownType = HSGT_ROWS.map((row) => ({ ...row, MUTUAL_TYPE: "999" }));
    await expect(
      run("cn.market.hsgt_deal", hsgtFetch(hsgtPayload(unknownType))),
    ).rejects.toMatchObject({ code: "decode_error" });
    const badDate = HSGT_ROWS.map((row) => ({ ...row, TRADE_DATE: "not-a-date" }));
    await expect(run("cn.market.hsgt_deal", hsgtFetch(hsgtPayload(badDate)))).rejects.toMatchObject(
      {
        code: "decode_error",
      },
    );
  });

  it("fails as decode_error when the vendor answers HTML instead of JSON", async () => {
    await expect(run("cn.market.hsgt_deal", async () => htmlResponse())).rejects.toMatchObject({
      code: "decode_error",
    });
  });
});

/* ------------------------------------------------------------------ */
/* cn.margin.sse                                                       */
/* ------------------------------------------------------------------ */

describe("cn.margin.sse", () => {
  it("always sends the compact YYYYMMDD detailsDate (dashed silently matches nothing)", () => {
    const request = endpointOf("cn.margin.sse").buildRequest({
      date: "2026-12-02",
      pageSize: 20,
      page: 1,
    });
    const url = new URL(request.url);
    expect(url.origin).toBe("https://query.sse.com.cn");
    expect(url.searchParams.get("tabType")).toBe("mxtype");
    expect(url.searchParams.get("detailsDate")).toBe("20261202");
    expect(request.url).not.toContain("detailsDate=2026-12-02");
    expect(url.searchParams.get("pageHelp.pageSize")).toBe("20");
    expect(url.searchParams.get("pageHelp.pageNo")).toBe("1");
    expect(url.searchParams.get("pageHelp.beginPage")).toBe("1");
    expect(request.headers?.Referer).toBe("https://www.sse.com.cn/");
  });

  it("follows the pageHelp page number for pagination", () => {
    const request = endpointOf("cn.margin.sse").buildRequest({ date: "2026-12-02", page: 2 });
    const url = new URL(request.url);
    expect(url.searchParams.get("pageHelp.pageNo")).toBe("2");
    expect(url.searchParams.get("pageHelp.beginPage")).toBe("2");
    expect(url.searchParams.get("pageHelp.endPage")).toBe("2");
  });

  it("defaults to the previous Shanghai calendar day as a compact date", () => {
    // 2026-12-04T00:18+08 → previous calendar day 2026-12-03.
    expect(defaultSseMarginDate(new Date("2026-12-03T16:18:00.000Z"))).toBe("2026-12-03");
    // Crossing the UTC day boundary must not change the Shanghai answer:
    // 15:59Z is still 23:59 on 2026-12-03 in Shanghai, so T-1 is 2026-12-02.
    expect(defaultSseMarginDate(new Date("2026-12-03T15:59:00.000Z"))).toBe("2026-12-02");
    expect(defaultSseMarginDate(new Date("2026-12-03T16:00:00.000Z"))).toBe("2026-12-03");
    const request = endpointOf("cn.margin.sse").buildRequest({});
    expect(new URL(request.url).searchParams.get("detailsDate")).toMatch(/^\d{8}$/);
  });

  it("unwraps the JSONP body and normalises raw 元/股 fields", async () => {
    const execution = await run("cn.margin.sse", sseMarginFetch(sseMarginPayload()));
    expect(execution.httpStatus).toBe(200);
    expect(execution.data).toEqual({
      date: "2026-12-02",
      total: 2,
      page: 1,
      pageCount: 1,
      rows: [
        {
          symbol: "510050.SH",
          name: "50ETF",
          financingBalance: 1_523_800_208,
          financingBuy: 116_596_119,
          financingRepay: 63_285_169,
          shortBalanceVolume: 33_789_640,
          shortSellVolume: 300_500,
          shortRepayVolume: 1_425_600,
        },
        {
          symbol: "600519.SH",
          name: "贵州茅台",
          financingBalance: 1_000_000_000,
          financingBuy: 10_000_000,
          financingRepay: 9_000_000,
          shortBalanceVolume: 10_000,
          shortSellVolume: 500,
          shortRepayVolume: 400,
        },
      ],
    });
  });

  it("returns a dated empty page for a non-trading / unpublished day", async () => {
    const execution = await run(
      "cn.margin.sse",
      sseMarginFetch(
        sseMarginPayload({ data: [], total: 0, pageCount: 0, detailsDate: "20261128" }),
      ),
    );
    expect(execution.data).toEqual({
      date: "2026-11-28",
      total: 0,
      page: 1,
      pageCount: 0,
      rows: [],
    });
  });

  it("keeps total/pageCount for a day that needs more than one 2,000-row page", async () => {
    const execution = await run(
      "cn.margin.sse",
      sseMarginFetch(
        sseMarginPayload({ data: SSE_MARGIN_ROWS, total: 2_020, pageNo: 2, pageCount: 2 }),
      ),
    );
    expect(execution.data).toMatchObject({ total: 2_020, page: 2, pageCount: 2 });
  });

  it("fails as decode_error when detailsDate is dashed or the body is HTML", async () => {
    await expect(
      run("cn.margin.sse", sseMarginFetch(sseMarginPayload({ detailsDate: "2026-12-02" }))),
    ).rejects.toMatchObject({ code: "decode_error" });
    await expect(run("cn.margin.sse", async () => htmlResponse())).rejects.toMatchObject({
      code: "decode_error",
    });
  });

  it("rejects a row without a usable stockCode", async () => {
    const broken = [{ ...SSE_MARGIN_ROWS[0], stockCode: "12345" }];
    await expect(
      run("cn.margin.sse", sseMarginFetch(sseMarginPayload({ data: broken, total: 1 }))),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("rejects pageSize above the vendor's 2,000-row cap and invalid dates", async () => {
    await expect(
      executeEndpoint(
        endpointOf("cn.margin.sse"),
        { date: "2026-12-02", pageSize: 2_001 },
        { fetchImpl: sseMarginFetch(sseMarginPayload()) },
      ),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await expect(
      executeEndpoint(
        endpointOf("cn.margin.sse"),
        { date: "2026-13-02" },
        { fetchImpl: sseMarginFetch(sseMarginPayload()) },
      ),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});

/* ------------------------------------------------------------------ */
/* cn.equity.announcements                                             */
/* ------------------------------------------------------------------ */

describe("cn.equity.announcements", () => {
  it("builds a form-encoded POST with stock=<code>,<orgId> and plate from symbol", () => {
    const request = endpointOf("cn.equity.announcements").buildRequest(CNINFO_SAMPLE);
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://www.cninfo.com.cn/new/hisAnnouncement/query");
    expect(request.headers?.["Content-Type"]).toContain("application/x-www-form-urlencoded");
    expect(request.headers?.Referer).toBe("https://www.cninfo.com.cn/");
    const form = new URLSearchParams(request.body ?? "");
    expect(form.get("pageNum")).toBe("1");
    expect(form.get("pageSize")).toBe("5");
    expect(form.get("column")).toBe("szse");
    expect(form.get("tabName")).toBe("fulltext");
    expect(form.get("plate")).toBe("sh");
    expect(form.get("stock")).toBe("600519,gssh0600519");
    expect(form.get("seDate")).toBe("2024-01-01~2024-12-31");
  });

  it("maps symbol suffixes to the vendor plate (SZ/BJ included)", () => {
    const plate = (symbol: string) =>
      new URLSearchParams(
        endpointOf("cn.equity.announcements").buildRequest({
          ...CNINFO_SAMPLE,
          symbol,
        }).body ?? "",
      ).get("plate");
    expect(plate("000001.SZ")).toBe("sz");
    expect(plate("920000.BJ")).toBe("bj");
    // A bare Shanghai code resolves by its prefix.
    expect(plate("600519")).toBe("sh");
  });

  it("propagates method/body through executeEndpoint (POST plumbing)", async () => {
    const { fetchImpl, seen } = captureFetch(cninfoPayload([CNINFO_ROW]));
    const execution = await runCninfo(fetchImpl);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.body).toContain("stock=600519%2Cgssh0600519");
    expect(execution.httpStatus).toBe(200);
    expect(execution.data).toMatchObject({ total: 1 });
  });

  it("normalises the announcement list and converts Beijing midnight correctly", async () => {
    const { fetchImpl } = captureFetch(cninfoPayload([CNINFO_ROW]));
    const execution = await runCninfo(fetchImpl);
    expect(execution.data).toEqual({
      total: 1,
      announcements: [
        {
          title: "贵州茅台关于实施2024年中期权益分派后调整回购股份价格上限的公告",
          // 1735315200000 is 2024-12-27T16:00Z = 2024-12-28 00:00 +08:00.
          publishedAt: "2024-12-28",
          url: "https://static.cninfo.com.cn/finalpage/2024-12-28/1222168020.PDF",
          announcementId: "1222168020",
          secName: "贵州茅台",
        },
      ],
    });
  });

  it("maps a null announcement list (no match / page past the end) to []", async () => {
    const noMatch = await runCninfo(captureFetch(cninfoPayload(null, 0)).fetchImpl);
    expect(noMatch.data).toEqual({ total: 0, announcements: [] });
    const pastEnd = await runCninfo(captureFetch(cninfoPayload(null, 68)).fetchImpl);
    expect(pastEnd.data).toEqual({ total: 68, announcements: [] });
  });

  it("omits an untrusted or missing attachment URL instead of inventing one", async () => {
    const direct = endpointOf("cn.equity.announcements");
    const parse = direct.parse as (raw: unknown) => {
      announcements: Array<{ url: string | null }>;
    };
    const withUrl = (adjunctUrl: unknown) =>
      parse(cninfoPayload([{ ...CNINFO_ROW, adjunctUrl }])).announcements[0]?.url;
    expect(withUrl("finalpage/2024-12-28/1222168020.PDF")).toBe(
      "https://static.cninfo.com.cn/finalpage/2024-12-28/1222168020.PDF",
    );
    expect(withUrl(null)).toBeNull();
    expect(withUrl("")).toBeNull();
    expect(withUrl("javascript:alert(1)")).toBeNull();
    expect(withUrl("https://evil.example.com/finalpage/x.PDF")).toBeNull();
    expect(withUrl("https://static.cninfo.com.cn/finalpage/x.PDF")).toBe(
      "https://static.cninfo.com.cn/finalpage/x.PDF",
    );
  });

  it("fails as decode_error on an HTML body or a row without a title", async () => {
    await expect(runCninfo(async () => htmlResponse())).rejects.toMatchObject({
      code: "decode_error",
    });
    const broken = cninfoPayload([{ ...CNINFO_ROW, announcementTitle: "", shortTitle: "" }]);
    await expect(runCninfo(captureFetch(broken).fetchImpl)).rejects.toMatchObject({
      code: "decode_error",
    });
  });

  it("rejects a reversed date window, an invalid orgId or a bad symbol before any request", async () => {
    const definition = endpointOf("cn.equity.announcements");
    const fetchImpl = captureFetch(cninfoPayload([CNINFO_ROW])).fetchImpl;
    await expect(
      executeEndpoint(
        definition,
        { ...CNINFO_SAMPLE, from: "2024-12-31", to: "2024-01-01" },
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await expect(
      executeEndpoint(definition, { ...CNINFO_SAMPLE, orgId: "bad org!" }, { fetchImpl }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await expect(
      executeEndpoint(definition, { ...CNINFO_SAMPLE, symbol: "60051" }, { fetchImpl }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});
