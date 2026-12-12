# 选股器（Screener）

> 范围：`apps/api/src/services/screener.ts`、`apps/api/src/routes/screener.ts`、`apps/api/src/contracts/screener.ts`、`apps/api/src/mcp/catalog.ts`（`screen_stocks`）；数据源依赖接口层能力 `quote.all.cn`（必盈 `hsrl/real/all`）与本地 `instruments` / `instrument_industries` / `candles`。

选股器是「一次请求回答一个条件组合命中哪些股票」的只读引擎：REST 是 `POST /api/v1/screener/query`，MCP 是 `screen_stocks`，两者调同一个 `queryScreener()`，行为与字段完全一致。它同时服务整页筛选（`universe: "cn"` 覆盖全市场）和个股列表内的局部筛选（`industry:<名>` / `watchlist`）。

## 一、结论 / 契约

| 项       | 结论                                                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 端点     | `POST /api/v1/screener/query`（`operationId: screenStocks`，tag `screener`）                                                                |
| MCP 工具 | `screen_stocks`，`effects: ["read", "external"]`                                                                                            |
| 数据源   | 优先接口层 `quote.all.cn`（一次全市场快照）；不可用时回退库内最新日线                                                                       |
| 缺失字段 | **缺失字段的行不参与该条件**（既不当 0，也不当命中）                                                                                        |
| 过滤语义 | 所有 `filters` 取 AND；`matched` 是满足全部条件的行数，`total` 是过滤前的宇宙规模，`limit` 只截断返回行                                     |
| 排序     | 可选；缺失排序值的行恒排最后，再按 `symbol` 升序；不传 `sort` 时按 `symbol` 升序                                                            |
| 降级     | 快照失败/为空 → `source: "stored"` + `fieldsAvailable` 如实缩小 + `note` 说明缺哪些字段；库也无数据才 `unavailable`                         |
| 缓存     | 响应头 `Cache-Control: no-store`（结果依赖请求体与登录态）；上游新鲜度由接口层 30s 快照缓存负责                                             |
| 校验     | 字段/算子为封闭枚举，未知字段、类型不匹配、`between` 缺 `value2`、`limit` 越界、非法 `universe` 都是共享 400 envelope（`VALIDATION_ERROR`） |

## 二、条件模型

请求体：

```jsonc
{
  "filters": [{ "field": "pe", "op": "lt", "value": 20 }],
  "sort": { "field": "marketCap", "dir": "desc" },
  "limit": 50, // 1-200，默认 50
  "universe": "cn" // "cn" | "industry:<名>" | "watchlist"，默认 "cn"
}
```

- `filters` 最多 20 条，全部取 AND；空数组合法（只做排序/截断/计账）。
- `op`：`gt` / `gte` / `lt` / `lte` / `between` / `eq` / `in` / `contains`。
  - 区间类算子只接受**数值字段**；`between` 是闭区间（`value ≤ x ≤ value2`），必须同时给数值 `value2`，且 `value ≤ value2`；
  - `eq`：数值字段给数字、文本字段给字符串；
  - `in`：非空数组，元素类型必须与字段一致（数值字段给数字数组）；
  - `contains`：只接受**文本字段**，大小写不敏感子串匹配（A 股代码/名称/行业/板块）；
  - `value2` 只允许与 `between` 同时出现，其余算子带上即 400。
- `sort.field` 用同一套字段白名单；`dir` 默认 `desc`。
- `universe`：
  - `cn`：快照打印的全市场（当前约 5,930 行）；回退存储时只取本地 `market = "cn"` 且 `asset_class = "equity"` 的标的；
  - `industry:<名>`：本地行业分类（`instrument_industries.industry`）等于该名称的标的——只有**已被分类**的本地标的会参与；
  - `watchlist`：登录用户的自选列表并集；匿名调用取精选自选（featured）；空列表返回 `ok` + `total: 0` 并在 `note` 说明。

## 三、字段白名单与上游列

`field` 是封闭集合（未知字段 400）。比率统一为**小数**（`0.0321` = 3.21%），与平台其它接口一致；金额单位元，成交量单位股。

