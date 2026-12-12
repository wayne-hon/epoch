# 市场驾驶舱：行业 treemap、批量 sparkline 与全市场行业地图

> 状态：现行 | 相关代码：`apps/api/src/routes/market.ts`、`apps/api/src/contracts/market.ts`、`apps/api/src/services/market-board.ts`、`apps/api/src/services/market-map.ts`、`apps/api/src/services/__tests__/{market-board,market-map}.test.ts`、`packages/db/src/scripts/{sync-industries.ts,industries/}`

驾驶舱在后端需要三块数据：一块可以按行业铺开的 treemap、一批内联迷你走势图，以及一张按申万一级行业分组的全市场地图。三个接口都挂在 `market` 路由组下：

| 接口                           | 用途                             | 数据来源                                                    | 缓存 / `Cache-Control`            |
| ------------------------------ | -------------------------------- | ----------------------------------------------------------- | --------------------------------- |
| `GET /api/v1/market/treemap`   | 行业 treemap（实时优先，可回退） | `quote.batch.cn` + `index.quote.cn` + `equity.pool.cn` + DB | 服务端 2s / `public, max-age=2`   |
| `GET /api/v1/market/sparkline` | 批量日线收盘走势                 | 仅 DB `candles`（无外呼）                                   | 服务端 60s / `public, max-age=60` |
| `GET /api/v1/market/map`       | 全市场行业地图与市场宽度         | 仅 DB `candles` + `instrument_industries`（无外呼）         | 服务端 60s / `public, max-age=60` |

接口层能力与供应商选择规则见 [接口层](../design/interface-layer.md) 与 [供应商抽象](../design/vendor-abstraction.md)；本文件只描述这几个接口自己的组装、降级与字段语义。

## 一、treemap

### 1.1 universe：标的从哪里来

`universe` 三选一，默认 `watchlist`：

| `universe`  | 选股规则                                                                                                                                                                      | 上限 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `watchlist` | 已登录用户用自己的自选列表（`getUserWatchlists`，多个列表按创建顺序合并去重）；未登录用精选自选（`getFeaturedWatchlist(db, "cn")`）；都为空时回退市场模块的 `featuredSymbols` | 60   |
| `pools`     | 依次读取 `limit_up`（`ztgc`）、`strong`（`qsgc`）、`broken`（`zbgc`）三池，按该顺序去重                                                                                       | 40   |
| `index`     | 市场模块的 `indexSymbols`（cn 当前 3 个；上限 5）                                                                                                                             | 5    |

- 已登录用户的 treemap 缓存键带 `userId`（`market:treemap:cn:<universe>:<limit>:<userId>`），不会把某个用户的自选结果发给另一个用户。

- 只有能在本地被渲染的代码才会进入实时请求：标的必须在 `instruments` 里有行（`symbol`/`name`/`sector`），或由股池行提供了厂商名称。否则既没有名字也没有行业，不得伪造，直接计入 `skipped`。
- 股池里出现未入库的代码时，允许用池行给的 `name` + `其他` 行业 + 实时报价成块；该类标的不参与“回退到 DB 摘要”，因为本地没有它的日线。
- 股池读取失败（缺 licence、上游错误、payload 不合法）只降级不报错：其余池照常使用，`note` 说明哪一池不可用；全部池都不可用时返回 `status: "unavailable"`。

### 1.2 实时批量与指数

- 个股走接口层能力 `quote.batch.cn`（当前必盈 `cn.quote.batch_biying`）：**一次上游请求最多 20 个代码，单次 treemap 最多 3 批**，因此 watchlist 侧上限 60、pools 侧上限 40（2 批）。不按单标的拆请求——厂商按「一次调用」计额度，拆批只会放大成本。
- 指数走 `index.quote.cn`：该能力没有批量上游，按指数逐个请求。指数报价**必须带厂商打印时钟**才算是实时；没有时钟的行无法确定新鲜度，按“无实时数据”处理并回退 DB 摘要（不伪造时间戳）。
- 每一批/每个标的的失败都是局部的：失败批次不产生实时块，对应标的回退存储日线，不会让整个请求 5xx。

