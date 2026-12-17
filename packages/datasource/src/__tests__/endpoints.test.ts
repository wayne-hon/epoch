import { describe, expect, it } from "vitest";
import { ENDPOINT_ID_PATTERN, type EndpointDefinition } from "../definition";
import { builtinEndpoints, registerBuiltinEndpoints } from "../endpoints";
import { isSupplemental } from "../endpoints/biying-manifest";
import { createBiyingBseEndpoints } from "../endpoints/cn.bse-biying";
import {
  BIYING_ALL_QUOTE_ENDPOINT_ID,
  createBiyingAllQuoteEndpoint,
  parseBiyingAllQuoteRow,
  parseBiyingAllQuotes,
} from "../endpoints/cn.quote-all-biying";
import {
  BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID,
  createBiyingIndustryMembersEndpoint,
} from "../endpoints/cn.sector-members-biying";
import {
  BIYING_INDUSTRY_TREE_ENDPOINT_ID,
  createBiyingIndustryTreeEndpoint,
} from "../endpoints/cn.sector-tree-biying";
import {
  BIYING_DAILY_ENDPOINT_ID,
  createBiyingDailyEndpoint,
} from "../endpoints/equity.daily-biying";
import { createFuyaoDailyEndpoint } from "../endpoints/equity.daily-fuyao";
import { createTushareDailyEndpoint, TUSHARE_DAILY_URL } from "../endpoints/equity.daily-tushare";
import {
  BIYING_DEPTH_ENDPOINT_ID,
  createBiyingDepthEndpoint,
} from "../endpoints/equity.depth-biying";
import {
  BIYING_EXTENDED_BARS,
  createBiyingExtendedBarsEndpoint,
} from "../endpoints/equity.extended-bars-biying";
import { createBiyingFundamentalEndpoints } from "../endpoints/equity.fundamentals-biying";
import { createBiyingIndicatorEndpoint } from "../endpoints/equity.indicator-biying";
import {
  BIYING_MINUTE_BARS_ENDPOINT_ID,
  createBiyingMinuteBarsEndpoint,
} from "../endpoints/equity.minute-bars-biying";
import { createBiyingMoneyflowEndpoint } from "../endpoints/equity.moneyflow-biying";
import {
  BIYING_POOLS_ENDPOINT_ID,
  createBiyingPoolsEndpoint,
} from "../endpoints/equity.pools-biying";
import {
  BIYING_QUOTE_ENDPOINT_ID,
  createBiyingQuoteEndpoint,
} from "../endpoints/equity.quote-biying";
import { createFuyaoQuoteEndpoint } from "../endpoints/equity.quote-fuyao";
import { createBiyingRealtimeEndpoint } from "../endpoints/equity.realtime-biying";
import {
  BIYING_SECTORS_ENDPOINT_ID,
  createBiyingSectorsEndpoint,
} from "../endpoints/equity.sectors-biying";
import {
  BIYING_STOPPRICE_ENDPOINT_ID,
  createBiyingStoppriceEndpoint,
} from "../endpoints/equity.stopprice-biying";
import {
  BIYING_TICKS_ENDPOINT_ID,
  createBiyingTicksEndpoint,
} from "../endpoints/equity.ticks-biying";
import {
  BIYING_UNIVERSE_ENDPOINT_ID,
  createBiyingUniverseEndpoint,
} from "../endpoints/equity.universe-biying";
import {
  BIYING_INDEX_DAILY_ENDPOINT_ID,
  createBiyingIndexDailyEndpoint,
} from "../endpoints/index.daily-biying";
import {
  BIYING_INDEX_QUOTE_ENDPOINT_ID,
  createBiyingIndexQuoteEndpoint,
} from "../endpoints/index.quote-biying";
import { BIYING_LHB_ENDPOINT_ID, createBiyingLhbEndpoint } from "../endpoints/market.lhb-biying";
import { createBiyingLhbRankEndpoints } from "../endpoints/market.lhb-rank-biying";
import {
  BIYING_NEW_LISTINGS_ENDPOINT_ID,
  createBiyingNewListingsEndpoint,
} from "../endpoints/market.new-listings-biying";
import { BIYING_TIPS_ENDPOINT_ID, createBiyingTipsEndpoint } from "../endpoints/market.tips-biying";
import {
  BIYING_BATCH_QUOTE_ENDPOINT_ID,
  createBiyingBatchQuoteEndpoint,
} from "../endpoints/quote.batch-biying";
import { DatasourceError } from "../errors";
import { executeEndpoint } from "../execute";
import { probeAll, summariseProbes } from "../probe";
import { EndpointRegistry } from "../registry";
import type { FetchLike, FetchResponseLike } from "../transport";
import { jsonResponse, stubFetch } from "./helpers";

/**
 * Offline contract tests for the first real interfaces.
 *
 * Every fixture is a trimmed copy of a real 2026-12-03 response (only the rows
 * needed to prove the mapping), so CI exercises the parser without a network
 * call. Tier assertions pin the measured outcome: Eastmoney's endpoints must
 * stay `blocked` until a live probe can promote them.
 */

const SZSE_MONTH_LIST = {
  data: [
    { zrxh: 7, jybz: "0", jyrq: "2025-11-01" },
    { zrxh: 1, jybz: "0", jyrq: "2025-11-02" },
    { zrxh: 2, jybz: "1", jyrq: "2025-11-03" },
    { zrxh: 3, jybz: "1", jyrq: "2025-11-04" },
  ],
};

const SZSE_LHB = [
  {
    metadata: {
      catalogid: "1842_xxpl",
      tabkey: "tab1",
      pageno: 1,
      pagecount: 4,
      recordcount: 40,
      conditions: [
        { name: "txtStart", defaultValue: "2025-11-20" },
        { name: "txtEnd", defaultValue: "2025-11-20" },
      ],
    },
    data: [
      {
        dqrq: "2025-11-20",
        zqdm: "000017",
        zqjc: "深中华A",
        cjje: "8.60",
        cjsl: "10,995.68",
        plyy: "异常期间价格涨幅偏离值累计达到12.16%",
        bz: "<a href='javascript:void(0);'>查看详情</a>",
      },
      {
        dqrq: "2025-11-20",
        zqdm: "000407",
        zqjc: "胜利股份",
        cjje: "16.34",
        cjsl: "29,172.78",
        plyy: "日价格振幅达到18.23%",
        bz: "",
      },
    ],
    error: null,
  },
];

const SSE_PUBLIC_FILE = {
  actionErrors: [],
  dateTx: "2025-11-20",
  fileContents: [
    "            上海证券交易所每日交易信息",
    "",
    "交易日期:2025年11月20日",
    "",
    "一、有价格涨跌幅限制的日收盘价格涨幅偏离值达到7%的前五只证券:",
    " 1、A股",
    "        证券代码      证券简称      偏离值%        成交量        成交金额(万元)",
    "    (1)  600881      亚泰集团      10.50%       215150438           46165.52",
    "    (2)  601279      英利汽车      10.49%        39619917           22878.52",
    "",
    "      证券代码: 600881                                                    证券简称: 亚泰集团",
    "      买入营业部名称:                                                                      累计买入金额(元):",
    "  (1) 国泰海通证券股份有限公司成都北一环路证券营业部                                             30779426.00",
  ],
};

const EASTMONEY_CLIST = {
  rc: 0,
  rt: 6,
  data: {
    total: 5_427,
    diff: [
      { f12: "600519", f14: "贵州茅台", f2: 1_512.5, f20: 1_900_000_000_000 },
      { f12: "000001", f14: "平安银行", f2: "-", f20: "-" },
    ],
  },
};

const EASTMONEY_KLINE = {
  rc: 0,
  data: {
    code: "600519",
    market: 1,
    name: "贵州茅台",
    klines: [
      "2024-12-26,1520.00,1526.00,1530.00,1510.00,31200,4760000000,1.32",
      "2024-12-27,1526.00,1531.00,1535.00,1520.00,29800,4550000000,0.99",
    ],
  },
};

