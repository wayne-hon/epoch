# 模型路由灰度与用量统计 API

> 范围：`apps/api/src/agent/{router,provider,service,usage}.ts`、
> `apps/api/src/agent/team/roles.ts`、`apps/api/src/routes/agent/{dto,usage}.ts`、
> `apps/api/src/routes/agent.ts`、`turbo.json`、`docs/subsystems/model-routing.md`。
> 目标：把上一轮只作为「纯函数」落地的模型路由真正接到角色调用上（按角色/任务选
> FAST/DEEP），并提供按会话聚合的 token 用量查询。
> 本轮**不改数据库 schema**、不加表、不联网；`AGENT_MODEL_ROUTING` 默认 `off`，
> 关闭时行为与上一轮完全一致。

关联文档：`docs/subsystems/agent-budget-routing.md`（预算口径、`estimated` 的由来、
为什么超预算返回 429）。本文只描述**路由接线**与**用量查询**。

## 一、角色 → 任务 → 模型映射

映射只在一处定义：`apps/api/src/agent/team/roles.ts` 的 `ROLE_TASKS`。router 保持
角色无关，orchestrator 永远看不到模型 id。

| 角色               | 路由 task   | tier（默认表） | 配置变量           | 说明                                     |
| ------------------ | ----------- | -------------- | ------------------ | ---------------------------------------- |
| `proposer`         | `reason`    | deep           | `AGENT_DEEP_MODEL` | 提出可证伪假设，判断密集                 |
| `implementer`      | `reason`    | deep           | `AGENT_DEEP_MODEL` | 把假设翻译成策略规格                     |
| `critic`           | `reason`    | deep           | `AGENT_DEEP_MODEL` | 对抗性审计                               |
| `replicator`       | `reason`    | deep           | `AGENT_DEEP_MODEL` | 独立复现                                 |
| `factChecker`      | `reason`    | deep           | `AGENT_DEEP_MODEL` | 证据裁定                                 |
| `portfolioManager` | `critique`  | deep           | `AGENT_DEEP_MODEL` | 组合构建/风险，`critique` 同属 deep tier |
| 摘要类调用         | `summarize` | fast           | `AGENT_FAST_MODEL` | `provider.summarize`（压缩上下文）       |

诚实说明：六个角色**全部落在 deep tier**，`AGENT_FAST_MODEL` 只影响压缩摘要
（`summarize`）。这是有意为之——研究/证据类角色都做判断，机械取数目前不在团队里；
`extract` / `classify` 仍留在 router 的 task 目录里，供后续工具层接入。

解析规则（`resolveRoutedModel`，`agent/router.ts`）：

1. `routing.enabled = false` → 永远返回 `AGENT_MODEL`，`reason: "default"`（现状）；
2. `enabled = true` 且对应 tier 变量**已配置且非空白** → 该模型，`reason: "env"`；
3. `enabled = true` 但 tier 变量未配置 → 回退 `AGENT_MODEL`，`reason: "default"`；
4. 未知 task → 永远 `AGENT_MODEL`，绝不静默归到某个 tier。

`AGENT_MODEL` 的默认值取**provider 实际在用的模型**（mock provider 是 `epoch-demo`，
OpenAI provider 是解析后的 `env.AGENT_MODEL`），因此「路由关闭」严格等于「今天的行为」，
即使环境里没有设置 `AGENT_MODEL` 也不会退化成空模型 id。

### 1.1 角色调用处如何选模型

`createAgentRoleRunner`（`agent/team/roles.ts`）每次调用角色前解析一次：

```ts
const route = resolveRoutedModel({ task: ROLE_TASKS[role], env, enabled });
const tier = route.reason === "env" ? taskTier(task) : "default";
options.onRoleCall?.({ role, task, tier, model: route.model, reason: route.reason });
```

- **每次 role call 都重新解析**，所以对同一进程内不同角色的调用可以命中不同模型；
- tier 模型对象由基础模型派生（`{ ...base, id, label }`）：provider / contextWindow /
  maxTokens 不变，只有模型 id 变，避免为一个 tier 维护第二份 provider 配置；
- `onRoleCall` 由 `AgentService` 接到 `logger.info({ role, task, tier, model, reason,
  routing: "on" | "off" }, "team role call")`。**审计落在结构化日志里，不进结果文档**：
  给 `TeamRunResult` 加字段会改变已持久化的 `team_runs.result` 契约，本轮明确不做。

