# 成交 → 持仓 → 组合快照：从 paper_fills 自动推导

> 范围：`apps/api/src/services/portfolio-derive.ts`（新建纯函数 + 服务）、
> `apps/api/src/routes/paper.ts`（追加 derive 路由）、`apps/api/src/contracts/{paper,portfolio}.ts`、
> `packages/db/src/repositories/portfolio.ts`（写入侧放宽 `weight`）、
> `packages/db/src/repositories/candles.ts`（按 basket 的 as-of 取价 / 事后摄入计数）。
> 目标：闭环 M24 遗留——让 `portfolioManager` 吃到「真实推导出来的组合」，
> 而不是只能等人工写 `portfolio_snapshots`。
> 本轮**不**改 `apps/api/src/agent/**`、不改 `paper_nav` 语义、不接真实成交/滑点。
>
> R28：定价默认改为 **as-of（PIT）取价**，响应新增 `pricing` / `pit`，见 §三.4、§四、§八。

## 一、总体链路

```text
paper_fills（append-only 成交账本）
        │  derivePositions()：按时间回放 buy/sell → 持仓 + 现金
        ▼
prices（默认 pricing=asof：asOf 收盘前「已摄入」的最近一根日线收盘价；
        pricing=latest：asOf 前最近一根收盘价，不看 ingested_at；或调用方显式传入）
        │  按收盘价 mark-to-market
        ▼
deriveAndSavePortfolio()：nav = cash + 已知持仓市值
        │  upsert portfolio_snapshots，name = "paper:<accountId>"，键 (asOf, name)
         │  note 记录 pricing=… / data_snapshot=… / lateIngested=…
        ▼
POST /api/v1/paper/accounts/{id}/derive-portfolio
        │  写审计 portfolio.derive（含 pricing 与 pit）
        ▼
GET /api/v1/portfolio/snapshots/latest?name=paper:<accountId>
        │
        ▼
AgentService.runTeam → portfolioProvider → portfolioManager
```

不变量：

1. **不卖空**：卖出数量超过当前持仓的那一笔被**跳过**并记 error，绝不把账本「凑平」。
2. **不臆造价格**：没有收盘价的标的保留 `shares`，但 `marketValue` / `weight` 为未知；
   快照里**省略** `weight`（不是 0），`nav` 只加已知市值并给 warning。
3. **现金以账本为准**：`cash = initialCapital + Σ(卖出 notional − fee) − Σ(买入 notional + fee)`；
   持仓按收盘价估值，不用成本价。

## 二、纯函数 `derivePositions`

`apps/api/src/services/portfolio-derive.ts` 导出，无 DB 依赖，可直接单测/重放。

```ts
derivePositions({
  fills: DerivationFill[],          // { date, symbol, side, qty, price, notional?, fee?, createdAt? }
  prices: ReadonlyMap<string, number>,
  initialCapital: number,
}): { positions, cash, nav, warnings }
```

### 2.1 规则

- **排序**：先按 `date`，再按 `createdAt`（有则用），最后按输入顺序。DB 的
  `listPaperFills` 已是 `(date, createdAt, id)` 升序，这里的排序只是让纯函数对乱序输入也成立。
- **symbol 归一化**：`trim().toUpperCase()`，与 `portfolio_snapshots` 写入侧一致；
  `paper_fills` 只 `trim`，所以推导时统一大小写，避免同一标的拆成两行。
- **buy**：`shares += qty`，`cash -= notional + fee`。
- **sell**：若 `qty > held + 1e-9` → 记 `oversell`（severity `error`）并**跳过该笔**
  （不动 shares、不动 cash）；否则 `shares -= qty`，`cash += notional - fee`。
- **清仓**：`shares` 归零（含浮点残差 ≤ 1e-9）的标的从持仓表移除——组合里只列未平仓头寸，
  不留 `shares: 0` 的行。
- **notional**：优先用 fill 自带的 `notional`，否则 `qty × price`。
- **fee**：无 fee 视为 0；有 fee 时**买卖两侧都从现金扣**（见 §五）。
- **无效 fill**（qty/price/notional 非正、fee 为负/非有限、symbol 为空）：记 `invalid_fill`
  （`error`）并跳过，不中断整次推导。
- **负现金**：某笔成交后 `cash < 0` → 记 `negative_cash`（`warning`），该笔仍计入
  （账本确实这么记了）；服务层随后把负现金判为 400（见 §四）。