/** Tencent `fqkline` fixture: rows are date-open-close-high-low-volume(手). */
const TENCENT_KLINE = {
  code: 0,
  data: {
    sh600519: {
      qfqday: [
        ["2024-01-02", "1580.661", "1550.671", "1583.851", "1543.761", "32156.000"],
        ["2024-01-03", "1550.000", "1540.000", "1560.000", "1530.000", "30000.000"],
      ],
    },
  },
};

/** Sina `getHQNodeData` fixture: a bare array with exchange-prefixed symbols. */
const SINA_UNIVERSE = [
  {
    symbol: "sh600519",
    code: "600519",
    name: "贵州茅台",
    trade: "1512.500",
    changepercent: -0.211,
  },
  { symbol: "sz000001", code: "000001", name: "平安银行", trade: "-", changepercent: 0 },
];

/** OLE2/BIFF header prefix (`D0 CF 11 E0`) followed by padding. */
const XLS_BYTES = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00];

/** OLE2 workbook that embeds its own `000300indicator.xls` document name. */
const CSI_INDICATOR_BYTES = [
  ...XLS_BYTES,
  ...Array.from("000300indicator.xls", (character) => character.charCodeAt(0)),
  ...Array.from({ length: 32 }, () => 0),
];

/** Sina `hq_str` line: 0 name, 1 open, 2 prevClose, 3 price, 4 high, 5 low, 8 volume, 9 amount, 30 date, 31 time. */
function sinaQuoteLine(): string {
  const cells = Array.from({ length: 33 }, () => "0");
  cells[0] = "贵州茅台";
  cells[1] = "1477.020";
  cells[2] = "1481.780";
  cells[3] = "1485.000";
  cells[4] = "1490.000";
  cells[5] = "1470.000";
  cells[8] = "2983443";
  cells[9] = "4431234567.000";
  cells[30] = "2026-12-03";
  cells[31] = "15:00:00";
  return `var hq_str_sh600519="${cells.join(",")}";`;
}

/** Tencent quote line: 1 name, 3 price, 4 prevClose, 5 open, 33 high, 34 low. */
function tencentIndexQuoteLine(): string {
  const cells = Array.from({ length: 35 }, () => "0");
  cells[0] = "1";
  cells[1] = "沪深300";
  cells[2] = "000300";
  cells[3] = "4059.93";
  cells[4] = "4076.09";
  cells[5] = "4058.42";
  cells[33] = "4075.64";
  cells[34] = "4045.48";
  return `v_sh000300="${cells.join("~")}";`;
}

/** SZSE margin totals: one tab, one aggregate row (亿元 / 亿股). */
const SZSE_MARGIN = [
  {
    metadata: {
      catalogid: "1837_xxpl",
      subname: "2026-12-02",
      conditions: [{ name: "txtDate", defaultValue: "2026-12-02" }],
    },
    data: [
      {
        jrrzmr: "958.75",
        jrrzye: "10445.47",
        jrrjmc: "1.23",
        jrrjyl: "2.34",
        jrrjye: "111.69",
        jrrzrjye: "10557.16",
      },
    ],
    error: null,
  },
];

/** Sina `getKLineData` rows: numeric strings; volume is already 股. */
const SINA_KLINE = [
  {
    day: "2026-12-02",
    open: "1481.780",
    high: "1490.000",
    low: "1470.000",
    close: "1485.000",
    volume: "2983443",
  },
  {
    day: "2026-12-03",
    open: "1485.000",
    high: "1489.000",
    low: "1478.000",
    close: "1482.000",
    volume: "2100000",
  },
];

/**
 * Third batch (2026-12-04) fixtures for the offline probe sweep: real-shaped
 * payloads only, trimmed to two rows. Detailed parser contracts live in
 * `src/endpoints/__tests__/third-batch.test.ts`.
 */
const HSGT_DEAL = {
  result: {
    pages: 1,
    count: 2,
    data: [
      {
        MUTUAL_TYPE: "005",
        TRADE_DATE: "2026-12-03 00:00:00",
        NET_DEAL_AMT: null,
        DEAL_AMT: 208_828.87,
        DEAL_NUM: 11_007_714,
        LEAD_STOCKS_CODE: "002037.SZ",
        LEAD_STOCKS_NAME: "保利联合",
        LS_CHANGE_RATE: 10.01,
        QUOTA_BALANCE_TEXT: "额度充足",
      },
      {
        MUTUAL_TYPE: "006",
        TRADE_DATE: "2026-12-03 00:00:00",
        NET_DEAL_AMT: 1_211.99,
        BUY_AMT: 36_277.67,
        SELL_AMT: 35_065.68,
        DEAL_AMT: 71_343.35,
        ACCUM_DEAL_AMT: 5_536_434.84,
        DEAL_NUM: 2_005_562,
        LEAD_STOCKS_CODE: "02617.HK",
        LEAD_STOCKS_NAME: "药捷安康-B",
        LS_CHANGE_RATE: 23.38,
        QUOTA_BALANCE_TEXT: "额度充足",
      },
    ],
  },
};

const SSE_MARGIN = `cb(${JSON.stringify({
  detailsDate: "20261202",
  tabType: "mxtype",
  pageHelp: {
    pageNo: 1,
    pageSize: 20,
    pageCount: 1,
    total: 2,
    data: [
      {
        opDate: "20261202",
        stockCode: "510050",
        securityAbbr: "50ETF",
        rzye: 1_523_800_208,
        rzmre: 116_596_119,
        rzche: 63_285_169,
        rqyl: 33_789_640,
        rqmcl: 300_500,
        rqchl: 1_425_600,
        rqylje: null,
      },
      {
        opDate: "20261202",
        stockCode: "600519",
        securityAbbr: "贵州茅台",
        rzye: 1_000_000_000,
        rzmre: 10_000_000,
        rzche: 9_000_000,
        rqyl: 10_000,
        rqmcl: 500,
        rqchl: 400,
        rqylje: null,
      },
    ],
  },
})});`;

const CNINFO_ANNOUNCEMENTS = {
  totalRecordNum: 2,
  announcements: [
    {
      secCode: "600519",
      secName: "贵州茅台",
      orgId: "gssh0600519",
      announcementId: "1222168020",
      announcementTitle: "贵州茅台关于实施2024年中期权益分派后调整回购股份价格上限的公告",
      announcementTime: 1_735_315_200_000,
      adjunctUrl: "finalpage/2024-12-28/1222168020.PDF",
    },
    {
      secCode: "600519",
      secName: "贵州茅台",
      orgId: "gssh0600519",
      announcementId: "1222168019",
      announcementTitle: "贵州茅台关于以集中竞价交易方式回购公司股份的回购报告书",
      announcementTime: 1_735_315_200_000,
      adjunctUrl: "finalpage/2024-12-28/1222168019.PDF",
    },
  ],
};

/**
 * Fifth batch (2026-12-04) fixtures for the offline probe sweep: today's
 * intraday series (Eastmoney `trends2` primary + its Tencent spare) and Sina
 * minute bars. Detailed parser contracts live in
 * `src/endpoints/__tests__/intraday-minute-bars.test.ts`.
 */
const EM_INTRADAY = {
  rc: 0,
  data: {
    code: "600519",
    market: 1,
    name: "贵州茅台",
    preClose: 1481.78,
    trends: [
      "2026-12-03 09:30,1477.02,1477.02,1477.02,1477.02,163,24075426.00,1477.020",
      "2026-12-03 09:31,1477.88,1478.42,1481.78,1476.30,673,99528308.00,1478.036",
    ],
  },
};

const TX_INTRADAY = {
  code: 0,
  msg: "",
  data: {
    sh600519: {
      data: {
        date: "20261203",
        data: ["0930 1477.02 163 24075426.00", "0931 1478.42 836 123563827.02"],
      },
      qt: { v_ff_sh600519: [], sh600519: ["1", "贵州茅台", "600519", "1485.00", "1481.78"] },
    },
  },
};

const SINA_MINUTE_BARS = [
  {
    day: "2026-12-03 09:30:00",
    open: "1477.020",
    high: "1477.020",
    low: "1476.000",
    close: "1477.020",
    volume: "16300",
    amount: "24075426.0000",
  },
  {
    day: "2026-12-03 09:35:00",
    open: "1477.020",
    high: "1478.000",
    low: "1476.500",
    close: "1477.500",
    volume: "104850",
    amount: "150627346.0625",
  },
];

