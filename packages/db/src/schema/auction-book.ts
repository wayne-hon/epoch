import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { instruments } from "./instruments";

/**
 * 集合竞价期间的盘口快照：买一量 / 卖一量即当时的**未匹配余量**。
 *
 * 必盈逐笔（`/hsrl/zbjy`）只有价格 + 累计匹配量，没有未匹配量；这个表由 API
 * 内置的采样器在 09:15–09:25 与 14:57–15:00 每 30 秒抓一次五档盘口（
 * `quote.depth.cn`）写入。只覆盖关注列表（featured watchlist + 显式配置）的
 * 少量标的——全市场采样会超出日预算。
 *
 * 历史从采样器上线后累积；没有采样的日期不出现未匹配数据，UI 不补猜。
 */
export const auctionBookSnapshots = sqliteTable(
  "auction_book_snapshots",
  {
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id, { onDelete: "cascade" }),
    /** 交易日 `YYYY-MM-DD`（上海时区）。 */
    date: text("date").notNull(),
    /** 开盘竞价（09:15–09:25）或收盘竞价（14:57–15:00）。 */
    kind: text("kind", { enum: ["open", "close"] }).notNull(),
    /** 采样时刻 epoch ms。 */
    at: integer("at").notNull(),
    bid1Price: real("bid1_price"),
    /** 买一量（股）：竞价期的未匹配买量余量。 */
    bid1Volume: integer("bid1_volume"),
    ask1Price: real("ask1_price"),
    /** 卖一量（股）：竞价期的未匹配卖量余量。 */
    ask1Volume: integer("ask1_volume"),
    source: text("source").notNull().default("biying"),
  },
  (table) => [
    primaryKey({
      columns: [table.instrumentId, table.date, table.kind, table.at],
      name: "auction_book_snapshots_pk",
    }),
    index("auction_book_date_idx").on(table.date),
  ],
);
