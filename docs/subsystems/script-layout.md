# 采集与数据包 CLI 的扩展边界

> 依据：[`universe`](../../packages/db/src/scripts/universe) · [`pack`](../../packages/db/src/scripts/pack) · [`industries`](../../packages/db/src/scripts/industries)

`ingest:universe` 和 `packs:build` 使用薄入口。新增参数时优先改参数模块，避免入口、帮助文本和执行逻辑分别维护默认值。

| 修改               | 采集                                                                           | 数据包                                                                     |
| ------------------ | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| 参数、默认值和帮助 | [universe/args.ts](../../packages/db/src/scripts/universe/args.ts)             | [pack/args.ts](../../packages/db/src/scripts/pack/args.ts)                 |
| 执行业务           | [runner.ts](../../packages/db/src/scripts/universe/runner.ts) 只读已解析选项   | [pack/](../../packages/db/src/scripts/pack) 中的模式模块负责构建，入口分派 |
| 输出与兼容         | [summary.ts](../../packages/db/src/scripts/universe/summary.ts) 维护统计与日志 | [pack.ts](../../packages/db/src/scripts/pack.ts) 保持对外导出稳定          |

入口只处理进程参数、资源释放和退出码。非法参数向标准错误流输出原因与帮助，返回非零状态。测试优先固定小样本，核对数据内容、文件清单、错误分支和可恢复性；不要把耗时、机器路径或一次运行的全量日志当作稳定基线。