/** Far-shaped Sina US daily rows (bare array, single-letter string cells). */
const SINA_US_DAILY = [
  { d: "2026-12-02", o: "352.07", h: "352.31", l: "349.10", c: "351.19", v: "38480740", a: "0" },
  { d: "2026-12-03", o: "351.19", h: "354.00", l: "350.20", c: "352.90", v: "29100000", a: "0" },
];

/** Sina `gb_aapl` quote line (name, price, changePct, datetime, change, open…). */
function sinaUsQuoteLine(): string {
  const cells = Array.from({ length: 37 }, () => "0.00");
  cells[0] = "苹果";
  cells[1] = "345.8700";
  cells[2] = "-0.28";
  cells[3] = "2026-12-05 09:16:07";
  cells[4] = "-0.9800";
  cells[5] = "349.7600";
  cells[6] = "350.9199";
  cells[7] = "344.2700";
  cells[10] = "34402410";
  cells[11] = "46220228";
  cells[12] = "5026245788685";
  cells[13] = "9.01";
  cells[14] = "38.390000";
  return `var hq_str_gb_aapl="${cells.join(",")}";`;
}

/** Sina `hk00700` quote line (english, chinese, open, prevClose, high, low, price…). */
const SINA_HK_QUOTE =
  'var hq_str_hk00700="TENCENT,腾讯控股,339.000,341.800,346.000,334.200,334.600,-7.200,-2.106,339.39999,339.39999,6066780415,17949068,0.000,0.000,631.641,333.000,2026/12/04,16:06";';

/** Tencent `hkfqkline` fixture: rows are date-open-close-high-low-volume(股). */
const TENCENT_HK_DAILY = {
  code: 0,
  msg: "",
  data: {
    hk00700: {
      qfqday: [
        ["2026-12-02", "347.200", "345.400", "351.400", "339.000", "18350000.000"],
        ["2026-12-03", "345.400", "349.200", "350.000", "344.800", "15200000.000"],
      ],
    },
  },
};

/** GBK-declared text body; no `arrayBuffer`, so `readCharsetText` falls back to `text()`. */
function textResponse(text: string, contentType = "text/html; charset=GBK"): FetchResponseLike {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? contentType : null),
    },
    json: async () => null,
    text: async () => text,
  };
}

function binaryResponse(bytes: number[], contentType = "application/vnd.ms-excel") {
  const buffer = new Uint8Array(bytes).buffer;
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? contentType : null),
    },
    json: async () => null,
    text: async () => "",
    arrayBuffer: async () => buffer,
  } satisfies FetchResponseLike;
}

/** JSON response that also echoes the request URL (a real `Response.url` stand-in). */
function jsonResponseWithUrl(payload: unknown, url: string): FetchResponseLike {
  return { ...jsonResponse(payload), url } as FetchResponseLike;
}

