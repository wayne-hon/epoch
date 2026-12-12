import { afterEach, describe, expect, it, vi } from "vitest";
import { cnMarket } from "../markets";
import { CandleSchema } from "../schemas";
import type { MarketDataProvider } from "./provider";
import {
  aShareSymbolFromCode,
  createEastmoneyProvider,
  createTushareProvider,
  EASTMONEY_DAILY_KLT,
  EASTMONEY_DEFAULT_TIMEOUT_MS,
  EASTMONEY_FIELD_NOTES,
  EASTMONEY_FIELDS1,
  EASTMONEY_FIELDS2,
  EASTMONEY_KLINE_URL,
  EASTMONEY_LIST_FIELD_NOTES,
  EASTMONEY_LIST_FIELDS,
  EASTMONEY_LIST_FS,
  EASTMONEY_LIST_MAX_PAGE_SIZE,
  EASTMONEY_LIST_URL,
  EastmoneyError,
  type EastmoneyFetch,
  EastmoneyProvider,
  type EastmoneyUniverseOptions,
  type EastmoneyUniverseRow,
  formatEastmoneyDate,
  isBShareCode,
  mapEastmoneyKlines,
  mapEastmoneyUniverse,
  mapEastmoneyUniverseRows,
  mapTushareDaily,
  mapTushareUniverse,
  parseEastmoneyKlineResponse,
  parseEastmoneyKlineRow,
  parseEastmoneyUniverseResponse,
  parseTushareDailyResponse,
  TUSHARE_API_URL,
  TUSHARE_DAILY_FIELDS,
  TUSHARE_FIELD_NOTES,
  TUSHARE_UNIVERSE,
  type TushareFetch,
  TushareProvider,
  toEastmoneySecid,
  toTushareCode,
} from "./providers";
import {
  EASTMONEY_EMPTY_PAYLOAD_FIXTURE,
  EASTMONEY_ERROR_PAYLOAD_FIXTURE,
  EASTMONEY_KLINE_PAYLOAD_FIXTURE,
  EASTMONEY_KLINE_ROWS_FIXTURE,
  TUSHARE_DAILY_FIXTURE,
  TUSHARE_DAILY_PAYLOAD_FIXTURE,
  TUSHARE_ERROR_PAYLOAD_FIXTURE,
} from "./providers/fixtures";
import { SyntheticMarketDataProvider } from "./synthetic";

interface RecordedCall {
  url: string;
  init?: NonNullable<Parameters<TushareFetch>[1]>;
}

/** In-memory transport: no network, records the request for assertions. */
function fakeFetch(payload: unknown, calls: RecordedCall[] = [], status = 200): TushareFetch {
  return async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
  };
}

const asOf = new Date(Date.UTC(2026, 11, 1));

describe("mapTushareDaily", () => {
  const candles = mapTushareDaily(TUSHARE_DAILY_FIXTURE);

  it("maps the fixture to ascending, de-duplicated candles", () => {
    expect(candles.map((candle) => candle.time)).toEqual([
      "2023-01-03T00:00:00.000Z",
      "2023-01-05T00:00:00.000Z",
      "2023-01-06T00:00:00.000Z",
      "2023-01-10T00:00:00.000Z",
    ]);
  });

  it("converts OHLC as-is and vol from lots to shares", () => {
    expect(candles[0]).toEqual({
      time: "2023-01-03T00:00:00.000Z",
      open: 1_690,
      high: 1_702,
      low: 1_680,
      close: 1_698.6,
      volume: 2_811_000,
    });
  });

  it("keeps the last row for a duplicated trade date", () => {
    expect(candles[1]).toEqual({
      time: "2023-01-05T00:00:00.000Z",
      open: 1_711,
      high: 1_740,
      low: 1_701,
      close: 1_736.2,
      volume: 4_100_000,
    });
  });

  it("drops rows with unusable OHLC or trade date and defaults missing volume to zero", () => {
    expect(candles).toHaveLength(4);
    expect(candles[2]?.volume).toBe(0);
    expect(candles[3]?.volume).toBe(0);
    expect(candles.map((candle) => candle.time)).not.toContain("2023-01-04T00:00:00.000Z");
    expect(candles.map((candle) => candle.time)).not.toContain("2023-01-09T00:00:00.000Z");
  });

  it("always satisfies the Candle wire contract", () => {
    for (const candle of candles) {
      expect(() => CandleSchema.parse(candle)).not.toThrow();
    }
  });

  it("returns an empty array for empty input", () => {
    expect(mapTushareDaily([])).toEqual([]);
  });
});

describe("parseTushareDailyResponse", () => {
  it("keys values by field name rather than item position", () => {
    const rows = parseTushareDailyResponse(TUSHARE_DAILY_PAYLOAD_FIXTURE);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      trade_date: "20230105",
      open: 1_710.5,
      high: 1_735,
      low: 1_700,
      close: 1_729,
      vol: 35_223.45,
    });
  });

  it("returns no rows for an empty result set", () => {
    expect(parseTushareDailyResponse({ code: 0, data: { fields: [], items: [] } })).toEqual([]);
  });

  it("throws on vendor error envelopes", () => {
    expect(() => parseTushareDailyResponse(TUSHARE_ERROR_PAYLOAD_FIXTURE)).toThrow(/2002/);
  });

  it("throws on malformed envelopes", () => {
    expect(() => parseTushareDailyResponse({ code: 0 })).toThrow(/data/);
    expect(() =>
      parseTushareDailyResponse({ code: 0, data: { fields: "nope", items: [] } }),
    ).toThrow(/fields/);
  });
});

