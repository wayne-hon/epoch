# 定时数据面（jobs）

> 依据：[竞价采集](../../packages/db/src/scripts/capture-auction.ts) · [回执测试](../../apps/api/src/jobs/runner.test.ts) · [`jobs`](../../apps/api/src/jobs) · [`jobs.ts`](../../apps/api/src/routes/jobs.ts) · [`jobs.ts`](../../packages/db/src/schema/jobs.ts) · [股本同步](../../packages/db/src/scripts/sync-caps.ts) · [补缺](../../packages/db/src/scripts/repair-history.ts) · [竞价底账](../../packages/db/src/repositories/auction.ts)

「每天有很多数据要拿」不是加 cron 的问题，而是**谁负责跑、跑没跑成、数据到哪天、
失败了怎么办**。本文件定义这一层；接口分层见 [interface-layer.md](interface-layer.md)，行情读取路径见
[performance.md](performance.md)。

## 1. 三层划分

自动化中心的[计划配置](../../apps/api/src/jobs/plans.ts)由迁移 `0027` 保存。审批角色可从注册脚本新增独立计划，沿用原周期和参数白名单，只调整触发时间，不接受任意命令。新增默认暂停；恢复已过触发点的计划可能触发当日补跑。关闭计划不终止已启动的任务。部署级关闭优先于页面配置。

| 层     | 位置                                                  | 职责                                                                                                                       | 不做什么                       |
| ------ | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| 控制面 | `apps/api/src/routes/jobs.ts`                         | `GET /api/v1/jobs`（定义 + 账本 + 下次到期）、`POST /api/v1/jobs/{id}/run`（手动触发，后台执行，立即返回 runId）           | 不执行脚本、不写业务数据       |
| 数据面 | `apps/api/src/jobs/{definitions,runner,scheduler}.ts` | 按交易所时钟（Asia/Shanghai）串行 spawn 既有 CLI；写 `job_runs`/`job_state`；单飞锁、超时杀进程树、失败退避                | 不解析厂商响应（脚本自己负责） |
| 账本   | `packages/db/src/schema/jobs.ts`                      | `job_runs`（每次执行一行：状态、耗时、退出码、`data_date`、摘要、日志尾部）+ `job_state`（每任务一行：最近状态、下次到期） | 不做调度决策                   |

**为什么 spawn 而不是 import**：`packages/db/src/scripts/*` 顶层 `await main()`，import
即执行；且全市场日线是 5 分钟级的长任务（实测 449s），放进 API 请求线程会拖垮服务。
spawn 让脚本保持「命令行的样子」——同一个入口人工可跑、调度器可跑、失败可复现。

## 2. 收盘后数据链