/** Stub transport that answers by endpoint id, keyed off the request URL. */
function catalogFetch(fixtures: Record<string, unknown>): FetchLike {
  return async (url): Promise<FetchResponseLike> => {
    if (url.includes("monthList")) return jsonResponse(fixtures.calendar);
    // SZSE margin shares the ShowReport/data path with the LHB feed, so the
    // CATALOGID must win before the generic branch.
    if (url.includes("CATALOGID=1837_xxpl")) return jsonResponse(fixtures["margin.szse"]);
    if (url.includes("ShowReport/data")) return jsonResponse(fixtures["lhb.szse"]);
    if (url.includes("showTradePublicFile")) {
      return { ...jsonResponse(null), text: async () => fixtures["lhb.sse"] as string };
    }
    if (url.includes("closeweight")) return binaryResponse(XLS_BYTES);
    if (url.includes("indicator")) return binaryResponse(CSI_INDICATOR_BYTES);
    // Sixth batch (2026-12-05): non-CN sources. `hq.sinajs.cn` serves the A-share,
    // US (`gb_`) and HK (`hk`) line feeds from one host, and Tencent's HK daily
    // path is `hkfqkline/get` — match both discriminators before the generic
    // branches below.
    if (url.includes("hq.sinajs.cn")) {
      if (url.includes("list=gb_")) return textResponse(fixtures.us_quote as string);
      if (url.includes("list=hk")) return textResponse(fixtures.hk_quote as string);
      return textResponse(fixtures.quote_sina as string);
    }
    if (url.includes("US_MinKService.getDailyK")) {
      return jsonResponseWithUrl(fixtures.us_daily, url);
    }
    if (url.includes("hkfqkline/get")) return jsonResponse(fixtures.hk_daily);
    if (url.includes("qt.gtimg.cn")) return textResponse(fixtures["index.quote"] as string);
    if (url.includes("fundcode_search.js")) return textResponse(fixtures.fund_universe as string);
    if (url.includes("m%3A113") || url.includes("m:113")) {
      return jsonResponse(fixtures.futures_universe);
    }
    if (url.includes("/clist/get")) return jsonResponse(fixtures.universe);
    // Tencent's path is `.../fqkline/get`, which also contains `/kline/get`;
    // match it first so the Eastmoney fixture does not answer it.
    if (url.includes("fqkline/get")) return jsonResponse(fixtures.daily_tx);
    if (url.includes("getHQNodeData")) return jsonResponse(fixtures.universe_sina);
    // Fifth batch: the Sina minute kline shares its path with the daily one, so
    // the minute request (scale != 240) is matched first and its URL echoed back
    // — symbol/interval are recovered from `Response.url` on a real fetch.
    if (url.includes("getKLineData") && !url.includes("scale=240")) {
      return jsonResponseWithUrl(fixtures.minute_bars, url);
    }
    if (url.includes("getKLineData")) return jsonResponse(fixtures.kline_sina);
    if (url.includes("/kline/get")) return jsonResponse(fixtures.daily);
    // Fifth batch (2026-12-04): today's intraday series — Eastmoney push2his
    // `trends2` and its Tencent spare.
    if (url.includes("trends2/get")) return jsonResponse(fixtures.intraday_today);
    if (url.includes("app/minute/query")) return jsonResponse(fixtures.intraday_today_tx);
    // Third batch (2026-12-04): Eastmoney datacenter turnover history (JSON),
    // SSE margin detail (JSONP text) and CNINFO announcement POST (JSON).
    if (url.includes("datacenter-web.eastmoney.com")) return jsonResponse(fixtures.hsgt_deal);
    if (url.includes("queryMargin.do")) {
      return textResponse(
        fixtures["margin.sse"] as string,
        "application/javascript; charset=UTF-8",
      );
    }
    if (url.includes("hisAnnouncement/query")) return jsonResponse(fixtures.announcements);
    // Fuyao (同花顺) OpenAPI: historical bars and quote snapshot share the
    // `/api/a-share/prices/*` prefix with no other vendor path.
    if (url.includes("/api/a-share/prices/historical")) return jsonResponse(fixtures.fuyao_daily);
    if (url.includes("/api/a-share/prices/snapshot")) return jsonResponse(fixtures.fuyao_quote);
    // Eighth batch (2026-12-06): Biying (必盈数据). The licence travels in the
    // URL path; daily/quote/minute carry no symbol, so echo the request URL back
    // like a real `Response` so the parser can recover it.
    // The minute history shares `/hsstock/history/` with the daily endpoint, so
    // its `/{level}/n/` path shape must be matched first.
    // Seventeenth batch (2026-12-09): extended bars, money flow, technical
    // indicators, the /hsstock/real/time snapshot and the BSE family.
    if (url.includes("/hsstock/history/transaction/"))
      return jsonResponse(fixtures.biying_moneyflow);
    if (/\/hsstock\/history\/(?:macd|kdj|ma|boll)\//.test(url)) {
      const indicator = /\/hsstock\/history\/(macd|kdj|ma|boll)\//.exec(url)?.[1] ?? "macd";
      return jsonResponseWithUrl(fixtures[`biying_${indicator}`], url);
    }
    if (/\/hsstock\/history\/[^/]+\/[wmy]\/[fbn]\//.test(url)) {
      return jsonResponseWithUrl(fixtures.biying_extended_bars, url);
    }
    if (url.includes("/hsstock/real/time/")) {
      return jsonResponseWithUrl(fixtures.biying_realtime_snapshot, url);
    }
    if (url.includes("/bj/list/all/")) return jsonResponse(fixtures.biying_bse_universe);
    if (url.includes("/bj/stock/real/time/")) {
      return jsonResponseWithUrl(fixtures.biying_bse_quote, url);
    }
    if (url.includes("/bj/stock/real/five/")) {
      return jsonResponseWithUrl(fixtures.biying_bse_depth, url);
    }
    if (url.includes("/hscp/gsjj/")) return jsonResponse(fixtures.biying_profile);
    if (url.includes("/hscp/yjyg/")) return jsonResponse(fixtures.biying_forecast);
    if (url.includes("/hscp/cwzb/")) return jsonResponse(fixtures.biying_metrics);
    if (/\/hsstock\/history\/[^/]+\/(?:5|15|30|60)\/n\//.test(url)) {
      return jsonResponseWithUrl(fixtures.biying_minute_bars, url);
    }
    if (url.includes("/hsstock/history/")) return jsonResponseWithUrl(fixtures.biying_daily, url);
    if (url.includes("/hsstock/real/five/")) return jsonResponse(fixtures.biying_depth);
    if (url.includes("/hsindex/history/")) {
      return jsonResponseWithUrl(fixtures.biying_index_daily, url);
    }
    // Twelfth batch (2026-12-06): realtime index snapshot. It carries no symbol,
    // so echo the request URL back like a real `Response`.
    if (url.includes("/hsindex/real/time/")) {
      return jsonResponseWithUrl(fixtures.biying_index_quote, url);
    }
    // Eleventh batch (2026-12-06): multi-symbol snapshot. The batch path is
    // `/hsrl/ssjy_more/`, which does not contain `/hsrl/ssjy/`, but it is
    // matched explicitly before the single-symbol branch for clarity.
    if (url.includes("/hsrl/ssjy_more/")) return jsonResponse(fixtures.biying_batch_quote);
    // Fourteenth batch (2026-12-07): the whole-market snapshot lives on
    // `vip.biyingapi.com/hsrl/real/all/`, which is a bare array with the market
    // cap columns (`sz`/`lt`) and no `jys`. Matched before the single-symbol
    // branch because the two share the `/hsrl/` prefix.
    if (url.includes("/hsrl/real/all/")) return jsonResponse(fixtures.biying_all_quote);
    if (url.includes("/hsrl/ssjy/")) return jsonResponseWithUrl(fixtures.biying_quote, url);
    // Fifteenth batch (2026-12-09): tick tape (with the two auction prints),
    // limit-up/down history and the Dragon-Tiger list daily detail.
    if (url.includes("/hsrl/zbjy/")) return jsonResponseWithUrl(fixtures.biying_ticks, url);
    if (url.includes("/hsstock/stopprice/history/")) {
      return jsonResponseWithUrl(fixtures.biying_stopprice, url);
    }
    if (url.includes("/hilh/mrxq/")) return jsonResponse(fixtures.biying_lhb);
    // Sixteenth batch (2026-12-09): Dragon-Tiger aggregates, daily trading tips
    // and the IPO calendar. New listings echo the URL because the vendor ignores
    // the window and the parser recovers it from the request query.
    if (url.includes("/hilh/ggsb/")) return jsonResponse(fixtures.biying_lhb_stock_rank);
    if (url.includes("/hilh/yybsb/")) return jsonResponse(fixtures.biying_lhb_branch_rank);
    if (url.includes("/hilh/jgxw/")) return jsonResponse(fixtures.biying_lhb_institution);
    if (url.includes("/hilh/xwmx/")) return jsonResponse(fixtures.biying_lhb_institution_trades);
    if (url.includes("/hitc/jrts/")) return jsonResponse(fixtures.biying_tips);
    if (url.includes("/hslt/new/")) return jsonResponseWithUrl(fixtures.biying_new_listings, url);
    // Tenth batch (2026-12-06): pool pools share the `/hslt/{pool}/{date}/`
    // shape; the primary board catalog is `/hslt/primarylist/` (not `/hslt/list/`).
    if (/\/hslt\/(?:ztgc|dtgc|qsgc|cxgc|zbgc)\//.test(url)) {
      return jsonResponse(fixtures.biying_pools);
    }
    if (url.includes("/hslt/primarylist/")) {
      return jsonResponse(fixtures.biying_sectors_primary);
    }
    if (url.includes("/hslt/list/")) return jsonResponse(fixtures.biying_list);
    // Thirteenth batch (2026-12-06): 申万行业分类树 and 行业成分股. The two paths
    // are `/hszg/list/` and `/hszg/gg/`, neither of which overlaps the `/hslt/`
    // family above; they are listed after it only to keep the batches together.
    if (url.includes("/hszg/list/")) return jsonResponse(fixtures.biying_industry_tree);
    if (url.includes("/hszg/gg/")) return jsonResponse(fixtures.biying_industry_members);
    // Fourth batch (2026-12-04): paid Tushare placeholder, probed only with a
    // fixture token in the sweep below (it refuses to build a request without one).
    if (url === TUSHARE_DAILY_URL) return jsonResponse(fixtures.tushare_daily);
    throw new Error(`unexpected upstream URL in test: ${url}`);
  };
}

function endpointOf(id: string): EndpointDefinition {
  const definition = builtinEndpoints.find((candidate) => candidate.id === id);
  if (!definition) throw new Error(`missing built-in endpoint ${id}`);
  return definition;
}

async function run(id: string, fetchImpl: FetchLike) {
  return executeEndpoint(endpointOf(id), endpointOf(id).sampleParams, { fetchImpl });
}

/** 多资产批次 (2026-12-11): 公募基金代码表（JS 文本）与期货 clist。 */
const FUND_UNIVERSE_JS =
  'var r = [["000001","HXCZHH","华夏成长混合","混合型-灵活","HUAXIACHENGZHANGHUNHE"],["000002","HXCZHH","华夏成长混合(后端)","混合型-灵活","HUAXIACHENGZHANGHUNHE"]];';
const FUTURES_UNIVERSE = {
  rc: 0,
  data: {
    total: 2,
    diff: [
      { f12: "br2612", f13: 113, f14: "丁二烯胶2612", f2: 17700 },
      { f12: "brs", f13: 113, f14: "丁二烯胶次主连", f2: 16730 },
    ],
  },
};

