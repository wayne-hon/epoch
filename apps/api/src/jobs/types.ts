/**
 * 数据面（jobs）的类型定义。
 *
 * 分层：
 *
 * - **控制面**：`routes/jobs.ts` 只读账本 + 手动触发，不执行任何脚本；
 * - **数据面**：本目录的 runner/scheduler 在 API 进程内按日程 spawn 既有 CLI
 *   脚本（`pnpm --filter @epoch/db …`），脚本本身保持幂等、可重复执行；
 * - **账本**：`job_runs` / `job_state`（见 packages/db/src/schema/jobs.ts）。
 *
 * 为什么 spawn 而不是 import：`packages/db/src/scripts/*` 顶层就 `await main()`，
 * import 即执行；而且入库是长任务（全市场约 2h），放进 API 进程会拖垮请求线程。
 * spawn 还天然隔离了内存与崩溃，退出码就是成败判据。
 */

export interface JobSchedule {
  /** `HH:MM` in Asia/Shanghai (the exchange clock). */
  at: string;
  cadence: "daily" | "weekly";
  /** Weekly: 1 = Monday … 7 = Sunday. Only used when cadence is weekly. */
  weekday?: number;
  /** Skip Saturday/Sunday (A 股无周末交易日). */
  weekdaysOnly: boolean;
}

export interface JobDefinition {
  id: string;
  title: string;
  description: string;
  schedule: JobSchedule;
  /** pnpm script to invoke, e.g. `ingest:daily` under `@epoch/db`. */
  script: string;
  /** Required fresh auction prints, inherited by copies of the plan. */
  auctionSession?: "open" | "close" | "both";
  /** Extra argv passed after `--`. */
  args?: readonly string[];
  /** Extra env for the child only (budgets, endpoints, …). */
  env?: Readonly<Record<string, string>>;
  timeoutMs: number;
  /** Extra env documented in the UI/docs but never logged with values. */
  envNotes?: readonly string[];
}

export interface JobDefinitionView extends Omit<JobDefinition, "env" | "envNotes"> {
  at: string;
  cadence: JobSchedule["cadence"];
  weekdaysOnly: boolean;
  command: string;
}

export interface JobExecutionContext {
  runId: string;
  jobId: string;
  trigger: "schedule" | "manual" | "catch-up";
  startedAt: number;
}

export type JobOutcomeStatus = "ok" | "failed" | "skipped";
