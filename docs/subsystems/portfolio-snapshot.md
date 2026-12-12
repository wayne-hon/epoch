# 组合快照：持久化 + API + portfolioManager 接线

> 范围：`packages/db`（新表 / 仓储 / 迁移）、`apps/api`（契约 / 路由 / 团队接线）。
> 目标：让 `portfolioManager` 有真实组合数据可用，而不是每轮都收到 `existingPortfolio: null`。
> 本轮**不接**自动持仓推导、不做硬约束二次校验、不改 `agent/budget`；portfolio 数据全部来自人工/后续执行写入的快照。

## 一、总体链路

```text
POST /api/v1/portfolio/snapshots          （人工/执行模块写入当日快照）
        │  portfolio_snapshots (asOf, name) 唯一
        ▼
GET /api/v1/portfolio/snapshots/latest    （人工核对，见 404 语义）
        │
        ▼
AgentService.runTeam → TeamRunService → TeamOrchestrator
        │  portfolioProvider 默认查最新快照；可注入 fake
        ▼
portfolioManager 输入 { strategy, factCheck, existingPortfolio: { asOf, nav, positions } | null }
```

关键不变量：**没有快照就是 `null`，绝不伪造空组合**。`undefined` 的 provider 也按 `null` 处理；
provider 抛错则整轮 fail-closed（`status=failed`, `verdict=no_trade`），不会悄悄降级成「无组合」。

## 二、表 `portfolio_snapshots`

迁移：`packages/db/drizzle/0004_nosy_groot.sql`（`pnpm --filter @epoch/db db:generate` 生成，未手改 SQL 语义）。
本轮只新建表，不涉及 `ALTER TABLE`，因此没有 0002 那种「SQLite 不允许非恒定默认值」的重建表问题。

| 列           | 类型                                  | 说明                                           |
| ------------ | ------------------------------------- | ---------------------------------------------- |
| `id`         | `text` PK，`randomUUID()` 默认        | 快照 id                                        |
| `as_of`      | `text` `YYYY-MM-DD`                   | 快照描述的交易日（UTC）；文本字典序 = 时间序   |
| `name`       | `text`                                | 组合/账本名，默认 `main`；`(as_of, name)` 唯一 |
| `nav`        | `real`，`CHECK nav >= 0`              | 总净值（现金 + 持仓市值），账户币种            |
| `cash`       | `real`，`CHECK cash >= 0`，默认 0     | 现金头寸                                       |
| `positions`  | `text` JSON（drizzle `mode: "json"`） | `[{ symbol, weight, shares?, marketValue? }]`  |
| `note`       | `text` nullable                       | 来源说明（谁/为何写入）                        |
| `created_at` | `integer` epoch ms，`defaultNow()`    | 首次写入时间；重复写入同一天**不更新**该列     |

索引：

- `portfolio_snapshots_as_of_name_uq`（唯一）：upsert 冲突目标，一天一个账本只有一行；
- `portfolio_snapshots_as_of_idx`：按交易日查；
- `portfolio_snapshots_created_idx`：最新优先列表。

类型：`PortfolioPosition` / `PortfolioSnapshot` / `UpsertPortfolioSnapshotInput` 定义在
`packages/db/src/repositories/portfolio.ts`（schema 里的 `PortfolioPosition` 为列类型）。

### 2.1 口径（重要）

- **`weight` 是 NAV 占比**：0.05 = 5%。全仓组合的股票权重和 ≈ 1；未满仓时股票权重和 < 1，差额即现金。
- **`nav` 口径**：收盘时 `nav = cash + Σ position.marketValue`（或按 `weight × nav` 的等价形式）。
  不做盘中估值、不做复权调整；快照记录的是「当时观察到的收盘数字」，重放历史不会改变它。
- `shares` / `marketValue` 可选：只知道目标权重时只写 `weight`。仓储**不会**用 `weight × nav`
  反推 `marketValue`（反推出来的数字冒充观测证据，正是本表要避免的）。
- `weight` 逐项校验在 `[0, 1]`；`symbol` 去空格并大写；同快照内 `symbol` 重复直接报错（同名两个权重会让组合含混）。
- **不强制权重和 = 1**：杠杆/对冲/部分建仓的组合可以合法地不等于 1，仓储把它当证据而不是「需要修正的数据」。

### 2.2 仓储 API

| 函数                                        | 语义                                                                |
| ------------------------------------------- | ------------------------------------------------------------------- |
| `upsertPortfolioSnapshot(db, input)`        | 写/改一天；返回 `{ snapshot, created }`，`created=false` 即替换当日 |
| `getLatestPortfolioSnapshot(db, { name? })` | 最新快照：`asOf` 最大，其次写入时间；不传 `name` 表示跨账本取最新   |
| `listPortfolioSnapshots(db, limit = 20)`    | 按 `asOf` 倒序（同天按写入时间倒序）                                |
| `getPortfolioSnapshot(db, id)`              | 按 id 取；未找到返回 `null`（供 `portfolioSnapshotId` 使用）        |