const FIXTURES: Record<string, unknown> = {
  fund_universe: FUND_UNIVERSE_JS,
  futures_universe: FUTURES_UNIVERSE,
  // Fifteenth batch (2026-12-09): tick tape / limit prices / Dragon-Tiger.
  biying_ticks: [
    { d: "2026-12-08", t: "09:15:01", v: 33_500, p: 12.58, ts: 0 },
    { d: "2026-12-08", t: "09:25:01", v: 1_203_500, p: 12.57, ts: 2 },
    { d: "2026-12-08", t: "10:00:00", v: 5_000, p: 12.6, ts: 1 },
    { d: "2026-12-08", t: "10:00:01", v: 3_000, p: 12.59, ts: 2 },
    { d: "2026-12-08", t: "15:00:01", v: 1_815_200, p: 12.54, ts: 2 },
    { d: "2026-12-08", t: "15:06:01", v: 7_000, p: 12.54, ts: 2 },
  ],
  biying_stopprice: [
    { h: 13.93, l: 11.39, t: "2026-12-08" },
    { h: 13.67, l: 11.19, t: "2026-12-01" },
  ],
  // Sixteenth batch (2026-12-09): trimmed live shapes (amounts are 万元).
  biying_lhb_stock_rank: [
    {
      dm: "600410",
      mc: "华胜天成",
      count: 5,
      totalb: 644_847.01,
      totals: 592_535.78,
      netp: 52_311.23,
      xb: 13,
      xs: 14,
      t: "2026-12-09",
    },
  ],
  biying_lhb_branch_rank: [
    {
      yybmc: "国投证券股份有限公司广州花都保利金融中心证券营业部",
      count: 1,
      totalb: 0,
      bcount: 0,
      totals: 2_506.4,
      scount: 1,
      top3: "飞亚达",
      t: "2026-12-09",
    },
  ],
  biying_lhb_institution: [
    {
      dm: "600895",
      mc: "张江高科",
      be: 0,
      bcount: 0,
      se: 27_790.2,
      scount: 1,
      ende: 0,
      t: "2026-12-09",
    },
  ],
  biying_lhb_institution_trades: [
    { dm: "301252", mc: "同星科技", t: "2026-12-09", buy: 17_442.62, sell: 16_692.44, type: 0 },
  ],
  biying_tips: {
    t: "2026-12-09",
    gddh: ["(688825) 长鑫科技：召开2026年度第3次临时股东大会"],
    szgg: ["(002236) 大华股份：关于为子公司提供担保的进展公告"],
    tp: [],
  },
  biying_new_listings: [
    {
      zqdm: "688815",
      zqjc: "羲禾科技",
      sgdm: "787815",
      fxsl: 32_547_420,
      swfxsl: 7_811_000,
      sgsx: 7_500,
      dgsz: 75_000,
      sgrq: "2026-12-16",
      fxjg: null,
      zxj: 0,
      srspj: null,
      zqgbrq: "2026-12-18",
      zqjkrq: "2026-12-18",
      ssrq: null,
      syl: null,
      hysyl: 62.04,
      zyyw: "集成电路设计",
    },
  ],
  // Seventeenth batch (2026-12-09): extended bars, money flow, indicators,
  // the SH/SZ realtime snapshot, BSE universe/quote/depth and /hscp fundamentals.
  biying_extended_bars: [
    {
      a: 1_000_000_000,
      c: 12.3,
      h: 13.3,
      l: 11.3,
      o: 11.8,
      pc: 12.100000000000001,
      sf: 0,
      t: "2026-12-01",
      v: 12_345,
    },
    {
      a: 1_000_000_000,
      c: 12.54,
      h: 13.54,
      l: 11.54,
      o: 12.04,
      pc: 12.34,
      sf: 0,
      t: "2026-12-08",
      v: 12_345,
    },
  ],
  biying_moneyflow: [
    {
      t: "2026-12-08",
      zmbljcje: 594_853_432,
      zmsljcje: 638_913_947,
      zmbtdcje: 73_087_045,
      zmbtdcjl: 58_146,
      zmbddcje: 103_312_611,
      zmbddcjl: 82_285,
      zmbzdcje: 239_145_391,
      zmbzdcjl: 190_371,
      zmbxdcje: 179_308_385,
      zmbxdcjl: 142_838,
      zmstdcje: 89_777_164,
      zmstdcjl: 71_676,
      zmsddcje: 118_443_282,
      zmsddcjl: 94_418,
      zmszdcje: 225_912_342,
      zmszdcjl: 180_011,
      zmsxdcje: 204_781_159,
      zmsxdcjl: 163_267,
    },
  ],
  biying_realtime_snapshot: {
    pe: 11.05,
    ud: 0.28,
    pc: 2.2329,
    zf: 3.1898,
    tr: 0.06,
    pb_ratio: 1.41,
    p: 12.82,
    o: 12.59,
    h: 12.9,
    l: 12.5,
    yc: 12.54,
    cje: 1_510_184_300,
    v: 1_183_868,
    pv: 118_386_823,
    tv: 0,
    t: "2026-12-09 15:30:04",
  },
  biying_bse_universe: [
    { dm: "920000.BJ", mc: "安徽凤凰", jys: "BJ" },
    { dm: "920001.BJ", mc: "纬达光电", jys: "BJ" },
  ],
  biying_bse_quote: {
    pe: 15.32,
    ud: -0.1,
    pc: -1.0277,
    zf: 4.0082,
    tr: 0.55,
    pb_ratio: 1.29,
    p: 9.63,
    o: 9.84,
    h: 9.89,
    l: 9.5,
    yc: 9.73,
    cje: 2_830_700,
    v: 2_919,
    pv: 291_890,
    tv: 0,
    t: "2026-12-09 15:00:01",
  },
  biying_bse_depth: {
    ps: [9.68, 9.71, 9.72, 9.73, 9.74],
    pb: [9.63, 9.62, 9.61, 9.57, 9.51],
    vs: [53, 16, 16, 25, 3],
    vb: [5, 382, 2, 10, 37],
    t: "2026-12-09 15:00:01",
  },
  biying_macd: [
    { dea: 0.12, diff: 0.2, ema12: 12.6, ema26: 12.4, macd: 0.16, t: "2026-12-08 00:00:00" },
  ],
  biying_kdj: [{ d: 55.1, j: 60.2, k: 58.3, t: "2026-12-08 00:00" }],
  biying_ma: [
    {
      ma3: 12.5,
      ma5: 12.48,
      ma10: 12.4,
      ma15: 12.3,
      ma20: 12.2,
      ma30: 12.1,
      ma60: 11.9,
      ma120: 11.5,
      ma200: 11.2,
      ma250: 10.9,
      t: "2026-12-08 00:00",
    },
  ],
  biying_boll: [{ d: 11.9, m: 12.2, u: 12.5, t: "2026-12-08 00:00" }],
  biying_profile: {
    name: "中国石油天然气股份有限公司",
    ename: "PetroChina Company Limited",
    market: "上海证券交易所",
    ldate: "2007-11-05",
    sprice: "16.70",
    principal: "--",
    rdate: "1999-11-05",
    rprice: "18302100万元(CNY)",
    instype: "其它",
    organ: "国有企业",
    secre: "王华",
    phone: "010-59982622",
    fax: "010-62099557",
    email: "ir@petrochina.com.cn",
    site: "http://www.petrochina.com.cn",
    post: "100007",
    addr: "北京东城区安德路16号洲际大厦",
    oaddr: "北京市东城区东直门北大街9号",
    desc: "<p>根据有关法律设立。</p>",
    bscope: "原油及天然气的勘探、开发、生产、输送和销售",
    idea: "央企50,超大盘,含H股",
  },
  biying_forecast: [
    {
      pdate: "2023-01-20",
      rdate: "2022-12-31",
      type: "预增",
      abs: "预计2022年净利润1450亿元至1550亿元。",
      old: "0.5000",
    },
  ],
  biying_metrics: [
    { date: "2026-09-30", mgsy: "0.85", mgjz: "10.0861" },
    { date: "2026-06-30", mgsy: "0.61", mgjz: "--" },
  ],
  biying_lhb: {
    t: "2026-12-08",
    zpl7: [{ dm: "000158", mc: "常山北明", c: 24.19, val: 10, v: 80_423.04, e: 1_853_361.97 }],
    wxz: [],
  },

  calendar: SZSE_MONTH_LIST,
  "lhb.szse": SZSE_LHB,
  "lhb.sse": `cb(${JSON.stringify(SSE_PUBLIC_FILE)});`,
  universe: EASTMONEY_CLIST,
  daily: EASTMONEY_KLINE,
  daily_tx: TENCENT_KLINE,
  universe_sina: SINA_UNIVERSE,
  // Second batch (2026-12-03): non-Eastmoney sources added by task-37.
  quote_sina: sinaQuoteLine(),
  "margin.szse": SZSE_MARGIN,
  "index.quote": tencentIndexQuoteLine(),
  kline_sina: SINA_KLINE,
  // Third batch (2026-12-04): turnover history, SSE margin detail, CNINFO search.
  hsgt_deal: HSGT_DEAL,
  "margin.sse": SSE_MARGIN,
  announcements: CNINFO_ANNOUNCEMENTS,
  // Fifth batch (2026-12-04): today's intraday series (Eastmoney + Tencent
  // spare) and the Sina 5m minute bars.
  intraday_today: EM_INTRADAY,
  intraday_today_tx: TX_INTRADAY,
  minute_bars: SINA_MINUTE_BARS,
  // Sixth batch (2026-12-05): non-CN daily bars and quote snapshots.
  us_daily: SINA_US_DAILY,
  us_quote: sinaUsQuoteLine(),
  hk_quote: SINA_HK_QUOTE,
  hk_daily: TENCENT_HK_DAILY,
  // Fuyao (同花顺) OpenAPI: a trimmed historical envelope and snapshot envelope.
  fuyao_daily: {
    code: 0,
    message: "success",
    data: {
      timestamp: 1767801600000,
      item: [
        {
          date_ms: 1767542400000,
          open_price: 1420.5,
          high_price: 1436.0,
          low_price: 1418.02,
          close_price: 1432.1,
          volume: 3_124_580,
          turnover: 4_471_233_800.5,
        },
        {
          date_ms: 1767628800000,
          open_price: 1432.1,
          high_price: 1448.0,
          low_price: 1428.5,
          close_price: 1444.8,
          volume: 2_980_100,
          turnover: 4_301_553_000,
        },
      ],
    },
  },
  fuyao_quote: {
    code: 0,
    message: "success",
    data: {
      timestamp: 1767801600000,
      total: 1,
      item: [
        {
          thscode: "600519.SH",
          ticker: "600519",
          volume: 3_098_875,
          turnover: 3_937_375_200,
          last_price: 1277.8,
          price_change: 21.8,
          price_change_ratio_pct: 1.735669,
          open_price: 1252.08,
          high_price: 1282,
          low_price: 1250.21,
          prev_price: 1256,
        },
      ],
    },
  },
  // Eighth batch (2026-12-06): Biying (必盈数据). Wire shapes are trimmed live
  // responses: a bare bar array, a bare quote object and a bare listing array.
  biying_daily: [
    {
      a: 10_018_086_372,
      c: 1397.98,
      h: 1403.86,
      l: 1356.98,
      o: 1356.98,
      pc: 1349.16,
      sf: 0,
      t: "2026-01-05",
      v: 70_949,
    },
    {
      a: 5_649_710_153,
      c: 1399.99,
      h: 1408.95,
      l: 1388.51,
      o: 1404.53,
      pc: 1397.98,
      sf: 0,
      t: "2026-01-06",
      v: 39_586,
    },
  ],
  biying_quote: {
    t: "2026-12-04 15:35:03",
    p: 1513,
    pc: 1.89,
    ud: 28,
    v: 5.75,
    cje: 8_658_151_399,
    zf: 3.08,
    hs: 0.46,
    pe: 22,
    lb: 1.47,
    fm: -0.26,
    h: 1518.51,
    l: 1472.8,
    o: 1489.88,
    yc: 1485,
    sz: 1_891_373_462_313,
    lt: 1_891_373_462_313,
    zs: -0.13,
    sjl: 6.97,
    zdf60: 16.48,
    zdfnc: 12.14,
  },
  biying_list: [
    { dm: "000001.SZ", mc: "平安银行", jys: "SZ" },
    { dm: "600519.SH", mc: "贵州茅台", jys: "SH" },
  ],
  // Ninth batch (2026-12-06): Biying minute bars/history, five-level book and
  // index history. Trimmed real rows; unit multipliers are pinned in
  // `biying-batch2.test.ts`.
  biying_minute_bars: [
    {
      a: 394_756_563,
      c: 1513.12,
      h: 1513.85,
      l: 1511.01,
      o: 1512.45,
      pc: 1512.24,
      sf: 0,
      t: "2026-12-04 14:50:00",
      v: 2_610,
    },
    {
      a: 453_276_032,
      c: 1513,
      h: 1518.51,
      l: 1513,
      o: 1518,
      pc: 1517,
      sf: 0,
      t: "2026-12-04 15:00:00",
      v: 2_990,
    },
  ],
  biying_depth: {
    ps: [1513.66, 1513.96, 1514.7, 1514.77, 1514.88],
    pb: [1513, 1512.44, 1512.28, 1512.25, 1512.12],
    vs: [1, 1, 4, 1, 1],
    vb: [5, 2, 1, 2, 1],
    t: "2026-12-04 15:30:10",
  },
  biying_index_daily: [
    {
      a: 703_119_399_465,
      c: 4114.32,
      h: 4119.38,
      l: 4026.77,
      o: 4051.88,
      pc: 4063.06,
      sf: 0,
      t: "2026-11-30",
      v: 273_424_267,
    },
    {
      a: 482_426_181_904,
      c: 4076.09,
      h: 4093.55,
      l: 4053.87,
      o: 4080.88,
      pc: 4082.27,
      sf: 0,
      t: "2026-12-02",
      v: 183_203_426,
    },
  ],
  // Twelfth batch (2026-12-06): realtime index snapshot. Trimmed live
  // 2026-12-06 body; v/pv are 手 and the unit mapping is pinned in
  // `index-quote.test.ts`.
  biying_index_quote: {
    ud: -45.332,
    pc: -1.2372,
    zf: 2.1289,
    p: 3618.689,
    o: 3685.622,
    h: 3685.622,
    l: 3607.62,
    yc: 3664.021,
    cje: 934_160_268_200,
    v: 538_890_760,
    pv: 538_890_760,
    t: "2026-12-04 15:00:06",
  },
  // Tenth batch (2026-12-06): Biying pool + board feeds. Trimmed real rows;
  // field differences are pinned in `biying-batch3.test.ts`.
  biying_pools: [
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
  ],
  biying_sectors_primary: [{ mc: "GN玻璃" }, { mc: "000809" }],
  // Thirteenth batch (2026-12-06): 申万行业分类树 + 行业成分股. Trimmed live rows;
  // the root-row derivation is pinned in `biying-industry.test.ts`.
  biying_industry_tree: [
    { name: "A股-申万行业", code: "swhy", level: 1, pcode: "", pname: "", isleaf: 0 },
    {
      name: "A股-申万行业-煤炭",
      code: "sw_mt",
      level: 2,
      pcode: "swhy",
      pname: "A股-申万行业",
      isleaf: 1,
    },
  ],
  biying_industry_members: [
    { dm: "600519", mc: "贵州茅台", jys: "sh" },
    { dm: "000001", mc: "平安银行", jys: "sz" },
  ],
  // Fourteenth batch (2026-12-07): the whole-market snapshot (`real/all`), a bare
  // array that carries total/float market cap. `v` is 万手 here, unlike the
  // single-symbol snapshot: 5.75 万手 -> 5.75M 股, matching `cje / p`.
  biying_all_quote: [
    {
      dm: "600519",
      p: 1513,
      pc: 1.8855,
      yc: 1485,
      v: 5.75,
      cje: 8_658_151_400,
      sz: 1_893_373_462_313,
      lt: 1_893_373_462_313,
      hs: 0.46,
      zf: 3.08,
      pe: 21.6,
      sjl: 6.84,
      lb: 1.02,
      zdf60: -12.5,
      zdfnc: 8.33,
      t: "2026-12-04 15:35:03",
    },
    {
      dm: "000001",
      p: 12.19,
      pc: 0.7442,
      yc: 12.1,
      v: 153.32,
      cje: 1_849_947_000,
      sz: 236_000_000_000,
      lt: 236_000_000_000,
      hs: 0.78,
      zf: 2.31,
      pe: 4.49,
      sjl: 0.49,
      lb: 0.88,
      zdf60: 5.5,
      zdfnc: -3.2,
      t: "2026-12-04 15:35:03",
    },
  ],
  // Eleventh batch (2026-12-06): multi-symbol snapshot (bare codes). Trimmed
  // real 2026-12-04 15:30 batch; unit mapping is pinned in `quote-batch.test.ts`.
  biying_batch_quote: [
    {
      zf: 3.0781,
      dm: "600519",
      pe: 21.6,
      t: "2026-12-04 15:30:10",
      pc: 1.8855,
      tr: 0.24,
      pb_ratio: 6.84,
      o: 1489.88,
      h: 1518.51,
      l: 1472.8,
      yc: 1485,
      cje: 8_658_151_400,
      v: 57_515,
      pv: 5_751_546,
      tv: 0,
      p: 1513,
      ud: 28,
    },
    {
      zf: 2.314,
      dm: "000001",
      pe: 4.49,
      t: "2026-12-04 15:30:00",
      pc: 0.7438,
      tr: 0.5,
      pb_ratio: 0.49,
      o: 12.09,
      h: 12.2,
      l: 11.92,
      yc: 12.1,
      cje: 1_849_947_000,
      v: 1_533_255,
      pv: 153_325_541,
      tv: 0,
      p: 12.19,
      ud: 0.09,
    },
  ],
  // Fourth batch (2026-12-04): Tushare Pro `daily` envelope. The sweep uses a
  // token-configured instance so the parser is covered without credentials.
  tushare_daily: {
    code: 0,
    msg: "",
    data: {
      fields: ["ts_code", "trade_date", "open", "high", "low", "close", "vol"],
      items: [
        ["600519.SH", "20241226", 1500, 1520, 1490, 1510, 32156],
        ["600519.SH", "20241225", 1490, 1505, 1480, 1500, 28000],
      ],
    },
  },
};