describe("toTushareCode", () => {
  it("normalises bare and suffixed A-share codes", () => {
    expect(toTushareCode("600519")).toBe("600519.SH");
    expect(toTushareCode("000858.sz")).toBe("000858.SZ");
    expect(toTushareCode(" 300750 ")).toBe("300750.SZ");
    expect(toTushareCode("830799")).toBe("830799.BJ");
  });

  it("rejects symbols it cannot map", () => {
    expect(() => toTushareCode("AAPL")).toThrow(/ts_code/);
    expect(() => toTushareCode("12345")).toThrow(/ts_code/);
  });
});

describe("mapTushareUniverse", () => {
  it("maps and de-duplicates codes against the built-in A-share pool", () => {
    const mapped = mapTushareUniverse(["600519.SH", "600519", "000858.SZ"]);
    expect(mapped.map((item) => item.symbol)).toEqual(["600519.SH", "000858.SZ"]);
    expect(mapped[0]).toMatchObject({ market: "cn", exchange: "SSE", lotSize: 100 });
  });

  it("skips codes outside the built-in pool", () => {
    expect(mapTushareUniverse(["999999.SH"])).toEqual([]);
    expect(mapTushareUniverse([])).toEqual([]);
  });
});

describe("TushareProvider", () => {
  it("declares a delayed, non-PIT feed", () => {
    const provider = new TushareProvider({ asOf });
    expect(provider.id).toBe("tushare");
    expect(provider.capabilities).toEqual({
      pointInTime: false,
      delayMinutes: 15,
      source: "tushare",
      asOf: "2026-12-01T00:00:00.000Z",
    });
  });

  it("maps the built-in stock pool into instrument seeds", async () => {
    const provider = new TushareProvider({ asOf });
    const instruments = await provider.listInstruments();
    const equities = cnMarket.instruments.filter((item) => item.assetClass === "equity");

    expect(instruments.map((item) => item.symbol)).toEqual(equities.map((item) => item.symbol));
    for (const instrument of instruments) {
      expect(instrument.market).toBe("cn");
      expect(["SSE", "SZSE"]).toContain(instrument.exchange);
      expect(instrument.currency).toBe("CNY");
      expect(instrument.lotSize).toBe(100);
      expect(instrument.priceLimitPct ?? 0).toBeGreaterThan(0);
    }
    expect(TUSHARE_UNIVERSE).toContain("600519.SH");
    expect(await provider.listInstruments()).not.toBe(instruments);
  });

  it("posts a daily request through the injected transport and maps the response", async () => {
    const calls: RecordedCall[] = [];
    const provider = new TushareProvider({
      token: "fixture-token",
      fetchImpl: fakeFetch(TUSHARE_DAILY_PAYLOAD_FIXTURE, calls),
      asOf,
    });

    const candles = await provider.getCandles({
      symbol: "600519",
      interval: "1d",
      from: new Date(Date.UTC(2023, 0, 1)),
      to: new Date(Date.UTC(2023, 0, 31)),
      limit: 1,
    });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(TUSHARE_API_URL);
    expect(call.init?.method).toBe("POST");
    expect(call.init?.headers?.["Content-Type"]).toBe("application/json");
    const body = JSON.parse(call.init?.body ?? "{}") as {
      api_name: string;
      token: string;
      params: { ts_code: string; start_date: string; end_date: string };
      fields: string;
    };
    expect(body.api_name).toBe("daily");
    expect(body.token).toBe("fixture-token");
    expect(body.params).toEqual({
      ts_code: "600519.SH",
      start_date: "20230101",
      end_date: "20230131",
    });
    expect(body.fields).toBe(TUSHARE_DAILY_FIELDS);

    expect(candles).toEqual([
      {
        time: "2023-01-05T00:00:00.000Z",
        open: 1_710.5,
        high: 1_735,
        low: 1_700,
        close: 1_729,
        volume: 3_522_345,
      },
    ]);
  });

  it("refuses to fetch without an injected transport", async () => {
    const provider = new TushareProvider({ token: "fixture-token" });
    await expect(provider.getCandles({ symbol: "600519.SH", interval: "1d" })).rejects.toThrow(
      /fetchImpl/,
    );
  });

  it("requires a token once a transport is injected", async () => {
    const provider = new TushareProvider({
      fetchImpl: fakeFetch(TUSHARE_DAILY_PAYLOAD_FIXTURE),
    });
    await expect(provider.getCandles({ symbol: "600519.SH", interval: "1d" })).rejects.toThrow(
      /token/,
    );
  });

  it("only serves daily bars", async () => {
    const provider = new TushareProvider({
      token: "fixture-token",
      fetchImpl: fakeFetch(TUSHARE_DAILY_PAYLOAD_FIXTURE),
    });
    await expect(provider.getCandles({ symbol: "600519.SH", interval: "1h" })).rejects.toThrow(
      /1d/,
    );
  });

  it("surfaces HTTP failures", async () => {
    const provider = new TushareProvider({
      token: "fixture-token",
      fetchImpl: fakeFetch(TUSHARE_DAILY_PAYLOAD_FIXTURE, [], 500),
    });
    await expect(provider.getCandles({ symbol: "600519.SH", interval: "1d" })).rejects.toThrow(
      /HTTP 500/,
    );
  });

  it("surfaces vendor error envelopes", async () => {
    const provider = new TushareProvider({
      token: "fixture-token",
      fetchImpl: fakeFetch(TUSHARE_ERROR_PAYLOAD_FIXTURE),
    });
    await expect(provider.getCandles({ symbol: "600519.SH", interval: "1d" })).rejects.toThrow(
      /2002/,
    );
  });

  it("is created through the factory", () => {
    const provider = createTushareProvider({ asOf });
    expect(provider.id).toBe("tushare");
    expect(provider.capabilities?.source).toBe("tushare");
  });
});