以下为默认计划（上海时间），可由显式覆盖调整。日线与行业任务从[厂商完成时刻](../subsystems/biying.md#覆盖与验收)计算偏移。同一调度器串行执行，表列时间是最早触发点，不保证此刻已执行或数据已就绪。批处理子进程通过 `EPOCH_JOB_RUN_ID` 将接口尝试与本次任务关联。

| 时间（Asia/Shanghai） | job                      | 脚本                         | 说明                                                                                           |
| --------------------- | ------------------------ | ---------------------------- | ---------------------------------------------------------------------------------------------- |
| 09:26 交易日          | `intraday.auction_open`  | `capture:auction --featured` | 窗口内留存券商全市场成交；错过窗口只补关注列表逐笔                                             |
| 15:01 交易日          | `intraday.auction_close` | `capture:auction --featured` | 关注列表的**当日收盘竞价**即时留痕（15:00 撮合后 1 分钟）                                      |
| 17:20 交易日          | `daily.candles`          | `ingest:daily`               | 全市场日线增量（equity + index），回看 15 天；只取「库里最新一根之后」，幂等可重跑             |
| 16:10 交易日          | `daily.auction`          | `capture:auction`            | 逐只拉取最新交易日逐笔，抽取 09:25 / 15:00 竞价价量写入 `auction_prints`（历史从接入日起累积） |
| 17:50 交易日          | `daily.caps`             | `sync:caps`                  | `marketCap/price` 反推流通股本（幂等）                                                         |
| 17:55 交易日          | `daily.read_model`       | `read-model:rebuild`         | 重建首页聚合读模型                                                                             |
| 18:00 交易日          | `daily.snapshot`         | `snapshot`                   | 当日 PIT 快照留痕                                                                              |
| 11:10 周六            | `weekly.industries`      | `sync-industries`            | 行业归属（周更足够）                                                                           |

**`ingest:daily` 的两个关键口径**：

- 每只标的只拉「最新一根之前 15 天」的窗口，请求数与失败代价都远小于一次性全量回补；
- 覆盖 `equity` **和** `index`：指数日线不更新时，首页 `overview.asOf` 会停在旧日期
  （2026-12-09 就踩过：权益数据已是 12-08，但指数读模型停在 12-03，导致首页时间标错）；
- `DATASOURCE_DAILY_BUDGET=12000` 只作用于该子进程：全市场 5,229 只 × 1 次/日，
  默认 5,000 的预算会在最后几百只上报 `budget_exhausted`。

日线增量目标为上海已收盘日，指数使用 `index.daily.cn`；未达到目标日的计入 stale。未跑完或失败与滞后合计超过计划量 1% 时不得只靠最大日期报成功。

## 存量补缺

先做 SQLite 在线备份、检查水位分布，再运行 `pnpm --filter @epoch/db repair:history --through YYYY-MM-DD`。只接受过去的交易日；默认仅检查 A 股尾部，`--hourly` 只查已有小时线的股票，`--apply` 才通过 BY 补缺，冲突不覆盖。内部缺口须核对真实交易日、上市时间、除权口径和停牌情况，不能插值或混接原价。修复后检查 `read-model:rebuild`、外键、K 线范围及按标的覆盖，而非只看最大日期。

`pnpm --filter @epoch/db capture:auction --date YYYY-MM-DD --limit 20` 按日期补历史逐笔，先过滤已有两场的标的，仅写缺场次；按真实采集时刻标为 `biying.archive`。禁止将盘中补采视为开盘时已知。

## 3. 调度语义

- **单飞**：同一 job 有 `running` 记录或进程内后台任务时，手动触发返回 `skipped`，
  绝不叠加两个入库进程（`hasRunningJob` + 进程内 `background` 集合双重保护）。
- **补跑（catch-up）**：进程在计划时间之后才起来（或当天崩过），boot tick 立即补跑，
  触发类型记为 `catch-up`；同一 job 当天若已 `ok` 则不再跑。
- **失败退避**：当天失败后最早 30 分钟重试，最多 3 次；账本保留每次失败原因。
- **重启安全**：调度以账本为准——`job_state.last_status === "ok"` 且 `last_finished_at` 落在同一个上海交易日时，重启后不再重复执行当天任务（早期版本只做进程内去重，导致每次重启都会把收盘链再跑一遍，2026-12-09 实测发现并修复）；
- **崩溃回收**：启动时把超过 6 小时仍 `running` 的行标记为 `failed`（worker 被杀的残留）。
- **交易日**：`weekdaysOnly` 使用 A 股假日表，跳过周末和登记的休市日；周六行业同步不依赖开市。

## 4. 数据新鲜度契约

`capture:auction` 遇证书、权限、限流、熔断或参数拒绝会中止同源批次并以非零退出；已写入的部分记录保留。只采集实际撮合，不用指示序列或历史补查冒充当时留痕。逐笔更新可能滞后，定时触发不等于上游已就绪。

竞价任务以本次启动时的上海日期为目标。采集跳过错日和非撮合时钟的记录，写库完成后输出本次开盘与收盘计数。调度器校验回执：开盘或收盘计划要求对应时段有记录，日终要求两端都有记录；日期不符、缺回执或缺对应成交均标失败，数据日期留空。有效不等于全覆盖。用 `pnpm --filter @epoch/api test src/jobs/runner.test.ts` 检查错日、阶段与计划副本。

其他批处理仍写 `data_date = MAX(candles.ts)`（equity + index，Asia/Shanghai）。
这个值就是「数据层能诚实承诺的最新交易日」：

- 首页/接口拿它和「今天」比较即可判断是否落后，不需要读日志；
- 落后时前端必须显示真实数据日期（`缓存 12-07`），不能把旧数据当实时数据；
- 读模型（`instrument_daily_read_model`）必须与 candles 同源重建，否则会出现
  「接口 asOf 是新的、价格是旧的」这种更糟的情形。

## 5. 已知缺口

1. **池子/板块/涨停等实时块没有快照任务**：这些接口在厂商不可达时降级为 `unavailable`，
   首页会显示上一交易日的缓存；需要补 `daily.pools` 快照（落库 + 读库降级）。
2. **行业归属周更**；其他产品按数据日历分别核对，不从行业任务推断其发布时间。
3. **调度在 API 进程内**：单实例部署足够；多实例需要把 worker 拆成独立进程并用 DB 抢锁，
   当前的单飞锁已按这个方向设计（`job_runs.status='running'` 即锁）。

### 竞价盘口采样器（API 内置，不在 job 表里）

`auction_book_snapshots` 的来源：API 进程内每 5 秒检查一次，只在 09:15–09:25 /
14:57–15:00 抓五档（关注列表 + `AUCTION_BOOK_SYMBOLS`），写买一/卖一量。
它不是定时 job（窗口内高频、窗口外完全静默），因此不占 job_runs 账本，也不会与收盘链
的 `daily.auction` 冲突：后者负责 09:25/15:00 的**撮合结果**，采样器负责**未匹配余量**。
