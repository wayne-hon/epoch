# 审计日志与策略生命周期

> 本轮主题：补齐「横切能力」中的**审计**——谁在什么时候、从哪个请求、对哪条记录做了什么；以及被审计的**策略生命周期**（状态机 + 墓地）。

## 一、审计日志为什么必须只追加

研究/交易系统的审计不是"操作日志"这种可以滚动删除的运维数据，而是**证据**：

- 一个能 `UPDATE`/`DELETE` 的审计表在合规意义上等于没有审计——修改者可以抹掉自己的痕迹；
- 用户被删除时，历史不应被级联改写或悬空，因此 `actor_id` 是**裸 text 列，没有外键**（`onDelete` 会改写证据，悬空引用会破坏"当时是谁"）；
- 修正只能通过**追加补偿条目**完成（例如 `strategy.bury.corrected`），而不是改旧行。

因此仓储模块只暴露两个函数：`appendAudit` / `listAudit`。这条约束由单测直接断言（运行时导出集合等于 `["appendAudit","listAudit"]`），任何人加 update/delete 都会让测试失败。

## 二、表与索引

迁移文件：`packages/db/drizzle/0001_early_leader.sql`。

### `audit_log`

| 列           | 类型                   | 说明                                                      |
| ------------ | ---------------------- | --------------------------------------------------------- |
| `id`         | text PK (uuid)         | 条目 id                                                   |
| `actor_id`   | text NULL              | 操作者 user id；`null` = 系统/自动化                      |
| `action`     | text NOT NULL          | 点分动作名，如 `experiment.validate`                      |
| `entity`     | text NOT NULL          | 实体类型，如 `experiment` / `strategy`                    |
| `entity_id`  | text NULL              | 实体行 id；跨实体动作可为空                               |
| `payload`    | JSON NULL              | 结构化证据（指标、前后状态、runId…）                      |
| `request_id` | text NULL              | 触发该写入的 HTTP 请求 id（与响应头 `x-request-id` 对应） |
| `created_at` | integer (timestamp_ms) | UTC 毫秒，仓储层返回 ISO                                  |

索引：`audit_log_entity_idx (entity, entity_id)`（最常用查询）、`audit_log_action_idx`、`audit_log_actor_idx`、`audit_log_created_idx`（列表倒序）。

`payload` 写入前做 JSON 往返，保证读回的就是写入时的文档；`action`/`entity` 为空串视为编程错误并抛错（无法过滤的审计行没有价值）。

## 三、什么时候写

| action                | entity                | 触发点                                     | payload 关键字段                                                                   |
| --------------------- | --------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------- |
| `experiment.validate` | `experiment`          | `POST /experiments/{id}/validate` 成功后   | `trialId, trialSeq, runId, configHash, dataAsOf, window, sharpe, dsr, pbo, trials` |
| `registry.register`   | `experiment_registry` | `POST /research/registry`（含去重那次）    | `runId, configHash, dataAsOf, seed, created`                                       |
| `strategy.transition` | `strategy`            | `POST /strategies/{id}/transition` 成功后  | `state, version, reason, created`                                                  |
| `strategy.bury`       | `strategy`            | `POST /strategies/{id}/bury`（含去重那次） | `reasonCode, evidence, created`                                                    |

设计取舍：

- **验证接线**：trial 落库成功即写 `experiment.validate`；但 registry/audit 属于记账，失败只 `logger.warn` 不影响验证响应（否则客户端重试会重复计一次 trial）。
- **去重也审计**：重复登记/重复埋葬虽然没有产生新行，但**确实发生了一次操作**，所以照常追加；`payload.created` 区分两种情况。
- **成功才写**：目前只审计成功路径；失败请求由 HTTP 访问日志覆盖。若需审计"被拒绝的越权尝试"，应在 auth 中间件补 `audit.denied`（见边界）。

## 四、HTTP 契约

| 方法 | 路径                                                              | 说明                                                     |
| ---- | ----------------------------------------------------------------- | -------------------------------------------------------- |
| GET  | `/api/v1/audit?entity=&entityId=&action=&actorId=&limit=&offset=` | 倒序列表；`limit` 默认 50、上限 200；过滤项可组合（AND） |

鉴权：需求写的是「管理员或登录」。当前 users 表**没有 role 列**，因此实现为「配置了 auth 时必须登录」；`auth: null`（测试/本地无鉴权启动）视为可信环境可读（与 research 写路径的策略一致）。没有写端点——审计行只由服务端行为产生。

响应示例：

```json
{
  "entries": [
    {
      "id": "…",
      "actorId": null,
      "action": "experiment.validate",
      "entity": "experiment",
      "entityId": "…",
      "payload": {
        "trialId": "…",
        "runId": "trial:…",
        "configHash": "…",
        "dsr": 0.41,
        "trials": 1
      },
      "requestId": "…",
      "createdAt": "2026-12-04T03:43:00.000Z"
    }
  ]
}
```

## 五、策略生命周期（被审计对象）

### 表

`strategy_state`（当前状态）：

| 列            | 类型                       | 说明                                              |
| ------------- | -------------------------- | ------------------------------------------------- |
| `strategy_id` | text PK                    | 调用方定义的策略 id（slug/uuid），不是外键        |
| `state`       | text enum + CHECK          | `draft / probation / active / weighted / retired` |
| `version`     | integer NOT NULL default 1 | 每次合法迁移 +1；首次登记为 1                     |
| `reason`      | text NULL                  | 本次迁移的人话理由；不传则清空（该行描述"现在"）  |
| `updated_at`  | integer (timestamp_ms)     | 最近迁移时间                                      |