describe("ProviderCapabilities", () => {
  it("introduces a compatible seam for both providers", () => {
    const providers: MarketDataProvider[] = [
      new SyntheticMarketDataProvider({ asOf }),
      new TushareProvider({ asOf }),
    ];
    for (const provider of providers) {
      expect(provider.capabilities).toBeDefined();
      const declared = provider.capabilities!;
      expect(new Date(declared.asOf).toISOString()).toBe(declared.asOf);
    }
  });

  it("marks synthetic data as deterministic and zero-delay", () => {
    const provider = new SyntheticMarketDataProvider({ asOf });
    expect(provider.capabilities).toEqual({
      pointInTime: true,
      delayMinutes: 0,
      source: "synthetic",
      asOf: "2026-12-01T00:00:00.000Z",
    });
  });
});

describe("TUSHARE_FIELD_NOTES", () => {
  it("documents units and the missing announcement time", () => {
    expect(TUSHARE_FIELD_NOTES.api).toContain("daily");
    expect(TUSHARE_FIELD_NOTES.tradeDate).toContain("YYYYMMDD");
    expect(TUSHARE_FIELD_NOTES.volume).toContain("100");
    expect(TUSHARE_FIELD_NOTES.pointInTime).toMatch(/PIT/);
    expect(TUSHARE_FIELD_NOTES.pointInTime).toMatch(/公告/);
  });
});

// ---------------------------------------------------------------------------
// Eastmoney (东方财富) public kline adapter
// ---------------------------------------------------------------------------

interface EastmoneyRecordedCall {
  url: string;
  init?: NonNullable<Parameters<EastmoneyFetch>[1]>;
}

/** In-memory Eastmoney transport: no network, records the request. */
function fakeEastmoneyFetch(
  payload: unknown,
  calls: EastmoneyRecordedCall[] = [],
  status = 200,
): EastmoneyFetch {
  return async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
  };
}

function captureError(fn: () => unknown): EastmoneyError {
  try {
    fn();
  } catch (error) {
    if (error instanceof EastmoneyError) return error;
    throw error;
  }
  throw new Error("Expected the call to throw an EastmoneyError.");
}

async function captureRejection(promise: Promise<unknown>): Promise<EastmoneyError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EastmoneyError) return error;
    throw error;
  }
  throw new Error("Expected the call to reject with an EastmoneyError.");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("toEastmoneySecid", () => {
  it("maps exchange suffixes and bare A-share prefixes", () => {
    expect(toEastmoneySecid("600519.SH")).toBe("1.600519");
    expect(toEastmoneySecid("600519")).toBe("1.600519");
    expect(toEastmoneySecid("000001.SZ")).toBe("0.000001");
    expect(toEastmoneySecid(" 300750 ")).toBe("0.300750");
    expect(toEastmoneySecid("510300.SH")).toBe("1.510300");
    expect(toEastmoneySecid("900901")).toBe("1.900901");
    expect(toEastmoneySecid("830799.BJ")).toBe("0.830799");
    expect(toEastmoneySecid("430047")).toBe("0.430047");
  });

  it("lets the suffix disambiguate codes shared by two exchanges", () => {
    expect(toEastmoneySecid("000001.SH")).toBe("1.000001"); // 上证指数
    expect(toEastmoneySecid("000001.SZ")).toBe("0.000001"); // 平安银行
    expect(toEastmoneySecid("000001")).toBe("0.000001"); // prefix rule: 0 → 深市
  });

  it("rejects symbols it cannot map", () => {
    expect(() => toEastmoneySecid("AAPL")).toThrow(/secid/);
    expect(() => toEastmoneySecid("12345")).toThrow(/secid/);
    expect(() => toEastmoneySecid("600519.HK")).toThrow(/secid/);
    expect(() => toEastmoneySecid("700000")).toThrow(/exchange/);
  });
});

describe("parseEastmoneyKlineRow", () => {
  it("keeps the vendor's close-before-high column order", () => {
    const row = parseEastmoneyKlineRow(
      "2018-01-02,415.20,419.05,425.36,405.09,49612,3482407648.00,4.91",
    );
    expect(row).toEqual({
      date: "2018-01-02",
      open: "415.20",
      close: "419.05",
      high: "425.36",
      low: "405.09",
      volumeLots: "49612",
      amount: "3482407648.00",
      amplitude: "4.91",
    });
  });

  it("treats a `-` cell as a missing number", () => {
    const row = parseEastmoneyKlineRow("2018-01-04,436.60,452.27,458.70,434.53,-,-,-");
    expect(row.volumeLots).toBeNull();
    expect(row.amount).toBeNull();
    expect(row.amplitude).toBeNull();
  });

  it("rejects rows with too few columns", () => {
    const error = captureError(() => parseEastmoneyKlineRow("2018-01-02,415.20,419.05", 3));
    expect(error.kind).toBe("payload");
    expect(error.message).toMatch(/index 3/);
  });
});

describe("parseEastmoneyKlineResponse", () => {
  it("parses the real payload into rows plus identity", () => {
    const parsed = parseEastmoneyKlineResponse(EASTMONEY_KLINE_PAYLOAD_FIXTURE);
    expect(parsed.name).toBe("贵州茅台");
    expect(parsed.code).toBe("600519");
    expect(parsed.rows).toHaveLength(9);
    expect(parsed.rows[0]).toMatchObject({
      date: "2018-01-02",
      open: "415.20",
      close: "419.05",
      high: "425.36",
    });
  });

  it("returns an empty row list for a range without bars", () => {
    const parsed = parseEastmoneyKlineResponse(EASTMONEY_EMPTY_PAYLOAD_FIXTURE);
    expect(parsed.rows).toEqual([]);
    expect(parsed.name).toBe("中芯国际");
  });

  it("classifies vendor failures (rc != 0) separately from payload failures", () => {
    const vendor = captureError(() => parseEastmoneyKlineResponse(EASTMONEY_ERROR_PAYLOAD_FIXTURE));
    expect(vendor.kind).toBe("vendor");
    expect(vendor.rc).toBe(100);
    expect(vendor.message).toMatch(/rc=100/);

    const missingData = captureError(() => parseEastmoneyKlineResponse({ rc: 0, data: null }));
    expect(missingData.kind).toBe("payload");

    expect(captureError(() => parseEastmoneyKlineResponse({})).kind).toBe("payload");
    expect(captureError(() => parseEastmoneyKlineResponse([])).kind).toBe("payload");
    expect(
      captureError(() => parseEastmoneyKlineResponse({ rc: 0, data: { klines: [1] } })).kind,
    ).toBe("payload");
  });
});

