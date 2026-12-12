# Agent Harness 设计

> 状态：现行 | 最后核对：2026-12-05 | 相关代码：`packages/agent/`、`apps/api/src/agent/`、`apps/web/src/lib/agent.ts`

## 结论 / 契约

Epoch 的 agent harness 按自己的领域边界实现，分层与 pi（[earendil-works/pi](https://github.com/earendil-works/pi)）
的 agent core / coding-agent 一致，但不嵌入 pi：只借鉴其公开的架构、事件命名与交互语义。
pi 以 MIT 许可发布；若后续直接复用其代码，需保留版权与许可声明。

核心判断：**模型、循环、会话、工具、UI 是五件事**，各自由独立层承担：

```text
apps/web  /agent            SSE 消费、流式消息、工具卡片
   │ EventSource
apps/api  routes/agent.ts   REST + SSE
   │
apps/api  agent/service.ts  runtime 缓存、持久化、会话所有权
   │
packages/agent              Agent 循环、事件、工具协议、压缩、Provider
   │
apps/api  agent/tools.ts    Epoch 领域工具（行情/指标/回测/验证）
```

`packages/agent` 不依赖数据库、Hono 或 Next.js：只依赖 Zod，可用任意 `StreamFn` 驱动。
`StreamFn` 是唯一的模型边界。

### 消息模型

```ts
type AgentMessage =
  | SystemMessage // system prompt
  | UserMessage // 用户输入
  | AssistantMessage // 文本 / thinking / toolCall
  | ToolResultMessage // 工具结果（模型可见 + UI details）
  | SummaryMessage; // 压缩后的上下文检查点
```

只有 `system` / `user` / `assistant` / `toolResult` 会发给模型；`summary` 在 `convertToLlm`
中渲染为带 `<summary>` 包装的 user 消息。

## 规则与不变量

### 循环与事件

```text
prompt(text)
├─ agent_start
├─ turn_start
├─ message_start/end            user
├─ message_start               assistant（空 partial）
├─ message_update × N          text / thinking / toolCall delta
├─ message_end                 assistant 最终消息
├─ tool_execution_start
├─ tool_execution_update × N
├─ tool_execution_end
├─ message_start/end            toolResult
├─ turn_end
├─ turn_start                  若还有工具结果 / steering
└─ agent_end
```

| 事件                                      | 触发                                   |
| ----------------------------------------- | -------------------------------------- |
| `agent_start` / `agent_end`               | 一次 run 的边界                        |
| `turn_start` / `turn_end`                 | 一次模型调用 + 其工具执行              |
| `message_start` / `update` / `end`        | 消息生命周期；仅 assistant 有 `update` |
| `tool_execution_start` / `update` / `end` | 工具生命周期                           |
| `compaction_start` / `compaction_end`     | 上下文压缩                             |

不变量：

- 一次 run 中只允许一个 `prompt`；
- 运行中可以 `steer()`（当前 turn 后注入）或 `followUp()`（agent 本应停止时注入）；
- `abort()` 通过 `AbortSignal` 取消模型请求与工具；
- 事件名与 pi 同名，便于对照与复用 UI 逻辑。

### 工具契约

```ts
const getInstrument = defineTool({
  name: "get_instrument",
  label: "Instrument quote",
  description: "Latest quote and 52-week range for one ticker.",
  parameters: z.object({ symbol: z.string().min(1) }),
  execute: async ({ symbol }, ctx) => {
    const detail = await getInstrumentDetail(db, cache, symbol.toUpperCase());
    return { content: JSON.stringify(payload), details: payload };
  },
});
```

- Zod schema 同时生成 JSON Schema（`z.toJSONSchema`）发给模型，并在服务端做运行时校验。
- `execute` 抛错或返回 `isError: true` 都会变成错误工具结果，模型可以看到并纠正。
- `executionMode: "sequential"` 可强制整个批次串行；默认并行 preflight + 并发执行。
- `beforeToolCall` 可 block（权限/预算）；`afterToolCall` 可改写结果。
- 工具输出上限 16k 字符，避免单次工具结果挤爆上下文。
- 单工具超时默认 30s；`terminate: true` 可在所有工具都要求时提前结束 run。
- 工具必须返回 `content`（给模型）与 `details`（给 UI）。

Epoch 内置工具（默认 `market=cn`，即 A 股；可显式切换到 `us`/`hk`/`crypto`）：

| 工具                  | 数据来源                              |
| --------------------- | ------------------------------------- |
| `get_market_overview` | `getOverview(market)`                 |
| `search_instruments`  | `listInstrumentSummaries`（可跨市场） |
| `get_instrument`      | `getInstrumentDetail`                 |
| `get_candles`         | `getCandleSeries`（周/月实时聚合）    |
| `get_indicators`      | `buildIndicatorSeries`                |
| `run_backtest`        | `executeBacktest`（按标的整手下单）   |
| `get_watchlist`       | 对应市场的 featured watchlist         |
| `run_validation`      | 验证引擎，返回带闸门结论的报告        |

A 股默认行为：

- 符号约定 `600519.SH` / `000001.SZ` / `688981.SH`，系统提示会区分 `000001.SH`（上证指数）与
  `000001.SZ`（平安银行）。
- `run_backtest` 默认初始资金 1,000,000 CNY、按 100 股整手；不足一手不成交。
- 市场概览、指数、宽度、自选与交易时段均来自 `cnMarket`，不是 US 硬编码。
- `AGENT_DEFAULT_MARKET` 可改默认市场；用户明确说「美股/港股/加密」时模型会切换工具参数。

### 存储与实时流

| 表                  | 内容                                                       |
| ------------------- | ---------------------------------------------------------- |
| `agent_sessions`    | 标题、模型、provider、所有者                               |
| `agent_messages`    | 按 `(session_id, seq)` 唯一存储完整 `AgentMessage`（JSON） |
| `agent_compactions` | 压缩摘要、压缩前 token、被压缩消息数                       |

会话与消息存 **Postgres / PGlite**，而不是文件型会话日志：多实例共享、可审计、与业务数据同库，
且消息以 JSON 原样保存，恢复时不需要自定义解析器。

API 侧每个会话一个内存 runtime（最多 100 个，空闲可淘汰）。runtime 懒加载：

```text
DB messages → AgentMessageSchema.parse → new Agent(initial messages)
```

写入时机：`message_end` 写库；`compaction_end` 在一个事务里替换投影；`agent_end` 更新会话时间。
SSE 端点在连接时先发 `snapshot`，之后广播 live 事件；`EventSource` 自动重连，
浏览器通过 `EventSource(..., { withCredentials: true })` 携带会话 cookie。

### 上下文压缩

当 `estimateTokens(messages) > contextWindow - reserveTokens` 时，在下一 turn 前自动压缩。
也可以 `POST /api/v1/agent/sessions/:id/compact` 手动触发。算法：

1. 保留开头的 system 消息。
2. 从末尾向前累计约 `keepRecentTokens`（默认 16k）。
3. 不切在 `toolResult` 上，避免拆散 tool call 与结果。
4. 用注入的 `summarize` 生成结构化 checkpoint。
5. 新上下文 = system + summary + 最近消息。
6. 原始消息行被替换，`agent_compactions` 表保留审计记录。

LLM provider 下使用真实的 summarization 调用；demo provider 下使用确定性摘要，不需要 API key。

### Provider

| Provider       | 配置               | 用途                                                                                 |
| -------------- | ------------------ | ------------------------------------------------------------------------------------ |
| `mock`（默认） | 无                 | 确定性 demo；按关键词规划工具调用，流式输出，完全离线                                |
| `openai`       | `AGENT_API_KEY` 等 | 任意 OpenAI Chat Completions 兼容端点（OpenAI、DeepSeek、Qwen、Ollama、OpenRouter…） |

```ts
type StreamFn = (request: CompletionRequest) => AsyncIterable<StreamEvent>;
```

新增 provider 只需实现这个异步迭代器，不需要改 Agent。

### 只读与安全边界

- 工具全部为只读/计算型；没有 shell、文件写入或网络抓取工具。
- 工具参数在服务端用 Zod 校验，模型不能绕过。
- 会话按 `userId` 校验；匿名会话使用不可猜测 UUID 访问。
- `beforeToolCall` 已预留权限闸门，可接入人工审批。
- Agent 不执行模型生成的任意代码；没有 eval/Function。

### 扩展指南

**新增工具**：在 `apps/api/src/agent/tools.ts` 用 `defineTool` 声明，返回 `content` 与 `details`，
加进返回数组即可；模型会自动看到 JSON Schema。

**新增 provider**：实现 `StreamFn`（参考 `packages/agent/src/providers/openai.ts`），在
`apps/api/src/agent/provider.ts` 选择它，并在 `.env` 增加配置。

**新增 agent 端点**：`apps/api/src/routes/agent.ts` 的 `registerAgentRoutes` 保持泛型签名，
确保 `AppType` 继续累积，Web 端即可通过 `hc` 获得类型。

### 测试约束

- `packages/agent/src/__tests__/agent.test.ts`：文本流、工具调用、参数校验、并行、steering、abort、压缩。
- `apps/api/src/app.test.ts`：mock provider 经真实工具链 → 持久化 → HTTP 读取。
- `apps/web/e2e/agent.spec.ts`：真实浏览器发送回测请求、工具卡片、刷新恢复。

## 边界与非目标

- **会话是线性的**：不做会话树/分支摘要（当前产品只需要「继续/新建」）。
- **不做扩展系统 / skills / TUI**：先把领域工具与 Web 终端做扎实。
- **provider 目录只保留 mock + OpenAI-compatible**：覆盖自托管/兼容端点，减少依赖。
- 没有 token 级精确计费，使用 chars/4 估算。
- 自动压缩只在 turn 之间检查，不在流式过程中中断；没有 provider 级重试/退避，失败会作为
  assistant error 呈现，重试与 overflow 恢复属于后续能力。
- `mock` 的工具选择是关键词规则，不是真实语言理解；只用于可复现开发与测试。
- SSE 每个 delta 都发送完整 partial message；生产环境应改为 delta + 合并。
- Agent runtime 缓存在单个 API 进程内；多副本部署需要分布式锁或粘性会话，当前按单实例设计。
- 工具权限只有 `beforeToolCall` 钩子，没有人工审批 UI。
