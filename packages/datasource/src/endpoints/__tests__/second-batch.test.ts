import { describe, expect, it } from "vitest";
import { jsonResponse } from "../../__tests__/helpers";
import { ENDPOINT_ID_PATTERN, type EndpointDefinition } from "../../definition";
import { executeEndpoint, executeEndpointWithFallbacks } from "../../execute";
import type { FetchLike, FetchResponseLike } from "../../transport";
import { builtinEndpoints } from "..";
import { tencentIndexSymbol } from "../index.quote-tencent";
import { extractEmbeddedIndexCode } from "../index.valuation-csi";
import { defaultMarginDate } from "../margin.szse";

/**
 * Offline contract tests for the second batch of interfaces (2026-12-03).
 *
 * Fixtures are trimmed copies of real responses: Sina's `hq.sinajs.cn` GB18030
 * quote line (name bytes are the real `贵州茅台` GBK sequence), Tencent's GBK
 * `v_sh000300` index line, SZSE's margin-total report, Sina's raw kline JSON and
 * the CSI indicator `.xls` header. The charset tests deliberately hand the read
 * step raw bytes + `arrayBuffer()`, because a `text()`-only transport would hide
 * the GBK mojibake that `readCharsetText` exists to prevent.
 */

/* ------------------------------------------------------------------ */
/* Fixtures and transport doubles                                      */
/* ------------------------------------------------------------------ */

/** Quote/`text` response that can also serve raw bytes (the GBK path). */
interface TestResponse extends FetchResponseLike {
  url?: string;
}

function bytesResponse(
  body: Uint8Array,
  options: { contentType: string; text: string; url?: string },
): TestResponse {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name) => (name.toLowerCase() === "content-type" ? options.contentType : null),
    },
    json: async () => JSON.parse(options.text),
    text: async () => options.text,
    arrayBuffer: async () =>
      body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    ...(options.url === undefined ? {} : { url: options.url }),
  };
}