### 1.3 分组与权重

- `sector` 直接取 `instruments.sector`；为空/缺失一律归入「其他」。指数标的通常没有行业，因此也落在「其他」，由 `isIndex` 区分。
- `weight`（矩形面积）= 该报价的成交额（`amount`，元）；报价源没有成交额时（例如 DB 回退）退化为 `abs(changePercent)`。两种口径不会在同一节点内混合，`amount` 字段是否存在即口径证据。
- 节点先按 `weight` 降序（同权重按 `symbol` 升序，保证稳定），截断到 `limit`（默认 60，上限 120），再按行业分组；组内按 `weight` 降序，组间按组内权重合计降序。
- 分组结果是布局就绪的：`groups[].weight` 即该组的矩形总面积，前端无需再自行求和。

### 1.4 实时失败回退语义（不伪造）

`data.source` 与 `data.asOf` 一起构成新鲜度声明：

| 情况                     | `source` | `asOf`                                                      | 节点标记                  |
| ------------------------ | -------- | ----------------------------------------------------------- | ------------------------- |
| 至少一个块由实时打印支撑 | `live`   | 最新**行情打印时刻**（归一化为 ISO-8601 UTC，不是请求时间） | 回退的块带 `cached: true` |
| 全部块都来自存储日线     | `cached` | 库内最新一根日线的日期（**实际数据日期**）                  | 全部带 `cached: true`     |

- 回退值来自 `listInstrumentSummaries` 的 `quote`：价格=最新收盘，`changePercent`=最近两根收盘算出的涨跌幅，`updatedAt`=该根日线的时刻。完全没有日线（价格 ≤ 0 或 sparkline 为空）的标的不成块，计入 `skipped`——不输出 0 涨跌的假矩形。
- 部分回退时 `data.note` 写明「N of M tile(s) fell back to stored daily closes (data through YYYY-MM-DD)」；全部回退时顶层 `note` 同样给出 `source: "cached"` 的原因与数据日期；`skipped` 计数附在 `note` 中。
- 任何情况下都不会出现「请求时刻冒充行情时刻」或「缺数据填 0」这两种伪数据。

### 1.5 字段

`MarketTreemapBlock = { status: "ok" | "unavailable", data?, note? }`（HTTP 始终 200；非法参数才是 400）。

`data`：

| 字段       | 类型                            | 说明                                              |
| ---------- | ------------------------------- | ------------------------------------------------- |
| `asOf`     | ISO-8601 datetime               | 见 1.4：实时=打印时刻，回退=实际数据日期          |
| `universe` | `watchlist \| pools \| index`   | 回显实际使用的口径                                |
| `source`   | `live \| cached`                | 见 1.4                                            |
| `groups`   | `{ sector, weight, nodes[] }[]` | 按行业分组、按权重排序                            |
| `skipped`  | `number?`                       | 既无实时报价也无存储日线的请求代码数，为 0 时省略 |
| `note`     | `string?`                       | 部分回退说明（含数据日期）                        |

`nodes[]`：`symbol`、`name`、`sector`（缺失为「其他」）、`price`、`changePercent`（比率口径，`0.1004` = +10.04%）、`amount?`（元）、`weight`、`isIndex?`（指数节点为 `true`）、`cached?`（该块是存储日线时为 `true`）。

`status: "unavailable"`（附 `note`）表示连一个可渲染块都没有（例如三池全部不可用、或精选列表与库内标的全不重合），响应封装仍为 200。

### 1.6 参数校验（统一 400 信封）

- `universe` 只接受 `watchlist` / `pools` / `index`；
- `limit` 为 1–120 的整数，默认 60。

## 二、sparkline

