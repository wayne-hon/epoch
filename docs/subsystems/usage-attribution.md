# Agent 用量按角色归因（事件表 + 聚合 API）

> 范围：`packages/db/src/schema/agent_usage.ts`、`packages/db/src/repositories/agent-usage.ts`、
> `packages/db/drizzle/0005_plain_tag.sql`、`apps/api/src/agent/usage.ts`、
> `apps/api/src/agent/service.ts`、`apps/api/src/agent/team/{types,roles,orchestrator,runs}.ts`、
> `apps/api/src/routes/agent/{usage,dto}.ts`、`docs/subsystems/usage-attribution.md`。
>
> 目标：把 Agent 用量从「会话级回放」升级为「按角色归因」，让一次研究团队 run 的成本
> 可以分摊到六个角色上，同时**完整保留原有 `GET /api/v1/agent/usage` 的
> `sessions` / `totals` 字段与回放能力**（向后兼容，只做加法）。
>
> 本轮**只新增一张表 + 一个迁移（0005）**，不改任何既有表结构；写失败只 `warn`，
> 不影响会话/团队主流程。

关联文档：`docs/subsystems/model-routing.md`（角色 → task → 模型）、
`docs/subsystems/agent-budget-routing.md`（预算口径与 `estimated` 的由来）。

## 一、为什么要事件表

上一轮的用量查询（`apps/api/src/agent/usage.ts`）完全靠**回放会话 transcript**：

- assistant 消息已持久化 provider 的 `usage`；没有 usage 的轮次按字符估算并标 `estimated`；
- 好处：无写路径、重启后自动还原、每个数字都能解释；
- 局限：transcript 只属于**一个 chat session**，而研究团队一次 run 是 6 个互相隔离的
  role call（每个角色一个全新 `Agent`，没有 session、没有共享 transcript）。
  回放无法回答「这 6 次调用各自花了多少、该记到哪个角色头上」。

因此新增 append-only 事件表 `agent_usage_events`：**一行 = 一次可计费调用**。

## 二、表结构与迁移

`packages/db/src/schema/agent_usage.ts` → `packages/db/drizzle/0005_plain_tag.sql`
（`pnpm --filter @epoch/db db:generate` 生成，仅注释为手写）。

| 列           | 类型                      | 说明                                                                            |
| ------------ | ------------------------- | ------------------------------------------------------------------------------- |
| `id`         | text PK                   | UUID，一行一次调用                                                              |
| `session_id` | text, null, FK → sessions | 普通会话轮次；删除会话时级联删除（与 transcript 同生命周期）                    |
| `run_id`     | text, null                | 团队 run；**无 FK**（run 是证据，不随子行删除）                                 |
| `role`       | text not null             | `proposer/implementer/critic/replicator/factChecker/portfolioManager/assistant` |
| `model`      | text not null             | 该次调用**实际使用**的模型 id（含路由后的 tier 模型）                           |
| `tokens`     | integer not null          | 计入的 token 数（真实 usage 或字符估算），CHECK `>= 0`                          |
| `estimated`  | integer(bool) not null    | `true` = 字符估算；`false` = provider 上报                                      |
| `task`       | text, null                | 角色对应的路由 task（`reason` / `critique`）；会话轮次为 null                   |
| `created_at` | integer(timestamp_ms)     | 写入时间；默认 DB 当前时间                                                      |

索引：`(session_id, created_at)`、`(run_id, created_at)`、`(created_at)`。
角色 CHECK 由 `AGENT_USAGE_ROLES` 常量生成，**存储约束与 TS 联合类型不会漂移**。

`session_id` 与 `run_id` 互斥（仓储层同时给两者会抛 `TypeError`）：一次调用只可能由
一个会话或一个团队 run 付费。

## 三、记录口径（哪些 token 记到哪个角色）

### 3.1 普通会话 → `role = "assistant"`

记录点在 `AgentService.chargeBudget()`，与**预算扣减同源**：同一份
「优先 provider 上报 usage，否则字符估算」的规则，扣多少预算就写多少 token 的事件。
所以会话事件的 `tokens` 之和与预算 `used` 一致（同一进程内；估算在 transcript 回放中的
限制见第五节）。