- **市值**：`marketValue = shares × price`；`prices` 里没有该 symbol → `null`。
- **nav**：`cash + Σ 已知 marketValue`；缺价时是「已知净值」，不是完整净值。
- **权重**：仅当 `nav > 0` **且全部持仓都有价格**时计算 `marketValue / nav`（上限夹到 1），
  否则**全部为 `null`**。部分定价时算出的一组权重会假装它们加起来有意义，所以宁可不给。
- **错误/警告不静默**：`warnings: [{ code, severity, message, symbol?, date? }]`，
  `error` = 该笔被跳过，`warning` = 估值不完整。

### 2.2 返回示例

```json
{
  "positions": [
    { "symbol": "300750.SZ", "shares": 100, "marketValue": 20000, "weight": 0.0199 },
    { "symbol": "600519.SH", "shares": 60, "marketValue": 99000, "weight": 0.0985 }
  ],
  "cash": 885985,
  "nav": 1004985,
  "warnings": []
}
```

缺价时：

```json
{
  "positions": [{ "symbol": "999999.SH", "shares": 100, "marketValue": null, "weight": null }],
  "cash": 980000,
  "nav": 980000,
  "warnings": [
    {
      "code": "missing_price",
      "severity": "warning",
      "message": "No price for 999999.SH: market value and weight are left unknown",
      "symbol": "999999.SH"
    }
  ]
}
```

## 三、服务 `deriveAndSavePortfolio`

```ts
deriveAndSavePortfolio(db, accountId, { asOf?, prices?, name?, pricing? })
  → { snapshot, created, derived, warnings, pricing, pit? }
```

步骤：

1. 读 `paper_accounts`：不存在 → 404（`NOT_FOUND`）；`initialCapital <= 0` → 400。
2. `asOf` 缺省为**今天（UTC `YYYY-MM-DD`）**；非法日期 → 400。
3. 分页读 `paper_fills`（`to = asOf`，每页 5000，最多 20 万笔），保证不会静默截断；
   一笔成交都没有 → 400 `BAD_REQUEST`（"没有可推导的成交"）。
4. 定价（`prices` 缺省时按 `pricing` 从库里读；`prices` 显式给出时直接使用，不采集证据）：

   | `pricing`                                                                            | 取价规则                                                                         | 回传 |
   | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | ---- |
   | `"asof"`（**默认**）                                                                 | `loadAsOfClosePrices(db, { symbols, asOf })`：每个 symbol 取                     |
   | **`ts` 与 `ingested_at` 都 ≤ asOf 当日 23:59:59.999Z** 的最近一根日线收盘价          |
   | （即 `getCandles({ asOf })` 的伪时点读法，按 basket 一条 SQL）。                     |
   | 同时取该日的 `data_snapshot`（`getSnapshotByAsOf`）与「窗口内但事后摄入」的行数      |
   | （`countLateIngestedCandlesBySymbols`：`ts ≤ 边界` 且 `ingested_at > 边界`）。       | `pit: { asOf, snapshot, lateIngested }`；                                        |
   | 证据类 warning（见下）                                                               |
   | `"latest"`                                                                           | `loadLatestClosePrices(db, symbols, asOf)`：只按 `ts ≤ endOfDayUTC(asOf)` 过滤， |
   | **不看 `ingested_at`**。这是旧行为，保留用于对照；它只证明「账本记账」，不证明 PIT。 | 无 `pit`                                                                         |

   **日期边界不另写一套**：两种读法都经 `packages/db` 的 `resolveAsOfBoundary(asOf)`
   取同一边界，与 `getCandles({ asOf })` / `countLateIngestedCandles` 完全一致。

   `asof` 模式下的证据类 warning（`severity: "warning"`，`date = asOf`）：

   | code               | 触发条件                                       | 含义                                                                              |
   | ------------------ | ---------------------------------------------- | --------------------------------------------------------------------------------- |
   | `no_snapshot`      | 该 `asOf` 没有 `data_snapshot`                 | 无法证明当日数据覆盖，**非 PIT**                                                  |
   | `uncovered_symbol` | 有快照但交易的某些 symbol 不在快照 universe 内 | 这些标的的 PIT 覆盖无法由快照证明（与 validate 的口径一致，**单独不翻转** `pit`） |
   | `late_ingested`    | `lateIngested > 0`                             | 窗口内有日线在收盘后才摄入，已被 as-of 取价排除，**非 PIT**                       |

   **PIT 判定规则**（`isPointInTime(pit)`，与 `apps/api/src/services/validation.ts` 的
   `dataQuality.pointInTime` 同一条）：`pit.snapshot === true && pit.lateIngested === 0`。
   两者任一不满足，`warnings` 中会出现含「非 PIT」字样的消息。
   缺价标的仍沿用现有语义：保留 `shares`，省略 `marketValue` / `weight`（记 `missing_price`）。
