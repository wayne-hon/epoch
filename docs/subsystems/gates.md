# GATE 02/03 落库与策略晋级（P1）

> 架构收尾清单第 1 项：让 GATE 02/03 从「页面上算一遍」变成「可审计的闸门证据，并能驱动 `strategy_state`」。
>
> 相关代码：`packages/db/src/schema/strategy_gates.ts`、`packages/db/src/repositories/strategy-gates.ts`、
> `packages/db/drizzle/0006_omniscient_gamma_corps.sql`、`apps/api/src/services/paper-gate.ts`、
> `apps/api/src/routes/paper.ts`、`apps/api/src/contracts/paper.ts`。

## 1. 问题：闸门只算不落

改动前，GATE 02/03 只有两条路径：

- `GET /api/v1/paper/accounts/{id}` 每次读请求用 `evaluatePaperGate()` 现算两个闸门，响应即弃；
- `research_gates` 表只能挂 `experiment_id`（列 `NOT NULL` + 外键），是**研究工作台**的代码闸门账本。

结果是：一次「模拟盘跑满 60 天、闸门 passed」的事实没有任何持久化痕迹；`strategy_state`
（`draft → probation → active → weighted`）的晋级没有任何证据可引用，只能靠人记。审计时
无法回答「这条 active 策略是哪天、基于哪个账户、哪份指标被晋级的」。

## 2. 选型：新增 `strategy_gates`，不塞进 `research_gates`

`research_gates.experiment_id` 是 `NOT NULL` 且外键到 `research_experiments`。如果为了挂
paper 闸门而伪造一条 experiment：

- 会虚增 `research_experiments.trials` 语义与 DSR 的试验次数（DSR 只有在试验次数诚实时才诚实）；
- 会把「研究阶段代码闸门」和「实盘前模拟盘闸门」混成同一张账本，两者的输入、评审人、
  生命周期完全不同。

因此选择**新表 `strategy_gates`**，按 `strategy_id`（应用级键，和 `strategy_state`、
`paper_accounts.strategy_id` 同构）挂证据，`account_id` 外键到 `paper_accounts`（删账户级联删证据）。
两张表的分工：

| 表               | 回答的问题                                                              | 证据来源                    |
| ---------------- | ----------------------------------------------------------------------- | --------------------------- |
| `research_gates` | 这份代码/实验过没过统计闸门（GATE 01/paper/small_capital 的研究侧记录） | 回测 + 试验台账             |
| `strategy_gates` | 这条策略的**实盘账本**过没过晋级闸门（GATE 02/03）                      | `paper_nav` + `paper_fills` |

## 3. 表结构

`strategy_gates`（`packages/db/src/schema/strategy_gates.ts`）：

| 列              | 类型             | 说明                                                                                                                         |
| --------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `id`            | text PK          | UUID                                                                                                                         |
| `strategy_id`   | text not null    | 策略应用级键（从 `paper_accounts.strategy_id` 复制，非外键）                                                                 |
| `account_id`    | text not null FK | 证据来源账户，`ON DELETE cascade`                                                                                            |
| `gate`          | text enum        | `paper`（GATE 02）/ `small_capital`（GATE 03），CHECK 约束                                                                   |
| `status`        | text enum        | `passed` / `failed` / `pending`，CHECK 约束                                                                                  |
| `metrics`       | text json        | `evaluatePaperGate` 的派生指标（days / cumulativeReturn / maxDrawdown / dailyWinRate / averageTurnover / backtestDeviation） |
| `checks`        | text json        | 每条 check 的 label/passed/value/threshold/unit（通过的也存）                                                                |
| `reasons`       | text json        | failed/pending 的可读原因；passed 时为空数组                                                                                 |
| `evaluated_at`  | integer ms       | 评估时刻（UTC）                                                                                                              |
| `evaluated_day` | text             | `evaluated_at` 的 UTC 日历键（`YYYY-MM-DD`），用于同日幂等                                                                   |
| `created_at`    | integer ms       | 该日证据首次写入时间（同日重评不改）                                                                                         |

索引/约束：

- `strategy_gates_account_gate_day_idx`：`(account_id, gate, evaluated_day)` **UNIQUE** —— 幂等 upsert 的冲突目标；
- `strategy_gates_strategy_gate_created_idx`：`(strategy_id, gate, created_at)` —— 「这条策略证明过什么、什么时候」；
- `strategy_gates_account_evaluated_idx`：`(account_id, evaluated_at)` —— 账户详情取每个闸门最新一条；
- `gate` / `status` 的 CHECK 由 TS 联合类型生成，数据库约束与代码不会漂移。

迁移由 `pnpm --filter @epoch/db db:generate` 生成（`0006_omniscient_gamma_corps.sql`），只含新表
与 3 个索引，没有对既有表做 ALTER（因此不涉及 SQLite「加列必须常量默认值」的限制）。

## 4. 幂等语义：同账户 + 同闸门 + 同一 UTC 日 = 原地替换

`upsertStrategyGate()` 以唯一索引为冲突目标 `ON CONFLICT DO UPDATE`：

- **同日重评**（例如先 pending，收盘后补了第 60 根 NAV 重新算成 passed）→ 同一行，`id` 与
  `created_at` 保留，`status/metrics/checks/reasons/evaluated_at` 更新为最新读数；
- **跨日重评** → 追加新行，历史逐日保留（详情只取最新，但审计可回看）。