describe("mapEastmoneyKlines", () => {
  const candles = mapEastmoneyKlines(EASTMONEY_KLINE_ROWS_FIXTURE);

  it("sorts, de-duplicates and converts lots to shares", () => {
    expect(candles.map((candle) => candle.time)).toEqual([
      "2018-01-02T00:00:00.000Z",
      "2018-01-03T00:00:00.000Z",
      "2018-01-04T00:00:00.000Z",
      "2018-01-05T00:00:00.000Z",
    ]);
    expect(candles[0]).toEqual({
      time: "2018-01-02T00:00:00.000Z",
      open: 415.2,
      high: 425.36,
      low: 405.09,
      close: 419.05,
      volume: 4_961_200,
    });
    // The revised 2018-01-03 row (last one wins) turns 60,000 lots into shares.
    expect(candles[1]?.volume).toBe(6_000_000);
    // A `"-"` volume is a priced-but-suspended session, not a dropped bar.
    expect(candles[2]?.volume).toBe(0);
  });

  it("drops bars with bad dates, non-positive OHLC, high<low or missing fields", () => {
    expect(candles).toHaveLength(4);
    expect(candles.map((candle) => candle.time)).not.toContain("2018-01-08T00:00:00.000Z");
    expect(candles.map((candle) => candle.time)).not.toContain("2018-01-09T00:00:00.000Z");
    expect(candles.map((candle) => candle.time)).not.toContain("2018-01-10T00:00:00.000Z");
    for (const candle of candles) {
      expect(candle.high).toBeGreaterThanOrEqual(candle.low);
      expect(candle.open).toBeGreaterThan(0);
      expect(candle.close).toBeGreaterThan(0);
    }
  });

  it("always satisfies the Candle wire contract", () => {
    for (const candle of candles) {
      expect(() => CandleSchema.parse(candle)).not.toThrow();
    }
  });

  it("returns an empty array for empty input", () => {
    expect(mapEastmoneyKlines([])).toEqual([]);
  });
});

describe("mapEastmoneyUniverse", () => {
  it("maps and de-duplicates codes against the built-in A-share pool", () => {
    const mapped = mapEastmoneyUniverse(["600519.SH", "600519", "000858.SZ"]);
    expect(mapped.map((item) => item.symbol)).toEqual(["600519.SH", "000858.SZ"]);
    expect(mapped[0]).toMatchObject({ market: "cn", exchange: "SSE", lotSize: 100 });
  });

  it("skips codes outside the built-in pool", () => {
    expect(mapEastmoneyUniverse(["999999.SH"])).toEqual([]);
    expect(mapEastmoneyUniverse([])).toEqual([]);
  });
});