| 平台字段         | 上游/本地列                                | 单位 / 换算                                | live | stored |
| ---------------- | ------------------------------------------ | ------------------------------------------ | ---- | ------ |
| `symbol`         | 快照 `dm`（6 位码补交易所后缀）            | 平台 `600519.SH` 形                        | ✓    | ✓      |
| `name`           | `instruments.name`                         | 仅本地已登记标的；快照未收录的行没有该字段 | ✓    | ✓      |
| `industry`       | `instrument_industries.industry`           | 申万一级行业名                             | ✓    | ✓      |
| `board`          | `instruments.board`                        | 如 主板 / 创业板 / 科创板                  | ✓    | ✓      |
| `price`          | 必盈 `p` / 本地最新 `close`                | 元，不复权                                 | ✓    | ✓      |
| `changePercent`  | 必盈 `pc`（%）÷100 / 两根日线收盘          | 比率                                       | ✓    | ✓      |
| `amount`         | 必盈 `cje`                                 | 元                                         | ✓    | —      |
| `volume`         | 必盈 `v`（万手）×1,000,000 / 日线 `volume` | 股                                         | ✓    | ✓      |
| `turnoverRate`   | 必盈 `hs`（%）÷100                         | 比率                                       | ✓    | —      |
| `pe`             | 必盈 `pe`（动态市盈率，可为负）            | 倍                                         | ✓    | —      |
| `pb`             | 必盈 `sjl`（市净率，可为负）               | 倍                                         | ✓    | —      |
| `marketCap`      | 必盈 `sz`                                  | 元                                         | ✓    | —      |
| `floatMarketCap` | 必盈 `lt`                                  | 元                                         | ✓    | —      |
| `volumeRatio`    | 必盈 `lb`（量比）                          | 倍                                         | ✓    | —      |
| `amplitude`      | 必盈 `zf`（%）÷100                         | 比率                                       | ✓    | —      |
| `pct60`          | 必盈 `zdf60`（%）÷100                      | 比率，厂商「60 日涨跌幅」                  | ✓    | —      |
| `pctYtd`         | 必盈 `zdfnc`（%）÷100                      | 比率，厂商「年初至今涨跌幅」               | ✓    | —      |

- 快照归一化在 `packages/datasource/src/endpoints/cn.quote-all-biying.ts`：**任一单元格缺失即省略，绝不填 0**；选股器把「省略」理解为「该行不参与该条件」。
- 字段缺失语义的用途：`pe < 20` 不会把未打印 P/E 的股票当成「亏损」或 0；`industry eq "银行"` 不会命中没有行业分类的快照行。
- 换源时按本表的「上游/本地列」对齐即可；`pb ← sjl`、`pct60 ← zdf60`、`pctYtd ← zdfnc` 是必盈列名与平台语义的映射点。

## 四、响应契约

可降级块（HTTP 200 恒成立；非法请求体是 400）：

```jsonc
{
  "status": "ok",
  "data": {
    "rows": [
      {
        "symbol": "600519.SH",
        "name": "贵州茅台",
        "industry": "白酒",
        "board": "主板",
        "price": 1513,
        "changePercent": 0.018855,
        "amount": 8658151400,
        "volume": 5751546,
        "turnoverRate": 0.0046,
        "pe": 21.6,
        "pb": 6.84,
        "marketCap": 1893373462313,
        "floatMarketCap": 1893373462313,
        "volumeRatio": 1.02,
        "amplitude": 0.0308,
        "pct60": -0.125,
        "pctYtd": 0.0833
      }
    ],
    "total": 5930, // 宇宙规模（过滤前）
    "matched": 312, // 满足全部 filters 的行数
    "universe": "cn",
    "asOf": "2026-12-04T15:35:03+08:00", // live=厂商打印时钟；stored=最新日线日期
    "source": "live", // "live" | "stored"
    "fieldsAvailable": ["symbol", "name", "..."] // 本次宇宙中至少一行有值的白名单字段
  },
  "note": "1 row(s) are not in the local instrument store, so they carry no name/industry/board."
}
```

- `rows` 中除 `symbol` 外每个字段都是可选的：快照没有的列、存储不支持列都不会出现，**不输出 0 占位**。
- `asOf` 是**数据时刻**：live 取快照打印时钟（带 `+08:00`），stored 取库内最新日线日期（`YYYY-MM-DD`）；永远不是请求时间。
- `fieldsAvailable` 由本次宇宙的实际行推导（至少一行有值），调用方据此判断条件是否可能命中；若某个条件字段完全不可用，`note` 会点名。
- 只有当**快照与库内数据都为空的宇宙**才返回 `{ "status": "unavailable", "note": "..." }`；快照失败本身不是 unavailable。

## 五、回退语义

| 场景                                | `source`      | 说明                                                                             |
| ----------------------------------- | ------------- | -------------------------------------------------------------------------------- |
| 快照成功且 universe 有行            | `live`        | 全市场行；`name/industry/board` 来自本地，未登记行如实缺失，`note` 计数          |
| 快照请求失败（超时/网络/HTTP/限额） | `stored`      | `note` 带分类码（如 `UPSTREAM_ERROR`），`fieldsAvailable` 缩小为存储可回答的子集 |
| 快照返回空数组                      | `stored`      | `note` 标 `EMPTY_SNAPSHOT`                                                       |
| 快照失败 + 行业/自选宇宙            | `stored`      | 仍按本地行业/自选过滤，只保留有日线的本地标的                                    |
| 快照失败 + 库内该宇宙无任何标的     | `unavailable` | `note` 提示先跑灌数（`pnpm db:ingest:universe`）                                 |