- 每个 `message_end` 的 assistant 消息记一条（与预算按轮计费一致，含多轮工具调用的
  中间 assistant 消息）；
- `model` 取该条 assistant 消息实际运行的模型，缺失时回退 session 模型；
- `task = null`（chat 轮次不属于任何角色任务）；
- 失败/中断且无 usage 的轮次不扣费也不记事件（与预算规则一致）。

### 3.2 团队 run → 六个角色

链路：`createAgentRoleRunner` 测量 → `TeamOrchestrator` 加 `runId` → `AgentService` 落库。

1. **测量**（`team/roles.ts`）：每次 role call 结束（成功或失败，`finally` 中）用
   `replayMessageUsage(agent.state.messages)` 计算该角色本次调用的 spend。每个角色都是
   全新 `Agent`，因此这个回放值就是**本次调用**的成本，不是累计值。规则与预算完全一致：
   provider 上报优先，否则字符估算并标 `estimated`。
2. **归因**（`team/orchestrator.ts`）：orchestrator 是唯一知道 `runId` 的层，它把
   `runId` 盖在每次调用上，形成 `TeamRoleUsageEvent`。团队 run 没有 session，
   `session_id = null`、`run_id = <team-uuid>`，`task` = 该角色的路由 task。
3. **落库**（`agent/service.ts`）：`TeamRunService` 注入的 sink 写
   `appendUsageEvent`。写失败 `logger.warn`，run 继续；sink 抛错（同步/异步）都被
   orchestrator 与 runner 双重吞掉——**计费永远不能改变研究结论或让 run 失败**。
4. 观察者调用是 `await` 的：下一个角色开始前这次写入已完成，测试与「run 结束立即查账」
   都不需要 sleep/轮询。

### 3.3 为什么团队按 run 归因

团队 run 不创建 chat session（它是一次性的研究流水线），所以没有 `session_id`。
`run_id` 是它唯一的归因键；`team_runs.run_id` 唯一，而 `team_runs.user_id` 记录了
run 的 owner，因此「这个用户的团队成本」可以由 `run_id → team_runs.user_id` 反查，
不需要在事件表里再存一列 user_id。

## 四、API 形状

`GET /api/v1/agent/usage`（需登录，规则不变）响应只做加法：

```jsonc
{
  "sessions": [ { "id", "title", "model", "used", "estimated", "updatedAt" } ], // 原样保留
  "totals": {
    "used": 1234,               // 原样保留：回放总量
    "estimated": true,          // 原样保留：是否含估算
    "real": 1000,               // 新增：used 中 provider 上报的部分
    "estimatedTokens": 234      // 新增：used 中字符估算的部分（used = real + estimatedTokens）
  },
  "byRole": {                   // 新增：事件表按角色聚合；未跑过的角色不出现
    "assistant": { "tokens": 900, "real": 900, "estimated": 0, "calls": 4 },
    "proposer":  { "tokens": 200, "real": 200, "estimated": 0, "calls": 1 },
    "critic":    { "tokens": 134, "real": 0,   "estimated": 134, "calls": 1 }
  },
  "events": [                   // 新增：最近 20 条事件（固定上限，索引读）
    { "id", "sessionId", "runId", "role", "model", "tokens", "estimated", "task", "createdAt" }
  ]
}
```

- `?sessionId=` 时 `byRole` / `events` 缩到该会话（`runId` 为空的事件自然不会出现）；
  权限规则与 `GET /sessions/{id}` 相同（403/404）。
- 不带 `sessionId` 时作用域 = 调用者的支出：其 chat session 的事件 + 其拥有的团队 run
  的事件（SQL 里用两个 `exists` 子查询分别经 `agent_sessions.user_id` 与
  `team_runs.user_id` 判断，**不会泄漏他人用量**；无主的 run 事件不匹配任何用户）。
- `sessions` 仍按 `limit`（默认 20、上限 100）取会话；`events` 固定最近 20 条，
  不随 `limit` 缩小——两者一个是 transcript 回放（需要读消息），一个是索引读，成本不同。

### 4.1 `totals` 与 `byRole` 的关系（重要）

两者**不是同一个口径**，不要相加：

- `totals` = 列出的 `sessions` 的 transcript 回放（`used = real + estimatedTokens`）；
- `byRole` = 事件表在作用域内的全部聚合，包含团队 run，也包含 `limit` 之外的会话。