### 1.2 摘要调用（fast tier）

`agent/provider.ts` 的 `summarizeModelFor(model, routing)` 是纯函数：路由开启且配置了
`AGENT_FAST_MODEL` 时，压缩摘要用 fast 模型；否则沿用当前模型。provider runtime 额外
暴露 `summarizeModel` 字段（可选，mock 为 `epoch-demo`），boot 日志/排查时能看到
「摘要到底发给谁」。demo provider 的摘要本身是确定性文本、不调用模型，该字段只用于
口径一致。

## 二、灰度开关

| 变量                  | 默认           | 取值                               | 作用                                    |
| --------------------- | -------------- | ---------------------------------- | --------------------------------------- |
| `AGENT_MODEL_ROUTING` | `off`          | `off` / `on`（也接受 `1`、`true`） | 角色级路由总开关；默认 off = 单模型现状 |
| `AGENT_FAST_MODEL`    | 未设置         | 非空字符串（`env.ts` 校验）        | `summarize` 的模型 id                   |
| `AGENT_DEEP_MODEL`    | 未设置         | 非空字符串（`env.ts` 校验）        | `reason` / `critique` 的模型 id         |
| `AGENT_MODEL`（既有） | `gpt-4.1-mini` | 字符串                             | 默认模型 & tier 未配置时的回退          |

`on` / `1` / `true` 之外的任何值（含未设置、`0`、`false`、拼错）都按 `off` 处理——
**fail-closed 到现状**，不让一个手误的 env 值悄悄改变模型选择。

### 2.1 灰度步骤

1. **阶段 0（默认）**：`AGENT_MODEL_ROUTING` 未设置 = `off`。线上零变化，可先只看日志
   里没有 `team role call`（mock provider 不起生产 runner）。
2. **阶段 1（摘要先切 FAST）**：设置 `AGENT_MODEL_ROUTING=on` + `AGENT_FAST_MODEL=<小模型>`，
   不配 `AGENT_DEEP_MODEL`。此时团队角色全部回退 `AGENT_MODEL`（`reason: "default"`），
   只有压缩摘要换模型——影响面最小，观察摘要质量与每轮成本。
3. **阶段 2（团队切 DEEP）**：再设置 `AGENT_DEEP_MODEL=<推理模型>`。六个角色随 role call
   逐次切到 deep；按 `team role call` 日志核对 `role → model` 是否符合预期。
4. **阶段 3（可选，按角色分账）**：把 `RoleCallAudit` 写进团队结果文档（需要契约版本升级），
   见 §六。

**环境变量在进程启动时读取**（`AgentService` / `createAgentProvider` 构造时），修改后要
重启 API；`turbo.json` 的 `globalEnv` 已包含 `AGENT_MODEL_ROUTING` / `AGENT_FAST_MODEL` /
`AGENT_DEEP_MODEL`，保证 turbo 不会把「改了模型配置」的构建复用成旧缓存。

### 2.2 回滚

| 目标                        | 操作                                            | 影响                                    |
| --------------------------- | ----------------------------------------------- | --------------------------------------- |
| 立即回到单模型（全量）      | `AGENT_MODEL_ROUTING=off`（或删除该变量）后重启 | 所有 role call / 摘要回到 `AGENT_MODEL` |
| 只回滚团队、保留摘要切 FAST | 删除 `AGENT_DEEP_MODEL` 后重启                  | 角色回退 `AGENT_MODEL`，摘要仍走 FAST   |
| 只回滚摘要、保留团队 DEEP   | 删除 `AGENT_FAST_MODEL` 后重启                  | 摘要回退 `AGENT_MODEL`，角色仍走 DEEP   |
| 回滚到「没有路由代码」      | 不需要；`off` 分支与旧路径逐行等价              | 保留审计字段，行为一致                  |

回滚不需要改代码、不需要回滚发布：开关是运行配置，`reason` 字段让日志能区分
「真的用了 tier 模型」还是「回退到了默认」。

## 三、用量统计 API

`GET /api/v1/agent/usage`（需登录；auth 关闭的本地模式见 §3.3）。

### 3.1 参数

