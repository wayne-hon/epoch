# 数据源探针：运行、诊断和恢复

> 依据：[`scheduler.ts`](../../apps/api/src/datasource/scheduler.ts) · [`datasource.ts`](../../apps/api/src/routes/datasource.ts) · [`probe.ts`](../../packages/datasource/src/probe.ts)

探针回答「这个接口的样本请求能否按契约返回」，不证明全量历史、授权或复权口径正确。先看报告时间、接口 ID 和样本状态，再决定是否重新采样。

## 选择一个触发入口

手动与进程内定时探测共用 [API 主机限流器](../../apps/api/src/datasource/client.ts)，`probeAll` 逐项传递同一实例。独立 CLI、采集子进程和其他副本不共享内存预算。只想核对必盈路由时先做[公开文档比对](../subsystems/biying.md)，不用付费扫全表。常规扫表跳过按需接入的必盈补充产品；它们没有常规探针记录不表示故障。单独验收使用 `verify:biying --live <编号>`，只核实当前样本，不修改等级。

- **手动或外部定时**：`POST /api/v1/datasource/probes/run`。配置 `DATASOURCE_ADMIN_TOKEN` 后使用管理员身份调用；未配置时端点隐藏。不要将令牌放进 URL、脚本仓库或日志。请求与响应以 [路由契约](../../apps/api/src/routes/datasource.ts) 为准。
- **进程内定时**：`DATASOURCE_PROBE_INTERVAL_MIN` 为正数时启动。用 `DATASOURCE_PROBE_INITIAL_DELAY_SEC` 避免启动即扫描。只在一个实例上开启，避免与外部任务、历史回填同时争用出口预算。进程内互斥不能协调多副本。
- **只检查已有结果**：查看 `GET /api/v1/datasource/probes`。启动时 `DATASOURCE_APPLY_TIERS=1` 才会读取 pin 与报告应用等级；这不是定时探针开关。

## 报告与等级

定时器先写临时文件，再替换 `DATASOURCE_PROBE_REPORT`。默认路径为 `docs/data/probe-report.json`（本机生成，不随 Git 分发），生产环境建议使用独立的可写绝对路径。不要把手动触发的 HTTP 响应、进程内等级和磁盘文件当成同一份状态。重启前检查实际读写路径及权限。

人工 pin 优先，升级与降级由 [等级策略](tier-policy.md) 决定。运行前检查 [访问预算](crawl-policy.md) 和 [主机熔断](host-politeness.md)。

## 异常处理

| 信号                 | 处理                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| 404 或未授权         | 确认操作入口是否启用、使用的是正确实例和管理员配置。不要通过打印请求头排查                     |
| 409                  | 已有扫描在执行，等待结束，检查持续时间和超时设置，不并发重试                                   |
| 429 或连续网络失败   | 区分管理端触发频控与上游限流；暂停重复任务，等预算或冷却恢复                                   |
| 样本失败但 HTTP 成功 | 按接口检查字段、空结果、交易日与错误分类，不把整个批次视为通过                                 |
| 报告陈旧或写入失败   | 查定时开关、进程日志、路径权限及剩余空间。保留上一次完整报告，不用空文件覆盖                   |
| 等级没有变化         | 检查人工 pin、策略压制、报告时间与进程是否实际应用，见 [启动接线](../../apps/api/src/index.ts) |

离线验证优先用 [路由测试](../../apps/api/src/routes/datasource.test.ts) 和 [调度器实现](../../apps/api/src/datasource/scheduler.ts) 核对互斥、写入与失败路径，避免为了验证文档触发真实上游请求。