describe("EastmoneyProvider", () => {
  it("declares a non-PIT feed with no subscription delay", () => {
    const provider = new EastmoneyProvider({ asOf });
    expect(provider.id).toBe("eastmoney");
    expect(provider.capabilities).toEqual({
      pointInTime: false,
      delayMinutes: 0,
      source: "eastmoney",
      asOf: "2026-12-01T00:00:00.000Z",
    });
    // Bars only exist after the close; 0 means "no vendor-side lag", not "PIT".
    expect(EASTMONEY_DEFAULT_TIMEOUT_MS).toBe(15_000);
  });

  it("maps the built-in A-share pool into instrument seeds", async () => {
    const provider = new EastmoneyProvider({ asOf });
    const instruments = await provider.listInstruments();
    const symbols = instruments.map((item) => item.symbol);

    expect(symbols).toContain("600519.SH");
    expect(symbols).toContain("000858.SZ");
    expect(symbols).toContain("510300.SH");
    for (const instrument of instruments) {
      expect(instrument.market).toBe("cn");
      expect(instrument.currency).toBe("CNY");
      expect(["SSE", "SZSE"]).toContain(instrument.exchange);
    }
    expect(await provider.listInstruments()).not.toBe(instruments);
  });

  it("requests daily forward-adjusted bars through the injected transport", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      fetchImpl: fakeEastmoneyFetch(EASTMONEY_KLINE_PAYLOAD_FIXTURE, calls),
      asOf,
      timeoutMs: 1_000,
    });

    const candles = await provider.getCandles({
      symbol: "600519.SH",
      interval: "1d",
      from: new Date(Date.UTC(2018, 0, 1)),
      to: new Date(Date.UTC(2018, 0, 12)),
    });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url.startsWith(`${EASTMONEY_KLINE_URL}?`)).toBe(true);
    expect(call.url).toContain("secid=1.600519");
    expect(call.url).toContain(`klt=${EASTMONEY_DAILY_KLT}`);
    expect(call.url).toContain("fqt=1");
    expect(call.url).toContain(`fields1=${EASTMONEY_FIELDS1}`);
    expect(call.url).toContain(`fields2=${EASTMONEY_FIELDS2}`);
    expect(call.url).toContain("beg=20180101");
    expect(call.url).toContain("end=20180112");
    expect(call.init?.method).toBe("GET");
    expect(call.init?.signal).toBeInstanceOf(AbortSignal);

    expect(candles).toHaveLength(9);
    expect(candles[0]).toEqual({
      time: "2018-01-02T00:00:00.000Z",
      open: 415.2,
      high: 425.36,
      low: 405.09,
      close: 419.05,
      volume: 4_961_200,
    });
  });

  it("returns the vendor display name alongside the candles", async () => {
    const provider = new EastmoneyProvider({
      fetchImpl: fakeEastmoneyFetch(EASTMONEY_KLINE_PAYLOAD_FIXTURE),
      asOf,
    });
    const series = await provider.getCandleSeries({ symbol: "600519", interval: "1d" });
    expect(series.name).toBe("贵州茅台");
    expect(series.code).toBe("600519");
    expect(series.rowsFetched).toBe(9);
    expect(series.candles).toHaveLength(9);
  });

  it("filters to the requested window and applies limit to the tail", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      fetchImpl: fakeEastmoneyFetch(EASTMONEY_KLINE_PAYLOAD_FIXTURE, calls),
      asOf,
    });

    const candles = await provider.getCandles({
      symbol: "600519.SH",
      interval: "1d",
      from: new Date(Date.UTC(2018, 0, 5)),
      to: new Date(Date.UTC(2018, 0, 10)),
      limit: 2,
    });

    expect(calls[0]!.url).toContain("beg=20180105");
    expect(calls[0]!.url).toContain("end=20180110");
    expect(candles.map((candle) => candle.time)).toEqual([
      "2018-01-09T00:00:00.000Z",
      "2018-01-10T00:00:00.000Z",
    ]);
  });

  it("can be asked for raw (unadjusted) prices", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      fetchImpl: fakeEastmoneyFetch(EASTMONEY_KLINE_PAYLOAD_FIXTURE, calls),
      fqt: 0,
      asOf,
    });
    await provider.getCandles({ symbol: "600519.SH", interval: "1d", limit: 1 });
    expect(calls[0]!.url).toContain("fqt=0");
  });

  it("rejects intervals it does not serve without touching the transport", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      fetchImpl: fakeEastmoneyFetch(EASTMONEY_KLINE_PAYLOAD_FIXTURE, calls),
      asOf,
    });
    await expect(provider.getCandles({ symbol: "600519.SH", interval: "1h" })).rejects.toThrow(
      /1d/,
    );
    expect(calls).toHaveLength(0);
  });

  it("classifies HTTP, vendor, network and timeout failures", async () => {
    const http = new EastmoneyProvider({
      fetchImpl: fakeEastmoneyFetch(EASTMONEY_KLINE_PAYLOAD_FIXTURE, [], 500),
      asOf,
    });
    const httpError = await captureRejection(
      http.getCandles({ symbol: "600519.SH", interval: "1d" }),
    );
    expect(httpError.kind).toBe("http");
    expect(httpError.status).toBe(500);

    const vendor = new EastmoneyProvider({
      fetchImpl: fakeEastmoneyFetch(EASTMONEY_ERROR_PAYLOAD_FIXTURE),
      asOf,
    });
    const vendorError = await captureRejection(
      vendor.getCandles({ symbol: "600519.SH", interval: "1d" }),
    );
    expect(vendorError.kind).toBe("vendor");
    expect(vendorError.rc).toBe(100);

    const offline = new EastmoneyProvider({
      fetchImpl: async () => {
        throw new Error("ECONNRESET");
      },
      asOf,
    });
    const networkError = await captureRejection(
      offline.getCandles({ symbol: "600519.SH", interval: "1d" }),
    );
    expect(networkError.kind).toBe("network");
    expect(networkError.message).toMatch(/ECONNRESET/);

    const hanging: EastmoneyFetch = (_url, init) =>
      new Promise<never>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        const abort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    const slow = new EastmoneyProvider({ fetchImpl: hanging, timeoutMs: 5, asOf });
    const timeoutError = await captureRejection(
      slow.getCandles({ symbol: "600519.SH", interval: "1d" }),
    );
    expect(timeoutError.kind).toBe("timeout");
    expect(timeoutError.message).toMatch(/timed out after 5ms/);
  });

  it("fails clearly when no transport exists at all", async () => {
    vi.stubGlobal("fetch", undefined);
    const provider = new EastmoneyProvider({ asOf });
    const error = await captureRejection(
      provider.getCandles({ symbol: "600519.SH", interval: "1d" }),
    );
    expect(error.kind).toBe("network");
    expect(error.message).toMatch(/fetchImpl/);
  });

  it("is created through the factory", () => {
    const provider = createEastmoneyProvider({
      asOf,
      fetchImpl: fakeEastmoneyFetch(EASTMONEY_KLINE_PAYLOAD_FIXTURE),
    });
    expect(provider.id).toBe("eastmoney");
    expect(provider.capabilities.source).toBe("eastmoney");
  });

  it("exposes the same MarketDataProvider seam as the other adapters", () => {
    const providers: MarketDataProvider[] = [
      new SyntheticMarketDataProvider({ asOf }),
      new TushareProvider({ asOf }),
      new EastmoneyProvider({ asOf }),
    ];
    for (const provider of providers) {
      const declared = provider.capabilities;
      expect(declared).toBeDefined();
      expect(new Date(declared!.asOf).toISOString()).toBe(declared!.asOf);
    }
  });
});

describe("EASTMONEY_FIELD_NOTES", () => {
  it("documents secid, units, adjustment and the PIT caveat", () => {
    expect(formatEastmoneyDate(new Date(Date.UTC(2018, 0, 2)))).toBe("20180102");
    expect(EASTMONEY_FIELD_NOTES.api).toContain("kline");
    expect(EASTMONEY_FIELD_NOTES.secid).toContain("1.600519");
    expect(EASTMONEY_FIELD_NOTES.volume).toContain("100");
    expect(EASTMONEY_FIELD_NOTES.priceAdjustment).toMatch(/追溯/);
    expect(EASTMONEY_FIELD_NOTES.pointInTime).toMatch(/PIT/);
    expect(EASTMONEY_FIELD_NOTES.negativePrices).toMatch(/负/);
  });
});

// ---------------------------------------------------------------------------
// A-share universe (clist)
// ---------------------------------------------------------------------------

