# 每日 PIT 快照自动化（CLI + 进程内调度，第 25 轮）

上一轮（M24 / task-54）把 PIT 从「配置声明」变成了「有证据才为真」：`data_snapshots`
冻结某交易日的 universe 与 `bar_count`，验证在 `asOf` 模式下同时要求「当日有快照」和
「窗口内没有收盘后摄入的行」（见 [pit-snapshot.md](../subsystems/pit-snapshot.md)）。但快照只能通过
`POST /api/v1/research/snapshots` 手动登记——**没人记得调用，当天就没有快照，验证直接
`pointInTime=false`、GATE 01 的「数据 PIT」failed**。

本轮补上自动化：

1. **CLI**：`pnpm db:snapshot -- --asOf 2026-12-04`，直接调仓储（不走 HTTP），供 cron /
   CI / 无登录会话的运维机使用；`--asOf` 缺省自动取最近一个 CN 交易日。
2. **进程内调度**：`SNAPSHOT_SCHEDULE=1` 时 API 每 10 分钟检查一次，本地（`Asia/Shanghai`）
   过了 `SNAPSHOT_AT`（默认 `15:45`）且当天还没成功登记过，就自动登记一次；失败下一周期
   重试，进程不崩。

两者共用同一条仓储路径（`resolveUniverse` → `createSnapshot`），所以幂等
（`(asOf, universeHash)` 唯一）、审计（`data.snapshot.create`）和 HTTP 路由完全一致。

## 一、为什么是「收盘后 15:45」

| 时点（Asia/Shanghai） | 事件                                                   |
| --------------------- | ------------------------------------------------------ |
| 14:57–15:00           | A 股收盘集合竞价，15:00 收盘                           |
| 15:00 之后            | 供应商日线定稿、`ingest` 分页拉取/重试，数据陆续落库   |
| **15:45（默认）**     | 调度器登记快照：universe + 截至当日的 `barCount`       |
| `SNAPSHOT_AT` 可配    | 若 ingest 更晚（例如 16:10），应把快照挪到 ingest 之后 |

理由：

- **日线只有收盘后才是完整的**。盘中冻结的 `barCount` 会少当天一根或写入半成品，
  快照作为「覆盖证据」的价值下降。
- **15:00 收盘不等于数据就绪**。`ingest` 要遍历 universe 逐标的请求供应商（限速、
  分页、重试），整轮可能几分钟到十几分钟；15:30 是 task-54 文档给出的下限，15:45
  是默认值：留 45 分钟缓冲，同时不让「当日研究/验证」等太久。
- **证据链顺序是 ingest → 核对覆盖 → snapshot**。快照的 `barCount` 是创建时刻算一次
  的快照值，之后不会被回填修订；跑早了的快照不代表 PIT 为假（PIT 还看 `ingested_at`），
  但会少记几根覆盖，事后无法补。

> 运维口径：`SNAPSHOT_AT` 应 ≥ `ingest` 完成时间。两者谁先谁后写进值班检查项（§五）；
> 如果某天 ingest 失败、快照照常登记，`barCount` 会停在前一日——这不是 PIT 失败，但
> 是「今天的数据没进去」的强信号。

## 二、CLI：`pnpm db:snapshot`

```bash
# 最近一个 CN 交易日（默认）
pnpm db:snapshot

# 指定交易日 + 指定 universe
pnpm db:snapshot -- --asOf 2026-12-04 --symbols 600519.SH,000001.SZ

# 带来源说明；--json 给 cron/脚本消费
pnpm db:snapshot -- --asOf 2026-12-02 --note "post-backfill coverage check" --json
```

| 参数        | 说明                                                                     | 缺省                       |
| ----------- | ------------------------------------------------------------------------ | -------------------------- |
| `--asOf`    | 交易日 `YYYY-MM-DD`                                                      | 最近一个 CN 交易日（见下） |
| `--symbols` | 逗号分隔的 symbol；省略 = 库内全部 `cn` equity                           | 全部 `cn` equity           |
| `--note`    | 记入 `data_snapshots.note` 的来源说明                                    | `db:snapshot CLI`          |
| `--json`    | 输出机器可读结果（`asOf/created/symbolsCount/barCount/hash/note/audit`） | 人类可读两行               |

行为细节：

