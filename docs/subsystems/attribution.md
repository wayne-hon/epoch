# 归因接真实数据（P3 / M29）

> 范围：`apps/api/src/services/analytics.ts`、`apps/api/src/routes/analytics.ts`、
> `apps/api/src/contracts/analytics.ts`；文档：`docs/subsystems/attribution-wiring.md`。
>
> 目标：把 `packages/quant/src/attribution.ts` 里三个纯函数中的
> `brinsonAttribution` 与 `alphaDecay` 接到库里的真实证据上，形成两个只读端点，
> 并明确"能算到什么程度 / 哪里算不了不编造"。

## 一、结论先行

| 项       | 结论                                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 端点     | `GET /api/v1/analytics/attribution`、`GET /api/v1/analytics/alpha-decay`                                                           |
| 数据源   | `paper_nav`（账户日净值）、`portfolio_snapshots`（最新持仓书）、`candles`（个券/基准日线）、`instruments`（`asset_class='index'`） |
| 归因口径 | **近似 Brinson（个券级 + 基准等权代理）**，不是标准行业 Brinson；响应 `method.approximate=true` + `caveats` 明示                   |
| 失败语义 | 证据不足 → HTTP 200 + `status:"unavailable"` + `note`；账户不存在 → 404；参数非法 → 400；未登录（配置了 auth）→ 401                |
| 对账     | 完整归因给出 `residual`/`consistent`；缺权重或缺价格时 `residual`、`consistent` 置 `null`（部分分解不对账到净值）                  |
| 单位     | 全部为小数（`0.05` = 5%），与 quant 层一致；缺失值一律 `null`，不写 0                                                              |

## 二、契约

统一响应封套：

```jsonc
{ "status": "ok" | "unavailable", "data": { ... }?, "note": "...", "warnings": ["..."] }
```

`unavailable` 表示"证据不在"而非"收益为 0"；`data` 只在 `ok` 时出现。
两个端点相互独立：缺基准只影响归因，不会让 Alpha 衰减不可用。

### 2.1 `GET /api/v1/analytics/attribution`

查询参数：

| 参数        | 类型        | 默认        | 说明                                                 |
| ----------- | ----------- | ----------- | ---------------------------------------------------- |
| `accountId` | uuid        | 必填        | paper 账户                                           |
| `benchmark` | string      | `000300.SH` | 基准指数代码，必须 `instruments.asset_class='index'` |
| `days`      | int 20..250 | 60          | 取最近 N 个日净值观测作区间（首→尾）                 |

`data` 关键字段（全部为小数）：

```jsonc
{
  "accountId": "...",
  "benchmark": { "symbol": "000300.SH", "name": "沪深300", "instrumentId": "...",
                 "startDate": "2026-09-01", "endDate": "2026-09-20" },
  "days": 60,
  "window": { "from": "2026-09-01", "to": "2026-09-20", "observations": 20 },
  "snapshot": { "name": "paper:<id>", "asOf": "2026-09-20", "nav": 1130000,
                "cash": 226000, "positions": 2, "source": "account" },
  "portfolioReturn": 0.13,          // 来自 paper_nav 首尾净值
  "benchmarkReturn": 0.05,          // 来自 candles 指数日线
  "activeReturn": 0.08,
  "segmentPortfolioReturn": 0.13,   // Σ wp·rp，分解自己的 Rp，用于对账
  "allocation": -0.01, "selection": 0.075, "interaction": 0.015,
  "residual": 0.0,                  // activeReturn − 三项之和
  "consistent": true,               // |residual| ≤ 1bp
  "coverage": { "positions": 2, "priced": 2, "missingPrices": [],
                "unknownWeights": [], "coveredWeight": 0.8, "cashWeight": 0.2 },
  "method": { "approximate": true, "label": "holdings-based-approximate-brinson",
              "segmentLevel": "symbol", "benchmarkWeightModel": "equal-weight-proxy",
              "benchmarkReturnModel": "index-period-return", "caveats": ["..."] },
  "segments": [ { "name": "600519.SH", "kind": "position", "portfolioWeight": 0.6,
                  "benchmarkWeight": 0.5, "portfolioReturn": 0.2, "benchmarkReturn": 0.05,
                  "allocation": 0.005, "selection": 0.075, "interaction": 0.015,
                  "total": 0.095 }, ... ]
}
```

