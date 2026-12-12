# Agent 成本预算与模型路由

> 范围：`apps/api/src/agent/{budget,router,service}.ts`、`apps/api/src/env.ts`、
> `apps/api/src/routes/agent/*`、`turbo.json`。
> 目标：给每个 Agent 会话一个可配置的 token 预算（避免无限烧钱），并让「快模型取数、深模型推理」
> 变成 env 可配的显式路由，而不是散落在 prompt 里的口头约定。
> 本轮**不改数据库 schema**、不破坏旧客户端：HTTP 只加字段，不加新端点。

## 一、预算口径

预算是「会话级花费护栏」，不是账本：它只回答「这个会话还能不能再来一轮」，不承担团队级成本核算。

### 1.1 limit

| 值                             | 语义                                                          |
| ------------------------------ | ------------------------------------------------------------- |
| `AGENT_TOKEN_BUDGET=0`（默认） | 不限量。demo/mock provider 免费，本地默认设硬上限只会误伤用户 |
| `AGENT_TOKEN_BUDGET>0`         | 单个会话生命周期内允许消耗的 token 总数                       |

上限在会话创建时固定，会话中途改 env 不会让 `remaining` 跳变（改配置后新建会话生效）。
预算对象按会话存活：runtime 被 LRU 逐出（`maxRuntimes=100`）后预算仍留在 `AgentService` 内，
直到进程重启或会话被删除；冷启动时从持久化的 assistant `usage` 重建 `used`（见 1.4）。

### 1.2 扣减来源：真实 usage 优先

每轮产生一条 assistant 消息（`message_end`）时扣一次：

1. **provider 返回了真实 usage**（`usage.totalTokens > 0`，mock 与 OpenAI provider 都有）：
   按 `totalTokens` 扣，`estimated=false`。
2. **provider 没返回 usage**：按字符估算，`ceil(chars / 4)`（`CHARS_PER_TOKEN=4`），
   `estimated=true`，`GET session` 的 `budget.estimated` 会告诉前端「这个数字是估的」。
   估算取**整份 transcript** 的字符数，而不是只算本次 completion：每轮请求都会把整份上下文
   重新发给模型，按 transcript 估更接近 provider 的输入计费口径。
3. **`stopReason=error|aborted` 且没有 usage**：不扣。失败/中止的一轮没有产生可计费补全，
   把「provider 抖动」算到用户预算头上比少数一次更糟。

`charge()` 本身**不抛错**：已经超支的一轮必须先把 transcript 落库、把事件发完；在事件监听器里抛异常
会打断持久化。真正的拒绝发生在 HTTP 边界：接受新 prompt 之前调 `assertAvailable()`。

### 1.3 并发与幂等

- 扣减发生在 `message_end` 事件处理里，一次 assistant 消息只处理一次（事件自身不重放）。
- `agent_end` 不重复扣费，所以 abort/error 不会出现「一次运行扣两次」。
- 多个 prompt 不可能同时在同一个 runtime 上跑（`AGENT_BUSY` 先挡住），因此不存在并发扣减竞争。

### 1.4 冷启动重建（无 schema 变更的持久化）

`agent_messages.payload` 已经用 JSON 存了完整消息，assistant 消息自带 `usage`。
API 重启后预算表为空，`loadRuntime` 用 `tokensUsedFromMessages()` 把历史 `usage.totalTokens` 加总作为
`initialUsed`。这样「重启即免费重来」的漏洞在真实 usage 下不存在。

已知边界（接受）：上一进程里**估算**出来的花费没有落到消息上（消息的 `usage` 是 0），
重启后无法重建，只能从 0 起算。真实 provider 都返回 usage，这条只影响「不上报 usage 的自建网关」；
文档与 UI 用 `estimated` 明示，不假装精确。

## 二、HTTP：为什么是 429 而不是 402

超预算返回：

```json
{
  "error": {
    "code": "BUDGET_EXCEEDED",
    "message": "Token budget exhausted for this session: 12000 of 12000 tokens used (remaining 0, requested 1). Raise AGENT_TOKEN_BUDGET or start a new session.",
    "requestId": "…",
    "details": { "limit": 12000, "used": 12000, "remaining": 0, "requested": 1 }
  }
}
```

状态码选 **429（Too Many Requests）**，理由：

1. **语义一致**：429 在本项目已用于「暂时不允许再发请求」的限流语义（`lib/rate-limit.ts` 用 429）。
   预算是同一类客户端可纠正的「节流」：等预算重置（新会话 / 调大配置）后就能继续。