1. **默认 `asOf`**：取北京日历「今天」→ 在 `@epoch/core` 的 CN 交易日历上回看 14 天，
   取最近的交易日（跳过周末与已发布的交易所节假日）。周末/节假日跑默认命令会回退到
   上一个交易日，因此重复跑是幂等的 `existing`。日历窗口内找不到交易日（例如日历表
   覆盖不到）时按任务约定**取今天**，宁可登记一个自然的今天，也不悄悄用更早的日期。
2. **幂等**：同 `asOf` + 同 universe → `existing`，返回原行（`created: false`），不会
   造第二份「发现」。
3. **审计**：每次登记（包括重复登记）都会追加一条 `data.snapshot.create` 审计，
   `payload.trigger = "cli"`。审计写失败只打印警告、退出码仍为 0——快照行已经写进去了，
   不能因为 ledger 抖动就谎报失败；cron 可以 grep `audit=failed`。
4. **并发安全**：`createSnapshot` 用 `BEGIN IMMEDIATE` 短事务，驱动层 `busy_timeout=5000`
   - 语句级重试；CLI 在事务级再重试 4 次（250/500/750ms 退避）。dev API 同时占用同一个
     `.data/epoch.sqlite` 时，每日任务不会变成红色告警。
5. **退出码**：成功（含 `existing`）= 0；未知 symbol、非法日期、DB 错误 = 1，错误信息在
   `[snapshot] failed: …` 前缀后给出点名。

## 三、进程内调度：`createSnapshotScheduler`

文件：`apps/api/src/datasource/snapshot-scheduler.ts`（新文件，与 probe scheduler 无依赖）。

```ts
createSnapshotScheduler({
  checkIntervalMs, // 默认 10 * 60_000
  targetHourLocal, // "15:45"（或 945 = 距本地午夜的分钟数），默认 "15:45"
  timezone, // 默认 "Asia/Shanghai"
  runSnapshot, // (asOf) => Promise<{asOf, created, symbolsCount, barCount, universeHash}>
  logger,
  now, // 可注入时钟，测试用
});
```

语义：

- **每个 `checkIntervalMs` 检查一次**：把「现在」换算到 `timezone` 的本地日期与
  分钟数；`minutesOfDay >= targetHourLocal` 且 `lastRunDate !== 今天` → 调
  `runSnapshot(今天)`。
- **每个本地日只成功登记一次**：`lastRunDate` 只在 runner 成功返回后写入；失败不写，
  所以下一个检查周期会重试同一天，直到成功或跨天。失败只 `logger.error`，不抛出、
  不会产生未处理 rejection。
- **不重入**：上一次登记还在飞时，本次检查跳过并 `warn`。
- **`unref()`**：定时器不阻塞进程退出；`stop()` 清定时器，在飞的登记自然结束。
- **日志**：成功 `daily snapshot registered`，含 `asOf / created / symbolsCount /
  barCount / universeHash / elapsedMs`；失败 `daily snapshot failed; the next check will retry`。
- **内存态 `lastRunDate`**：进程重启会忘记当天已跑，但仓储幂等，重启后重跑一次是
  `existing`，不会多出一行。

### 环境变量与接线

| 变量                | 默认      | 作用                                                       |
| ------------------- | --------- | ---------------------------------------------------------- |
| `SNAPSHOT_SCHEDULE` | `0`（关） | `1`/`true`/`yes` 开启进程内每日快照调度                    |
| `SNAPSHOT_AT`       | `15:45`   | 本地（`Asia/Shanghai`）切点，`HH:MM`；非法值告警并回退默认 |

两个变量已加入 `turbo.json` 的 `globalEnv`（缓存键会感知它们）。

接线在 `apps/api/src/index.ts`：

- 启动时若 `SNAPSHOT_SCHEDULE=1`，构造 scheduler 并 `start()`；
  `runSnapshot` = `resolveUniverse(db)`（全部 `cn` equity）→ `createSnapshot(db, {asOf, symbols, note})`
  → `appendAudit(trigger: "scheduler")`；
- `SIGINT`/`SIGTERM` 的 `shutdown()` 里 `stopSnapshotScheduler?.()`，与 probe scheduler
  各自 stop。

## 四、与 probe scheduler 的关系：互不依赖

