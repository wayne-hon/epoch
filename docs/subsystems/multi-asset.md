# 多资产数据基础设施（基金 / 期货）

> 依据：[`ingest-multi-asset.ts`](../../packages/db/src/scripts/ingest-multi-asset.ts) · [`schemas.ts`](../../packages/core/src/schemas.ts)

本页记录 A股基金与期货从「注册表 → 标的入库 → 覆盖矩阵」的最小闭环，以及
2026-12-11 迁移事故后的数据恢复口径。

## 资产类别与端点

| 资产     | 端点 id                         | 能力                  | 供应商    | 说明                                                                                                  |
| -------- | ------------------------------- | --------------------- | --------- | ----------------------------------------------------------------------------------------------------- |
| 公募基金 | `cn.fund.universe_eastmoney`    | `fund.universe.cn`    | eastmoney | 东财 `fundcode_search.js`（JS 文本），一次返回约 3 万条；`read: response.text()` 后正则取 `var r=[…]` |
| 期货合约 | `cn.futures.universe_eastmoney` | `futures.universe.cn` | eastmoney | push2 `fs=m:113`，分页（pz≤100）；代码不含交易所前缀，暂统一 `exchange=CNF`                           |

两者都是 `probation` 档、免费供应商，经统一 datasource 治理层（host policy）发请求；
登记在 `packages/datasource/src/endpoints/index.ts` 与 `vendors.ts` 的能力注解里。

## 标的入库

```text
pnpm --filter @epoch/db ingest:multi-asset
```

- 基金：`<code>.OF`（`exchange=OF`, `assetClass=fund`, `board=基金类型`）；
- 期货：`<CODE>.CNF`（`exchange=CNF`, `assetClass=futures`, `board=continuous|contract`）；
- 幂等：按 symbol upsert，重复执行不会产生重复标的。

覆盖矩阵（`GET /api/v1/system/coverage`）读取库内存量，入库后自动反映：

| 市场   | 股票  | ETF | 基金   | 指数 | 期货 | 加密 | 外汇 |
| ------ | ----- | --- | ------ | ---- | ---- | ---- | ---- |
| cn     | 5,229 | 2   | 30,751 | 5    | 278  | –    | –    |
| hk     | 4     | –   | –      | 1    | –    | –    | –    |
| us     | 12    | 2   | –      | 1    | –    | –    | –    |
| crypto | –     | –   | –      | –    | –    | 2    | –    |

`gaps` 仅剩 `fx`（外汇）。

## 列表与筛选约束

基金（3 万+）与期货不进入 screener/列表的默认标的集：`listInstruments` 默认
`assetClass ∈ {equity, etf, index, crypto, fx}`，需要时显式传入 `assetClasses`。
否则每次列表都会扫 3.6 万行，把页面拖到多秒。

## 迁移与数据库注意事项

- 0017 迁移重建 `instruments` 表（新增 `fund`/`futures` CHECK），SQLite 的级联
  在迁移期间删除了 `candles` 与 `watchlist_items`；恢复方式：`db:seed` 重建演示
  标的与 candles，再重建 featured watchlists（删除 `watchlists` 行后重跑 seed）。
- API 默认 `DATABASE_URL=sqlite://.data/epoch.sqlite`，**相对于进程 cwd**。用
  `pnpm --filter @epoch/api start` 启动时 cwd 是 `apps/api`，会连到
  `apps/api/.data/epoch.sqlite`（残留演示库）。启动 API 必须显式指定：
  `DATABASE_URL=sqlite://D:/quanta/epoch/.data/epoch.sqlite`（或绝对路径）。
- 演示环境可用 `pnpm --filter @epoch/db seed:demo-candles` 给每个行业补最多 5 只
  标的的 **synthetic** 日线（仅演示，不代表真实行情），真实回填仍走
  `ingest:universe`。

## 界面入口

- **首页覆盖条**（仪表盘工具栏下方）：A股 / 美股 / 港股 / 加密 / 基金 / 期货的存量计数，
  链接到市场页与数据源覆盖矩阵；只读 `GET /api/v1/system/coverage`，失败时静默隐藏。
- **市场页目录**：资产筛选里的「基金 / 期货」走 `GET /api/v1/instruments/catalog`
  （无行情、分页、可搜索），显示「共 N 条，显示前 200」。
- **数据源页「按市场 / 资产注册」**：覆盖矩阵下方，按 `(market, asset)` 列出注册端点、
  供应商与 tier（`endpointGroups`，来自 capability 解析）。