2. **402 语义不对**：402 Payment Required 在 HTTP 里长期是「预留但未标准化」的状态码，
   常被理解为「这个资源本身要付费订阅才能访问」。而 epoch 的预算超限与账号付费墙无关——
   同一个 endpoint、同一个用户，只是这个会话的配额用完了。用 402 会让客户端误以为要升级账户，
   也会和未来真正的计费/订阅层抢语义。
3. **客户端处理统一**：web/agent 客户端对 429 的处理路径（提示稍后/换会话）已经存在，
   不需要为预算单独开一条「付费」分支。
4. **可观测**：错误码 `BUDGET_EXCEEDED` 是稳定契约，比状态码更能区分「限流」与「预算」，
   日志/告警按 code 聚合即可。

错误形状沿用 `HttpError` 信封（`code/message/requestId/details`），与 `AGENT_BUSY`(409)、
`NOT_FOUND`(404) 等一致；`details` 给前端展示 remaining/需要多少，避免只报「不行」。

### 2.1 响应形状（只加字段）

`GET /api/v1/agent/sessions/{id}` 新增 `budget` 字段（旧字段与顺序不变，旧客户端忽略即可）：

```json
{
  "id": "…",
  "title": "…",
  "model": "epoch-demo",
  "provider": "epoch",
  "createdAt": "…",
  "updatedAt": "…",
  "running": false,
  "messages": ["…"],
  "budget": { "limit": 12000, "used": 3005, "remaining": 8995, "estimated": false }
}
```

- `limit: 0` 表示不限量，此时 `remaining: null`（JSON 没有 Infinity；`null` 显式表达「无限」，
  而不是把 `0` 误读成「刚好用完」）。
- 列表/创建接口**不带** `budget`：列表是轻量视图，逐会话预算快照会让它变重且没有消费场景。
- SSE 的 `snapshot` 事件继续走 `toSessionDto`（不含 budget），事件流形状零变化。

## 三、模型路由

`apps/api/src/agent/router.ts` 是纯函数，不联网、不读全局状态：

```ts
resolveModel({ task, env }) -> { model: string, reason: "env" | "default" }
```

| task        | 默认 tier | 配置变量           | 说明                                  |
| ----------- | --------- | ------------------ | ------------------------------------- |
| `summarize` | fast      | `AGENT_FAST_MODEL` | 压缩上下文 / 生成 checkpoint          |
| `extract`   | fast      | `AGENT_FAST_MODEL` | 从工具结果结构化取数                  |
| `classify`  | fast      | `AGENT_FAST_MODEL` | 打标签、分诊、路由判断                |
| `reason`    | deep      | `AGENT_DEEP_MODEL` | 团队 proposer/implementer 这类推理    |
| `critique`  | deep      | `AGENT_DEEP_MODEL` | 对抗性评审 critic                     |
| 未知 task   | default   | `AGENT_MODEL`      | 拼错或未来角色，绝不静默归到某个 tier |

规则：

- tier 变量**已配置且非空白** → `{ model: 该值, reason: "env" }`；
- tier 变量未配置/空白 → 回退 `AGENT_MODEL`，`reason: "default"`；
- 未知 task → 永远 `AGENT_MODEL`，`reason: "default"`。
- `DEFAULT_MODEL_ROUTES` 与 `taskTier()` 同源导出，文档/UI 不需要复制一份映射表。

### 3.1 灰度策略

路由**不是**一刀切上线：`resolveModel` 先作为纯函数落地（本轮的测试 + 文档），
调用点按角色逐个切换：

1. **阶段 0（本轮）**：只有模块与测试。现有会话/团队仍用 `AGENT_MODEL`，线上行为零变化。
2. **阶段 1**：摘要类调用先切 fast（`summarize`）；用 `estimated` 与真实 usage 对比
   fast/deep 的每轮成本，确认质量不降。切换点建议在 provider 的 `summarize` 调用处、
   或团队 role runner 的 memo 生成处。
3. **阶段 2**：团队 `critique` 切 deep、`classify/extract` 切 fast，按 `runId` 记录
   `role → model`，回滚只需清掉对应 env。
4. **回滚**：任何阶段把 `AGENT_FAST_MODEL` / `AGENT_DEEP_MODEL` 留空即回到单模型，
   不需要改代码；`reason` 字段让日志能区分「真的用了快模型」还是「回退了」。

尚未接线的部分（诚实说明）：`AgentService` 当前一个会话一个 provider/model，
本轮不改会话模型绑定的语义；路由服务于「role call 粒度」的后续接入（团队角色、摘要器），
这也是参考架构里横切关注点的推荐切法。