`upsertPortfolioSnapshot` 在 `BEGIN IMMEDIATE` 事务里先读后写，唯一索引是绕过仓储的写入的兜底；
替换时保留 `created_at`，所以行仍然能回答「这个交易日的证据是什么时候第一次到位的」。

## 三、HTTP API

写入口（POST）在配置了 auth provider 时需要登录；读取与 paper 证据面一样公开（本地/测试 auth 为 `null` 时不设门槛）。

### `POST /api/v1/portfolio/snapshots`

```json
{
  "asOf": "2026-06-30",
  "name": "main",
  "nav": 1000000,
  "cash": 50000,
  "positions": [
    { "symbol": "600519.SH", "weight": 0.4, "shares": 200, "marketValue": 370000 },
    { "symbol": "300750.SZ", "weight": 0.3 }
  ],
  "note": "mid-year close"
}
```

- `asOf` 省略 → 今天（UTC `YYYY-MM-DD`）；`name` 省略 → `main`；`cash` 省略 → 0；`note` 可省略。
- **201**：这一天/这个账本首次写入；**200**：同日同账本已存在，原地替换（返回同一个 `id` 与首次 `createdAt`）。
- **400**：`nav` 负数、`positions` 缺失、`weight` 越界、`asOf` 非 `YYYY-MM-DD`、`name` 空等 zod 校验失败。

### `GET /api/v1/portfolio/snapshots?limit=20`

`limit` 为 1..100（默认 20），按 `asOf` 倒序返回 `{ snapshots: [...] }`。

### `GET /api/v1/portfolio/snapshots/latest?name=main`

返回最新快照 `{ snapshot }`。字面量路由 `/latest` 注册在集合路由之前，避免将来加参数路由时被遮蔽。

- 不传 `name`：跨账本取 `asOf` 最大的快照（团队默认读法）。
- 传了不存在的 `name` 或整个库还没有快照：**404 `NOT_FOUND`**。这个 404 是有语义的：
  它对应团队里的 `existingPortfolio = null`；调用方不应把它当成「空仓组合」继续 sizing。

### 每日写入（当前做法）

手工（或脚本）在收盘后写一次即可，例如：

```powershell
curl.exe -X POST http://localhost:4000/api/v1/portfolio/snapshots `
  -H "content-type: application/json" -H "cookie: session=..." `
  -d '{"asOf":"2026-12-04","nav":1043200.5,"cash":120000,"positions":[{"symbol":"600519.SH","weight":0.42},{"symbol":"300750.SZ","weight":0.31}]}'
```

重复提交同一天是**修正**而不是追加，重试安全。后续可接执行模块：盘后从成交/持仓与行情收盘价生成同一张表的行。

## 四、团队接线

### 4.1 契约

- `TeamRunRequest`（`apps/api/src/agent/team/types.ts`）新增两个可选字段：
  - `portfolio?: ExistingPortfolio`：显式组合，直接校验后使用；
  - `portfolioSnapshotId?: string`：让 provider 去库里取指定快照（`portfolio` 显式给出时忽略）。
- `PortfolioProvider = (request) => ExistingPortfolio | null`（可 async）：编排层注入，**orchestrator 不 import 数据库**。
- `ExistingPortfolio`：`{ asOf, nav, positions[{ symbol, weight, shares?, marketValue? }] }`。
  只传「组合状态」本身：快照 id、note、写入时间都不跨角色边界。

### 4.2 默认 provider

`createPortfolioProviderFromDb(db)`（`apps/api/src/agent/team/runs.ts`）：

1. 请求带 `portfolioSnapshotId` → `getPortfolioSnapshot` 精确取；
2. 否则 → `getLatestPortfolioSnapshot` 取最新；
3. 都没有 → `null`。

`AgentService` 构造 `TeamRunService` 时默认注入它（`apps/api/src/agent/service.ts`），
所以真实 API 里团队默认就有组合数据；测试通过 `team.portfolioProvider` 注入 fake，完全不碰库。

HTTP 侧 `POST /api/v1/agent/team/runs` 的 body 也新增可选 `portfolioSnapshotId`，
便于回放/复现某一轮研究用的是哪份组合。未传即自动读最新快照。

### 4.3 portfolioManager 决策如何受影响

`roles.ts` 的 SYSTEM PROMPT 已写明输入形状与「无数据」规则：

- 有 `existingPortfolio` 时：权重是 NAV 占比，现有持仓权重反映当前集中度，
  角色要结合候选与这些权重、单票集中度、行业/流动性约束给出 `weight` 与 `riskFlags`。
