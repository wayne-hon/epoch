import { biyingFeeds } from "@epoch/datasource";
import type { JobDefinition } from "./types";

/** Delay relative to the published completion window, never its start. */
function afterPublication(doc: number, delay: number) {
  const feed = biyingFeeds.find((f) => f.doc === doc);
  const at = feed?.until ?? feed?.at;
  if (!at) throw Error("Missing publication time");
  return new Date(Date.parse(`2000-01-01T${at}:00Z`) + delay * 60000).toISOString().slice(11, 16);
}

/**
 * 收盘后的数据链（顺序即依赖：日线 → 股本 → 读模型 → 快照）。
 *
 * 默认日线和行业同步跟随必盈预计完成时钟。运维显式设置的时间优先。
 *
 * `DATASOURCE_DAILY_BUDGET` 在这里被抬高到 12,000：全市场 5,200+ 标的，
 * 默认 5,000 的日预算会把最后几百只挡在外面（治理器会返回 budget_exhausted）。
 * 该值只作用于这个子进程，不影响 API 进程内的实时调用预算。
 */
export const JOB_DEFINITIONS: readonly JobDefinition[] = [
  {
    id: "daily.candles",
    title: "日线增量入库",
    description:
      "对全市场 A 股逐只拉取「库里最新一根之后」的日线（默认回看 15 天），写入 candles 并增量刷新读模型。",
    schedule: { at: afterPublication(247, 10), cadence: "daily", weekdaysOnly: true },
    script: "ingest:daily",
    args: ["--lookback-days", "15", "--json"],
    env: { DATASOURCE_DAILY_BUDGET: "12000" },
    envNotes: ["DATASOURCE_DAILY_BUDGET=12000", "equity.daily.cn"],
    timeoutMs: 3 * 60 * 60 * 1_000,
  },
  {
    id: "daily.auction",
    auctionSession: "both",
    title: "集合竞价留痕",
    description:
      "逐只拉取最新交易日逐笔，抽取 09:25 开盘竞价与 15:00 收盘竞价的价格/成交量，写入 auction_prints（幂等，历史从接入日起累积）。",
    schedule: { at: "16:10", cadence: "daily", weekdaysOnly: true },
    script: "capture:auction",
    args: ["--json"],
    env: { DATASOURCE_DAILY_BUDGET: "12000" },
    envNotes: ["DATASOURCE_DAILY_BUDGET=12000"],
    timeoutMs: 2 * 60 * 60 * 1_000,
  },
  {
    id: "intraday.auction_open",
    auctionSession: "open",
    title: "开盘竞价即时留痕",
    description:
      "09:25–09:30 前用券商全市场快照留存 09:25 成交，错过窗口只补关注列表逐笔；不启动模型。",
    schedule: { at: "09:26", cadence: "daily", weekdaysOnly: true },
    script: "capture:auction",
    args: ["--featured", "--json"],
    timeoutMs: 10 * 60 * 1_000,
  },
  {
    id: "intraday.auction_close",
    auctionSession: "close",
    title: "收盘竞价即时留痕",
    description:
      "对关注列表补采当日收盘竞价（15:00 撮合价/量），收盘竞价在 15:00 后即可查看；幂等，可重跑。",
    schedule: { at: "15:01", cadence: "daily", weekdaysOnly: true },
    script: "capture:auction",
    args: ["--featured", "--json"],
    timeoutMs: 10 * 60 * 1_000,
  },
  {
    id: "daily.caps",
    title: "流通股本反推",
    description:
      "用 quote.all 的流通市值 ÷ 最新价反推 sharesOutstanding（幂等），供筹码峰与市值口径使用。",
    schedule: { at: afterPublication(247, 40), cadence: "daily", weekdaysOnly: true },
    script: "sync:caps",
    timeoutMs: 10 * 60 * 1_000,
  },
  {
    id: "daily.read_model",
    title: "日线读模型重建",
    description:
      "重建 instrument_daily_read_model（首页/市场接口的聚合来源），保证与 candles 一致。",
    schedule: { at: afterPublication(247, 45), cadence: "daily", weekdaysOnly: true },
    script: "read-model:rebuild",
    timeoutMs: 15 * 60 * 1_000,
  },
  {
    id: "daily.snapshot",
    title: "当日数据快照",
    description: "生成当日指标快照（data_snapshots），用于回看与对账。",
    schedule: { at: afterPublication(247, 50), cadence: "daily", weekdaysOnly: true },
    script: "snapshot",
    timeoutMs: 10 * 60 * 1_000,
  },
  {
    id: "weekly.industries",
    title: "行业分类同步",
    description: "同步标的的行业归属（周更即可；行业调整不会每日发生）。",
    schedule: { at: afterPublication(5, 10), cadence: "weekly", weekday: 6, weekdaysOnly: false },
    script: "sync-industries",
    timeoutMs: 20 * 60 * 1_000,
  },
];

export function jobDefinitionById(id: string): JobDefinition | null {
  return JOB_DEFINITIONS.find((definition) => definition.id === id) ?? null;
}

/** Human-readable command for the control plane/docs. */
export function commandOf(definition: JobDefinition): string {
  const args = definition.args === undefined ? "" : ` -- ${definition.args.join(" ")}`;
  return `pnpm --filter @epoch/db ${definition.script}${args}`;
}