理由：闸门读的是「当前账本证明什么」，同一自然日内出现两条互相矛盾的 verdict 只会让
「是哪一条触发晋级」变得不可判定；而跨日的 verdict 变化本身就是证据，必须保留。接口层的
`POST /apply-gate` 因此是删/重试安全的：同一天重复调用不会产生第二条记录。

## 5. 晋级规则（只升不降）

`POST /api/v1/paper/accounts/{id}/apply-gate`（需登录，写审计 `paper.gate`）：

- 请求体可选：`{ gate?: "paper" | "small_capital", applyTransition?: boolean }`，默认
  `{ gate: "paper", applyTransition: false }`；
- 每次调用**总是**用账户最近 60 个交易日 NAV + 窗口内 fills 复用 `evaluatePaperGate()` 评估，
  并把 verdict 落库（passed / failed / pending 都落，pending 只是 pending，绝不写成 passed）；
- 仅当 `status === "passed" && applyTransition === true` 才动 `strategy_state`：

| 闸门                       | 授权迁移             | 说明                     |
| -------------------------- | -------------------- | ------------------------ |
| `paper`（GATE 02）         | `probation → active` | 模拟盘通过，允许进入实盘 |
| `small_capital`（GATE 03） | `active → weighted`  | 小资金实盘通过，允许加权 |

- **不自动降级**：failed/pending 只写证据、不动状态（降级是独立的人为 transition，已有
  `POST /api/v1/strategy/{id}/transition`）；
- **非法迁移 422**：当前状态不是闸门守护的起点（含「已经晋级过」重复调用、策略没有
  lifecycle 行）时返回 `422 UNPROCESSABLE_ENTITY`，`details` 带 `current`/`expectedFrom`/`to`；
- 422 发生在落库之后：**晋级被拒绝，但 verdict 仍然作为证据保留**（账本记录「某日某闸门 passed，
  晋级请求被拒」，而不是把证据一起回滚掉）；
- `paper.gate` 审计在 422 时也会写：payload 带 `promotionRequested: true`、`transition: null` 与
  `promotionRefused: { status: 422, message }`，因此「谁在什么状态下试图晋级被拒」可追溯。

响应：

```json
{
  "gate": "paper",
  "status": "passed",
  "strategyId": "sma-cross-v1",
  "metrics": { "days": 60, "cumulativeReturn": 0.12, "maxDrawdown": 0.08, "...": "..." },
  "checks": [
    { "label": "模拟盘交易日", "passed": true, "value": 60, "threshold": 60, "unit": "days" }
  ],
  "reasons": [],
  "recordId": "00000000-0000-4000-8000-000000000000",
  "evaluatedAt": "2026-12-05T04:00:00.000Z",
  "evaluatedDay": "2026-12-05",
  "transition": { "from": "probation", "to": "active" }
}
```

`transition` 只在真正执行晋级时出现。`GET /api/v1/paper/accounts/{id}` 新增
`gateRecords: { paper: <record|null>, smallCapital: <record|null> }`，与现算的 `gates`
并列：`gates` 回答「现在能不能过」，`gateRecords` 回答「哪天被谁验证过、是否已落库」。

## 6. 与既有设计的一致性

- 事务：`upsertStrategyGate` 与 `transitionStrategy` 都用 `db.transaction(fn, { behavior:
  "immediate" })`（SQLite 单写者语义），晋级时先读后写在同一写锁内完成，并发两次晋级不会都成功；
- 策略 id 不接受调用方传入：仓储在事务里从 `paper_accounts` 读取 `strategy_id`，闸门记录不可能
  挂到账户并不跟踪的策略上；
- 时间：列存 UTC epoch ms，仓储契约返回 ISO 字符串（`packages/db/src/sqlite/time.ts`）；
  `evaluated_day` 用 UTC 日历键，避免 UTC+8 用户的「今天」与库里日期错位。

## 7. 测试

- `packages/db/src/__tests__/strategy-gates.test.ts`（6 条）：passed 落库并按 strategy 归属、
  pending→passed 同日原地替换（id/createdAt 不变）、跨日追加 + 最新读取、两闸门并存与过滤、
  未知账户返回 null 且删账户级联删证据、非法 verdict 在触库前被拒绝。
- `apps/api/src/services/__tests__/paper-gate.test.ts`（8 条）：pending 只落 pending（不冒充 passed）、
  GATE 02 passed + probation→active、同日幂等替换 + 重复晋级 422、GATE 03 单独 active→weighted、
  起点非法 422 且不降级（failed 也保留证据）、`paper.gate` 审计带 transition、400/401/404 与
  OpenAPI 路径存在。
- `packages/db/src/__tests__/sqlite.test.ts` 的基线断言同步更新：28 → 29 张域表、59 → 62 个索引。

## 8. 已知边界 / 后续

- **同策略多账户**：`strategy_gates` 按账户存证据，最新记录按账户读取；如果一条策略同时有多个
  paper 账户，闸门证据是账户级的，晋级判定应指定「以哪个账户为准」（当前 API 就是账户维度）。
- **GATE 03 的资金口径**：`small_capital` 目前仍用 `evaluatePaperGate` 的模拟盘规则（60 天、回撤
  ≤15%），真实小资金账户接入后需要换成实盘 NAV 来源；表结构不需要变（证据仍挂账户）。
- **可回看的 verdict 历史**：详情只返回最新一条；跨日历史可走 `listStrategyGates()`（仓储已提供
  `strategyId`/`accountId`/`gate` 过滤），尚未开 HTTP 列表端点。
