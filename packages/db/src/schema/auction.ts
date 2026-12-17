import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { instruments } from "./instruments";

/** Opening and closing matches, never indicative volume. The broker snapshot
 * (09:25 print received before 09:30), latest tape and dated archives carry
 * separate provenance. capturedAt is the actual observation, not the trade date. */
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
    // Broker-supplied only. Never derive from rounded tape lots or a revised daily close.
    amountCny: real("amount_cny"),
    previousClose: real("previous_close"),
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