5. 调 `derivePositions`；`cash < 0` 或 `nav < 0` → 400（资金口径自相矛盾，拒绝写入）。
6. 组装快照：`name` 缺省 `paper:<accountId>`（可用入参覆盖），`nav`、`cash`、
   `positions`（含 `symbol`、`shares`、已知的 `marketValue`、已知的 `weight`；
   **未知字段整键省略**），`note` 记录来源与定价证据：
   `derived from <N> paper fills as of <asOf> (<P> open positions, <warningSummary>); pricing=asof; data_snapshot=<asOf>#<hash 前 12 位> | none; lateIngested=<n>`
   （`latest` 模式为 `; pricing=latest`；显式 `prices` 为 `; pricing=<mode> (explicit prices; PIT not evaluated)`）。
   `warningSummary` 统计的是回放 warning + 证据 warning 的合计。
7. `upsertPortfolioSnapshot`：`(asOf, name)` 幂等——首写 `created: true`，同日重算
   `created: false`（原地替换、保留 `createdAt`）。返回值带上 `created` 供 HTTP 决定 201/200。

## 四、HTTP API

### `POST /api/v1/paper/accounts/{id}/derive-portfolio`

- 鉴权：与 paper 其它写接口一致——配置了 auth provider 时需登录（401），读接口仍公开。
- body 可省略；字段都可选：

```json
{ "asOf": "2026-03-03", "name": "paper:6f1c…", "pricing": "asof" }
```

`pricing` 取 `"asof"`（默认，PIT 取价并回传 `pit`）或 `"latest"`（旧行为，对照用，不回传 `pit`）；
其它取值 → 400 `VALIDATION_ERROR`。

- **201**：该 `(asOf, name)` 首次写入；**200**：同日同账本已存在，原地替换（幂等，重试安全）。
- **400**：body 校验失败（`VALIDATION_ERROR`）；账户无成交；推导出现负现金/负 NAV
  （`BAD_REQUEST`）。
- **404**：账户不存在。
- **401**：未登录。

响应：

```json
{
  "snapshot": { "id": "…", "asOf": "2026-03-03", "name": "paper:…", "nav": 1004985, "cash": 885985,
    "positions": [{ "symbol": "300750.SZ", "weight": 0.0199, "shares": 100, "marketValue": 20000 }],
    "note": "derived from 3 paper fills as of 2026-03-03 (2 open positions, no warnings); pricing=asof; data_snapshot=2026-03-03#3f9a1c0e7b22; lateIngested=0",
    "createdAt": "…" },
  "created": false,
  "derived": { "positions": [ … ], "cash": 885985, "nav": 1004985, "warnings": [] },
  "warnings": [],
  "pricing": "asof",
  "pit": { "asOf": "2026-03-03", "snapshot": true, "lateIngested": 0 }
}
```

非 PIT 示例（无快照）：

```json
{
  "warnings": [
    "无 2026-03-04 的 as-of 快照：无法证明当日数据覆盖，本次定价按非 PIT 处理（pricing=asof）。"
  ],
  "pricing": "asof",
  "pit": { "asOf": "2026-03-04", "snapshot": false, "lateIngested": 0 }
}
```

`derived` 是**推导结果**，保留 `marketValue: null` / `weight: null`，让调用方分得清
「未知」与「0」；`snapshot` 是**落库形态**，未知字段直接省略。

- `derived.warnings` 只含**成交回放**的结构化 warning（`oversell` / `negative_cash` /
  `missing_price` / `invalid_fill`）。
- 顶层 `warnings` 是**全部** warning（回放 + 定价证据 `no_snapshot` / `uncovered_symbol` /
  `late_ingested`）的 `message` 扁平数组，供前端直接展示；是否「非 PIT」看这里。
- `pricing` 说明本次定价来自哪种读法；`pit` 仅在 `asof` 且实际读了库时出现，
  `snapshot` 与 `lateIngested` 是 §三.4 规则的两个输入。

审计：每次成功 derive 追加 `portfolio.derive`（`entity: "portfolio"`，`entityId = snapshot.id`，
payload 含 `accountId / asOf / name / created / pricing / pit? / nav / cash / positions / warnings`）。

## 五、现金 / 成本价 / 费用口径

- **初始现金**：`paper_accounts.initial_capital`（账户基线，不随 NAV 覆盖）。
- **买入**：`cash -= notional + fee`；**卖出**：`cash += notional - fee`。
  `fee` 语义 = 佣金 + 滑点，**买卖两侧都从现金扣**；无 fee 视为 0。
