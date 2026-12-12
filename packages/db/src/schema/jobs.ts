import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * 定时任务账本（数据面的可观测基础）。
 *
 * 每一次任务执行写一行：谁触发、跑没跑成、耗时、产出摘要、失败原因、日志尾部。
 * 任务本身是幂等的（每个脚本都可以重复执行），账本只负责「看得见」：
 *
 * - 首页/接口可以据此判断数据是否新鲜（`dataDate` + `finishedAt`）；
 * - 排障时不必翻终端输出，`outputTail` 保留了最后几 KB；
 * - 调度器用 `job_state` 计算下次到期时间，不依赖进程内状态（重启不丢）。
 */
export const jobRuns = sqliteTable(
  "job_runs",
  {
    id: text("id").primaryKey(),
    /** Registry id, e.g. `daily.candles`. */
    jobId: text("job_id").notNull(),
    /** `schedule` | `manual` | `catch-up`. */
    trigger: text("trigger").notNull(),
    /** `running` | `ok` | `failed` | `skipped`. */
    status: text("status").notNull(),
    /** The trading day the run produced (YYYY-MM-DD); `null` when not data-bound. */
    dataDate: text("data_date"),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    durationMs: integer("duration_ms"),
    exitCode: integer("exit_code"),
    /** One-line human summary (row counts, symbol counts, …). */
    summary: text("summary"),
    /** Failure reason, never a licence-bearing URL. */
    error: text("error"),
    /** Last ~4KB of stdout/stderr, for post-mortems. */
    outputTail: text("output_tail"),
  },
  (table) => [
    index("job_runs_job_started_idx").on(table.jobId, table.startedAt),
    index("job_runs_status_idx").on(table.status),
  ],
);

/** One row per job: what the scheduler needs to decide the next due run. */
export const jobState = sqliteTable("job_state", {
  jobId: text("job_id").primaryKey(),
  lastStatus: text("last_status"),
  lastStartedAt: integer("last_started_at"),
  lastFinishedAt: integer("last_finished_at"),
  lastDataDate: text("last_data_date"),
  lastError: text("last_error"),
  /** Epoch ms of the next due run, computed by the scheduler. */
  nextDueAt: integer("next_due_at"),
});