### 2.2 `GET /api/v1/analytics/alpha-decay`

查询参数：`accountId`（uuid，必填）、`window`（int 20..250，默认 60）。

`data`：`window`、`lookback`（20 日滚动子窗口）、`annualization`（252）、
`navObservations`、`returnObservations`、`rollingObservations`、
`currentSharpe`/`referenceSharpe`/`ratio`、`decayStatus`（`ok`/`decay`/`halt`）、
`action`（`keep`/`deweight`/`downgrade`）、`sufficient`、`thresholds`
（`window`/`decayRatio=0.5`/`haltRatio=0.3`）、`reasons`、`rollingSharpe`（整条序列）。

## 三、数据流

```
paper_nav（最近 days 条，升序） ─┐
                               ├─→ 区间收益 Rp = nav_end/nav_start − 1
portfolio_snapshots（最新 book）┘        │
        │ 持仓权重（weight，缺省用 marketValue/nav）                   │
        ▼                                                             ▼
candles（个券 1d，窗口起/止"当日或之前最近收盘"）──→ 段收益 rp_i   brinsonAttribution
candles（基准 1d，同上）──────────────────────→ 基准收益 rb     → allocation/selection/interaction
instruments（asset_class='index' 校验）                              │
        └──────────────────────────────────────────────→ residual/consistent
paper_nav 日收益 → 20 日滚动年化 Sharpe（√252）→ alphaDecay → ok/decay/halt
```

要点：

- **账户专属 book 优先**：归因先找 `paper:<accountId>`（`portfolio-derive` 的派生命名），
  找不到才回退到"全局最新 book"，并在 `warnings` 写明回退（`snapshot.source="latest"`）。
  绝不静默把另一个账户的书当成自己的。
- **价格取"当日或之前最近收盘"**：跨周末/节假日仍可算，同时把实际用到的日期
  （`benchmark.startDate/endDate`、逐段 `warnings`）写出来，避免把假日算成缺失。
- **权重只来自快照**：组合权重取最新快照的目标权重，不是区间期初权重；快照日期
  早于/晚于净值区间时告警。权重漂移会进入 `residual`，不会被藏起来。

## 四、近似 Brinson 的口径与局限（重要）

库里**没有指数成分股权重，也没有行业分类/板块收益序列**，所以这里只能做
"持仓级近似"，不能声称标准 Brinson：

1. **基准权重 = 等权代理**：参与分解的每个持仓 `benchmarkWeight = 1/N`，现金段为 0。
   （基准 1× 权重被这些持仓填满；没有成分数据可用。）
2. **基准段收益 = 指数区间收益**：所有持仓段的 `benchmarkReturn` 统一取
   `000300.SH` 的窗口收益，不构造个股基准或板块收益。
3. **个券级、无行业**：segment 以个股为单位，`segmentLevel="symbol"`；
   行业/板块归因等真实行业分类接入后再做。
4. **现金单列**：`CASH` 段 `portfolioWeight = cash/nav`、`benchmarkWeight = 0`，
   因此 `allocation` 在完全投资前主要体现现金拖累。
5. **恒等式仍成立**：三项之和 = `Σ wp·rp − Rb`（纯函数保证），
   `residual = 净值区间收益 − Rb − 三项之和 = 净值收益 − Σ wp·rp`，
   衡量"快照权重/价格能否重现净值走势"。`|residual| ≤ 1e-4`（1bp）记为 `consistent`。

用公式表达（N 个可定价持仓，c 为现金权重）：

```
Rb = 指数窗口收益
wp_i, rp_i = 持仓权重、窗口收益（candles 起止收盘）
wb_i = 1/N, rb_i = Rb
allocation  = Σ(wp_i − wb_i)·Rb + (c − 0)·0 = (Σwp_i − 1)·Rb   // 现金拖累
selection   = Σ wb_i·(rp_i − Rb) = mean(rp_i) − Rb
interaction = Σ(wp_i − wb_i)·(rp_i − Rb)
residual    = (Rp_nav − Rb) − (allocation + selection + interaction) = Rp_nav − Σ wp_i·rp_i
```