/** One `data.diff[]` row as the vendor sends it. */
function listRow(
  code: string,
  name: string,
  price: unknown,
  marketCap: unknown,
): Record<string, unknown> {
  return { f12: code, f14: name, f2: price, f20: marketCap };
}

function listPayload(
  rows: Array<Record<string, unknown>>,
  total: number,
  rc = 0,
): Record<string, unknown> {
  return { rc, data: { total, diff: rows } };
}

/** Paginated fake: answers page `pn` from `pages[pn - 1]`, past-the-end is null. */
function pagedListFetch(pages: unknown[], calls: EastmoneyRecordedCall[] = []): EastmoneyFetch {
  return async (url, init) => {
    calls.push({ url, init });
    const pn = Number(new URL(url).searchParams.get("pn") ?? "1");
    const payload = pages[pn - 1] ?? { rc: 0, data: null };
    return { ok: true, status: 200, json: async () => payload };
  };
}

/** Fake whose HTTP status follows `statuses` (last status repeats). */
function sequencedFetch(
  statuses: number[],
  payload: unknown,
  calls: EastmoneyRecordedCall[] = [],
): EastmoneyFetch {
  let index = 0;
  return async (url, init) => {
    calls.push({ url, init });
    const status = statuses[Math.min(index, statuses.length - 1)] ?? 200;
    index += 1;
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
  };
}

describe("aShareSymbolFromCode", () => {
  it("maps A-share prefixes onto exchange suffixes", () => {
    expect(aShareSymbolFromCode("600519")).toBe("600519.SH");
    expect(aShareSymbolFromCode("688981")).toBe("688981.SH");
    expect(aShareSymbolFromCode("000001")).toBe("000001.SZ");
    expect(aShareSymbolFromCode("002594")).toBe("002594.SZ");
    expect(aShareSymbolFromCode("300750")).toBe("300750.SZ");
    expect(aShareSymbolFromCode("430047")).toBe("430047.BJ");
    expect(aShareSymbolFromCode("830799")).toBe("830799.BJ");
    // Prefix rule only; B-share exclusion is a separate filter.
    expect(aShareSymbolFromCode("900901")).toBe("900901.SH");
  });

  it("rejects codes outside the A-share prefix rules", () => {
    expect(aShareSymbolFromCode("123456")).toBeNull();
    expect(aShareSymbolFromCode("700000")).toBeNull();
    expect(aShareSymbolFromCode("AAPL")).toBeNull();
    expect(aShareSymbolFromCode("60051")).toBeNull();
  });

  it("identifies B-share codes", () => {
    expect(isBShareCode("900901")).toBe(true);
    expect(isBShareCode("200002")).toBe(true);
    expect(isBShareCode("600519")).toBe(false);
    expect(isBShareCode("000001")).toBe(false);
  });
});

describe("parseEastmoneyUniverseResponse", () => {
  it("parses the array form with code/name/price/market cap", () => {
    const parsed = parseEastmoneyUniverseResponse(
      listPayload(
        [listRow("600519", "贵州茅台", 1_700, 2.1e12), listRow("000001", "平安银行", "-", null)],
        5_566,
      ),
    );
    expect(parsed.total).toBe(5_566);
    expect(parsed.rows).toEqual([
      { code: "600519", name: "贵州茅台", price: 1_700, marketCap: 2.1e12 },
      { code: "000001", name: "平安银行", price: "-", marketCap: null },
    ]);
  });

  it("normalises the object form of `data.diff`", () => {
    const parsed = parseEastmoneyUniverseResponse({
      rc: 0,
      data: { total: 2, diff: { "0": listRow("600000", "浦发银行", 10, 1e11) } },
    });
    expect(parsed.total).toBe(2);
    expect(parsed.rows).toHaveLength(1);
  });

  it("treats a null `data` as a past-the-end page", () => {
    expect(parseEastmoneyUniverseResponse({ rc: 0, data: null })).toEqual({
      total: null,
      rows: [],
    });
  });

  it("classifies vendor and payload failures", () => {
    const vendor = captureError(() =>
      parseEastmoneyUniverseResponse({ rc: 100, data: { total: 0, diff: [] } }),
    );
    expect(vendor.kind).toBe("vendor");
    expect(vendor.rc).toBe(100);

    expect(captureError(() => parseEastmoneyUniverseResponse({})).kind).toBe("payload");
    expect(
      captureError(() => parseEastmoneyUniverseResponse({ rc: 0, data: { total: 1, diff: [1] } }))
        .kind,
    ).toBe("payload");
    expect(
      captureError(() =>
        parseEastmoneyUniverseResponse({ rc: 0, data: { total: 1, diff: [{ f12: "AAPL" }] } }),
      ).kind,
    ).toBe("payload");
  });
});

describe("mapEastmoneyUniverseRows", () => {
  const rows: EastmoneyUniverseRow[] = [
    { code: "000858", name: "五粮液", price: 150, marketCap: 6e11 },
    { code: "600519", name: "贵州茅台", price: 1_700, marketCap: 2.1e12 },
    { code: "300750", name: "宁德时代", price: 250, marketCap: 1.2e12 },
    { code: "900901", name: "云赛B股", price: 0.6, marketCap: 2e9 },
    { code: "200002", name: "万科B", price: 5, marketCap: 1e9 },
    { code: "123456", name: "非A股", price: 1, marketCap: 1e8 },
    { code: "688555", name: "退市泽达", price: "-", marketCap: null },
    { code: "600001", name: "停牌股", price: "-", marketCap: 1e9 },
    { code: "600002", name: "*ST某某", price: 3, marketCap: 5e8 },
    { code: "600519", name: "贵州茅台", price: 1_700, marketCap: 2.1e12 },
  ];

  it("filters B shares, delisted, unpriced, ST and unmapped rows, then de-duplicates", () => {
    const { symbols, filtered } = mapEastmoneyUniverseRows(rows);
    expect(symbols.map((entry) => entry.symbol)).toEqual(["600519.SH", "300750.SZ", "000858.SZ"]);
    expect(filtered).toEqual({
      bShare: 2,
      delisted: 1,
      noPrice: 1,
      st: 1,
      unmapped: 1,
      duplicate: 1,
    });
  });

  it("keeps ST names when asked and sorts unknown market caps last", () => {
    const { symbols, filtered } = mapEastmoneyUniverseRows(rows, { includeSt: true });
    const st = symbols.find((entry) => entry.symbol === "600002.SH");
    expect(st).toMatchObject({ st: true, name: "*ST某某" });
    expect(filtered.st).toBe(0);
    // 600002 has the smallest cap in the set, so it sorts last.
    expect(symbols.at(-1)?.symbol).toBe("600002.SH");
  });
});