纯存储读：不调用任何数据源，因此缺 licence / 上游故障都不影响它。

- `symbols`：1–50 个平台代码，逗号分隔；自动 trim、转大写、按输入顺序去重；空项（如尾逗号）、非法字符、超过 50 个都是 400。
- `points`：1–60，默认 40；取每个标的**最近** N 根日线收盘（由旧到新），不足 N 根时返回已有的全部。
- 逐标的从 `candles`（`interval = "1d"`）读取；标的先用一次目录查询解析成 instrument id，再按请求顺序读，因此 `series` 顺序等于请求顺序，前端追加标的时其它线不会跳动。
- 已知标的但库里没有任何日线，或代码不在 `instruments` 中，都进入 `data.missing`（不会返回空 `closes` 数组）；全部缺失时 `status: "unavailable"` + `note`。

`MarketSparklineBlock = { status: "ok" | "unavailable", data?, note? }`：

| 字段            | 类型        | 说明                                                                            |
| --------------- | ----------- | ------------------------------------------------------------------------------- |
| `data.series[]` | array       | `{ symbol, closes: number[], from, to }`；`from`/`to` 为首/末根 K 线的 ISO 时刻 |
| `data.missing`  | `string[]?` | 没有存量日线的请求代码（不重复、保持请求顺序）                                  |
| `note`          | `string?`   | 部分缺失的说明                                                                  |

## 三、全市场行业地图（`GET /api/v1/market/map`）

收盘后的行业地图：**只读存储，不调用任何数据源**。它回答「今天每个行业整体涨跌如何、宽度如何、各行业谁最强」，而不是「现在报价多少」。

### 3.1 节点从哪里来

- `universe` 只接受 `cn`（默认也是 `cn`）；其它值走统一的 400 信封，不会悄悄换市场。
- 节点 = `instruments.market = "cn"` 且**有最近两根可用日线**（两根收盘都 > 0）的标的。`price` = 最新收盘，`changePercent` = 最新两根收盘算出的比率（`0.1004` = +10.04%）。
- 只有一根日线算不出涨跌幅、一根都没有的是无价可画，都计入顶层 `note` 的「N cn instrument(s) had fewer than two usable daily closes」，**绝不填 0 涨跌**。
- 行业取 `instrument_industries.industry`（由 `db:sync-industries` 落库，见第四节）；没有行业行的标的——包括指数/ETF，以及厂商分类未覆盖的个股——归「其他」，`note` 同时说明有多少节点落在「其他」。
- 地图不区分资产类别：`instruments` 里的 cn 指数/ETF 也是节点（只是落在「其他」）；这是**每个 instrument** 的字面口径，前端要过滤时自行按 `symbol` 判断。

### 3.2 分组、加权与龙头

- `groups[]`：按行业分组，组内节点按 `changePercent` 降序（同值按 `symbol` 升序）；组间先按节点数降序、再按组涨跌幅降序、最后按行业名。
- 组涨跌幅 = **成交量（股）加权**平均：`Σ(changePercent × 最新一根日线 volume) / Σvolume`。日线里没有成交额，用成交量是存储数据能证明的口径；全组都没有可用成交量时退化为等权平均。因此节点的 `amount` 目前**从不输出**（契约里保留字段是给未来有成交额的来源，不拿 `volume × close` 之类的近似冒充）。
- `industries[]` 与 `groups[]` 同序，带 `nodes` 数与该组 `leader`（组内 `changePercent` 最高的节点）。
- `asOf` 是**最新一根已存储日线的数据日期**（`YYYY-MM-DD`），不是请求时刻；`source` 恒为 `stored`。

### 3.3 市场宽度（可执行分桶）

`breadth.bins` 是涨跌幅百分比的九桶**分区**（`p = changePercent × 100`，无重叠、无缝隙，顺序即 wire 顺序）：