function textOnlyResponse(text: string, contentType: string): TestResponse {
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

const ascii = (value: string): number[] => [...new TextEncoder().encode(value)];

/** GBK/GB18030 bytes for the two names used by the quote fixtures. */
const GBK_GUIZHOU_MAOTAI = [0xb9, 0xf3, 0xd6, 0xdd, 0xc3, 0xa9, 0xcc, 0xa8];
const GBK_HUSHEN300 = [0xbb, 0xa6, 0xc9, 0xee];

const SINA_QUOTE_TAIL =
  ",1477.020,1481.780,1485.000,1485.000,1466.000,1483.000,1485.000,2983443,4403979322.000," +
  "100,1483.000,100,1482.170,1000,1482.070,200,1481.800,300,1481.100,27320,1485.000,100," +
  "1485.020,800,1485.150,100,1485.160,100,1485.190,2026-12-03,15:34:59,00,D|300|445500.00";

function sinaQuoteBytes(cells: string, nameBytes: number[] = GBK_GUIZHOU_MAOTAI): Uint8Array {
  return new Uint8Array([
    ...ascii('var hq_str_sh600519="'),
    ...nameBytes,
    ...ascii(cells),
    ...ascii('";\r\n'),
  ]);
}

function sinaQuoteText(cells: string, name: string): string {
  return `var hq_str_sh600519="${name}${cells}";\r\n`;
}

/** 35 `~`-separated Tencent quote cells: index 33 = high, 34 = low. */
const TENCENT_INDEX_CELLS = [
  "1",
  "沪深300",
  "000300",
  "4059.93",
  "4076.09",
  "4058.42",
  "148880357",
  ...Array<string>(23).fill("0.00"),
  "20261203161409",
  "-16.16",
  "-0.40",
  "4075.64",
  "4045.48",
];

function tencentIndexBytes(cells: string[] = TENCENT_INDEX_CELLS): Uint8Array {
  const name = cells[1] ?? "";
  return new Uint8Array([
    ...ascii('v_sh000300="1~'),
    ...GBK_HUSHEN300,
    ...ascii(`${name.slice(2)}~${cells.slice(2).join("~")}";\n`),
  ]);
}

function tencentIndexText(cells: string[] = TENCENT_INDEX_CELLS): string {
  return `v_sh000300="${cells.join("~")}";\n`;
}

/** One SZSE report tab, exactly the shape the margin endpoint consumes. */
function szseMarginPayload(options: {
  date?: string;
  conditionDate?: string;
  rows?: Array<Record<string, string>>;
}): unknown {
  const date = options.date ?? "";
  return [
    {
      metadata: {
        catalogid: "1837_xxpl",
        name: "融资融券交易总量",
        subname: date,
        conditions: options.conditionDate
          ? [{ label: "查询日期", name: "txtDate", defaultValue: options.conditionDate }]
          : [],
      },
      data: options.rows ?? [],
      error: null,
    },
  ];
}

const MARGIN_ROW = {
  jrrzmr: "958.75",
  jrrzye: "10,445.47",
  jrrjmc: "0.82",
  jrrjyl: "14.08",
  jrrjye: "111.69",
  jrrzrjye: "10,557.16",
};

const SINA_KLINE_ROWS = [
  {
    day: "2026-12-02",
    open: "1470.580",
    high: "1494.740",
    low: "1462.000",
    close: "1481.780",
    volume: "3982832",
  },
  {
    day: "2026-12-03",
    open: "1477.020",
    high: "1485.000",
    low: "1466.000",
    close: "1485.000",
    volume: "2983443",
  },
];

const SINA_KLINE_URL =
  "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=sh600519&scale=240&ma=no&datalen=5";

const CSI_BYTES = (() => {
  const body = new Uint8Array(512);
  body.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  body.set(ascii("000300indicator.xls"), 100);
  return body;
})();

function csiIndicatorResponse(bytes = CSI_BYTES): TestResponse {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/vnd.ms-excel" },
    json: async () => null,
    text: async () => "",
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  };
}

function endpointOf(id: string): EndpointDefinition {
  const definition = builtinEndpoints.find((candidate) => candidate.id === id);
  if (!definition) throw new Error(`missing built-in endpoint ${id}`);
  return definition;
}

async function run(
  id: string,
  fetchImpl: FetchLike,
  params?: Record<string, unknown>,
): Promise<{ data: unknown; httpStatus: number; latencyMs: number }> {
  const definition = endpointOf(id);
  return executeEndpoint(definition, params ?? definition.sampleParams, { fetchImpl });
}

const respondWith =
  (response: FetchResponseLike): FetchLike =>
  async () =>
    response;

/* ------------------------------------------------------------------ */
/* Catalog metadata                                                    */
/* ------------------------------------------------------------------ */

describe("second batch catalog metadata", () => {
  const expected: Array<{
    id: string;
    provider: string;
    category: string;
    cacheTtlSec: number;
  }> = [
    // Realtime quote freshness contract: every quote snapshot is cached ≤2s.
    { id: "cn.quote.sina", provider: "sina", category: "equity", cacheTtlSec: 2 },
    { id: "cn.margin.szse", provider: "szse", category: "market", cacheTtlSec: 300 },
    { id: "cn.index.quote.tencent", provider: "tencent", category: "index", cacheTtlSec: 5 },
    { id: "cn.equity.kline_sina", provider: "sina", category: "equity", cacheTtlSec: 60 },
    { id: "cn.index.valuation.csi", provider: "csi", category: "index", cacheTtlSec: 86_400 },
  ];

  it("registers all five ids with the measured declaration", () => {
    const ids = builtinEndpoints.map((definition) => definition.id);
    for (const { id, provider, category, cacheTtlSec } of expected) {
      expect(ids).toContain(id);
      expect(id).toMatch(ENDPOINT_ID_PATTERN);
      const definition = endpointOf(id);
      expect(definition.provider).toBe(provider);
      expect(definition.category).toBe(category);
      expect(definition.rateLimitClass).toBe("none");
      expect(definition.cacheTtlSec).toBe(cacheTtlSec);
      expect(definition.authRequired).toBe(false);
      expect(definition.tier).toBe("certified");
    }
  });

  it("wires kline_sina as the spare spare tyre behind daily_tx", () => {
    const dailyTencent = endpointOf("cn.equity.daily_tx");
    expect(dailyTencent.fallbacks).toEqual(["cn.equity.kline_sina"]);
    // The fallback id must exist and be registered before it can ever be tried.
    expect(endpointOf("cn.equity.kline_sina")).toBeDefined();
  });
});