describe("EastmoneyProvider.listUniverse", () => {
  const fastOptions: EastmoneyUniverseOptions = { sleepMs: 0, retryBaseDelayMs: 0 };

  it("pages through the endpoint and returns a market-cap sorted universe", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      asOf,
      fetchImpl: pagedListFetch(
        [
          listPayload(
            [listRow("000858", "五粮液", 150, 6e11), listRow("600519", "贵州茅台", 1_700, 2.1e12)],
            3,
          ),
          listPayload([listRow("300750", "宁德时代", 250, 1.2e12)], 3),
        ],
        calls,
      ),
    });

    const universe = await provider.listUniverse(fastOptions);

    expect(calls).toHaveLength(2);
    const first = new URL(calls[0]!.url);
    expect(`${first.origin}${first.pathname}`).toBe(EASTMONEY_LIST_URL);
    expect(first.searchParams.get("pn")).toBe("1");
    expect(first.searchParams.get("pz")).toBe(String(EASTMONEY_LIST_MAX_PAGE_SIZE));
    expect(first.searchParams.get("po")).toBe("1");
    expect(first.searchParams.get("np")).toBe("1");
    expect(first.searchParams.get("fid")).toBe("f12");
    // `+` in `fs` stays literal on the wire (URLSearchParams would decode it to a space).
    expect(calls[0]!.url).toContain(`fs=${EASTMONEY_LIST_FS}`);
    expect(calls[0]!.url).toContain(`fields=${EASTMONEY_LIST_FIELDS}`);
    expect(new URL(calls[1]!.url).searchParams.get("pn")).toBe("2");

    expect(universe).toMatchObject({
      total: 3,
      rowsFetched: 3,
      pagesFetched: 2,
      truncated: false,
    });
    expect(universe.symbols.map((entry) => entry.symbol)).toEqual([
      "600519.SH",
      "300750.SZ",
      "000858.SZ",
    ]);
    expect(universe.symbols[0]).toMatchObject({
      code: "600519",
      name: "贵州茅台",
      price: 1_700,
      marketCap: 2.1e12,
      st: false,
    });
  });

  it("stops as soon as the vendor total is reached", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      asOf,
      fetchImpl: pagedListFetch(
        [
          listPayload(
            [listRow("600519", "贵州茅台", 1_700, 2.1e12), listRow("000858", "五粮液", 150, 6e11)],
            2,
          ),
        ],
        calls,
      ),
    });
    const universe = await provider.listUniverse(fastOptions);
    expect(calls).toHaveLength(1);
    expect(universe.pagesFetched).toBe(1);
    expect(universe.symbols).toHaveLength(2);
  });

  it("stops on a past-the-end page", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      asOf,
      fetchImpl: pagedListFetch(
        [listPayload([listRow("600519", "贵州茅台", 1_700, 2.1e12)], 10)],
        calls,
      ),
    });
    const universe = await provider.listUniverse(fastOptions);
    expect(calls).toHaveLength(2);
    expect(universe.rowsFetched).toBe(1);
    expect(universe.truncated).toBe(false);
  });

  it("respects maxPages and flags the result as truncated", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      asOf,
      fetchImpl: pagedListFetch(
        [
          listPayload([listRow("600519", "贵州茅台", 1_700, 2.1e12)], 10),
          listPayload([listRow("000858", "五粮液", 150, 6e11)], 10),
          listPayload([listRow("300750", "宁德时代", 250, 1.2e12)], 10),
        ],
        calls,
      ),
    });
    const universe = await provider.listUniverse({ ...fastOptions, pageSize: 1, maxPages: 2 });
    expect(calls).toHaveLength(2);
    expect(universe.rowsFetched).toBe(2);
    expect(universe.truncated).toBe(true);
  });

  it("retries 5xx and 429 responses with exponential backoff", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      asOf,
      fetchImpl: sequencedFetch(
        [500, 429, 200],
        listPayload([listRow("600519", "贵州茅台", 1_700, 2.1e12)], 1),
        calls,
      ),
    });
    const universe = await provider.listUniverse(fastOptions);
    expect(calls).toHaveLength(3);
    expect(universe.symbols).toHaveLength(1);
  });

  it("gives up after the retry budget", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      asOf,
      fetchImpl: sequencedFetch([500], { rc: 0, data: null }, calls),
    });
    const error = await captureRejection(provider.listUniverse(fastOptions));
    expect(error.kind).toBe("http");
    expect(error.status).toBe(500);
    // 1 initial attempt + 3 retries.
    expect(calls).toHaveLength(4);
  });

  it("does not retry non-retriable client errors", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({
      asOf,
      fetchImpl: sequencedFetch([404], { rc: 0, data: null }, calls),
    });
    const error = await captureRejection(provider.listUniverse(fastOptions));
    expect(error.kind).toBe("http");
    expect(error.status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it("filters ST by default and keeps it when includeSt is set", async () => {
    const page = listPayload(
      [listRow("600519", "贵州茅台", 1_700, 2.1e12), listRow("600002", "*ST某某", 3, 5e8)],
      2,
    );
    const provider = new EastmoneyProvider({ asOf, fetchImpl: pagedListFetch([page]) });
    const filtered = await provider.listUniverse(fastOptions);
    expect(filtered.symbols.map((entry) => entry.symbol)).toEqual(["600519.SH"]);
    expect(filtered.filtered.st).toBe(1);

    const kept = await provider.listUniverse({ ...fastOptions, includeSt: true });
    expect(kept.symbols.map((entry) => entry.symbol)).toEqual(["600519.SH", "600002.SH"]);
    expect(kept.symbols[1]).toMatchObject({ st: true });
  });

  it("accepts a per-call transport even when the provider has none", async () => {
    const calls: EastmoneyRecordedCall[] = [];
    const provider = new EastmoneyProvider({ asOf });
    const universe = await provider.listUniverse({
      ...fastOptions,
      fetchImpl: pagedListFetch(
        [listPayload([listRow("600519", "贵州茅台", 1_700, 2.1e12)], 1)],
        calls,
      ),
    });
    expect(calls).toHaveLength(1);
    expect(universe.symbols).toHaveLength(1);
  });

  it("reports progress once per page", async () => {
    const progress: Array<{ page: number; rows: number; collected: number; total: number }> = [];
    const provider = new EastmoneyProvider({
      asOf,
      fetchImpl: pagedListFetch([
        listPayload([listRow("600519", "贵州茅台", 1_700, 2.1e12)], 2),
        listPayload([listRow("000858", "五粮液", 150, 6e11)], 2),
      ]),
    });
    await provider.listUniverse({ ...fastOptions, onPage: (page) => progress.push(page) });
    expect(progress).toEqual([
      { page: 1, rows: 1, collected: 1, total: 2 },
      { page: 2, rows: 1, collected: 2, total: 2 },
    ]);
  });

  it("validates its page budget", async () => {
    const provider = new EastmoneyProvider({ asOf, fetchImpl: pagedListFetch([]) });
    await expect(provider.listUniverse({ pageSize: 0 })).rejects.toThrow(/positive integer/);
    await expect(provider.listUniverse({ maxPages: -1 })).rejects.toThrow(/positive integer/);
  });

  it("fails clearly when no transport exists at all", async () => {
    vi.stubGlobal("fetch", undefined);
    const provider = new EastmoneyProvider({ asOf });
    const error = await captureRejection(provider.listUniverse());
    expect(error.kind).toBe("network");
    expect(error.message).toMatch(/fetchImpl/);
  });
});