| 参数        | 类型 | 默认 | 说明                                                        |
| ----------- | ---- | ---- | ----------------------------------------------------------- |
| `sessionId` | uuid | 无   | 只查一个会话；越权 403、不存在 404（与 `GET session` 一致） |
| `limit`     | int  | `20` | 聚合时最多返回多少个会话，`1..100`，越界 400                |

### 3.2 响应

```json
{
  "sessions": [
    {
      "id": "…",
      "title": "…",
      "model": "gpt-4.1-mini",
      "used": 12040,
      "estimated": true,
      "updatedAt": "2026-12-04T09:30:00.000Z"
    }
  ],
  "totals": { "used": 12040, "estimated": true }
}
```

- `sessions` 按 `updatedAt` 倒序（复用 `listAgentSessions` 的顺序）；
- `totals.used` 是所有覆盖会话之和；`totals.estimated` 是「任一会话含估算」的布尔值；
- `model` 是**会话创建时的模型**（`agent_sessions.model`）。团队 role call 的 per-role
  模型只进日志，不落库，所以这里不会伪造一个「本会话实际用过哪些模型」的列表。

### 3.3 口径（重要）

数据源只有一个：`agent_messages.payload`。没有用量表，没有新列。每条会话的
`used` / `estimated` 由 `agent/usage.ts` 的 `replayMessageUsage()` **回放预算扣减规则**得到：

1. 按 transcript 顺序累加字符数（`messageCharCount`，与预算估算同一实现）；
2. assistant 消息带真实 `usage.totalTokens > 0` → 扣真实值，计入 `real`；
3. assistant 消息没有 usage 且 `stopReason` 不是 `error`/`aborted` → 扣
   `ceil(当前 transcript 字符数 / 4)`，计入 `estimatedTokens`，并置 `estimated=true`；
   这复刻了当时 `chargeBudget()` 的估算口径（估算覆盖当时的整份上下文，而不是只算
   本次 completion）；
4. `error`/`aborted` 且无 usage 的轮次不扣（当时也没扣）。

已知边界（与预算文档一致，不假装精确）：

- **估算不落库**：历史进程里估算出来的花费，重启后只能通过回放重新推导；如果中途发生过
  compaction（旧消息被摘要替换），被替换掉的那段估算无法找回，会低估——`estimated`
  仍然标记为 `true`，调用方知道这不是精确值；
- **按角色/按工具的拆分不可得**：role call 没有持久化 token 明细，所以本 API 只能给到
  会话级；跨会话总计也不区分 team run 的 6 次 role call；
- **不包含上下文窗口的 cache token 折扣**：`used` 按 `totalTokens` 原样累加（保守），
  成本换算留给后续成本报表。

鉴权与错误：

| 情况                   | 结果                                          |
| ---------------------- | --------------------------------------------- |
| auth 启用、无会话      | `401 UNAUTHORIZED`                            |
| 访问别人的 `sessionId` | `403 FORBIDDEN`（id 不可探测）                |
| `sessionId` 不存在     | `404 NOT_FOUND`                               |
| agent 未配置           | `503 AGENT_DISABLED`（与其它 agent 路由一致） |
| `limit` 非整数 / 越界  | `400 VALIDATION_ERROR`                        |

auth 关闭（本地 demo）时 `userId` 为 `null`：不带 `sessionId` 的聚合返回空
`sessions: []`（与 `GET /api/v1/agent/sessions` 的行为一致——匿名会话没有归属用户，
无法列「我的会话」）；带 `sessionId` 且该会话无归属用户可以正常查询。

`GET` 不加载运行时：路由只读数据库，不为一次查询创建 `Agent`，也不触发 provider 调用。

## 四、实现清单

