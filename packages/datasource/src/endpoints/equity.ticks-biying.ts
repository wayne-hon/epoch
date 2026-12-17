import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import { BY_API_KEY_ENV } from "../vendors";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  biyingStockSymbol,
  createBiyingKeyResolver,
  requireBiyingKey,
  toBiyingCode,
  toBiyingDate,
} from "./equity.daily-biying";
import {
  asRecord,
  expectArray,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/** Without a date this is today's delayed tape, not a live auction source. */
export const BIYING_TICKS_ARCHIVE_START = "2026-08-13";
export const BIYING_TICKS_ENDPOINT_ID = "cn.equity.ticks_biying";
export const BIYING_TICKS_PATH = "/hsrl/zbjy";
export const BIYING_TICKS_URL = `${BIYING_BASE_URL}${BIYING_TICKS_PATH}`;

const params = z.object({
  date: z.iso
    .date()
    .refine((d) => d >= BIYING_TICKS_ARCHIVE_START, "Archive starts 2026-08-13")
    .optional(),
  symbol: biyingStockSymbol,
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
  /** 竞价成交量（股），仅取对应撮合时钟内的成交记录。 */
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

  for (const item of items) {
    const row = asRecord(item);
    if (row === undefined) continue;
    const time = toTrimmedString(row.t) ?? "";
    const price = toFiniteNumber(row.p);
    const volume = toFiniteNumber(row.v);
    const rowDate = toTrimmedString(row.d);
    if (time === "" || price === undefined || volume === undefined || rowDate === undefined)
      continue;
    if (
      !z.iso.date().safeParse(rowDate).success ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)
    )
      throw new Error("Invalid tape clock");
    if (date && date !== rowDate) throw new Error("Mixed trading dates");
    date = rowDate;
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
        if (type === 0 && time < "09:25:00") openCurve.push({ time, price, volume });
        if ((type === 1 || type === 2) && time >= "09:25:00" && time < "09:26:00") {
          if (auction.open) throw new Error("Conflicting opening prints");
          auction.open = { time, price, volume };
        }
        continue;
      }
      // Closing auction: only the 15:00:0x print is the matched result.
      if (time >= "15:00:00" && time <= "15:00:59") {
        if (auction.close) throw new Error("Conflicting closing prints");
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

  if (!date || (!rows.length && !openCurve.length && !auction.open && !auction.close)) {
    throw new Error(`${BIYING_TICKS_ENDPOINT_ID} returned no usable ticks`);
  }
  rows.sort((a, b) => a.time.localeCompare(b.time));
  openCurve.sort((a, b) => a.time.localeCompare(b.time));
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
      "无日期取当日逐笔（约每小时更新，非实时盘口），指定 date 按 yyyyMMdd 路径查询 2026-08-13 起的历史归档。按时钟升序；09:25 前中性指示量不可累加，不能替代撮合。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_TICKS_ENDPOINT_ID);
      const code = toBiyingCode(String(values.symbol)).replace(/\.(SH|SZ|BJ)$/, "");
      return {
        url: `${BIYING_TICKS_URL}/${values.date ? `${toBiyingDate(String(values.date))}/` : ""}${code}/${key}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (r, p) => ({
      symbol: options.readSymbol?.(r) ?? toBiyingCode(String(p.symbol)),
      expected: p.date,
      raw: await r.json(),
    }),
    parse: (body) => {
      const record = asRecord(body);
      const raw = record !== undefined && Array.isArray(record.raw) ? record.raw : body;
      const symbol = record !== undefined ? toTrimmedString(record.symbol) : undefined;
      const parsed = parseBiyingTicks(raw);
      if (record?.expected && record.expected !== parsed.date) throw new Error("Wrong tape date");
      return symbol === undefined ? parsed : { ...parsed, symbol };
    },
  });
}

export const biyingTicksEndpoint: EndpointDefinition = createBiyingTicksEndpoint();
export { BY_API_KEY_ENV };