## 四、env 表

| 变量                  | 默认           | 校验        | 作用                                 |
| --------------------- | -------------- | ----------- | ------------------------------------ |
| `AGENT_TOKEN_BUDGET`  | `0`            | 整数 `>= 0` | 每会话 token 上限；0 = 不限          |
| `AGENT_FAST_MODEL`    | 未设置         | 非空字符串  | summarize/extract/classify 的模型 id |
| `AGENT_DEEP_MODEL`    | 未设置         | 非空字符串  | reason/critique 的模型 id            |
| `AGENT_MODEL`（既有） | `gpt-4.1-mini` | 字符串      | 默认模型 & tier 缺省回退             |

三个变量都已加入 `turbo.json` 的 `globalEnv`，保证 turbo 缓存不会把「改了预算/模型」的构建复用成旧结果。
`env.ts` 继续是唯一校验入口：非法值（负数预算、空模型名）在启动时 fail-fast。

> 注意：`.env.example` 未在本轮修改（写作用域外，且其他成员可能正在维护）。
> 新增变量的模板行建议随下一次文档同步补上：
> `AGENT_TOKEN_BUDGET=0`、`# AGENT_FAST_MODEL=gpt-4.1-nano`、`# AGENT_DEEP_MODEL=gpt-4.1`。

## 五、接真实 provider usage

当前 `Agent` 核心已经吞掉 provider 的 usage：

- `packages/agent/src/agent.ts` 在 `done` 事件把 `usage` 写进 `AssistantMessage.usage`
  （缺省 0）；
- `message_end` 把整条消息（含 usage）持久化到 `agent_messages.payload`；
- `AgentService.chargeBudget()` 直接读 `message.usage.totalTokens`，不需要 provider 适配层改动。

对 OpenAI 兼容网关的注意点：

1. **保留 `stream_options: { include_usage: true }`**：流式响应默认不返回 usage，
   `createOpenAIChatProvider` 已在末尾 chunk 读取 `usage`；若网关裁掉该字段，
   预算会自动落到估算路径（`estimated=true`），不会崩。
2. **cache token 的处理**：部分网关的 `totalTokens` 含 cached prompt token。
   本轮按 `totalTokens` 原样扣（保守：宁可多扣），业界按 cached 折扣计费属于后续成本报表范围。
3. **多轮 tool call**：Agent 一轮可能产生多条 assistant 消息（toolUse → 工具结果 → 再生成），
   每条 `message_end` 都扣一次，与真实 API 每次请求计费一致。

## 六、测试（不联网）

| 文件                                             | 覆盖                                                                                                                                      |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/agent/budget.test.ts`（9）         | 0=不限、扣减/剩余、超限抛 `429 BUDGET_EXCEEDED` 及 details、边界允许最后一轮、非法 charge 忽略、estimated 标记、字符估算、历史 usage 重建 |
| `apps/api/src/agent/router.test.ts`（7）         | fast/deep 各 task 映射、未配置回退、空白变量视为未设置、未知 task 不静默分 tier、`DEFAULT_MODEL_ROUTES` 与 `taskTier` 一致                |
| `apps/api/src/agent/budget-service.test.ts`（5） | 默认不限量、耗尽后拒绝 prompt（service 层）、无 usage 时估算、重启后从 transcript 重建并拒绝、HTTP `GET budget` 形状 + 429 错误信封       |

全部使用内存 SQLite + 确定性 provider（不发网络请求）。api 测试数从 226 增至 **247**
（新增 21），原 226 全绿。

## 七、后续（按角色配额 / 成本报表）

1. **按角色配额**：`TokenBudget` 现在按会话；团队运行可以复用同一实现按 `role` 拆分预算
   （proposer/critic/… 各自上限），团队结果里回报 `role → tokens`。
2. **成本报表**：assistant 消息已持久化 usage + model，可以直接聚合
   「按 model / 按 task / 按天」的成本；`roleCalls` 与 `runId` 已在团队结果里，天然可 join。
3. **预算持久化**：若要求估算也跨重启，需要给 `agent_sessions` 加 `tokens_used` 列
   （本轮明确不改 schema），或新增 `agent_usage_events` 表；等真实 provider 铺开后再评估。
4. **软限制/预警**：在 `remaining` 低于阈值时通过 SSE 发一个提示事件（不改现有事件枚举之前，
   先走 `GET session` 轮询或前端根据 `budget` 自行提示）。
5. **审计**：预算拒绝事件可以进 `audit`（`agent.budget.exceeded`），便于配额策略复盘。
