# GATE 02/03 模拟盘证据链与闸门评估（第 25 轮）

本轮把 GATE 02（模拟盘）/ GATE 03（小资金）从「只有 `pending` 占位」推进为
**有数据依据、可重算、可审计**的闸门：模拟盘账户、每日净值、成交记录三张表，
一套只读重算的纯函数评估器，以及四个 HTTP 接口。核心结论先说：

> **GATE 02/03 不接受自报结论。** 它们只看落库的证据（净值序列 + 成交记录），
> 由同一个纯函数从这些行重算；数据不足一律 `pending`，绝不把「还没测」说成
> 「已失败」，也绝不把「人工说通过」当成通过。

## 一、数据从哪来

模拟盘账本**不是**从行情推导出来的视图，而是操作者（或未来的执行模块）在收盘后
写下的观测记录。三个来源按落地顺序：

| 来源                          | 写入方式                                                                              | 现状               |
| ----------------------------- | ------------------------------------------------------------------------------------- | ------------------ |
| 人工录入（当前）              | `POST /api/v1/paper/accounts`、`.../{id}/nav`、`.../{id}/fills`，或用仓储函数直接写   | 已支持             |
| 执行模块（下一步）            | 订单成交回报 → `appendPaperFill`；收盘估值 → `upsertPaperNav`，与人工录入共用同一张表 | 表结构已就绪       |
| 券商模拟盘 / 真实成交（后续） | 同一契约的另一个写入方；届时增加 `source`/`broker_order_id` 列，不改评估逻辑          | 未实现（见第六节） |

三张表（迁移 `0003_hard_ben_urich.sql`，`drizzle-kit generate` 生成后仅做了
「父表先建」的顺序调整）：

### `paper_accounts`

| 字段              | 含义                                                                            |
| ----------------- | ------------------------------------------------------------------------------- |
| `id`              | UUID，应用层 `crypto.randomUUID()`                                              |
| `strategy_id`     | 策略 id。**故意不设外键**：与 `strategy_state` 一致，允许先开模拟盘、后注册策略 |
| `name`            | 人类可读名，例如「600519 sma20/60 模拟盘」                                      |
| `initial_capital` | 起始资金，`pnl_pct` 的锚点；CHECK > 0                                           |
| `created_at`      | 登记时刻（UTC 毫秒）                                                            |

### `paper_nav`

主键 `(account_id, date)`，即**每账户每天有且只有一行**。重复提交同一天是
**修正**（upsert），不是追加：净值序列不可能因为重试而把一天算两遍，
`created_at` 保留首次写入时刻，仍能回答「这一天什么时候第一次成为证据」。

| 字段                       | 含义                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| `account_id` / `date`      | 账户 + 交易日 `YYYY-MM-DD`（主键）                                                             |
| `nav`                      | 当日总净值（现金 + 持仓市值），CHECK ≥ 0                                                       |
| `cash` / `positions_value` | 现金与持仓市值；写入时缺省分别为 `0` 和 `nav - cash`                                           |
| `pnl_pct`                  | 相对 `initial_capital` 的累计收益（小数，0.05 = +5%）；缺省按 `nav / initial_capital - 1` 推导 |
| `created_at`               | 首次写入时刻                                                                                   |

### `paper_fills`

成交是**只追加**的事件（append-only）：与净值不同，历史成交不可改写，否则换手与
成交统计就不可信。`notional` 与 `fee` 都落库保存，即使日后价格被重新修定，
当时的执行成本仍是可审计的事实。

| 字段                  | 含义                                        |
| --------------------- | ------------------------------------------- |
| `id`                  | UUID                                        |
| `account_id` + `date` | 账户 + 交易日                               |
| `symbol` / `side`     | 标的 / `buy` \| `sell`（数据库 CHECK 兜底） |
| `qty` / `price`       | 数量与成交均价，均 CHECK > 0                |
| `notional`            | 成交金额，缺省 `qty × price`，CHECK > 0     |
| `fee`                 | 佣金 + 滑点，CHECK ≥ 0，缺省 0              |

索引 `(account_id, date)` 对应闸门「按账户取一段日期」的访问路径；账户删除时
净值与成交随 `ON DELETE CASCADE` 一并消失（证账不分离）。

## 二、指标口径（纯函数 `evaluatePaperGate`）

入口在 `packages/quant/src/gates-paper.ts`，从 `@epoch/quant` 导出；无时钟、无 I/O，
同样输入永远得到同样结果。实现上先按 `date` 排序并按日去重（同一天后写覆盖先写），
因此调用方传什么顺序都不影响结论。