| 桶      | 判定                     |
| ------- | ------------------------ |
| `≤-7`   | `p ≤ -7`                 |
| `-7~-5` | `-7 < p ≤ -5`            |
| `-5~-3` | `-5 < p ≤ -3`            |
| `-3~-1` | `-3 < p ≤ -1`            |
| `-1~1`  | `-1 < p < 1`（平盘区间） |
| `1~3`   | `1 ≤ p < 3`              |
| `3~5`   | `3 ≤ p < 5`              |
| `5~7`   | `5 ≤ p < 7`              |
| `≥7`    | `p ≥ 7`                  |

`up` / `down` / `flat` 按涨跌幅符号统计（`> 0` / `< 0` / `= 0`），三者之和与九桶计数之和都等于 `total`（地图节点数）。

### 3.4 字段与降级

`MarketMapBlock = { status: "ok" | "unavailable", data?, note? }`（HTTP 始终 200；非法 `universe` 才是 400）。

| 字段                | 类型                                         | 说明                                       |
| ------------------- | -------------------------------------------- | ------------------------------------------ |
| `data.asOf`         | `YYYY-MM-DD`                                 | 最新一根已存储日线的数据日期               |
| `data.source`       | `"stored"`                                   | 纯存储读，永远不是实时行情                 |
| `data.groups[]`     | `{ industry, changePercent, nodes[] }`       | 组涨跌幅为成交量加权平均                   |
| `data.breadth`      | `{ bins[9], up, down, flat }`                | 见 3.3                                     |
| `data.industries[]` | `{ industry, changePercent, nodes, leader }` | 与 `groups` 同序                           |
| `data.total`        | number                                       | 地图节点数（宽度分母）                     |
| `note`              | `string?`                                    | 被排除的标的数、落在「其他」的节点数等说明 |

库内完全没有可用日线时返回 200 + `status: "unavailable"` 与说明（提示先跑 ingest 与行业同步），不会返回空的 `ok`。服务端结果缓存 60s（`Cache-Control: public, max-age=60`）：同一页面的多次请求合并成一次 296 行的存储读。

## 四、行业分类同步（`pnpm db:sync-industries`）

行业地图的行业不是 `instruments.sector`，而是**外部权威分类** `instrument_industries`。该表由同步脚本写入：

1. 接口层能力 `equity.industry.cn`（当前必盈 `cn.sector.tree_biying`，`GET /hszg/list/{licence}`）读一次行业树；数据源层把 `parentName = "A股-申万行业"` 且 `isleaf: 1` 的根子节点派生成 **31 个申万一级行业**，并把厂商路径式名称去掉父级前缀（`A股-申万行业-煤炭` → `煤炭`）。空树、或树里没有申万一级行业（厂商根名漂移）都会让端点返回 `decode_error`，绝不清空行业表。
2. 逐个行业调接口层能力 `equity.industry.members.cn`（当前必盈 `cn.sector.members_biying`，`GET /hszg/gg/{sectorCode}/{licence}`）；`symbol` 由厂商的 `dm` + `jys` 拼成 `.SH/.SZ/.BJ`（`jys` 是交易所权威，不按代码前缀猜）。
3. 只把**本地 `instruments` 中已存在**的代码幂等 upsert 进 `instrument_industries`（`symbol` 主键；`source = "biying:hszg"`；`sub_industry` 暂为空——厂商成分接口不发布二级行业）。`--dry-run` 只统计不写库。

节奏与容错：行业请求严格串行、行业间隔 ≥500ms（接口层 host 规则对 `api.biyingapi.com` 另有 500ms 串行 + 抖动）；单个行业失败（上游错误、payload 不合法）只记录并在末尾汇总，不中断其余行业；行业树本身失败或没有任何本地标的命中时退出码 1。

参数：`--limit N`（只同步前 N 个行业，试跑）、`--dry-run`（不写库）、`--force`（绕过接口层 TTL 缓存强制实时读）。输出行以 `[industries] ` 开头，末尾给出 `covered/total` 覆盖率、行业组数、写入行数与失败清单。