- `existingPortfolio = null` 时：没有仓位证据，**只能 `park`/`reject`，或 `include` 但不给 `weight`**；
  不允许编造权重（`PortfolioDecisionSchema.weight` 本就 optional，null 语义在 schema 上可行）。
- 角色仍看不到 findings / replication 细节，只看 `strategy + factCheck + existingPortfolio`（隔离不变）。

聚合规则不变（`aggregateVerdict`）：`reject` → reject，`park` → no_trade，`include` 不改变其它 fail-closed 规则。
**已知缺口**：本轮只把权重/风险作为角色输入，没有把 `packages/quant/src/risk.ts` 的硬约束对
`include + weight` 二次校验；即「Agent 只提议，硬约束不放开」这条还没接上（见第七节）。

## 五、与 paper 账户的关系

| 维度       | `paper_nav` / `paper_fills`                                   | `portfolio_snapshots`                               |
| ---------- | ------------------------------------------------------------- | --------------------------------------------------- |
| 回答的问题 | 某策略模拟账本的净值时间序列与成交（GATE 02/03 证据）         | 某真实/研究组合在某一收盘的持仓与权重（供组合风控） |
| 粒度       | 每账户每天一行 NAV + 逐笔 fill                                | 每个 `(asOf, name)` 一行，内含多个持仓              |
| 写入者     | 运营/执行模块，gate 评估时读取                                | 人工（当前）→ 后续由执行模块/paper 账本推导         |
| 关系       | 互相独立。**尚未**自动从 paper fills 推导 portfolio positions | 未来：`paper_accounts` → 持仓 → 每日快照，两者汇合  |

因此当前不要假设「paper 账户有 NAV，团队就能拿到组合」：团队只读 `portfolio_snapshots`。
想让团队用 paper 账本，需要先写一份对应快照（或实现下一节的推导）。

## 六、测试

本轮新增/更新（均为真实迁移的 in-memory SQLite，不联网）：

- `packages/db/src/__tests__/portfolio.test.ts`：**8** 条 —— 空库读取、写入规范化（symbol 大写/可选字段）、
  同日替换且保留 `createdAt`、默认 name/cash、跨账本最新、列表倒序+limit、(asOf,name) 唯一索引兜底、非法输入。
- `apps/api/src/routes/portfolio.test.ts`：**9** 条 —— POST 201/200、asOf 默认今天、400 清单、
  空库 latest 404、跨账本最新、按 name 过滤+未知账本 404、列表/limit 校验、写需登录读公开、OpenAPI 路径。
- `apps/api/src/agent/team/orchestrator.test.ts`：+**4** 条 —— provider 组合进入 PM 输入、无数据为 null、
  显式 `portfolio` 优先且不调 provider、provider 抛错时整轮 fail-closed（`roleCalls=5`）。
- `apps/api/src/agent/team/runs.test.ts`：+**3** 条 —— 服务层默认 provider：无快照为 null、读最新快照、
  按 `portfolioSnapshotId` 精确取（而非最新）。
- `packages/db/src/__tests__/sqlite.test.ts`：新表与 3 个新索引纳入 baseline 断言（26→27 张表，53→56 个索引）。

数量：db **127** 通过（原 119 + 8）；api **226** 通过（原 210 + 16）。

验收命令：

```powershell
pnpm --filter @epoch/db typecheck
pnpm --filter @epoch/db test
pnpm --filter @epoch/api typecheck
pnpm --filter @epoch/api test
pnpm typecheck
```

## 七、后续（按依赖顺序）

1. **硬约束二次校验**：`include` 且带 `weight` 时，用 `packages/quant/src/risk.ts`（单票上限、行业暴露、
   流动性）复核；不通过则降级为 `park` 或裁剪权重。Agent 提议不等于风控放行。
2. **自动从成交推导持仓**：以 `paper_fills`（及未来真实成交）为输入，按日滚动持仓 + 收盘价生成
   `portfolio_snapshots`（`name` 绑定账户），替代人工写入；`shares`/`marketValue` 由推导填充。
3. **组合时间序列读取**：`GET /snapshots?from=&to=&name=` 与「持仓变化/换手」视图，供复盘与 dissent 解释。
4. **把快照摘要写进 run 结果**：`TeamRunResult` 增 `portfolioInput`（asOf/权重摘要），
   让「这一轮 PM 是基于哪份组合决策的」也随 `team_runs.result` 落库（本轮快照只在角色输入里，未持久化）。
5. **行业/风格暴露**：给快照行加 `exposures`（行业/风格）或从 positions 关联 `instruments.sector` 聚合，
   让 `riskFlags` 有数据可依，而不是靠模型自述。