索引：`strategy_state_state_idx`、`strategy_state_updated_idx`。

`strategy_graveyard`（售后）：

| 列            | 类型                   | 说明                                     |
| ------------- | ---------------------- | ---------------------------------------- |
| `strategy_id` | text NOT NULL          | 与 `reason_code` 组成**复合主键**        |
| `reason_code` | text enum + CHECK      | `data / logic / cost / luck`             |
| `evidence`    | text NOT NULL          | 死亡证据（回测 id、指标、复权修订说明…） |
| `retired_at`  | integer (timestamp_ms) | 登记时间                                 |

索引：`strategy_graveyard_reason_idx`、`strategy_graveyard_retired_idx`。

### 状态机

```
draft → probation → active → weighted
  │         │          │         │
  └─────────┴──────────┴─────────┴──→ retired（终态）
                    weighted → active / probation（降权、降级可回退）
```

- 未知策略的唯一合法起始迁移是 `to: "draft"`（创建，version 1，HTTP 201）；其它目标 → 404。
- 非法迁移 → **422 UNPROCESSABLE_ENTITY**，`details = { strategyId, from, to, allowed }`，**不写库**（仓储在 `BEGIN IMMEDIATE` 内校验，测试断言失败后状态不变）。
- `retired` 终态：不可复活；重新上线必须新建策略 id（保留"死过一次"的历史，避免墓地变成假数据）。
- `version` 单调递增，作为乐观并发/陈旧读的判断依据；完整迁移历史在 `audit_log`（不在本表冗余）。

### 墓地

- `buryStrategy` 以 `(strategyId, reasonCode)` 复合主键去重：同一策略同一死因只登记一次（重复 → `created:false` 返回原行）；**不同死因可以各登记一条**（策略可以既死于数据又死于成本）。
- 埋葬**不改** `strategy_state`：退役是一次显式 `transition`，让生命周期与死因各自可独立审计（测试覆盖 "bury does not mutate lifecycle"）。
- API 层要求策略已被生命周期跟踪（未知策略 404），避免拼写错误污染墓地。

### 生命周期 HTTP

| 方法 | 路径                                                   | 结果                                                                    |
| ---- | ------------------------------------------------------ | ----------------------------------------------------------------------- |
| POST | `/api/v1/research/strategies/{id}/transition`          | 200 已存在策略迁移 / 201 首次创建；404 未知且目标非 draft；422 非法迁移 |
| GET  | `/api/v1/research/strategies/{id}`                     | 200 当前状态；404 未知                                                  |
| POST | `/api/v1/research/strategies/{id}/bury`                | 201 新建 / 200 同因去重；404 未知策略                                   |
| GET  | `/api/v1/research/strategies/graveyard?limit=&offset=` | 墓地列表（时间倒序，同时间按 strategyId 升序稳定）                      |

`/strategies/graveyard` 是字面路径，注册在 `/strategies/{id}` 之前，避免被参数路由吞掉。

## 六、测试

- `packages/db/src/__tests__/audit.test.ts`（6 条）：追加/读回、系统 actor 空 payload、四类过滤、倒序 + limit/offset、非法 action/entity 抛错且不增长、模块只导出 append/list。
- `packages/db/src/__tests__/strategy.test.ts`（10 条）：首次创建、完整阶梯、降权回退、非法迁移不写库、retired 终态、未知策略、运行时非法状态拒绝、墓地按因去重/多因、埋葬不改状态、空 evidence 拒绝、墓地倒序与唯一性。
- `apps/api/src/routes/registry.test.ts`：`registry.register` / `strategy.transition` / `strategy.bury` / `experiment.validate` 四类审计、过滤分页、401 鉴权、OpenAPI 路径。
- 全量：**db 80 passed / api 147 passed / 全仓 typecheck 10 workspace 绿**。

## 七、边界与下一步

1. **没有哈希链**：行级篡改无法被检测（只能靠数据库权限）。若审计要对外证明完整，下一步给每行加 `prev_hash` 形成链，并在 `GET /audit` 暴露校验端点。
2. **没有保留期/归档策略**：表会随验证次数线性增长（每次验证 1 行 + 每次登记 1 行）。建议按 `created_at` 分年归档到冷存储，而不是删除。
3. **没有 role 列**：`GET /audit` 目前"登录即可读"，能读到自己无法写入的审计（例如他人策略的迁移）。补 admin role 后应收紧为 admin-only，并保留 actor 过滤。
4. **失败路径不审计**：越权/校验失败只有访问日志。若需要"谁试图做什么"，在 auth 中间件追加 `audit.denied`（注意限流，避免攻击流量写爆表）。
5. **`actorId` 是快照**：用户改名/删除后仍显示旧 id。需要展示姓名时由 API 侧 join 当前用户表，或写入时同时冻结 `actorLabel`（不建议，会把 PII 固化进证据）。
6. **策略 `version` 与审计的时间差**：两者在同一事务之外写入（先 transition 再 appendAudit），极端情况下可能缺一条审计。若要求强一致，把 audit 写入放进同一个 `BEGIN IMMEDIATE` 事务。