describe("built-in endpoint catalog", () => {
  it("exposes only valid endpoint definitions", () => {
    expect(Array.isArray(builtinEndpoints)).toBe(true);
    for (const definition of builtinEndpoints) {
      expect(definition.id).toMatch(ENDPOINT_ID_PATTERN);
      expect(typeof definition.buildRequest).toBe("function");
    }
  });

  it("registers into a fresh registry and is idempotent", () => {
    const registry = new EndpointRegistry();
    const registered = registerBuiltinEndpoints(registry);
    expect(registered).toHaveLength(builtinEndpoints.length);
    expect(registry.size).toBe(builtinEndpoints.length);

    // A second call must not trip the duplicate-id guard.
    expect(registerBuiltinEndpoints(registry)).toEqual([]);
  });

  it("ships the first batch plus the alternative sources with measured tiers", () => {
    const ids = builtinEndpoints.map((definition) => definition.id);
    // The catalog grows as sources are added; pin the first batch as a subset
    // instead of an exact list so a new endpoint cannot fail this contract.
    expect(ids).toEqual(
      expect.arrayContaining([
        "cn.calendar.trade_dates",
        "cn.lhb.szse",
        "cn.lhb.sse",
        "cn.index.constituents",
        "cn.equity.universe",
        "cn.equity.daily",
      ]),
    );
    const tiers = Object.fromEntries(
      builtinEndpoints.map((definition) => [definition.id, definition.tier]),
    );
    expect(tiers).toMatchObject({
      "cn.calendar.trade_dates": "certified",
      "cn.lhb.szse": "certified",
      "cn.lhb.sse": "probation",
      "cn.index.constituents": "certified",
      "cn.equity.universe": "blocked",
      "cn.equity.daily": "blocked",
    });
  });

  it("refuses to run blocked endpoints", () => {
    const registry = new EndpointRegistry(builtinEndpoints);
    try {
      registry.assertRunnable("cn.equity.daily");
      throw new Error("expected blocked_endpoint");
    } catch (error) {
      expect(error).toBeInstanceOf(DatasourceError);
      expect((error as DatasourceError).code).toBe("blocked_endpoint");
    }
  });
});