所以 `totals.used` 可能小于 `sum(byRole.*.tokens)`（团队成本）或大于它（limit 截断）。
要「按角色分摊」用 `byRole`；要「和会话预算对账」用 `totals`。本文件第五节给出已知缺口。

## 五、与预算（TokenBudget）的关系

| 维度     | 预算 `TokenBudget`                            | 事件表 `agent_usage_events`                   |
| -------- | --------------------------------------------- | --------------------------------------------- |
| 目的     | 花钱护栏（超限 429）                          | 成本归因（谁花的、角色/模型/run）             |
| 生效范围 | 单 session 生命周期                           | 全局 append-only                              |
| 失败行为 | `charge()` 从不抛错；`assertAvailable` 才 429 | 写失败只 `warn`；读失败 500（不返回误导数字） |
| 估算标记 | 预算 `estimated` 是「曾经估算过」的布尔       | 每行 `estimated` 精确到这一次调用             |
| 重启后   | 真实 usage 从消息重建，估算丢失               | 行仍在，**不会因 compaction 丢失**            |

事件表不参与限流决策；预算也不读事件表。二者用同一套计费口径（`replayMessageUsage` /
`estimateMessageTokens`）保证「预算扣的」和「账上记的」是同一笔钱。

## 六、已知缺口（诚实清单）

1. **工具级未拆分**：一次 role call 里的工具调用（`beforeToolCall` 目前只记 debug 日志）
   没有独立事件，只在角色总 token 里体现。要拆到工具级需要 agent 层暴露每轮 usage 增量。
2. **mock / 演示 provider 的团队 run 不产生事件**：`createMockRoleRunner` 是脚本化输出，
   没有真实模型调用，也就没有 token 可记（会话轮次不受影响，mock provider 的 chat 仍按
   mock usage 记账）。这是「无调用即无成本」的正确行为，不是漏记。
3. **未持久化的团队 run 不可按用户查**：事件在 run 过程中落库，但 owner 归属依赖
   `team_runs` 行（HTTP 路由在 run 完成后才写）。如果 run 完成而持久化失败，事件仍在
   表里（可按 `runId` 查），但不会出现在任何用户的聚合中。
4. **`events` 只返回最近 20 条**：更长历史需要分页 API（本轮不做，避免改 query 契约）。
5. **没有货币成本**：只记 token，不记单价/账单；不同模型的价格差异需要下游按 `model` 换算。
6. **transcript 回放（`totals`）仍受 compaction 影响**：估算不是 persisted 的，历史被压缩
   后那部分估算无法回放；事件表不受影响，但也不修正 `totals`。
7. **会话删除即删除用量行**（FK cascade）：这是与 transcript 一致的隐私行为，代价是
   删除会话后无法再从事件表追溯它的成本。

## 七、测试与验收

- `packages/db/src/__tests__/agent-usage.test.ts`：写入/回读、负 token 与双归属拒绝、
  SQLite CHECK（负 token / 非法 role）、真实+估算混合聚合、`byRole` 分组、时间窗过滤
  （inclusive）、owner 作用域（session + run 两路 join）、空账本、事件倒序/limit、
  `listUsageBySession` 分组/标题/排除团队事件。
- `apps/api/src/agent/team/usage-attribution.test.ts`：runner 上报真实 usage / 字符估算 /
  路由后的 model、observer 抛错不影响 role call；orchestrator 为 6 次 role call 加盖
  `runId`、同步/异步 sink 失败不影响 run 结论。
- `apps/api/src/agent/usage.test.ts`：会话轮次写 `assistant` 事件、byRole/events 形状、
  估算标记、团队事件按 `runId` 归因并进入 owner 聚合、HTTP 200/401 与 OpenAPI 形状。
- 迁移由既有 `sqlite.test.ts` 覆盖（表存在、索引数量、幂等）。

验收命令：

```bash
pnpm --filter @epoch/db typecheck && pnpm --filter @epoch/db test
pnpm --filter @epoch/api typecheck && pnpm --filter @epoch/api test
pnpm typecheck
```

本轮结果：db 145 测试（原 135，+10）、api 332 测试（原 322，+10），全绿；全仓 typecheck 通过。