| 指标                | 口径                                                                                 | 空值语义                                |
| ------------------- | ------------------------------------------------------------------------------------ | --------------------------------------- |
| `days`              | 有效净值观测的天数（去重后）                                                         | 0                                       |
| `cumulativeReturn`  | `last.nav / first.nav - 1`                                                           | 首日 NAV ≤ 0 或序列为空 → `null`        |
| `maxDrawdown`       | 净值序列的最大回撤，**正幅度**（0.18 = 18%）；用 `numeric.maxDrawdown` 的负值取反    | 序列为空 → `null`                       |
| `dailyWinRate`      | 日收益 > 0 的天数 / 有效日收益天数                                                   | 少于 2 个日收益 → `null`                |
| `averageTurnover`   | 先按日汇总成交 notional，再对每个净值日算 `当日 notional / 当日 NAV`，最后取算术平均 | 无 NAV → `null`；有 NAV 无成交 → 0      |
| `backtestDeviation` | `\|cumulativeReturn - backtest.cumulativeReturn\|`                                   | 未提供 `backtest` 或收益不可用 → `null` |

规则是显式常量，调用方可覆盖：

```ts
DEFAULT_PAPER_GATE_RULES = {
  // GATE 02
  minDays: 60, // ≈3 个月
  minCumulativeReturn: 0, // 必须严格 > 0
  maxDrawdown: 0.2, // ≤ 20%
  requireFills: true, // 成交记录不能为空
};
DEFAULT_SMALL_CAPITAL_GATE_RULES = {
  // GATE 03
  ...DEFAULT_PAPER_GATE_RULES,
  maxDrawdown: 0.15, // 收紧到 ≤ 15%
};
```

四项检查固定为「模拟盘交易日 / 累计收益 / 最大回撤 / 成交记录」，返回
`checks: [{ label, passed, value, threshold, unit }]`。状态判定：

- `pending`：`days < minDays`（含空序列）。**数据不足不是失败**，reasons 会说清缺口
  （例：「模拟盘仅有 5 个交易日，未达到 60 个交易日…」）。
- `failed`：窗口足够长，但至少一项检查未过；reasons 逐条给出可读原因。
- `passed`：窗口足够长且四项全过；reasons 为空数组。

`backtestDeviation` 目前只作为指标输出，不参与判定。回测-模拟盘偏差要成为硬规则，
还需要先把「回测与模拟盘窗口对齐」定义清楚（见第六节）。

## 三、GATE 02 / GATE 03 阈值

| 闸门           | 问题                 | 本轮默认通过条件                                          |
| -------------- | -------------------- | --------------------------------------------------------- |
| GATE 02 模拟盘 | 执行摩擦真的这么小吗 | ≥ 60 个交易日；累计收益 > 0；最大回撤 ≤ 20%；成交记录非空 |
| GATE 03 小资金 | 真实资金下还站得住吗 | ≥ 60 个交易日；累计收益 > 0；最大回撤 ≤ 15%；成交记录非空 |

这与 `docs/design/quant-os.md` §3.5、`packages/quant/src/lifecycle.ts` 的
`DEFAULT_PROMOTION_GATES`（`minPaperDays: 60`、`minLiveDays: 60`）保持一致。
成交率 ≥ 95%、滑点 ≤ 模型 1.5× 这两条 GATE 02 原始口径本轮**尚未自动化**：它们需要
「下单意图 vs 实际成交」的对照，当前表只记录已成交的 fill（见第六节）。

## 四、API

全部挂在 `/api/v1/paper` 下；写操作沿用现有登录守卫（配置了 auth 时要求会话，
未配置时视作本地演示模式），错误码复用 `apps/api/src/lib/errors`：

| 方法 | 路径                                | 说明                                                     | 成功码 |
| ---- | ----------------------------------- | -------------------------------------------------------- | ------ |
| POST | `/api/v1/paper/accounts`            | 创建账户（`strategyId`、`name`、`initialCapital`）       | 201    |
| POST | `/api/v1/paper/accounts/{id}/nav`   | 写入/修正当日净值（主键 upsert）                         | 200    |
| POST | `/api/v1/paper/accounts/{id}/fills` | 追加一笔成交（notional 缺省 `qty × price`）              | 201    |
| GET  | `/api/v1/paper/accounts/{id}`       | 最近 60 日净值（升序）+ 窗口内成交 + GATE 02/03 两个结论 | 200    |

`GET` 返回示例（截断）：