当前实测（296 个 cn instrument）：31/31 行业成功、5,522 条成分、289 条本地命中、**覆盖率 289/296（97.6%）、27 个行业组**（4 个行业没有本地标的：美容护理、环保、社会服务、纺织服饰），耗时约 21s；重跑不增加行数。

## 五、边界与非目标

- treemap / sparkline 只读存储/实时快照，map 只读存储：**都不写库**；treemap 的 `weight` 只是矩形面积口径，不是市值，map 的成交量加权也不是成交额加权。
- 不回退到「用其它来源的涨跌幅冒充实时」：实时源不可用就明确写 `cached` 并给出实际数据日期；map 从不自称实时（`source` 恒为 `stored`）。
- 行业口径：treemap 用 `instruments.sector`（缺失归「其他」），map 用 `instrument_industries`（缺失归「其他」）；两者都不做分类之外的行业推断。
- 不提供逐块 sparkline（treemap 节点不内嵌走势），需要走势图时单独调用 `/api/v1/market/sparkline`。
- `instrument_industries` 是参考数据，不是行情：删除标的时不会自动级联删除行业行（同步只 upsert，不清理历史），查询侧以 `instruments` 为准。

## 六、市值口径与全市场快照（2026-12-07）

热力图最初按**成交额**（缺失则等权）定面积，因为本地日线只有成交量、没有市值。接入必盈的全市场快照后，面积改为**总市值**：一张市场地图回答的是"这块有多少市值、今天怎么动"，成交额回答的是"今天钱去了哪里"——两者都需要，但不该混在同一张图上。

### 6.1 数据源 `cn.quote.all_biying`（capability `quote.all.cn`）

| 项          | 值                                                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 上游        | `GET https://all.biyingapi.com/hsrl/real/all/{licence}`                                                                      |
| 实测        | HTTP 200、1.6 MB、**5,930 行**（2026-12-06）                                                                                 |
| 字段        | `dm` 代码、`p` 最新价、`pc` 涨跌幅(%)、`cje` 成交额(元)、`sz` **总市值(元)**、`lt` **流通市值(元)**、`yc` 前收、`t` 打印时间 |
| 单位换算    | `v` 是**万手** → ×1,000,000 股（厂商文档标"手"，实测 600519 `cje÷p≈5.72M` 股而 `v=5.75`，按"手"只有 575 股，不可能）         |
| 代码映射    | 该接口**没有 `jys` 列**，交易所由 6 位码推断：`600519→.SH`、`000001→.SZ`、`920826→.BJ`                                       |
| 缓存 / tier | 30s / `probation`；`sz`、`lt` 缺失时**省略不填 0**（0 市值会把方块压没）                                                     |

为什么需要它：本地 `instruments.shares_outstanding` 只有 **20/289** 有值，日线表没有成交额，两条路都算不出市值。

### 6.2 `GET /api/v1/market/map` 的新参数

| 参数       | 默认        | 说明                                                                                               |
| ---------- | ----------- | -------------------------------------------------------------------------------------------------- |
| `universe` | `cn`        | 只有 `cn`                                                                                          |
| `weight`   | `marketCap` | `marketCap` = 总市值（缺失退流通市值）；`amount` = 成交额。组加权均涨跌与 `weightBasis` 跟随该参数 |
| `limit`    | `300`       | 节点数 100–800；**breadth 永远是全市场口径**，不受 limit 影响                                      |

响应新增：`source: "live" | "stored"`、`weightBasis: "marketCap" | "amount" | "volume" | "equal"`、`covered`（已分类节点数）、`limit`、`updatedAt`（live 的快照打印时钟）；`nodes[]` 增加 `marketCap`、`floatMarketCap`。

数据路径：

