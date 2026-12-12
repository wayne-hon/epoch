import type { EastmoneyKlineRow } from "./eastmoney";
import type { TushareDailyRow } from "./tushare";

/**
 * Hand-written Tushare `daily` rows for tests and local smoke runs — no network.
 *
 * The fixture is deliberately messy: unsorted rows, a duplicated trade date (a
 * revised row), a suspended session without volume, numeric strings, a missing
 * OHLC column and an invalid trade date. `mapTushareDaily` must cope with all
 * of it.
 */
export const TUSHARE_DAILY_FIXTURE: readonly TushareDailyRow[] = [
  {
    trade_date: "20230105",
    open: 1710.5,
    high: 1735,
    low: 1700,
    close: 1729,
    vol: 35_223.45,
    amount: "6100000",
  },
  {
    trade_date: "20230103",
    open: "1690",
    high: "1702",
    low: "1680",
    close: "1698.6",
    vol: "28110",
    amount: "4720000",
  },
  {
    // Suspended session: no high, so the row must be dropped entirely.
    trade_date: "20230104",
    open: 1699,
    high: null,
    low: 1690,
    close: 1710,
    vol: 30_000,
  },
  {
    // Revision of 2023-01-05: last row for a trade date wins.
    trade_date: "20230105",
    open: 1711,
    high: 1740,
    low: 1701,
    close: 1736.2,
    vol: 41_000,
    amount: "7200000",
  },
  {
    // Suspended but tradable session: missing volume becomes a zero-volume bar.
    trade_date: "20230106",
    open: 1736,
    high: 1750,
    low: 1730,
    close: 1744.8,
    vol: null,
  },
  {
    // Not a Tushare trade date; must be filtered before it reaches a Candle.
    trade_date: "2023-01-09",
    open: 1746,
    high: 1755,
    low: 1742,
    close: 1751.5,
    vol: 25_000,
  },
  {
    trade_date: "20230110",
    open: 1746,
    high: 1760,
    low: 1740,
    close: 1751.5,
    vol: 0,
  },
];

/**
 * A Tushare envelope with a deliberately shuffled column order: parsing must be
 * driven by `fields`, not by item position.
 */
export const TUSHARE_DAILY_PAYLOAD_FIXTURE = {
  request_id: "fixture",
  code: 0,
  msg: null,
  data: {
    fields: ["ts_code", "close", "trade_date", "open", "high", "low", "vol", "amount"],
    items: [
      ["600519.SH", 1729, "20230105", 1710.5, 1735, 1700, 35_223.45, 6_100_000],
      ["600519.SH", 1698.6, "20230103", 1690, 1702, 1680, 28_110, 4_720_000],
    ],
  },
} as const;

/** Tushare error envelope used to exercise the failure path. */
export const TUSHARE_ERROR_PAYLOAD_FIXTURE = {
  request_id: "fixture",
  code: 2002,
  msg: "Invalid token",
  data: null,
} as const;

/**
 * Real Eastmoney payload, captured live on 2026-12-03 for
 * `secid=1.600519&klt=101&fqt=1&beg=20180101&end=20180112`.
 *
 * Rows are the vendor's own CSV order `date,open,close,high,low,volume(手),
 * amount(元),amplitude(%)` — note that close precedes high, so a positional
 * mapping mistake would be visible here.
 */