describe("cn.quote.all_biying", () => {
  it("converts the vendor screenshot columns to platform ratios and keeps them optional", () => {
    const row = parseBiyingAllQuoteRow({
      dm: "600519",
      p: 1513,
      pc: 1.8855,
      yc: 1485,
      v: 5.75,
      cje: 8_658_151_400,
      sz: 1_893_373_462_313,
      lt: 1_893_373_462_313,
      hs: 3.21,
      zf: 5,
      pe: 21.6,
      sjl: 6.84,
      lb: 1.02,
      zdf60: -12.5,
      zdfnc: 8.33,
      t: "2026-12-04 15:35:03",
    });
    expect(row).toBeDefined();
    // Percent cells → ratios (the platform convention used everywhere else).
    expect(row?.turnoverRate).toBeCloseTo(0.0321, 10);
    expect(row?.amplitude).toBeCloseTo(0.05, 10);
    expect(row?.pct60).toBeCloseTo(-0.125, 10);
    expect(row?.pctYtd).toBeCloseTo(0.0833, 10);
    // Vendor names are mapped to the platform's field names.
    expect(row?.pe).toBe(21.6);
    expect(row?.pb).toBe(6.84);
    expect(row?.volumeRatio).toBe(1.02);
    expect(row?.marketCap).toBe(1_893_373_462_313);
    expect(row?.floatMarketCap).toBe(1_893_373_462_313);
  });

  it("omits unusable screening cells instead of zero-filling them", () => {
    const row = parseBiyingAllQuoteRow({
      dm: "000001",
      p: 12.19,
      pc: 0.7442,
      yc: 12.1,
      v: 153.32,
      cje: 1_849_947_000,
      t: "2026-12-04 15:35:03",
    });
    expect(row).toBeDefined();
    for (const field of [
      "turnoverRate",
      "amplitude",
      "pe",
      "pb",
      "volumeRatio",
      "pct60",
      "pctYtd",
      "marketCap",
      "floatMarketCap",
    ]) {
      expect(row, field).not.toHaveProperty(field);
    }
    // A vendor cell that is a negative ratio is a real value, not a missing one.
    const loss = parseBiyingAllQuoteRow({
      dm: "000001",
      p: 12.19,
      pc: 0.7442,
      yc: 12.1,
      v: 153.32,
      cje: 1_849_947_000,
      pe: -8.2,
      t: "2026-12-04 15:35:03",
    });
    expect(loss?.pe).toBe(-8.2);
  });

  it("parses the whole-market payload and counts dropped rows", () => {
    const body = parseBiyingAllQuotes([
      {
        dm: "600519",
        p: 1513,
        pc: 1.8855,
        yc: 1485,
        v: 5.75,
        cje: 8_658_151_400,
        hs: 0.46,
        zdf60: 3,
        t: "2026-12-04 15:35:03",
      },
      // No usable price → dropped and counted, not zero-filled.
      { dm: "600000", p: 0, yc: 10, cje: 1, t: "2026-12-04 15:35:03" },
    ]);
    expect(body.quotes).toHaveLength(1);
    expect(body.received).toBe(2);
    expect(body.skipped).toBe(1);
    expect(body.quotes[0]?.pct60).toBeCloseTo(0.03, 10);
  });
});

describe("cn.calendar.trade_dates", () => {
  it("builds the referer-protected month URL", () => {
    const request = endpointOf("cn.calendar.trade_dates").buildRequest({ month: "2025-11" });
    expect(request.url).toBe(
      "https://www.szse.cn/api/report/exchange/onepersistenthour/monthList?month=2025-11",
    );
    expect(request.headers?.Referer).toBe("https://www.szse.cn/");
  });

  it("normalises day rows and marks trading days", async () => {
    const execution = await run("cn.calendar.trade_dates", catalogFetch(FIXTURES));
    expect(execution.httpStatus).toBe(200);
    expect(execution.data).toEqual({
      month: "2025-11",
      days: [
        { date: "2025-11-01", trading: false },
        { date: "2025-11-02", trading: false },
        { date: "2025-11-03", trading: true },
        { date: "2025-11-04", trading: true },
      ],
    });
  });

  it("rejects an empty month instead of inventing a calendar", async () => {
    const fetchImpl = stubFetch(() => jsonResponse({ data: [] })).fetchImpl;
    await expect(run("cn.calendar.trade_dates", fetchImpl)).rejects.toMatchObject({
      code: "decode_error",
    });
  });
});

describe("cn.lhb.szse", () => {
  it("normalises vendor columns and recovers the disclosure date", async () => {
    const execution = await run("cn.lhb.szse", catalogFetch(FIXTURES));
    expect(execution.data).toEqual({
      date: "2025-11-20",
      total: 40,
      rows: [
        {
          symbol: "000017.SZ",
          name: "深中华A",
          amount: 8.6,
          reason: "异常期间价格涨幅偏离值累计达到12.16%",
        },
        { symbol: "000407.SZ", name: "胜利股份", amount: 16.34, reason: "日价格振幅达到18.23%" },
      ],
    });
  });

  it("recovers the date from metadata when the page has no rows", async () => {
    const fetchImpl = stubFetch(() =>
      jsonResponse([{ metadata: SZSE_LHB[0]?.metadata, data: [], error: null }]),
    ).fetchImpl;
    const execution = await run("cn.lhb.szse", fetchImpl);
    expect(execution.data).toEqual({ date: "2025-11-20", total: 40, rows: [] });
  });
});