1. **live**（优先）：全市场快照 + 本地 `instruments`/`instrument_industries` 命名与分类。快照里我们不认识的 5,600+ 只不画，但**计入 breadth 与 total**，所以市场宽度是真正的全市场（实测 5,580 只，覆盖 289 只）。
2. **stored**（回退）：最新两根日线收盘算涨跌幅，面积退化成交量，`weightBasis: "volume"` 如实标注。

### 6.3 页面分工

| 页面       | 口径                     | 说明                                                              |
| ---------- | ------------------------ | ----------------------------------------------------------------- |
| 首页 `/`   | **市值**                 | 面积 = 总市值，一屏不滚动；回答"市场结构与权重股今天怎么走"       |
| `/markets` | **市值 / 成交额 双 Tab** | 同一路由、同一批股票，只换面积口径；成交额 Tab 回答"今天钱在哪里" |

实测（2026-12-07）：

- 市值口径前 3 组：**银行**（建设银行 3.27 万亿）、**电子**、**非银金融** —— 符合 A 股权重结构；
- 成交额口径前 1 组：**电子**（东山精密居首）—— 符合当日资金热点；
- 首页 1920×1080 `scrollHeight == innerHeight`（一屏），313 个可点节点；`/markets` 双 Tab 各渲染 289 个节点、无 pageerror。

### 自选面板复用个股图表组件（2026-12-09）

「自选图和个股图长得不一样、还缺画线工具」的根因是两套组件：个股页是
`PricePanel`（分时/5日/日K/对比 + 指标 + 画线 + 筹码 + 统计条），自选面板是
精简的 `WatchlistChart`（只有 1D/1W 蜡烛）。两者各自演化，功能与默认页必然分叉。

现在自选面板直接渲染**同一个 `PricePanel`** 的 `compact` 变体：

| 能力                                                     | 个股页 | 自选面板（compact）                  |
| -------------------------------------------------------- | ------ | ------------------------------------ |
| 分时（当日）/ 日 K 页签                                  | 有     | 有（默认**当日**）                   |
| 5 日 / 对比                                              | 有     | 隐藏（1/4 屏放不下，不是另一套实现） |
| SMA 20/50/200                                            | 有     | 有                                   |
| 日 K 画线工具（趋势线/水平线/垂直线/矩形/斐波那契/清除） | 有     | 有                                   |
| 筹码峰 + 90%/70% 区间 + 统计条                           | 有     | 有                                   |
| 逐日筹码（点 K 线切日期）                                | 有     | 有                                   |

`WatchlistChart` 与它的筹码接线已删除；`ChartPanel` 只剩「标题 + 关闭 +
`<PricePanel compact />`」。两处「同规格」由此变成**结构上不可能不一致**。

**高度**：compact 要填满面板，但不能用图表自身高度去量容器（图表高度改变容器
高度 → ResizeObserver → 再改图表高度，实测触发 `Maximum update depth exceeded`）。
改为从**面板网格单元**（grid fr 决定，不受图表影响）量出后作为 `height` prop 传入。

**竞价数据（未完成，阻塞点已探明）**：

- 必盈 `/hsrl/zbjy` 逐笔接口已下线（实测 HTTP 502 `bypass miss; FastAPI removed`）；
- 腾讯分时 `web.ifzq.gtimg.cn/appstock/app/minute/query` 首行即 `0930`，**没有**
  09:15–09:25 竞价行；
- 东财 `push2his .../trends2` 按 `intraday.md` 实测**含 09:25 集合竞价行**（当前被
  解析器主动丢弃），但该主机此刻在本机不可达，无法实测验收。

计划：给 `IntradaySeries` 增加可选 `auction` 块（`open`/`close` 各
`{ time, price, volume, amount }`，量缺失就不填）；解析器保留 09:15–09:25 行
（收盘竞价取 15:00 成交价，量不可分时不伪造）。UI 在分时图顶部加「开盘竞价 /
尾盘竞价」一行；因为两处已共用组件，个股页与自选面板会同时拥有。