| 维度     | probe scheduler（M18）                     | snapshot scheduler（本轮）                   |
| -------- | ------------------------------------------ | -------------------------------------------- |
| 做什么   | 扫外网接口健康度、应用 tier 建议、落盘报告 | 冻结本地库的每日 universe 覆盖证据           |
| 环境变量 | `DATASOURCE_PROBE_*`                       | `SNAPSHOT_*`                                 |
| 文件     | `datasource/scheduler.ts`                  | `datasource/snapshot-scheduler.ts`（新文件） |
| 依赖     | `@epoch/datasource` 接口层                 | `@epoch/db` 仓储                             |
| 开关     | `DATASOURCE_PROBE_INTERVAL_MIN > 0`        | `SNAPSHOT_SCHEDULE=1`                        |
| 关闭     | `stopProbeScheduler()`                     | `stopSnapshotScheduler()`                    |

两个 scheduler 各自持有独立定时器与 `stop()`，可以只开一个，也可以同时开；一个挂掉
不影响另一个。唯一共享的运维资源是 SQLite 写锁，事务都短且带 busy 重试。

## 五、快照缺口的后果（为什么必须每天有）

- **当天无快照**：`POST /research/validate {asOf: 今天}` → `pointInTime=false`、
  `degraded=true`，报告写入「无 … 的 as-of 快照：无法证明当日 universe 覆盖，按非 PIT
  处理（fail-closed）」，GATE 01 的「数据 PIT」检查 **failed**（task-54 实测第 7 行）。
- **快照 universe 不含被验证标的**：验证额外告警「快照的 universe 与本次标的不匹配」。
- **事后补登记救不了历史**：`asOf` 早于历史行 `ingested_at` 时，as-of 取数会排除这些行
  （task-54 实测第 8 行 422 `got 0`）。补登记只留档，不产生 PIT。
- 结论：**从今天起每天自动建快照，才会逐日累积真实 as-of 历史**；漏一天就是那天的
  as-of 验证不可信，且无法补回。

## 六、手动补建方式

```bash
# 1) 补当天（例如调度器没开/刚重启过）：默认命令即可
pnpm db:snapshot

# 2) 明确指定交易日与 universe
pnpm db:snapshot -- --asOf 2026-12-04
pnpm db:snapshot -- --asOf 2026-12-04 --symbols 600519.SH,000001.SZ --note "manual rerun"

# 3) 脚本/cron 消费结果（created=false 表示已有同内容快照）
pnpm db:snapshot -- --json
```

- **只对「今天」补建有 PIT 意义**；历史日补建只保证留档（见 §五）。
- 补建同样写 `data.snapshot.create` 审计（`trigger: "cli"`），研究账本可追溯。
- cron 示例（Linux）：

  ```cron
  # 工作日 15:50 兜底跑一次；进程内调度已开启时它只会得到 existing
  50 15 * * 1-5 cd /srv/epoch && pnpm db:snapshot >> /var/log/epoch-snapshot.log 2>&1
  ```

## 七、本机真实库实跑（2026-12-04 17:42–17:47 +08）

环境：dev API 正在使用 `.data/epoch.sqlite`（WAL，289 只 cn equity，最大日线 2026-12-03），
CLI 与它同库并发写，未出现 SQLITE_BUSY 失败。

| #   | 命令（省略 `pnpm db:snapshot --`）                                                      | 结果                                                                                         |
| --- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1   | （无参数，默认最近交易日）                                                              | `asOf=2026-12-04`（周五，正确）`existing`，289 / 331,894 / `ac037cca…72aa26`，audit=appended |
| 2   | `--asOf 2026-12-02 --symbols 600519.SH,000001.SZ --note "CLI backfill smoke (task-57)"` | **created**，2 / 2,382 / `671869e8…6433d`，note 生效                                         |
| 3   | 原样再跑一遍（幂等）                                                                    | `existing`，同一 `hash=671869e8…`                                                            |
| 4   | `--asOf 2026-12-02 --json`（默认全 universe）                                           | **created**，289 / 331,605 / `ac037cca…72aa26`，`note="db:snapshot CLI"`，`audit:"appended"` |
| 5   | `--asOf 2026-12-02 --json`（再跑一遍）                                                  | `existing`，同一 hash                                                                        |

失败路径（退出码 1，未写库）：

```
$ pnpm db:snapshot -- --asOf 2026-12-02 --symbols NOPE.SH
[snapshot] failed: Unknown instrument(s) for snapshot: NOPE.SH
$ pnpm db:snapshot -- --asOf 2026-13-01
[snapshot] failed: Invalid asOf "2026-13-01" (not a calendar date)
```