describe("cn.lhb.sse", () => {
  it("unwraps the JSONP envelope and normalises summary rows", async () => {
    const execution = await run("cn.lhb.sse", catalogFetch(FIXTURES));
    expect(execution.data).toEqual({
      date: "2025-11-20",
      rows: [
        {
          rank: 1,
          symbol: "600881.SH",
          name: "亚泰集团",
          section: "一、有价格涨跌幅限制的日收盘价格涨幅偏离值达到7%的前五只证券:",
          group: "A股",
          detail: "10.50% 215150438 46165.52",
        },
        {
          rank: 2,
          symbol: "601279.SH",
          name: "英利汽车",
          section: "一、有价格涨跌幅限制的日收盘价格涨幅偏离值达到7%的前五只证券:",
          group: "A股",
          detail: "10.49% 39619917 22878.52",
        },
      ],
    });
  });

  it("fails as decode_error when the body is not JSONP", async () => {
    const fetchImpl: FetchLike = async () => ({
      ...jsonResponse(null),
      text: async () => "<html>blocked</html>",
    });
    await expect(run("cn.lhb.sse", fetchImpl)).rejects.toMatchObject({ code: "decode_error" });
  });
});

describe("cn.index.constituents", () => {
  it("verifies reachability and detects the OLE2 container", async () => {
    const execution = await run("cn.index.constituents", catalogFetch(FIXTURES));
    expect(execution.data).toEqual({
      bytes: XLS_BYTES.length,
      contentType: "application/vnd.ms-excel",
      format: "xls",
    });
  });

  it("rejects an XML/HTML error page served with HTTP 200", async () => {
    const fetcher: FetchLike = async () =>
      binaryResponse([0x3c, 0x3f, 0x78, 0x6d], "application/xml");
    await expect(run("cn.index.constituents", fetcher)).rejects.toMatchObject({
      code: "decode_error",
    });
  });
});

describe("Eastmoney endpoints (currently blocked)", () => {
  it("cn.equity.universe maps clist rows and tolerates missing price fields", async () => {
    const execution = await run("cn.equity.universe", catalogFetch(FIXTURES));
    expect(execution.data).toEqual({
      total: 5_427,
      symbols: [
        { symbol: "600519.SH", name: "贵州茅台", price: 1_512.5, marketCap: 1_900_000_000_000 },
        { symbol: "000001.SZ", name: "平安银行", price: null, marketCap: null },
      ],
    });
  });

  it("cn.equity.daily maps kline CSV rows in OHLC order", async () => {
    const execution = await run("cn.equity.daily", catalogFetch(FIXTURES));
    expect(execution.data).toEqual({
      symbol: "600519.SH",
      bars: [
        {
          date: "2024-12-26",
          open: 1_520,
          high: 1_530,
          low: 1_510,
          close: 1_526,
          volume: 31_200,
        },
        {
          date: "2024-12-27",
          open: 1_526,
          high: 1_535,
          low: 1_520,
          close: 1_531,
          volume: 29_800,
        },
      ],
    });
  });

  it("cn.equity.daily requests the configured adjustment and tail window", () => {
    const request = endpointOf("cn.equity.daily").buildRequest({
      symbol: "600519.SH",
      limit: 5,
      adjust: "qfq",
    });
    expect(request.url).toContain("secid=1.600519");
    expect(request.url).toContain("fqt=1");
    expect(request.url).toContain("lmt=5");
    expect(request.url).toContain("klt=101");
  });
});

describe("offline probe sweep", () => {
  it("probes every endpoint against fixtures and recommends tiers", async () => {
    // Credential-gated sources refuse to build a request without their key (that
    // is the point: no credential → no network). Probe them through instances
    // constructed with a fixture credential so the sweep still covers their
    // parsers and schemas (Tushare, Fuyao, Biying).
    const sweepEndpoints = builtinEndpoints
      .filter((e) => !isSupplemental(e.id))
      .map((definition) => {
        if (definition.id === "cn.equity.daily_tushare") {
          return createTushareDailyEndpoint({ token: "fixture-token" });
        }
        if (definition.id === "cn.equity.daily_fuyao") {
          return createFuyaoDailyEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === "cn.equity.quote_fuyao") {
          return createFuyaoQuoteEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_DAILY_ENDPOINT_ID) {
          return createBiyingDailyEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_QUOTE_ENDPOINT_ID) {
          return createBiyingQuoteEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_UNIVERSE_ENDPOINT_ID) {
          return createBiyingUniverseEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_MINUTE_BARS_ENDPOINT_ID) {
          return createBiyingMinuteBarsEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_DEPTH_ENDPOINT_ID) {
          return createBiyingDepthEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_INDEX_DAILY_ENDPOINT_ID) {
          return createBiyingIndexDailyEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_INDEX_QUOTE_ENDPOINT_ID) {
          return createBiyingIndexQuoteEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_POOLS_ENDPOINT_ID) {
          return createBiyingPoolsEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_SECTORS_ENDPOINT_ID) {
          return createBiyingSectorsEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_BATCH_QUOTE_ENDPOINT_ID) {
          return createBiyingBatchQuoteEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_INDUSTRY_TREE_ENDPOINT_ID) {
          return createBiyingIndustryTreeEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_INDUSTRY_MEMBERS_ENDPOINT_ID) {
          return createBiyingIndustryMembersEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_ALL_QUOTE_ENDPOINT_ID) {
          return createBiyingAllQuoteEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_TICKS_ENDPOINT_ID) {
          return createBiyingTicksEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_STOPPRICE_ENDPOINT_ID) {
          return createBiyingStoppriceEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_LHB_ENDPOINT_ID) {
          return createBiyingLhbEndpoint({ apiKey: "fixture-key" });
        }
        {
          const rank = createBiyingLhbRankEndpoints({ apiKey: "fixture-key" }).find(
            (candidate) => candidate.id === definition.id,
          );
          if (rank !== undefined) return rank;
        }
        if (definition.id === BIYING_TIPS_ENDPOINT_ID) {
          return createBiyingTipsEndpoint({ apiKey: "fixture-key" });
        }
        if (definition.id === BIYING_NEW_LISTINGS_ENDPOINT_ID) {
          return createBiyingNewListingsEndpoint({
            apiKey: "fixture-key",
            now: () => 1_797_000_000_000,
          });
        }
        {
          const keyed = [
            ...BIYING_EXTENDED_BARS.map((variant) =>
              createBiyingExtendedBarsEndpoint(variant, { apiKey: "fixture-key" }),
            ),
            createBiyingMoneyflowEndpoint({ apiKey: "fixture-key" }),
            createBiyingRealtimeEndpoint({ apiKey: "fixture-key" }),
            ...createBiyingBseEndpoints({ apiKey: "fixture-key" }),
            ...(["macd", "kdj", "ma", "boll"] as const).map((indicator) =>
              createBiyingIndicatorEndpoint(indicator, { apiKey: "fixture-key" }),
            ),
            ...createBiyingFundamentalEndpoints({ apiKey: "fixture-key" }),
          ];
          const replacement = keyed.find((candidate) => candidate.id === definition.id);
          if (replacement !== undefined) return replacement;
        }
        return definition;
      });
    const results = await probeAll(sweepEndpoints, {
      fetchImpl: catalogFetch(FIXTURES),
      sleep: async () => {},
      now: () => Date.now(),
      slowLatencyMs: 10_000,
    });
    expect(results).toHaveLength(sweepEndpoints.length);
    const bad = results
      .filter((result) => result.status !== "ok")
      .map(
        (result) => `${result.id}:${result.status}:${result.errorCode ?? ""}:${result.error ?? ""}`,
      );
    expect(bad).toEqual([]);
    expect(results.every((result) => result.status === "ok")).toBe(true);
    expect(results.every((result) => result.schemaOk)).toBe(true);

    const summary = summariseProbes(results);
    expect(summary.totals.endpoints).toBe(sweepEndpoints.length);
    expect(summary.totals.failed).toBe(0);
    for (const row of summary.rows) {
      expect(row.recommendedTier).toBe("certified");
    }
  });
});
