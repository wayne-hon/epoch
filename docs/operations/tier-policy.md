# 数据源等级：人工约束与自动建议

> 依据：[`tier-pins.json`](../../config/tier-pins.json) · [`registry.ts`](../../packages/datasource/src/registry.ts)

同一端点的排查顺序是 **人工 pin → 探针报告 → 代码声明**。pin 是需要审查的运营决定；一次探针成功不足以证明长期稳定。默认自动应用策略是 `downgrade-only`，不把偶然恢复直接转成高频流量。

## 修改与验证

1. 在 [配置文件](../../config/tier-pins.json) 核对端点 ID、目标等级、原因和时间，保持格式与现有条目一致。运行环境可通过 `DATASOURCE_TIER_PINS` 指向独立文件。
2. 明确此次修改作用于哪个入口。API 启动时只有 `DATASOURCE_APPLY_TIERS=1` 才读取覆盖；[探针触发](probe-operations.md) 还可改变运行中的注册表。修改磁盘文件不代表正在运行的进程已经刷新。
3. 检查实际生效的 pin、`DATASOURCE_TIER_POLICY` 和报告建议。`all` 允许双向变化，`upgrade-only` 只允许升级。被 pin 保护和被策略压制是两种不同原因；手工直接设置运行时等级也不同于应用报告。
4. 在 [降级链](../subsystems/interface-fallback.md) 检查实际选择的供应商和失败原因。回滚时恢复已知配置并按同一入口重新应用；不要删除访问预算或熔断规则。

离线复核：[pin 优先级](../../packages/datasource/src/__tests__/tier-pins.test.ts) · [等级覆盖](../../packages/datasource/src/__tests__/tier-overrides.test.ts)。