/* ------------------------------------------------------------------ */
/* cn.quote.sina                                                       */
/* ------------------------------------------------------------------ */

describe("cn.quote.sina", () => {
  it("decodes the GB18030 quote line and maps every normalised field", async () => {
    const execution = await run(
      "cn.quote.sina",
      respondWith(
        bytesResponse(sinaQuoteBytes(SINA_QUOTE_TAIL), {
          contentType: "application/javascript; charset=GB18030",
          text: sinaQuoteText(SINA_QUOTE_TAIL, "贵州茅台"),
        }),
      ),
    );
    expect(execution.httpStatus).toBe(200);
    expect(execution.data).toEqual({
      symbol: "600519.SH",
      name: "贵州茅台",
      open: 1477.02,
      prevClose: 1481.78,
      price: 1485,
      high: 1485,
      low: 1466,
      volume: 2_983_443,
      amount: 4_403_979_322,
      date: "2026-12-03",
      time: "15:34:59",
    });
  });

  it("falls back to text() when the transport cannot expose raw bytes", async () => {
    const execution = await run(
      "cn.quote.sina",
      respondWith(
        textOnlyResponse(sinaQuoteText(SINA_QUOTE_TAIL, "贵州茅台"), "text/plain; charset=GB18030"),
      ),
    );
    expect((execution.data as { name: string }).name).toBe("贵州茅台");
    expect((execution.data as { price: number }).price).toBe(1485);
  });

  it("omits the optional clock cells instead of inventing a timestamp", async () => {
    const cells = ",12.180,12.110,12.100,12.200,12.020,12.090,12.100,96696884,1170803424.950";
    const execution = await run(
      "cn.quote.sina",
      respondWith(
        textOnlyResponse(
          sinaQuoteText(cells, "平安银行").replace("sh600519", "sz000001"),
          "text/plain; charset=utf-8",
        ),
      ),
    );
    const data = execution.data as Record<string, unknown>;
    expect(data).toMatchObject({
      symbol: "000001.SZ",
      name: "平安银行",
      open: 12.18,
      prevClose: 12.11,
      price: 12.1,
      high: 12.2,
      low: 12.02,
      volume: 96_696_884,
      amount: 1_170_803_424.95,
    });
    expect(data).not.toHaveProperty("date");
    expect(data).not.toHaveProperty("time");
  });

  it("rejects an empty quote (unknown/delisted/suspended code)", async () => {
    await expect(
      run(
        "cn.quote.sina",
        respondWith(
          bytesResponse(new TextEncoder().encode('var hq_str_sh600519="";\r\n'), {
            contentType: "application/javascript; charset=GB18030",
            text: 'var hq_str_sh600519="";\r\n',
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("rejects markup instead of a quote line", async () => {
    await expect(
      run(
        "cn.quote.sina",
        respondWith(
          bytesResponse(new TextEncoder().encode("<html>403 Forbidden</html>"), {
            contentType: "text/html; charset=utf-8",
            text: "<html>403 Forbidden</html>",
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("rejects short and non-numeric quote lines", async () => {
    await expect(
      run(
        "cn.quote.sina",
        respondWith(
          bytesResponse(new TextEncoder().encode('var hq_str_sh600519="贵州茅台,1,2,3";'), {
            contentType: "text/plain; charset=utf-8",
            text: 'var hq_str_sh600519="贵州茅台,1,2,3";',
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });

    const broken = SINA_QUOTE_TAIL.replace(",1477.020,", ",not-a-number,");
    await expect(
      run(
        "cn.quote.sina",
        respondWith(
          bytesResponse(sinaQuoteBytes(broken), {
            contentType: "application/javascript; charset=GB18030",
            text: sinaQuoteText(broken, "贵州茅台"),
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("maps platform symbols to Sina codes including Beijing listings", () => {
    const definition = endpointOf("cn.quote.sina");
    expect(definition.buildRequest({ symbol: "600519.SH" }).url).toBe(
      "https://hq.sinajs.cn/list=sh600519",
    );
    expect(definition.buildRequest({ symbol: "000001" }).url).toBe(
      "https://hq.sinajs.cn/list=sz000001",
    );
    expect(definition.buildRequest({ symbol: "920000.BJ" }).url).toBe(
      "https://hq.sinajs.cn/list=bj920000",
    );
    expect(definition.buildRequest({ symbol: "600519.SH" }).headers?.Referer).toBe(
      "https://finance.sina.com.cn",
    );
  });
});

/* ------------------------------------------------------------------ */
/* cn.margin.szse                                                      */
/* ------------------------------------------------------------------ */

describe("cn.margin.szse", () => {
  it("maps the six margin-total columns and their documented units", async () => {
    const execution = await run(
      "cn.margin.szse",
      respondWith(jsonResponse(szseMarginPayload({ date: "2026-12-02", rows: [MARGIN_ROW] }))),
      { date: "2026-12-02" },
    );
    expect(execution.data).toEqual({
      date: "2026-12-02",
      rows: [
        {
          marginBuyAmount: 958.75,
          marginBalance: 10_445.47,
          shortSellVolume: 0.82,
          shortBalanceVolume: 14.08,
          shortBalance: 111.69,
          totalBalance: 10_557.16,
        },
      ],
    });
  });

  it("keeps the vendor date for a non-trading day with no rows", async () => {
    const execution = await run(
      "cn.margin.szse",
      respondWith(
        jsonResponse(szseMarginPayload({ date: "", conditionDate: "2026-11-29", rows: [] })),
      ),
    );
    expect(execution.data).toEqual({ date: "2026-11-29", rows: [] });
  });

  it("maps '-' placeholders to null instead of failing the row", async () => {
    const execution = await run(
      "cn.margin.szse",
      respondWith(
        jsonResponse(
          szseMarginPayload({
            date: "2026-12-02",
            rows: [
              {
                jrrzmr: "-",
                jrrzye: "1,234.56",
                jrrjmc: "",
                jrrjyl: "0",
                jrrjye: "--",
                jrrzrjye: "1,234.56",
              },
            ],
          }),
        ),
      ),
    );
    expect((execution.data as { rows: unknown[] }).rows).toEqual([
      {
        marginBuyAmount: null,
        marginBalance: 1_234.56,
        shortSellVolume: null,
        shortBalanceVolume: 0,
        shortBalance: null,
        totalBalance: 1_234.56,
      },
    ]);
  });

  it("fails as decode_error when the report carries no usable date", async () => {
    await expect(
      run("cn.margin.szse", respondWith(jsonResponse(szseMarginPayload({ rows: [MARGIN_ROW] })))),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("always sends txtDate with a Referer (omitting it returns the whole history)", () => {
    const definition = endpointOf("cn.margin.szse");
    const request = definition.buildRequest({ date: "2026-12-02" });
    const decoded = decodeURIComponent(request.url);
    expect(decoded).toContain("CATALOGID=1837_xxpl");
    expect(decoded).toContain("TABKEY=tab1");
    expect(decoded).toContain("txtDate=2026-12-02");
    expect(request.headers?.Referer).toBe("https://www.szse.cn/");

    // No date → yesterday (Asia/Shanghai), never a dateless full-history request.
    const defaulted = decodeURIComponent(definition.buildRequest({}).url);
    expect(defaulted).toMatch(/txtDate=\d{4}-\d{2}-\d{2}/);
    expect(defaulted).not.toContain("txtDate=undefined");
  });

  it("defaults to the previous calendar day in Asia/Shanghai", () => {
    expect(defaultMarginDate(new Date("2026-12-03T14:00:00Z"))).toBe("2026-12-02");
    // 20:00Z is already 04:00 on 2026-12-04 in Shanghai → T-1 is 2026-12-03.
    expect(defaultMarginDate(new Date("2026-12-03T20:00:00Z"))).toBe("2026-12-03");
    // 16:30Z = 00:30 on 2026-12-03 in Shanghai → T-1 is 2026-12-02.
    expect(defaultMarginDate(new Date("2026-12-02T16:30:00Z"))).toBe("2026-12-02");
  });

  it("rejects an impossible calendar date at validation time", async () => {
    await expect(
      executeEndpoint(endpointOf("cn.margin.szse"), { date: "2026-13-45" }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});

/* ------------------------------------------------------------------ */
/* cn.index.quote.tencent                                              */
/* ------------------------------------------------------------------ */

describe("cn.index.quote.tencent", () => {
  it("decodes the GBK index line and maps price/prevClose/open/high/low", async () => {
    const execution = await run(
      "cn.index.quote.tencent",
      respondWith(
        bytesResponse(tencentIndexBytes(), {
          contentType: "text/html; charset=GBK",
          text: tencentIndexText(),
        }),
      ),
      { symbol: "sh000300" },
    );
    expect(execution.data).toEqual({
      symbol: "000300.SH",
      name: "沪深300",
      price: 4059.93,
      prevClose: 4076.09,
      open: 4058.42,
      high: 4075.64,
      low: 4045.48,
    });
  });

  it("rejects v_pv_none_match and markup as decode_error", async () => {
    await expect(
      run(
        "cn.index.quote.tencent",
        respondWith(
          bytesResponse(new TextEncoder().encode('v_pv_none_match="1";'), {
            contentType: "text/html; charset=GBK",
            text: 'v_pv_none_match="1";',
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });

    await expect(
      run(
        "cn.index.quote.tencent",
        respondWith(
          bytesResponse(new TextEncoder().encode("<html>error</html>"), {
            contentType: "text/html; charset=utf-8",
            text: "<html>error</html>",
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("omits high/low when the feed is truncated", async () => {
    const truncated = TENCENT_INDEX_CELLS.slice(0, 6);
    const execution = await run(
      "cn.index.quote.tencent",
      respondWith(textOnlyResponse(tencentIndexText(truncated), "text/html; charset=utf-8")),
      { symbol: "sh000300" },
    );
    const data = execution.data as Record<string, unknown>;
    expect(data.price).toBe(4059.93);
    expect(data).not.toHaveProperty("high");
    expect(data).not.toHaveProperty("low");
  });

  it("accepts sh/sz prefixes and platform suffixes, rejects ambiguous bare codes", () => {
    expect(tencentIndexSymbol("sh000300")).toBe("sh000300");
    expect(tencentIndexSymbol("000300.SH")).toBe("sh000300");
    expect(tencentIndexSymbol("399001.SZ")).toBe("sz399001");
    expect(() => tencentIndexSymbol("000300")).toThrow(/invalid index symbol/);
    expect(() => tencentIndexSymbol("000001.SH")).not.toThrow();
    expect(endpointOf("cn.index.quote.tencent").buildRequest({ symbol: "000300.SH" }).url).toBe(
      "https://qt.gtimg.cn/q=sh000300",
    );
  });

  it("rejects a bare six-digit index symbol at validation time", async () => {
    await expect(
      executeEndpoint(endpointOf("cn.index.quote.tencent"), { symbol: "000300" }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});

/* ------------------------------------------------------------------ */
/* cn.equity.kline_sina                                                */
/* ------------------------------------------------------------------ */

describe("cn.equity.kline_sina", () => {
  it("recovers the symbol from the request URL and keeps volume in shares", async () => {
    const execution = await run(
      "cn.equity.kline_sina",
      respondWith({
        ...jsonResponse(SINA_KLINE_ROWS),
        url: SINA_KLINE_URL,
      } as TestResponse),
      { symbol: "600519.SH", limit: 5 },
    );
    expect(execution.data).toEqual({
      symbol: "600519.SH",
      bars: [
        {
          date: "2026-12-02",
          open: 1470.58,
          high: 1494.74,
          low: 1462,
          close: 1481.78,
          volume: 3_982_832,
        },
        {
          date: "2026-12-03",
          open: 1477.02,
          high: 1485,
          low: 1466,
          close: 1485,
          volume: 2_983_443,
        },
      ],
    });
  });

  it("omits the symbol when the transport double cannot expose a URL", async () => {
    const execution = await run("cn.equity.kline_sina", respondWith(jsonResponse(SINA_KLINE_ROWS)));
    const data = execution.data as { symbol?: string; bars: unknown[] };
    expect(data.symbol).toBeUndefined();
    expect(data.bars).toHaveLength(2);
  });

  it("sorts, de-duplicates and drops invalid rows", async () => {
    const execution = await run(
      "cn.equity.kline_sina",
      respondWith(
        jsonResponse([
          { day: "2026-12-03", open: "10", high: "11", low: "9", close: "10.5", volume: "1000" },
          { day: "2026-12-01", open: "10", high: "11", low: "9", close: "10.2", volume: "1000" },
          { day: "2026-12-01", open: "10", high: "12", low: "9.5", close: "11", volume: "2000" },
          { day: "2026-12-02", open: "0", high: "11", low: "9", close: "10", volume: "1" },
          { day: "2026-12-02", open: "10", high: "9", low: "11", close: "10", volume: "1" },
          { day: "2026-12-02", open: "10", high: "11", low: "9", close: "x", volume: "1" },
          { day: "2026-13-45", open: "10", high: "11", low: "9", close: "10", volume: "1" },
        ]),
      ),
      { symbol: "600519.SH", limit: 5 },
    );
    expect((execution.data as { bars: unknown[] }).bars).toEqual([
      { date: "2026-12-01", open: 10, high: 12, low: 9.5, close: 11, volume: 2000 },
      { date: "2026-12-03", open: 10, high: 11, low: 9, close: 10.5, volume: 1000 },
    ]);
  });

  it("treats an empty array as an empty series and null as decode_error", async () => {
    const empty = await run("cn.equity.kline_sina", respondWith(jsonResponse([])));
    expect(empty.data).toEqual({ bars: [] });

    await expect(
      run("cn.equity.kline_sina", respondWith(jsonResponse(null))),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("fails as decode_error only when every row is unusable", async () => {
    await expect(
      run(
        "cn.equity.kline_sina",
        respondWith(
          jsonResponse([
            { day: "2026-12-02", open: "0", high: "1", low: "0", close: "0", volume: "1" },
          ]),
        ),
      ),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("builds the datalen request and rejects Beijing symbols", async () => {
    const definition = endpointOf("cn.equity.kline_sina");
    const request = definition.buildRequest({ symbol: "600519.SH", limit: 5 });
    expect(request.url).toContain("symbol=sh600519");
    expect(request.url).toContain("scale=240");
    expect(request.url).toContain("ma=no");
    expect(request.url).toContain("datalen=5");
    expect(request.headers?.Referer).toBe("https://finance.sina.com.cn/");

    expect(() => definition.buildRequest({ symbol: "920000.BJ", limit: 5 })).toThrow(
      /not supported/,
    );
    await expect(
      executeEndpoint(definition, { symbol: "600519.SH", limit: 641 }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });

  it("is tried as the second fallback when the Tencent daily feed dies", async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.includes("fqkline/get")) throw new Error("simulated socket reset");
      return { ...jsonResponse(SINA_KLINE_ROWS), url } as TestResponse;
    };
    const execution = await executeEndpointWithFallbacks(
      endpointOf("cn.equity.daily_tx"),
      { symbol: "600519.SH", limit: 2 },
      {
        fetchImpl,
        resolve: (id) => builtinEndpoints.find((candidate) => candidate.id === id),
      },
    );
    expect(execution.usedId).toBe("cn.equity.kline_sina");
    expect(execution.attempts).toHaveLength(1);
    expect(execution.attempts?.[0]?.id).toBe("cn.equity.daily_tx");
    expect(calls.some((url) => url.includes("getKLineData"))).toBe(true);
    const data = execution.data as { symbol?: string; bars: unknown[] };
    expect(data.symbol).toBe("600519.SH");
    expect(data.bars).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* cn.index.valuation.csi                                              */
/* ------------------------------------------------------------------ */

describe("cn.index.valuation.csi", () => {
  it("validates the OLE2 workbook and reads the index code from its name", async () => {
    const execution = await run("cn.index.valuation.csi", respondWith(csiIndicatorResponse()));
    expect(execution.data).toEqual({
      indexCode: "000300",
      bytes: 512,
      contentType: "application/vnd.ms-excel",
    });
  });

  it("extracts other index codes from the embedded document name", async () => {
    const bytes = new Uint8Array(512);
    bytes.set([0xd0, 0xcf, 0x11, 0xe0], 0);
    bytes.set(ascii("000905indicator.xls"), 64);
    expect(extractEmbeddedIndexCode(bytes)).toBe("000905");

    const execution = await run(
      "cn.index.valuation.csi",
      respondWith(csiIndicatorResponse(bytes)),
      { indexCode: "000905" },
    );
    expect((execution.data as { indexCode: string }).indexCode).toBe("000905");
  });

  it("rejects markup, non-OLE2 content and empty bodies", async () => {
    const markup = new TextEncoder().encode("<html>AccessDenied</html>");
    await expect(
      run("cn.index.valuation.csi", respondWith(csiIndicatorResponse(markup))),
    ).rejects.toMatchObject({ code: "decode_error" });

    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]);
    await expect(
      run("cn.index.valuation.csi", respondWith(csiIndicatorResponse(zip))),
    ).rejects.toMatchObject({ code: "decode_error" });

    await expect(
      run("cn.index.valuation.csi", respondWith(csiIndicatorResponse(new Uint8Array(0)))),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("rejects a workbook with no identifiable code in its document name", async () => {
    const anonymous = new Uint8Array(256);
    anonymous.set([0xd0, 0xcf, 0x11, 0xe0], 0);
    await expect(
      run("cn.index.valuation.csi", respondWith(csiIndicatorResponse(anonymous))),
    ).rejects.toMatchObject({ code: "decode_error" });
  });

  it("builds the per-index indicator URL, defaulting to 000300", () => {
    const definition = endpointOf("cn.index.valuation.csi");
    expect(definition.buildRequest({}).url).toBe(
      "https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/indicator/000300indicator.xls",
    );
    expect(definition.buildRequest({ indexCode: "000905" }).url).toContain(
      "/indicator/000905indicator.xls",
    );
    expect(definition.buildRequest({ indexCode: "000905" }).headers?.Referer).toBe(
      "https://www.csindex.com.cn/",
    );
  });

  it("rejects a malformed index code at validation time", async () => {
    await expect(
      executeEndpoint(endpointOf("cn.index.valuation.csi"), { indexCode: "300" }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});