- **不设 avg cost**：快照按**收盘价 mark-to-market**，不用成本价估值；成本价只影响
  已实现/未实现盈亏的拆分，本轮不在快照里单列。换句话说：
  `nav = cash + Σ(shares × close)`，与「加权成本 × shares」无关。
- **权重是 NAV 占比**：`weight = marketValue / nav`；现金占比 = `1 − Σweight`。
  由于只算已定价标的的权重、且要求全部持仓有价，缺价时权重整组省略。
- **与 `paper_nav` 的关系**：
  - 组合快照的 `nav` **以本模块的推导计算为准**：只由 `paper_fills + 收盘价` 决定
    （`cash + Σ已知 marketValue`），可重放、可核对；
  - `paper_nav`（GATE 02/03 证据）仍由运营/执行模块按日**独立记录**，
    `nav = cash + positionsValue`，可以包含人工口径（如未平仓浮动、费用摊销）；
  - 两者**不互相覆盖、允许存在差异**，以哪条为准由调用方决定：
    GATE 用 `paper_nav`，组合风控/`portfolioManager` 用快照。
  - 若同一天既有手工快照又有推导快照，`(asOf, name)` 唯一：推导会**覆盖同名的当天行**
    （`name` 默认 `paper:<id>`，与手工 `main` 不冲突）。所以不要把手工快照也命名成
    `paper:<id>`，否则重算会覆盖人工修正。

### 5.1 仓储写入侧的一处放宽（`PortfolioPositionWrite`）

`portfolio_snapshots.positions` 的读取类型 `PortfolioPosition` 仍是 `weight: number` 必填
（人工快照必须给权重）；但**写入**侧新增 `PortfolioPositionWrite`（`weight?`，要求
`weight`/`shares`/`marketValue` 至少有一个），只有推导快照会在缺价时省略 `weight`。
读取方必须把「缺 `weight`」理解为**不可计算**，不能当成 0 权重。`normalizePositions`
仍做 symbol 大写、去重、数值区间校验。

HTTP 手工写入口（`POST /api/v1/portfolio/snapshots`）**没有放宽**：body 用
`PortfolioPositionBodySchema`，`weight` 必填——人工快照没有成交账本兜底，缺权重就不可用。

## 六、测试

`apps/api/src/services/__tests__/portfolio-derive.test.ts`（**44** 条，内存 SQLite + 纯函数，不联网）：

- 纯函数 **9**：买→卖部分持仓与 fee 现金、乱序 fill 排序、超卖记 error 且跳过、
  缺价 `marketValue/weight=null` 且 nav 只加已知值、部分定价时权重整组 null、
  清仓后不留行、负现金 warning、symbol 归一化 + 非正价格忽略、非法初始资金抛错。
- `latest` 价格读取 **4**：asOf 前最近收盘（跨日）、asOf 之后的价格不可用、空 basket 返回空 Map、
  **会用到事后摄入的 bar**（证明它不看 `ingested_at`）。
- `asof` 价格读取 **5**（`loadAsOfClosePrices`）：排除事后摄入行并取边界前最近收盘 + 回传当日
  `data_snapshot`（asOf / universeHash / barCount）与 `lateIngested`、无快照日 `snapshot=null`
  且 `lateIngested` 不变、空 basket 不取价但仍指明当日快照、仓储 `getAsOfClosePrices` 回传 bar 日期、
  `isPointInTime` 判定规则（快照 **且** 无事后摄入）。
- 服务 **13**：推导 + 写 `paper:<id>` + 同日幂等（`created=false`、id/createdAt 不变）、
  读回 `getLatestPortfolioSnapshot("paper:<id>")`、缺价时落库省略 `weight` 且 note 含 warning、
  全清仓为纯现金、显式 `name`/`prices`（无 `pit`、note 标注 explicit）、
  **默认 `pricing=asof`：有快照 + 全部按时摄入 → `pit.snapshot=true`、`lateIngested=0`、
  warnings 无「非 PIT」、note 含 `pricing=asof` / `data_snapshot=…` / `lateIngested=0`**、
  **无快照 → `no_snapshot` warning 含「非 PIT」**、
  **事后摄入行被排除（取 10 而非 12）且 `pit.lateIngested=1`、有快照仍判非 PIT**、
  **快照未覆盖的 symbol 记 `uncovered_symbol`（不单独翻转判定）**、
  **`pricing=latest` 保持旧行为（取 12）、无 `pit`**、404、无成交 400、负现金 400、非法 asOf 400。