> 结论：**不要**把 `allocation` 解读成"行业配置能力"，也不要和标准 Brinson 报表对比。
> 它衡量的是相对等权代理基准的配置偏离（含现金）；真实的行业/个股拆解需要
> 成分股权重 + 行业分类，见第七节。

## 五、失败语义（不编造清单）

| 情形                                                | 结果                                                                                                |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 账户不存在                                          | HTTP 404 `NOT_FOUND`                                                                                |
| 参数非法（非 uuid、days/window 越界、benchmark 空） | HTTP 400 `VALIDATION_ERROR`                                                                         |
| 配置了 auth 且无会话                                | HTTP 401 `UNAUTHORIZED`（读归因视为特权，与 `/api/v1/audit` 一致；`auth:null` 的本地/测试模式放行） |
| 净值观测 < 20                                       | 200 + `unavailable`，note 说明"证据不足"，**不返回 0%**                                             |
| 无组合快照（`paper:<id>` 与全局都没有）             | 200 + `unavailable`                                                                                 |
| 快照无持仓（纯现金）                                | 200 + `unavailable`（没有可归因的持仓收益）                                                         |
| 基准未注册 / 资产类别不是 `index` / 区间无日线      | 200 + `unavailable`，note 指出具体原因                                                              |
| 部分持仓缺权重或缺价格                              | 仍为 `ok`，但跳过该持仓（`coverage`/`warnings` 列明），`residual`/`consistent = null`               |
| 全部持仓都定不了价/权                               | 200 + `unavailable`                                                                                 |
| 净值序列含非正/非有限值                             | Alpha 端点 `unavailable`；归因首尾净值非正 → `unavailable`                                          |
| 滚动样本 < window                                   | Alpha 端点仍 `ok`，`sufficient:false` + note（短样本不是健康证据）                                  |

## 六、测试

`apps/api/src/services/__tests__/analytics.test.ts`（23 条，内存 SQLite + fake 数据）：

- 归因：正常归因（**三项之和 = 超额收益**，`residual≈0`、`consistent=true`）、
  缺基准（未注册 / 非 index）、缺净值（<20）、缺持仓（空 book）、
  部分持仓缺价/缺权（`residual=null`）、回退最新 book（告警 + `consistent=false`）、
  未知账户返回 `null`、`method` 近似标注、`warnings=[]`。
- Alpha 衰减：`ok` / `decay` / `halt` 三档、`sufficient`、阈值、缺净值不可用。
- HTTP：200（ok / unavailable）、400（多组非法 query）、404（未知账户）、
  401（配置 auth 无会话）、OpenAPI 两个路径注册。

## 七、后续（真实行业分类接入）

1. **指数成分权重**：引入 `index_constituents`（指数、日期、成分、权重），
   `benchmarkWeight` 改为真实成分权重（或市值权重），才能得到标准 allocation。
2. **行业分类**：给 `instruments.sector` 补齐全市场分类（当前仅少量标的有值），
   归因从 `segmentLevel:"symbol"` 升级为 `"sector"`，并接入申万/中信一级行业收益。
3. **区间期初权重**：用快照历史/成交回放取区间起点权重，减少权重漂移对 `residual` 的噪声。
4. **定时归因报表**：按日跑 `computeAttribution`/`computeAlphaDecay` 落表 + 页面展示；
   本轮只提供按需只读端点。
5. **回测-实盘偏差**：`backtestLiveDrift` 仍无数据源（回测曲线 vs 实盘四块成本），
   待 TCA/回测曲线接线后另开端点。

## 八、复现

```bash
# 服务（已有 dev API）
curl -s "http://127.0.0.1:4000/api/v1/analytics/attribution?accountId=<uuid>&benchmark=000300.SH&days=60" -b cookies.txt
curl -s "http://127.0.0.1:4000/api/v1/analytics/alpha-decay?accountId=<uuid>&window=60" -b cookies.txt
```

单测/类型：

```bash
pnpm --filter @epoch/api typecheck
pnpm --filter @epoch/api test
pnpm typecheck
```
