import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { instruments } from "./instruments";

/**
 * 集合竞价留痕（auciton prints）。
 *
 * 为什么必须落库：必盈逐笔接口**只返回最新交易日**（`?date=` 被忽略、路径式历史
 * 502），所以「历史竞价」只能从接入日起每天抓一次、按日累积。这张表就是那份
 * 只增不改的底账：
 *
 * - 一个标的、一个交易日、两个时点各一行：`open`（09:25 撮合）与 `close`
 *   （15:00 撮合）；
 * - `price` 是撮合价，`volume` 是竞价成交量（股）——开盘取最后一条 `ts=0` 累计
 *   值的终值，收盘取 `15:00:0x` 的撮合行，两者都不是估算；
 * - 不存金额：厂商不给竞价成交额，用 `price × volume` 反推属于「看起来精确的
 *   估算」，宁缺毋滥；
 * - `source` 记录采集渠道（当前只有 `biying`），`captured_at` 是入库时间，
 *   用于区分「当日采集」与「补采」。
 */
export const auctionPrints = sqliteTable(
  "auction_prints",
  {
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id, { onDelete: "cascade" }),
    /** Trading day, `YYYY-MM-DD` (Asia/Shanghai calendar). */
    date: text("date").notNull(),
    /** `open` = 09:25 开盘集合竞价撮合；`close` = 15:00 收盘集合竞价撮合。 */
    session: text("session", { enum: ["open", "close"] }).notNull(),
    /** Exchange-local clock, `HH:MM:SS`. */
    time: text("time").notNull(),
    price: real("price").notNull(),
    /** 竞价成交量（股）。 */
    volume: real("volume").notNull(),
    /**
     * 开盘竞价的指示性序列，JSON：`[{time, price, volume}]`（09:15–09:25 的
     * `ts=0` 行，volume 为当时累计可成交量）。只有 `session=open` 会有；收盘
     * 竞价没有可公布的盘口序列。留痕是为了分时图能画出「开盘竞价段」，
     * 原始值的语义（累计、可撤回）在文档与类型注释里写死，不当作成交明细。
     */
    curve: text("curve"),
    source: text("source").notNull().default("biying"),
    capturedAt: integer("captured_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.instrumentId, table.date, table.session] }),
    index("auction_prints_date_idx").on(table.date),
  ],
);

export type AuctionPrintRow = typeof auctionPrints.$inferSelect;
export type NewAuctionPrintRow = typeof auctionPrints.$inferInsert;
export const AUCTION_SESSIONS = ["open", "close"] as const;
export type AuctionSession = (typeof AUCTION_SESSIONS)[number];
