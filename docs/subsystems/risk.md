# 风控运行时与 KILL SWITCH（P2）

> 架构收尾清单第 2 项：把「全局人工熔断」从文档里的概念变成**持久化、可审计、被写路径强制执行**的运行时状态。
>
> 相关代码：`packages/db/src/schema/system-flags.ts`、`packages/db/src/repositories/system-flags.ts`、
> `packages/db/drizzle/0007_dry_plazm.sql`、`apps/api/src/contracts/risk.ts`、
> `apps/api/src/routes/risk.ts`、`apps/api/src/routes/paper.ts`、`packages/quant/src/risk.ts`。

## 1. 问题：风控只有「算」，没有「停」

改动前，`@epoch/quant` 里已经有两层风控，但都只是**纯函数**：

- `checkRiskLimits()`：单票 5%、行业 15%、净敞口 ±20% 的硬约束；
- `evaluateCircuitBreakers()`：日亏 2% 停新仓、3% 全停、回撤 10% 减半、20% 清仓；
- `killSwitch()`：一个带「冻结后只能人工复位」语义的状态机，但**没有任何地方持久化它**。

结果是：算出来的违规只出现在某次响应里；没有任何一个写端点会问「平台现在是否被冻结」。
一次人工判断「现在别写了」无法传导到 `POST /nav`、`/fills` 等真正改账本的路径上。

## 2. 表结构：`system_flags`

新增 `system_flags`（`packages/db/src/schema/system-flags.ts`），迁移
`0007_dry_plazm.sql` 由 `pnpm --filter @epoch/db db:generate` 生成（只建新表，无既有表 ALTER）：

| 列           | 类型       | 说明                                                    |
| ------------ | ---------- | ------------------------------------------------------- |
| `key`        | text PK    | 稳定 flag 名；当前只有 `kill_switch`                    |
| `value`      | text JSON  | 当前状态文档（见下）                                    |
| `updated_at` | integer ms | 最后一次写入时间（UTC），默认 `julianday('now')` 表达式 |
| `updated_by` | text 可空  | 最后写入的操作者；系统路径为 null                       |
| `reason`     | text 可空  | 最后写入的原因；冻结/解冻时由 API 强制非空              |

`value` 的 KILL SWITCH 文档：

```json
{
  "frozen": true,
  "reason": "手动回撤复核：沪深 300 跌破 60 日线",
  "actorId": "user_123",
  "since": "2026-12-05T03:10:00.000Z"
}
```

为什么用一张通用 `system_flags` 而不是 `kill_switch` 专表：

- 状态就是一个按稳定字符串键索引的小 JSON 文档，未来「维护模式」「暂停 ingest」是同一形状；
- 冻结状态里以后要加 `scope`（global / account / strategy）时，JSON 加字段不需要迁移；
- 仓储契约只有 `getFlag` / `setFlag` / `deleteFlag` 三个动作——flag 是**当前状态**，历史在审计日志里，
  所以是 upsert 而不是 append。

读路径是**宽容**的：行缺失、文档损坏、`frozen !== true` 一律读成「armed」。写路径是**严格**的：
冻结前必须已有具名 actor + 非空 reason（见第 4 节）。一个坏掉的 flag 不能把平台永久锁死，
但一次合法的冻结也不能因为进程重启就消失。

## 3. API（全部需要登录）

`apps/api/src/contracts/risk.ts` + `apps/api/src/routes/risk.ts`，与既有 API 同一策略：
配置了 auth provider 时必须已登录（`auth: null` 的本地/测试 boot 视为可信，与写路径一致）。

