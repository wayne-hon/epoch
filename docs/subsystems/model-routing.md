# 模型选择、调用预算与用量归因

> 依据：[发送区](../../apps/web/src/components/agent/composer.tsx) · [模型适配器](../../packages/agent/src/providers/openai.ts) · [请求测试](../../packages/agent/src/__tests__/openai.test.ts) · [`router.ts`](../../apps/api/src/agent/router.ts) · [`budget.ts`](../../apps/api/src/agent/budget.ts) · [`usage.ts`](../../apps/api/src/agent/usage.ts) · [`provider.ts`](../../apps/api/src/agent/provider.ts) · [`service.ts`](../../apps/api/src/agent/service.ts) · [`budget-service.test.ts`](../../apps/api/src/agent/budget-service.test.ts)

## 为什么同一会话会出现不同模型

| 请求     | 决定位置                                                 | 排查方法                                                        |
| -------- | -------------------------------------------------------- | --------------------------------------------------------------- |
| 普通回答 | 新建时取模式模型或默认模型，随后使用会话保存的选择       | 比较会话 `model` 与该条回答的 `model`，不要用当前选择解释旧回答 |
| 压缩摘要 | [提供商装配](../../apps/api/src/agent/provider.ts)       | `summarize` 属于 fast 档，不等于聊天下拉菜单选择                |
| 团队评审 | [角色与任务映射](../../apps/api/src/agent/team/roles.ts) | 每个角色独立调用，按任务选择模型；人工闸门可以提前终止流程      |

`AGENT_MODEL_ROUTING` 默认关闭。关闭时自动路由用主模型；开启后，`summarize / extract / classify` 使用 `AGENT_FAST_MODEL`，`reason / critique` 使用 `AGENT_DEEP_MODEL`。对应配置为空时回退主模型。路由开关不控制聊天界面手动选择。模型 ID 仍使用同一提供商配置，不代表自动切换服务商。

## 发送区与思考强度

模型和思考强度属于当前会话，在发送按钮左侧调整，运行期间锁定。切换模型后回到自动，避免把旧模型的参数带到新模型。`auto` 保持原请求，不传强度；手动选择低、中、高时，兼容适配器分别发送 `reasoning_effort=low/medium/high`，使用 `max_completion_tokens` 并省略温度。实际支持取决于模型和服务商；不支持时改回自动，不静默重试。演示模型不执行推理强度控制。此选项不控制思考内容是否展示，也不改变独立摘要和团队的路由。

## 为什么提示预算耗尽

`AGENT_TOKEN_BUDGET=0` 表示不限量。正值是会话调用前的准入检查，不是对提供商账单的硬上限。已发出的请求可能超过余额。新请求被拒绝时返回 `429 BUDGET_EXCEEDED`；若工具链中途耗尽，检查轨迹中的失败消息，而不是只看首次提交的 HTTP 状态。

优先使用提供商返回的用量。没有用量时，成功回答按消息字符数估计，未返回用量的失败或取消不计。估算规则见 [budget.ts](../../apps/api/src/agent/budget.ts)。团队工具还会在角色调用前检查预算，并将报告的用量计入当前运行时。

## 为什么两个用量数字不相等

`GET /api/v1/agent/usage` 有两种视图，**不能直接相加**。

- `sessions / totals`：按会话取现存消息回放与该会话用量账本中较高的一份，不叠加。压缩不会抹去已记账的用量；分支复制的消息不代表新产生的费用。
- `byRole / events`：来自 [用量事件表](../../packages/db/src/schema/agent_usage.ts)，会话回答按会话 ID，团队角色按运行 ID 归因。写入失败不阻断会话，事件也可能不完整。

重启后运行时预算取保留消息已报告用量和该会话账本累计值的较大者。排查时固定用户、会话或运行 ID，区分实报与估算，再比较 [回放算法](../../apps/api/src/agent/usage.ts) 和 [账本查询](../../packages/db/src/repositories/agent-usage.ts)。核账以提供商记录为准。

验证：分别运行 [模型路由测试](../../apps/api/src/agent/model-routing.test.ts)、[预算测试](../../apps/api/src/agent/budget-service.test.ts) 和 [角色归因测试](../../apps/api/src/agent/team/usage-attribution.test.ts)。
