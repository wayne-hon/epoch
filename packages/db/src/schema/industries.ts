import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * 行业分类归属（instrument → 行业）。
 *
 * 一行 = 一个标的的当前行业归属，`symbol` 即主键（一个标的只属于一个申万一级
 * 行业）。这不是行情数据而是参考数据：由 `db:sync-industries` 从接口层
 * `equity.industry.cn` / `equity.industry.members.cn` 拉取后落库，市场地图
 * （`GET /api/v1/market/map`）再从这里读行业，而不是每次请求都问厂商。
 *
 * 与 `instruments.sector` 的关系：`instruments.sector` 是标的自身的粗分类
 * （种子/录入时写入，可能为空），本表是**外部权威分类**的同步结果，两者互不
 * 覆盖；市场地图优先用本表，缺行才归「其他」。
 *
 * SQLite 映射遵循 `docs/design/database.md`：
 * - `symbol` 用 `instruments.symbol` 的同一写法（`600519.SH`），
 * - 时间戳用 UTC epoch 毫秒（`updated_at` 为最后一次同步写入时刻），
 * - 不声明外键：同步脚本只写入本地 `instruments` 中存在的代码（SQLite 的
 *   外键检查在批量 upsert 中只会放慢写入，而不变量已由写入路径保证）。
 */
export const instrumentIndustries = sqliteTable(
  "instrument_industries",
  {
    /** 平台代码（`600519.SH`），同时是主键：一个标的一个行业。 */
    symbol: text("symbol").primaryKey(),
    /** 行业显示名（申万一级，如「煤炭」）。 */
    industry: text("industry").notNull(),
    /** 行业代码（申万一级，如 `sw_mt`）；厂商分类的稳定键。 */
    industryCode: text("industry_code").notNull(),
    /** 二级行业（可空）：当前厂商成分接口不发布，保留列以便未来下钻。 */
    subIndustry: text("sub_industry"),
    /** 数据来源标识（如 `biying:hszg`），用于区分不同同步批次。 */
    source: text("source").notNull(),
    /** 最后一次写入时刻（UTC）。 */
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [index("instrument_industries_industry_idx").on(table.industry)],
);

export type InstrumentIndustryRow = typeof instrumentIndustries.$inferSelect;
export type NewInstrumentIndustryRow = typeof instrumentIndustries.$inferInsert;
