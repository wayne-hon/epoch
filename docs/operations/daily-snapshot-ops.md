# 每日 PIT 快照：登记、检查与补建

> 依据：[`snapshot-scheduler.ts`](../../apps/api/src/datasource/snapshot-scheduler.ts) · [`snapshot.ts`](../../packages/db/src/scripts/snapshot.ts)

快照记录特定时点能证明的样本范围。它不复制完整行情，也不能让后来采集的数据提前变得可知。定义与限制见 [时点数据契约](../subsystems/pit-snapshot.md)。

## 安排运行

- 让日线采集先完成，再登记快照。`SNAPSHOT_SCHEDULE=1` 开启进程内调度；`SNAPSHOT_AT` 按上海本地时间设置。具体触发规则见 [调度器](../../apps/api/src/datasource/snapshot-scheduler.ts)。不要把盘后时间等同于入库已完成。
- 也可用外部任务执行 `pnpm db:snapshot -- --json`。核对 `DATABASE_URL` 指向服务实际读取的数据库。避免两个独立调度重复运行。
- 查看目标日、标的范围、写入状态与异常。`created=false` 可表示已存在相同内容，不等于本次写入失败。

## 漏跑或范围错误

1. 确认服务时区、交易日、实际采集完成时间和目标库。定位缺失的是快照、行情行还是标的覆盖。
2. 例如补登记指定交易日的两个标的：`pnpm db:snapshot -- --asOf 2026-12-04 --symbols 600519.SH,000001.SZ --note "manual rerun" --json`。只在需要受限样本时传 `--symbols`，并保留原因。
3. 重跑目标 `asOf` 的验证，核对 `pointInTime`、`degraded`、告警和有效行数。无快照不能证明覆盖；当时尚未入库的行仍会被排除。不能通过改写入库时间使历史验证通过。

验证：[CLI 测试](../../packages/db/src/scripts/__tests__/snapshot-cli.test.ts) · [调度测试](../../apps/api/src/datasource/__tests__/snapshot-scheduler.test.ts) · [as-of 验证](../../apps/api/src/services/validation-asof.test.ts)。