观察：

- **默认 `asOf` 取到周五 2026-12-04**：北京日历换算正确（不落成 UTC 日）。
- **hash 稳定**：全 universe 在 12-02/12-03/12-04 都是 `ac037cca…`（universe 未变，
  `asOf` 不参与 hash）；2 个标的的子集是独立内容地址 `671869e8…`。同一 `asOf` 可以
  同时存在「全市场」与「策略池」两张快照（task-54 语义，验证取该日最新登记的一张）。
- **`barCount` 是「截至 asOf」的累计值**：12-02 = 331,605，12-04 = 331,894，差 289 =
  12-03 每个标的一根；12-04 的当日 bar 在 17:42 实跑时尚未入库（`ingest` 未跑/未完成），
  这正说明「15:45 快照应在 ingest 之后」的运维要求：`barCount` 停滞通常意味着数据没进来，
  而不是快照坏了。
- **并发写**：上述 6 次写库都发生在 dev API 持库期间，全部成功（短事务 + busy 重试）。

## 八、测试与验收（不联网、无真实 DB）

| 命令                                 | 结果                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `pnpm --filter @epoch/db typecheck`  | 通过                                                                     |
| `pnpm --filter @epoch/api typecheck` | 通过                                                                     |
| `pnpm typecheck`（全仓 turbo）       | **10/10 包通过**                                                         |
| `pnpm --filter @epoch/api test`      | 16 文件 / **210 tests 通过**（含本轮 16 条新增；并行成员同期也在加测试） |
| `pnpm --filter @epoch/db test`       | 12 文件 / **119 tests 通过**（含本轮 11 条新增）                         |

新增测试：

- `apps/api/src/datasource/__tests__/snapshot-scheduler.test.ts`（16 条，fake timers +
  注入 `now`/`runSnapshot`，不联网不写库）：15:45 首次触发、15:44 不触发 / 15:46 触发、
  时区按 IANA 计算（`America/New_York` 边界）、同日不重复、跨天再触发、失败后下一周期
  重试、在飞时跳过、`stop()` 后不触发、成功/失败日志字段、默认值、非法配置抛错、
  `parseSnapshotAt` 边界。
- `packages/db/src/scripts/__tests__/snapshot-cli.test.ts`（11 条）：上海日历日换算、
  默认 `asOf` 跳过周末/节假日、日历无法判断时回退今天、SQLITE_BUSY 分类与事务级重试
  （含非 busy 错误不重试、重试预算耗尽上抛）。

接线冒烟（真实库、临时端口 4107、`RUN_MIGRATIONS=false`、`SNAPSHOT_SCHEDULE=1`，
验证后立即停掉临时实例，未落任何快照）：启动日志含
`daily snapshot scheduler started {checkIntervalMs:600000, targetLocal:"15:45",
timezone:"Asia/Shanghai", nowLocal:"2026-12-04 17:44", firstCheckInMs:600000}` →
`daily snapshot scheduler enabled`，HTTP 正常监听；临时实例已停止，4107 端口无残留。

## 九、边界与后续

1. **调度器按自然日运行，不查交易日历**：周六/周日/节假日 15:45 也会登记一张
   `asOf=当日` 的快照（幂等、无害，但多一行）。工作日证据不受影响；后续可给
   scheduler 注入 `isTradingDay` 或只在交易日启动，CLI 的默认 `asOf` 已按交易日回退。
2. **`lastRunDate` 是进程内存态**：多实例部署时每个实例各跑一次（仓储幂等保证只有一行），
   但审计会出现多条「尝试」记录；建议只在一个实例开启，或统一走外部 cron + CLI。
3. **没有 `barCount` 缺口告警**：可在后续对比上一交易日 `barCount`（正常应增长
   ≈ symbolsCount），骤降/停滞就告警——这正是 [pit-snapshot.md](../subsystems/pit-snapshot.md)
   未来工作第 4 条。
4. **不保证 15:45 整点**：首次触发在切点后的第一个检查周期，最多延后
   `checkIntervalMs`（默认 10 分钟）。
5. **只服务 CN 日历/时区**：`SNAPSHOT_AT` 只改时刻，时区固定 `Asia/Shanghai`；其它市场
   需要各自的市场日历与切点。