- 存储回退只能回答 `symbol` / `name` / `industry` / `board` / `price` / `changePercent` / `volume`；对 `pe`、`pb`、`marketCap`、`turnoverRate` 等条件的命中数为 0，**并在 `note` 明确「该字段不可回答」**，不伪造命中。
- 单标的只有一根日线时 `price` 存在而 `changePercent` 缺失（不按 0% 处理）；完全无日线的本地标的仍计入 `total` 但不命中价格类条件。

## 六、MCP 工具

```jsonc
// tools/list 片段
{
  "name": "screen_stocks",
  "effects": ["read", "external"], // 读平台数据 + 访问行情厂商
  "inputSchema": {
    /* 与 REST body 同一份 zod schema（ScreenerQuerySchema） */
  }
}
```

调用示例（agent 侧）：

```jsonc
{
  "name": "screen_stocks",
  "arguments": {
    "filters": [
      { "field": "changePercent", "op": "between", "value": 0.02, "value2": 0.09 },
      { "field": "marketCap", "op": "gte", "value": 10000000000 },
      { "field": "turnoverRate", "op": "gte", "value": 0.01 }
    ],
    "sort": { "field": "amount", "dir": "desc" },
    "limit": 20,
    "universe": "cn"
  }
}
```

返回与 REST 相同的块（`status` / `data` / `note`）。工具 handler 直接调 `queryScreener(context.db, args, { client, userId })`——**不**走 `context.rest` 子请求，因为 service 不依赖路由私有 loader；`userId` 决定 `watchlist` 宇宙取用户列表还是精选列表。

## 七、实现要点

- `queryScreener()` 先读本地身份（`instruments` + `instrument_industries` + 最新两根日线），再尝试快照；本地读是快照路径与回退路径共用的一遍查询，不重复拉数据。
- 快照 payload 防御性收窄：缺 `symbol`/`price`/`changePercent` 的行丢弃；可选指标（`pe`/`pb`/`turnoverRate`/`volumeRatio`/`amplitude`/`pct60`/`pctYtd`）缺失即省略，绝不 0 填充。
- 过滤/排序/截断是纯函数（`matchesScreenerFilter` / `compareScreenerRows`），route 与 MCP 共用，保证两种传输不会漂移。
- 客户端进程级单例（`resolveScreenerDatasourceClient()`）懒加载接口层注册表，测试用 `configureScreenerDatasourceClient()` 注入假客户端，不联网。

## 八、测试

`apps/api/src/services/__tests__/screener.test.ts` **26 条**，覆盖：

- 各算子（gt/gte/lt/lte/between/eq/in/contains，含 `between` 闭区间边界）与文本大小写不敏感；
- 缺失字段排除（`pe`/`pb` 条件不把未打印行当 0）；
- 行业宇宙、精选/用户自选宇宙、未登记快照行不伪造身份、自选行缺少实时打印时回退存储收盘并计数；
- 排序（缺失值恒最后 + symbol tie-break）、`limit` 只截断返回行而 `total`/`matched` 保持全量口径；
- 快照失败/空快照回退、`fieldsAvailable` 缩小与 `note` 点名、库空时 `unavailable`；
- 路由 200 + `Cache-Control: no-store`、默认空 body、10 种非法请求体 400；
- OpenAPI 中英 operation（`screenStocks`）与 `screener` tag；
- MCP `screen_stocks` 存在、副作用标签、JSON Schema 与 REST 一致、handler 调同一 service。

## 九、已知边界

1. **未登记标的没有名字/行业/板块**：快照 5,930 行中本地只登记数百只，其余行只按代码与行情字段参与筛选；`industry`/`board` 条件天然只覆盖本地已登记部分（`note` 会计数）。
2. **`pb ← sjl`、`pct60 ← zdf60`、`pctYtd ← zdfnc` 是厂商列名映射**：厂商 docx 未逐列给出这三个中文名，本表按单标的快照的同一映射（`sjl`=市净率）与实测数值口径确定；换厂商时必须重新核对。
3. **`total` 口径随 source 变化**：live 为快照行数（全市场），stored 为本地 cn equity 行数；这是数据可得性差异，已在 `source`/`note` 中如实标注。
4. **只支持 AND**：没有 OR/嵌套条件；需要交集以外的组合时按多次请求结果在调用方合并，或扩展 `filters` 分组（会改契约）。
5. **自选宇宙依赖本地跟踪**：自选里未被 `instruments` 登记的代码会被丢弃并计数；不为此发起逐标的补数请求。
6. **局部宇宙可能混用存储收盘**：`industry`/`watchlist` 宇宙里某行若不在当次快照中，会回退该标的的库内最新收盘并在 `note` 里计数——`source` 仍为 `live` 表示快照本身可用，逐行新鲜度以 `note` 为准。
7. **MCP 目录上限 15**：新增 `screen_stocks` 后为 14 条，剩余 1 个位置；再扩工具需要先删/并。