| 文件                                       | 改动                                                                                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/agent/router.ts`             | `isModelRoutingEnabled()`、`modelRoutingFromEnv()`、`ModelRoutingConfig`、`resolveRoutedModel()`（关闭即 `AGENT_MODEL`）            |
| `apps/api/src/agent/team/roles.ts`         | `ROLE_TASKS` 映射；`createAgentRoleRunner` 支持 `routing` + `onRoleCall`（`RoleCallAudit: role/task/tier/model/reason`）            |
| `apps/api/src/agent/provider.ts`           | `summarizeModelFor()` 纯函数；摘要调用用 fast tier；runtime 增加可选 `summarizeModel`；`createAgentProvider(env, {routing})`        |
| `apps/api/src/agent/service.ts`            | `AgentServiceOptions.routing`（默认读 `AGENT_MODEL_ROUTING`）；团队 runner 接线 + `team role call` 日志；`usage()` / `modelRouting` |
| `apps/api/src/agent/usage.ts`（新）        | `replayMessageUsage()`：真实 usage + 前缀估算的重建（无新表）                                                                       |
| `apps/api/src/agent/budget.ts`             | 导出 `messageCharCount()`，让用量回放与预算估算共用一套计数字符的实现                                                               |
| `apps/api/src/routes/agent/usage.ts`（新） | `GET /api/v1/agent/usage`，OpenAPI 路由 + 鉴权                                                                                      |
| `apps/api/src/routes/agent/dto.ts`         | `AgentUsageSchema` / `AgentUsageQuerySchema`（默认 20、上限 100 与 service 常量同源）                                               |
| `apps/api/src/routes/agent.ts`             | 注册 usage 路由（SSE 仍最后注册）                                                                                                   |
| `turbo.json`                               | `globalEnv` 增加 `AGENT_MODEL_ROUTING`（`AGENT_FAST_MODEL` / `AGENT_DEEP_MODEL` 已有，复用）                                        |

## 五、测试（不联网、mock provider、内存 SQLite）

| 文件                                             | 数量 | 覆盖                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/agent/router.test.ts`              | 14   | 原 7 项 + 新增：开关解析（on/1/true、大小写、未设置/空白/off/0/false）、`modelRoutingFromEnv` 裁剪与回退、`resolveRoutedModel` off 不变 / on 命中 fast+deep / tier 未配置回退                                                                                                                            |
| `apps/api/src/agent/model-routing.test.ts`（新） | 9    | `ROLE_TASKS` 覆盖全部角色且都落 deep tier；routing off 时所有角色仍用 base 模型；on 时六个角色都拿到 `AGENT_DEEP_MODEL` 且审计 role/task/tier/model/reason；deep 未配置回退；无配置时行为不变；`summarizeModelFor` 的 fast/回退/off 三种结果                                                             |
| `apps/api/src/agent/usage.test.ts`（新）         | 15   | `replayMessageUsage` 空 transcript / 纯真实 usage / 前缀估算 / 真实+估算混合且 error 不扣；service 层按会话聚合（真实 10 + 估算）、`limit`、`sessionId` 收窄、403/404；匿名/无会话用户空报告；HTTP 200 形状、401、403、404、400 limit、503；OpenAPI 文档发布；`modelRouting` getter 暴露开关与 tier 模型 |
| `apps/api/src/agent/budget*.test.ts`（既有）     | 14   | 未改动，继续全绿                                                                                                                                                                                                                                                                                         |

api 测试数：**247 → 278**（新增 31，全部离线）。验证命令与结果：

```
pnpm --filter @epoch/api typecheck   # 通过
pnpm --filter @epoch/api test        # 通过；本任务新增 31 项，agent 目录 103 项全绿。
                                     # 全仓 api 套件最终 309 项全绿，其中 31 项来自另一成员
                                     # 并行新增的 src/services/__tests__/portfolio-derive.test.ts
                                     # （其首次跑测时有 2 项失败，属其写作用域，现均通过）
pnpm typecheck                       # 全仓 10/10 packages 通过
```

## 六、后续

1. **按角色/工具预算分账**：现在预算按会话、role call 不落 token 明细。下一步给
   `TeamRunResult` 加版本化字段（`roleAudits: [{ role, task, model, tier, tokens }]`），
   或新增 `agent_usage_events` 表（需 schema 变更评审），才能把 `GET usage` 拆到
   「按角色 / 按 task」。
2. **成本报表**：`assistant.usage` + `model` 已在消息里，`GET usage` 只差一张价格表就能
   输出「按 model / 按天」的金额；cache token 的折扣口径需要 provider 侧补字段。
3. **按工具路由**：`extract` / `classify` 已在 router 目录中，等工具层出现「读数据→结构化」
   的模型调用时直接复用 `resolveRoutedModel`，不需要改 router。
4. **路由决策持久化**：把 `RoleCallAudit` 写进团队运行结果（同上第 1 点），审计不再依赖
   日志保留期。
5. **per-session 成本预警**：在 `budget.remaining` 低于阈值时通过 SSE 提示；usage API
   已经可以提供跨会话的成本视图，先用于看板。