describe("EASTMONEY_LIST_FIELD_NOTES", () => {
  it("documents the 100-row page cap, the 5566 total and the non-PIT caveat", () => {
    expect(EASTMONEY_LIST_FIELD_NOTES.pageSize).toContain("100");
    expect(EASTMONEY_LIST_FIELD_NOTES.pageSize).toContain("5566");
    expect(EASTMONEY_LIST_FIELD_NOTES.symbol).toContain(".BJ");
    expect(EASTMONEY_LIST_FIELD_NOTES.pointInTime).toMatch(/PIT/);
  });
});

describe("Eastmoney live smoke (EPOCH_LIVE=1)", () => {
  const live = process.env.EPOCH_LIVE === "1";

  it.skipIf(!live)(
    "fetches a real year of 600519.SH daily bars",
    async () => {
      const provider = new EastmoneyProvider({ timeoutMs: 30_000 });
      const series = await provider.getCandleSeries({
        symbol: "600519.SH",
        interval: "1d",
        from: new Date(Date.UTC(2024, 0, 1)),
        to: new Date(Date.UTC(2024, 11, 31)),
      });

      expect(series.name).toBe("贵州茅台");
      // 2024 had 242 A-share sessions; allow a small vendor-side drift.
      expect(series.candles.length).toBeGreaterThan(230);
      expect(series.candles.length).toBeLessThanOrEqual(250);

      const times = series.candles.map((candle) => candle.time);
      expect(times).toEqual([...times].sort());
      expect(times[0]).toBe("2024-01-02T00:00:00.000Z");
      expect(times.at(-1)).toBe("2024-12-31T00:00:00.000Z");
      for (const candle of series.candles) {
        expect(() => CandleSchema.parse(candle)).not.toThrow();
        expect(candle.high).toBeGreaterThanOrEqual(candle.low);
        expect(candle.volume).toBeGreaterThanOrEqual(0);
      }
    },
    60_000,
  );

  it.skipIf(!live)(
    "uses the .SH suffix on the 上证指数 secid, not the SZ code",
    async () => {
      const provider = new EastmoneyProvider({ timeoutMs: 30_000 });
      const series = await provider.getCandleSeries({
        symbol: "000001.SH",
        interval: "1d",
        from: new Date(Date.UTC(2024, 0, 1)),
        to: new Date(Date.UTC(2024, 0, 31)),
      });

      expect(series.name).toBe("上证指数");
      expect(series.candles.length).toBeGreaterThan(15);
    },
    60_000,
  );

  it.skipIf(!live)(
    "lists the real A-share universe (first page)",
    async () => {
      const provider = new EastmoneyProvider({ timeoutMs: 30_000 });
      const universe = await provider.listUniverse({ maxPages: 1, sleepMs: 0 });

      expect(universe.total).toBeGreaterThan(5_000);
      expect(universe.pagesFetched).toBe(1);
      expect(universe.symbols.length).toBeGreaterThan(60);
      for (const entry of universe.symbols) {
        expect(entry.symbol).toMatch(/^\d{6}\.(SH|SZ|BJ)$/);
        expect(entry.price).toBeGreaterThan(0);
      }
      // The list is sorted by market cap: the first entry is worth more than the last.
      expect(universe.symbols[0]!.marketCap ?? 0).toBeGreaterThanOrEqual(
        universe.symbols.at(-1)!.marketCap ?? 0,
      );
    },
    60_000,
  );
});