| 端点                      | 语义                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/risk`        | 返回 `{ killSwitch: { frozen, reason, since, actorId }, limits, checkedAt }`；`limits` 直接来自 `DEFAULT_RISK_LIMITS` |
| `POST /api/v1/risk/kill`  | body `{ reason, actor? }` → 冻结；写 `risk.kill` 审计；重复调用幂等（`changed: false`，`since` 不变）                 |
| `POST /api/v1/risk/reset` | body `{ reason }` → 解冻；写 `risk.reset` 审计；已解冻时幂等（`changed: false`）；**没有自动解冻路径**                |
| `POST /api/v1/risk/check` | body `{ positions, nav, sectorExposure?, netExposurePct?, dailyPnlPct?, drawdownPct? }` → 纯计算，不写库              |

冻结/解冻的 actor 取登录用户 id；`auth: null` 的本地 boot 记为字符串 `"system"`（审计里总有一个名字，
而不是裸 null）。`POST /kill` 允许 body 里的 `actor` 覆盖记录的操作者，便于代操作留痕。

`/check` 复用 `@epoch/quant` 的 `checkRiskLimits()` + `evaluateCircuitBreakers()`，响应：

```json
{
  "ok": false,
  "violations": [{ "code": "single-name-limit", "value": 0.06, "limit": 0.05, "message": "..." }],
  "actions": ["stop-new", "halve"],
  "halted": false
}
```

`ok` 的定义是「无任何 limit 违规 **且** 无任何断路器动作」——调用方只需要看一个字段就能决定是否下单；
`halted` 与 `actions` 保留断路器原有的分级语义。比例一律是十进制小数（`0.05 = 5%`），
NAV ≤ 0 不抛 400，而是返回 `invalid-input` 违规（fail-closed：坏快照不能静默通过）。
该端点是纯函数，冻结期间也照常可用——它不改变它正在预览的状态。

## 4. 冻结语义：具名 actor + 非空 reason，只能人工解冻

- **冻结**：`reason` 必填（trim 后非空，≤500 字符），actor 必填（登录用户 / body 显式指定 / `system`）；
  写入 `since` = 冻结时刻；
- **解冻**：`reason` 必填（同样 trim 后非空）；写 `risk.reset` 审计，flag 保留 `{ frozen: false, reason: 解冻原因, actorId, since: null }`
  作为「谁在何时为什么解除」的墓碑，而不是直接删行；
- **幂等**：重复冻结保留第一次的 `since`/reason/actor，重复解冻保留上一次的解冻原因；
- **无自动解冻**：没有定时器、没有「触发信号消失就自动复位」、没有 agent 可调用的隐式路径。
  状态在 SQLite 里，重启不会清空；要解冻必须再发一次带 reason 的 `POST /reset`。

这与 `packages/quant/src/risk.ts` 里 `killSwitch()` 状态机的意图一致（frozen 是 sticky 的），
但本 P2 的权威状态是**数据库里的 flag**，不是每次请求重算的内存对象；纯函数保留给离线回放/测试。

## 5. 运行时接线：paper 写路径在冻结时返回 423

`apps/api/src/routes/paper.ts` 的中间件在冻结时拒绝四个**改账本**的写端点：

| 端点                                   | 未冻结    | 冻结时 |
| -------------------------------------- | --------- | ------ |
| `POST /accounts/{id}/nav`              | 200       | 423    |
| `POST /accounts/{id}/fills`            | 201       | 423    |
| `POST /accounts/{id}/derive-portfolio` | 201 / 200 | 423    |
| `POST /accounts/{id}/apply-gate`       | 200       | 423    |

- 返回 `423 LOCKED`，`error.code = "KILL_SWITCH_ACTIVE"`，`message` 带上冻结 reason；
- 每次被拒都写一条 `risk.blocked` 审计（action、实体、被拒 operation、冻结 reason/since/冻结人、requestId）；
- **不写数据**：guard 在路由层、在 service 之前执行，所以被拒请求不会产生 NAV 行、fill、portfolio
  snapshot 或 gate 记录；
- 读操作（`GET /accounts/{id}`、`GET /risk`）与纯计算 `POST /risk/check` 不受影响；
- `POST /accounts`（开户）不锁：它登记账本，不写交易证据（见第 8 节边界）。

为什么放在路由层而不是 service：冻结是**运行时开关**，不是业务规则。service 保持对 kill switch
一无所知，因此**未冻结时执行路径逐字节不变**（既有 363 条 API 测试原样通过），而冻结检查只增加一次
`system_flags` 读。四个端点显式列在白名单里，而不是「所有 POST 全部拒绝」，也让「哪些写算交易证据」
成为需要评审的显式清单。

## 6. 为什么是 423 LOCKED

- `403 Forbidden` 是「你没有权限」：同一个操作者解冻后就能写，权限没变，语义不对；
- `409 Conflict` 是「与当前资源状态冲突」（如版本冲突），客户端通常应重试/合并；
- `503` 是「整个服务不可用」：读和其他写仍然正常，不是服务级故障；
- **`423 Locked`（WebDAV，RFC 4918）** 的语义正是「目标资源被锁定，需要解锁后才能变更」，
  与「平台被人工冻结、解冻后同一请求即可成功」完全对应，且不会诱导客户端盲目重试（429 会）。
  客户端按 `code = KILL_SWITCH_ACTIVE` 展示 reason 并等待人工操作，而不是退避重试。

## 7. 与 circuit breaker 的区别

| 维度     | KILL SWITCH（本 P2）                    | circuit breaker（`@epoch/quant`）             |
| -------- | --------------------------------------- | --------------------------------------------- |
| 触发者   | **人**（API 调用）                      | **系统自动**（日亏/回撤读数）                 |
| 作用域   | **全局**（整个平台的 paper 写）         | **单账户/单策略**（该账户的 P&L 与 drawdown） |
| 状态     | 持久化 flag，跨请求/跨进程/跨重启       | 每次评估的纯函数结果，不落库                  |
| 解除     | 人工 `POST /reset` + reason，无自动路径 | 下一 tick 读数回到阈值内即自动不再触发        |
| 失败方向 | fail-closed：冻结后没人解冻就一直冻结   | fail-closed：坏输入返回违规而不是放行         |
| 典型用法 | 数据源异常、模型事故、人工复核          | 单账户风控、分级减仓/清仓                     |

两者互补：`POST /risk/check` 在每次下单前给出**单账户**的违规与断路器动作；KILL SWITCH 是**全局**
的最后一道人工闸门，优先于任何单账户计算。注意 `POST /risk/check` 不会因为没有违规而解冻——
它从不改变状态。

## 8. 审计

| action         | 何时写                             | payload 关键字段                                                          |
| -------------- | ---------------------------------- | ------------------------------------------------------------------------- |
| `risk.kill`    | 每次 `POST /kill`（含幂等 no-op）  | `reason`, `actorId`, `changed`, `since`, `activeReason`                   |
| `risk.reset`   | 每次 `POST /reset`（含幂等 no-op） | `reason`, `actorId`, `changed`, `frozenSince`, `frozenReason`, `frozenBy` |
| `risk.blocked` | paper 冻结时每次被拒的写请求       | `operation`, `path`, `killSwitchReason`, `killSwitchSince`, `frozenBy`    |

审计是 append-only 的（沿用 `appendAudit`），因此「谁在何时冻结、谁解冻、冻结期间哪些写被拒」都能
从 `GET /api/v1/audit?action=risk.blocked` 一类查询里重建；flag 表只保留当前状态。

## 9. 测试

- `packages/db/src/__tests__/system-flags.test.ts`（9 条）：缺行读 null、写入/JSON 往返、upsert 原地覆盖、
  标量/数组 JSON、deleteFlag 布尔语义、空 key/非法时间/不可序列化值在触库前被拒、kill switch 文档读写、
  损坏/legacy 文档读成 armed。
- `apps/api/src/routes/risk.test.ts`（23 条）：armed 默认值与 limits、三端点 401、缺/空 reason 400、
  冻结（reason+actor+since）、GET 反映持久状态、重复冻结幂等、`risk.kill` 审计、冻结时开户仍 201、
  四个写端点 423 + `KILL_SWITCH_ACTIVE` + message 含 reason、冻结期间**零数据写入**、读与 `/check`
  可用、每次被拒一条 `risk.blocked`、解冻 400/成功/幂等/审计、解冻后四个端点恢复 200/201、
  check 干净/单票/行业/净敞口/NAV≤0/断路器分档/非法 body、登录用户 actor 归属。
- `packages/db/src/__tests__/sqlite.test.ts` 基线同步更新：28 → 29 张域表
  （新增 `system_flags`，无新增索引，索引数仍为 62）。

## 10. 边界与后续

- **分级冻结**：当前只有全局开关。下一步按 `scope` 扩展 `value`（`global` / `account:<id>` /
  `strategy:<id>`），`system_flags` 的 JSON 形状已经为此留好余地；paper guard 届时按账户/策略匹配，
  而不是一刀切。
- **自动触发不落库**：`@epoch/quant` 的断路器仍是纯计算；如果要把「自动熔断」也变成持久状态，
  应走独立的自动触发入口并写 `risk.auto-freeze`，与人工 `risk.kill` 区分开（人工冻结仍只能人工解冻）。
- **允许开户的取舍**：冻结期间允许 `POST /accounts`（登记账本），因为它不产生交易证据；如果运营上
  希望冻结期间连开户也停止，把该路径加进 `LOCKED_PAPER_WRITE_PATH` 即可（一行改动）。
- **多进程**：状态在共享 SQLite 里，多个 API 进程看到同一份冻结状态；写入依赖 SQLite 单写者锁，
  最后提交者胜出，但两次调用的审计都保留。