- API **13**：201/200 幂等（响应含 `pricing=asof` 与 `pit`）、**`pricing=latest` 省略 `pit`**、
  **无快照日经 HTTP 返回含「非 PIT」的 warnings 与 `pit`**、空 body 默认今天、
  审计 `portfolio.derive`（两次、created 各一、payload 含 `pricing` 与 `pit`）、
  404、无成交 400、资金非法 400、超卖被跳过并报 error、
  body 校验 400（非法日期 / 空 name / 未知 `pricing`）、非 UUID 400、未登录 401、
  OpenAPI 存在且请求/响应契约含 `pricing` 与 `pit`。

PIT 用例的数据夹具：三个标的的日线都**在各自 bar 当日摄入**，所以 as-of 取价与 `latest`
得到相同的 mark；`000001.SZ` 另有一根 `ts=2026-03-03` 但 `ingested_at=2026-12-01` 的 bar，
是 as-of 读法必须排除、PIT 判定必须拒绝 bless 的那类行。`data_snapshot` 只冻结 `2026-03-03`
（universe = 三个标的），`2026-03-04` 历史相同但无快照，于是同一批数据同时证明两种判定。

验收命令（全绿）：

```powershell
pnpm --filter @epoch/db typecheck   # 0 error
pnpm --filter @epoch/api typecheck  # 0 error
pnpm --filter @epoch/api test       # 322 passed（R28 开始基线 309，+13；并行成员的测试另计）
pnpm typecheck                      # 全仓 0 error
```

## 七、后续

1. **接真实成交/滑点**：当前 `paper_fills.notional` 允许显式给出成交额，推导已支持；
   接入执行模块后只需把真实成交（含滑点）写进同一账本，无需再改推导逻辑。
2. **成本价与已实现盈亏**：在 `DerivedPosition` 上扩展 `averageCost` / `realizedPnl`
   （纯函数内部加权平均），供复盘与换手分析；快照仍只存市值口径。
3. ~~**PIT 严谨版**~~：R28 已落地为默认 `pricing=asof`（§三.4、§八）。剩余缺口：
   `pit` 只证明**本库**的摄入时间与快照覆盖，不改变上游供应商追溯复权的风险——
   与 validate 一样，上游能力（`DATA_PROVIDER`）仍由 `resolveDataQuality` 单独声明。
4. **组合时间序列**：`GET /api/v1/portfolio/snapshots?from=&to=&name=paper:<id>` 已有列表读法，
   可再加「持仓变化/换手」视图。
5. **把推导摘要写进 team run 结果**：让「这一轮 PM 用的是哪条推导（几笔成交、几笔 warning、
   是否 PIT）」随 run 落库，闭环证据链。

## 八、PIT 判定与 validate asOf 的一致性

|                | `POST /research/validate`（`asOf` 模式）                                                      | `derive-portfolio`（`pricing=asof`）                                  |
| -------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 取价/取数      | `getCandles({ instrumentId, interval: "1d", asOf })`：`ts ≤ 边界` **且** `ingested_at ≤ 边界` | `getAsOfClosePrices({ symbols, asOf })`：同一规则，按 basket 一条 SQL |
| 事后摄入计数   | `countLateIngestedCandles`（单标的）：`ts ≤ 边界` 且 `ingested_at > 边界`                     | `countLateIngestedCandlesBySymbols`（按 basket）：同一条件            |
| 当日快照       | `getSnapshotByAsOf(db, asOf)`                                                                 | `getSnapshotByAsOf(db, asOf)`（同一函数）                             |
| 判定           | `pointInTime = snapshot !== null && lateBars === 0`                                           | `isPointInTime(pit) = pit.snapshot && pit.lateIngested === 0`         |
| 无快照         | warning「无 … 的 as-of 快照 … 按非 PIT 处理（fail-closed）」                                  | `no_snapshot`：同一措辞                                               |
| 快照未覆盖标的 | warning（不翻转布尔值）                                                                       | `uncovered_symbol`：不翻转判定                                        |
| 事后摄入       | warning「窗口内有 N 根日线在 … 收盘后才摄入 … 按非 PIT 处理」                                 | `late_ingested`：同一措辞                                             |
| 边界来源       | `resolveAsOfBoundary(asOf)`（`23:59:59.999Z`，日粒度）                                        | 同一函数，不另写日期逻辑                                              |

两者的差别只在**证据出口**：validate 把结论写进 `report.dataQuality.pointInTime` 并让
GATE 01 的「数据 PIT」检查失败；derive 把它写进 `pit` / `warnings` / `snapshot.note`，
**不**拒绝写入——组合快照是账本记账的产物，非 PIT 时照样落库，但读它的人一定看得到「非 PIT」。
