import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { instruments } from "./instruments";

/**
 * 物化读模型：每只标的的**最新两根日线** + 最近 30 根收盘（迷你走势）。
 *
 * 为什么需要它：`getSummaries` 是全站最热的读路径（首页、/instruments 列表、
 * 个股详情、选股器都基于它）。它原先对 `candles` 做「每标的取最新 30 根」的
 * 相关子查询——即使已经优化过，在 620 万根日线的规模上仍要 ~160ms，并且每次
 * 冷启动/缓存过期都要重付一次。
 *
 * 把「最新两根 + 30 根收盘」在**写入时**算好，读取就退化成对 5,236 行的单表扫描：
 * 实测 ~3ms（约 50 倍）。它是一张纯派生表，任何时刻都可以由
 * `pnpm db:read-model:rebuild` 从 `candles` 重建，不存在第二份真相。
 *
 * 一致性：`writeBars`（唯一的日线写入入口）在写完 bar 后刷新受影响的标的；
 * 读取方还会做一次**新鲜度检查**（`MAX(candles.ts)` vs `MAX(latest_ts)`），
 * 不一致时自动回退到原始查询，所以绕过写入入口的导入也只会变慢、不会变错。
 */
export const instrumentDailyReadModel = sqliteTable(
  "instrument_daily_read_model",
  {
    instrumentId: text("instrument_id")
      .primaryKey()
      .references(() => instruments.id, { onDelete: "cascade" }),
    /** Newest daily bar clock (epoch ms). */
    latestTs: integer("latest_ts").notNull(),
    latestOpen: real("latest_open").notNull(),
    latestHigh: real("latest_high").notNull(),
    latestLow: real("latest_low").notNull(),
    latestClose: real("latest_close").notNull(),
    latestVolume: real("latest_volume").notNull(),
    /** Second-newest close; `null` when the instrument has a single bar. */
    prevClose: real("prev_close"),
    /** Second-newest OHLC for the summary's change/high/low fields. */
    prevHigh: real("prev_high"),
    prevLow: real("prev_low"),
    prevVolume: real("prev_volume"),
    /** JSON array of the newest ≤30 bars: `[{"ts":…,"open":…,"high":…,"low":…,"close":…,"volume":…}]`. */
    sparkline: text("sparkline").notNull(),
    /** When this row was last derived (epoch ms), for staleness reporting. */
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("instrument_daily_read_model_latest_ts_idx").on(table.latestTs)],
);
