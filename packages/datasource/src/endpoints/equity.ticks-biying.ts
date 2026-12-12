import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import { BY_API_KEY_ENV } from "../vendors";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  biyingSymbolFromResponseUrl,
  createBiyingKeyResolver,
  requireBiyingKey,
  toBiyingCode,
} from "./equity.daily-biying";
import {
  asRecord,
  expectArray,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * 逐笔成交（必盈 `/hsrl/zbjy/{code}/{licence}`，裸码路径）。
 *
 * 这是必盈最有信息量、也最容易误用的接口，实测口径（2026-12-08，601857）：
 *
 * - **只返回最新交易日**：`?date=` 被忽略，路径式历史日期 502；历史要落库累积；
 * - `ts` 区分语义：`0` = 集合竞价（09:15–09:25，`v` 是**当前累计可成交量**，
 *   撤单会回落，**不可求和**）；`1` = 主动买，`2` = 主动卖（`v` 为单笔股数）；
 * - 09:25 撮合结果落在 `ts=2` 的 `09:25:01` 行（价格=开盘价）；
 * - 收盘集合竞价：`14:57` 后最后一笔 `15:00:0x` 行为撮合结果（v=竞价成交量）；
 * - 15:06 之后是盘后固定价格行，按时间裁掉并计入 `afterHours`；
 * - `v` 单位是股：连续竞价合计 + 竞价末值 ≈ 当日日线成交量（实测差 -0.052%）。
 *
 * 归一化输出不丢任何信息：连续竞价逐笔进 `rows`（side 区分主买/主卖），
 * 竞价单独成 `auction`（含 09:15–09:25 的指示价序列 `openCurve`，用于分时图
 * 画出开盘竞价段），被裁掉的盘后行只计数不伪造。
 */

export const BIYING_TICKS_ENDPOINT_ID = "cn.equity.ticks_biying";
export const BIYING_TICKS_PATH = "/hsrl/zbjy";
export const BIYING_TICKS_URL = `${BIYING_BASE_URL}${BIYING_TICKS_PATH}`;

const params = z.object({
  symbol: z
    .string()
    .regex(
      /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i,
      'symbol must look like "601857", "601857.SH" or "000001.SZ"',
    ),
});

const tickRow = z.object({
  /** Trading date (Yangtze-local calendar day). */
  date: z.iso.date(),
  /** `HH:MM:SS` exchange-local time. */
  time: z.string(),
  price: z.number().positive(),
  /** Shares (the vendor `v` is already 股 for per-trade rows). */
  volume: z.number().positive(),
  side: z.enum(["buy", "sell"]).nullable(),
});

const auctionPrint = z.object({
  time: z.string(),
  price: z.number().positive(),
  /** 竞价成交量（股）。开盘=最后一条累计值，收盘=15:00 撮合行。 */
  volume: z.number().positive(),
});

const response = z.object({
  symbol: z.string().optional(),
  date: z.iso.date(),
  /** 连续竞价逐笔（09:30–15:00），升序。 */
  rows: z.array(tickRow),
  /**
   * 集合竞价：两个撮合结果，外加开盘竞价的**指示性序列**（09:15–09:25 的
   * `ts=0` 行；`volume` 是该时点的累计可成交量，不是单笔成交）。
   */
  auction: z.object({
    open: auctionPrint.optional(),
    close: auctionPrint.optional(),
    openCurve: z
      .array(
        z.object({
          time: z.string(),
          price: z.number().positive(),
          /** 当前累计可成交量（指示值，撤单会回落；不可求和）。 */
          volume: z.number().nonnegative(),
        }),
      )
      .optional(),
  }),
  /** 盘后固定价格行（>=15:06）数量，仅计数。 */
  afterHours: z.number().int().nonnegative(),
});

export type BiyingTicksRow = z.infer<typeof tickRow>;
export type BiyingAuctionPrint = z.infer<typeof auctionPrint>;

export function tickSession(time: string): "auction" | "continuous" | "after-hours" | "pre-open" {
  if (time < "09:30:00") return time >= "09:15:00" ? "auction" : "pre-open";
  if (time <= "11:30:00") return "continuous";
  if (time < "13:00:00") return "pre-open";
  // 收盘集合竞价 14:57–15:00，撮合结果落在 15:00:0x；15:05 起是盘后固定价格。
  if (time < "15:00:00") return "continuous";
  return time <= "15:00:59" ? "auction" : "after-hours";
}

export function parseBiyingTicks(raw: unknown): z.infer<typeof response> {
  const items = expectArray(raw, `${BIYING_TICKS_ENDPOINT_ID} body`);
  let date = "";
  let afterHours = 0;
  const rows: BiyingTicksRow[] = [];
  const auction: {
    open?: BiyingAuctionPrint;
    close?: BiyingAuctionPrint;
    openCurve?: Array<{ time: string; price: number; volume: number }>;
  } = {};
  const openCurve: Array<{ time: string; price: number; volume: number }> = [];
  let openCumulative: number | undefined;

  for (const item of items) {
    const row = asRecord(item);
    if (row === undefined) continue;
    const time = toTrimmedString(row.t) ?? "";
    const price = toFiniteNumber(row.p);
    const volume = toFiniteNumber(row.v);
    const rowDate = toTrimmedString(row.d);
    if (time === "" || price === undefined || volume === undefined || rowDate === undefined)
      continue;
    if (date === "") date = rowDate;
    if (price <= 0 || volume <= 0) continue;

    const type = toFiniteNumber(row.ts);
    const session = tickSession(time);
    if (time >= "15:05:00" || time < "09:15:00") {
      if (time >= "15:05:00") afterHours += 1;
      continue;
    }
    if (session === "pre-open") continue;

    if (session === "auction") {
      if (time < "09:30:00") {
        // ts=0 rows are indicative (cumulative capacity, may retreat) and feed
        // the curve; the 09:25 matched print is a real trade (ts=1/2) and is the
        // authoritative opening-auction result.
        if (type === 0) {
          openCumulative = volume;
          auction.open = { time, price, volume };
          openCurve.push({ time, price, volume });
        } else {
          openCumulative = volume;
          auction.open = { time, price, volume };
        }
        continue;
      }
      // Closing auction: only the 15:00:0x print is the matched result.
      if (time >= "15:00:00" && time <= "15:00:59") {
        auction.close = { time, price, volume };
      }
      continue;
    }

    const side = type;
    rows.push({
      date: rowDate,
      time,
      price,
      volume,
      side: side === 1 ? "buy" : side === 2 ? "sell" : null,
    });
  }

  if (date === "") {
    throw new Error(`${BIYING_TICKS_ENDPOINT_ID} returned no usable ticks`);
  }
  if (auction.open !== undefined && openCumulative !== undefined) {
    auction.open = { ...auction.open, volume: openCumulative };
  }
  if (openCurve.length > 0) auction.openCurve = openCurve;
  return {
    date,
    rows,
    auction,
    afterHours,
  };
}

export interface CreateBiyingTicksEndpointOptions extends BiyingCredentialOptions {
  /** Injectable read of the response URL (tests pass `{ url }`). */
  readSymbol?: (fetchResponse: unknown) => string | undefined;
}

export function createBiyingTicksEndpoint(
  options: CreateBiyingTicksEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_TICKS_ENDPOINT_ID,
    title: "逐笔成交（必盈数据 zbjy，含集合竞价）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_TICKS_URL,
    params,
    sampleParams: { symbol: "601857.SH" },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 30,
    authRequired: true,
    tier: "probation",
    capability: "equity.ticks.cn",
    vendor: "biying",
    notes:
      "必盈逐笔：GET /hsrl/zbjy/{裸码}/{licence}（`600519.SH` 形式会 502）。只返回最新交易日，`?date=` 被忽略、路径式历史日期 502 → 历史竞价/逐笔需每日落库。" +
      "ts 语义：0=集合竞价（09:15–09:25，v 是当前累计可成交量，撤单会回落，**不可求和**，取最后一条）；1=主动买、2=主动卖（v=单笔股数，addition 与日线成交量差 -0.052% 实测）。" +
      "09:25 撮合价格落在 09:25:01 的 ts=2 行；收盘集合竞价取 15:00:00–15:00:59 的第一条（=15:00 撮合量）；15:06+ 盘后固定价格为 afterHours 计数。" +
      "归一化只给连续竞价 rows + 两个竞价结果 + 计数，不重排、不推测盘后成交纳入竞价。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_TICKS_ENDPOINT_ID);
      const code = toBiyingCode(String(values.symbol)).replace(/\.(SH|SZ|BJ)$/, "");
      return {
        url: `${BIYING_TICKS_URL}/${code}/${key}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (fetchResponse) => ({
      symbol: biyingSymbolFromResponseUrl(fetchResponse),
      raw: await fetchResponse.json(),
    }),
    parse: (body) => {
      const record = asRecord(body);
      const raw = record !== undefined && Array.isArray(record.raw) ? record.raw : body;
      const symbol = record !== undefined ? toTrimmedString(record.symbol) : undefined;
      const parsed = parseBiyingTicks(raw);
      return symbol === undefined ? parsed : { ...parsed, symbol };
    },
  });
}

export const biyingTicksEndpoint: EndpointDefinition = createBiyingTicksEndpoint();
export { BY_API_KEY_ENV };