export const EASTMONEY_KLINE_PAYLOAD_FIXTURE = {
  rc: 0,
  rt: 17,
  svr: 181734976,
  lt: 1,
  full: 0,
  dlmkts: "",
  dsc: "0",
  data: {
    code: "600519",
    market: 1,
    name: "贵州茅台",
    decimal: 2,
    dktotal: 6056,
    preKPrice: 412.69,
    klines: [
      "2018-01-02,415.20,419.05,425.36,405.09,49612,3482407648.00,4.91",
      "2018-01-03,416.70,431.06,436.60,414.94,52019,3713523696.00,5.17",
      "2018-01-04,436.60,452.27,458.70,434.53,72205,5309890304.00,5.61",
      "2018-01-05,456.20,453.56,461.23,443.42,39989,2946493008.00,3.94",
      "2018-01-08,450.22,467.33,471.70,450.22,52205,3899951728.00,4.74",
      "2018-01-09,467.41,497.72,498.20,467.41,64592,5001164544.00,6.59",
      "2018-01-10,500.20,500.91,504.08,488.68,47714,3731993152.00,3.09",
      "2018-01-11,502.20,490.01,503.20,487.20,50656,3942075856.00,3.19",
      "2018-01-12,488.97,503.62,504.00,482.22,45988,3577281776.00,4.44",
    ],
  },
} as const;

/** Real codes with an empty range (688981 listed in 2019, so 2010 has no bars). */
export const EASTMONEY_EMPTY_PAYLOAD_FIXTURE = {
  rc: 0,
  data: {
    code: "688981",
    market: 1,
    name: "中芯国际",
    decimal: 2,
    klines: [],
  },
} as const;

/** Unknown secid: vendor answers rc=100 with a null data object. */
export const EASTMONEY_ERROR_PAYLOAD_FIXTURE = {
  rc: 100,
  rt: 1,
  svr: 181735239,
  lt: 1,
  full: 1,
  dlmkts: "",
  dsc: "0",
  data: null,
} as const;

/**
 * Messy daily rows for the pure mapping layer: unsorted, a revised duplicate,
 * a `"-"` volume (suspended but priced), an invalid calendar date, a negative
 * forward-adjusted price, `high < low` and a missing open. Every broken row
 * must be dropped, not coerced.
 */
export const EASTMONEY_KLINE_ROWS_FIXTURE: readonly EastmoneyKlineRow[] = [
  {
    date: "2018-01-03",
    open: "416.70",
    close: "431.06",
    high: "436.60",
    low: "414.94",
    volumeLots: "52019",
    amount: "3713523696.00",
    amplitude: "5.17",
  },
  {
    date: "2018-01-02",
    open: 415.2,
    close: 419.05,
    high: 425.36,
    low: 405.09,
    volumeLots: 49612,
    amount: 3482407648,
    amplitude: 4.91,
  },
  {
    // Revision of 2018-01-03: last row for a trade date wins.
    date: "2018-01-03",
    open: 416.7,
    close: 431.06,
    high: 436.6,
    low: 414.94,
    volumeLots: 60000,
    amount: null,
    amplitude: null,
  },
  {
    // Priced but not traded: `"-"` volume becomes a zero-volume session.
    date: "2018-01-04",
    open: 436.6,
    close: 452.27,
    high: 458.7,
    low: 434.53,
    volumeLots: "-",
    amount: null,
    amplitude: null,
  },
  {
    date: "2018-01-05",
    open: 456.2,
    close: 453.56,
    high: 461.23,
    low: 443.42,
    volumeLots: 39989,
    amount: 2946493008,
    amplitude: 3.94,
  },
  {
    // Not a calendar date.
    date: "2018-13-01",
    open: 1,
    close: 1,
    high: 1,
    low: 1,
    volumeLots: 1,
    amount: 1,
    amplitude: 1,
  },
  {
    // Deep forward adjustment can make prices non-positive; drop.
    date: "2018-01-08",
    open: -1,
    close: 100,
    high: 101,
    low: -2,
    volumeLots: 1,
    amount: 1,
    amplitude: 1,
  },
  {
    // Corrupt bar: high < low.
    date: "2018-01-09",
    open: 10,
    close: 11,
    high: 9,
    low: 12,
    volumeLots: 1,
    amount: 1,
    amplitude: 1,
  },
  {
    // Missing open.
    date: "2018-01-10",
    open: null,
    close: 1,
    high: 1,
    low: 1,
    volumeLots: 1,
    amount: 1,
    amplitude: 1,
  },
];