```json
{
  "account": { "id": "…", "strategyId": "sma-cross-600519", "initialCapital": 1000000 },
  "nav": [
    { "date": "2026-01-01", "nav": 1002000, "cash": 0, "positionsValue": 1002000, "pnlPct": 0.002 }
  ],
  "fills": [
    { "date": "2026-01-31", "symbol": "600519.SH", "side": "buy", "qty": 100, "notional": 160000 }
  ],
  "gates": {
    "paper": {
      "gate": "paper",
      "status": "passed",
      "metrics": {
        "days": 60,
        "cumulativeReturn": 0.127,
        "maxDrawdown": 0.03,
        "dailyWinRate": 1,
        "averageTurnover": 0.05,
        "backtestDeviation": null
      },
      "checks": [
        { "label": "模拟盘交易日", "passed": true, "value": 60, "threshold": 60, "unit": "days" }
      ],
      "reasons": []
    },
    "smallCapital": { "gate": "small_capital", "status": "passed", "…": "…" }
  }
}
```

两个闸门用同一份证据同时评估：GATE 03 只是更严格的读法，客户端不必二次请求。
前端（仪表盘/复盘页）尚未接入，本轮只交付数据与 HTTP 面。

## 五、与 `research_gates` 表的关系

`evaluatePaperGate` 是**判定器**，`research_gates` 是**判定记录**，两者刻意解耦：

- 现有 `POST /api/v1/research/experiments/{id}/gates` 已能把一次人工闸门决定落库
  （`gate: "paper" | "small_capital"`、`status`、`checks`、`decidedBy/decidedAt`）；
- 本轮 `GET /paper/accounts/{id}` 只**即时重算**、不写入 `research_gates`：评估是
  幂等计算，不该在每次读取时产生审计噪音；
- 当一次模拟盘被人工确认通过/退回时，把该次结果映射为 `CreateGateRecordInput`
  （`checks: { name: label + "=" + value, passed, detail: 阈值说明 }`）写入
  `research_gates`，即可保留「谁、何时、依据哪一版数据」做了决定；
- 未来可加 `paper_account_id` 列或 `note` 中的账号引用，把 gate 记录与证据链
  双向关联；当前不新增外键，避免两张表在迁移上互相绑定。

一句话：**`paper_*` 是事实，`research_gates` 是决定**。事实可重算，决定必须留痕。

## 六、后续工作（按优先级）

1. **接入执行模块**：订单/成交回报直接写 `paper_fills`，收盘估值直接写
   `paper_nav`，取代人工录入；`orders` 文件已按未来订单表命名，届时补
   `paper_orders`（意图、状态、拒单原因）与 `fill_rate`、`slippage_vs_model`。
2. **订单意图表**：GATE 02 的「成交率 ≥ 95%、滑点 ≤ 模型 1.5×」需要
   `order_intent → fill` 的对照；当前只有结果，没有意图。
3. **回测偏差成为硬规则**：需要把回测与模拟盘的时间窗、标的池、成本模型对齐后，
   把 `backtestDeviation` 与「回撤 ≤ 回测 × 1.3」纳入 rules（GATE 03 原始口径）。
4. **券商模拟盘/真实成交**：在 `paper_accounts`/`paper_fills` 增加 `source`
   （manual | executor | broker）与外部单号，保留同一评估口径，便于区分证据等级。
5. **权限与归属**：当前账户没有 owner 列（单机研究/演示模式）。多用户前需要
   `owner_id` 与读侧 owner 过滤，参照 `daily_reviews` 的归属策略。
6. **前端**：复盘页展示净值曲线、回撤、成交列表与两闸门 badge；`pending` 必须
   显示为「证据不足」而不是红色失败。

## 七、本轮落地清单

- 表/迁移：`paper_accounts`、`paper_nav`、`paper_fills`；`0003_hard_ben_urich.sql`
  （生成后仅把父表排到子表之前）。
- 仓储：`packages/db/src/repositories/paper.ts`（账户、净值 upsert/升序/最近 N 日）、
  `orders.ts`（成交追加、按账户/日期查询）。
- 纯函数：`packages/quant/src/gates-paper.ts`，从 `@epoch/quant` 导出。
- API：`apps/api/src/routes/paper.ts` + `contracts/paper.ts`，注册于
  `routes/index.ts`；zod 契约同时进入 OpenAPI 文档。
- 测试：db `paper.test.ts`（12）、quant `gates-paper.test.ts`（12）、
  api `paper.test.ts`（16）；并同步更新 `sqlite.test.ts` 的表/索引计数断言，
  把迁移幂等断言改为「重复运行后条数不变」（不再写死迁移数量）。
