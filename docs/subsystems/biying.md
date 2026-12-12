# 必盈数据（biyingapi）数据源

> 状态：现行 | 最后核对：2026-12-06 | 相关代码：`packages/datasource/src/endpoints/equity.daily-biying.ts`、`equity.quote-biying.ts`、`quote.batch-biying.ts`、`equity.universe-biying.ts`、`equity.minute-bars-biying.ts`、`equity.depth-biying.ts`、`equity.pools-biying.ts`、`equity.sectors-biying.ts`、`index.daily-biying.ts`、`index.quote-biying.ts`、`packages/datasource/src/{vendors,host-policy}.ts`、`apps/api/src/routes/{instruments,market,quotes}.ts`、`apps/api/src/services/market.ts`

## 结论 / 契约

必盈数据（`https://api.biyingapi.com`，批量接口在 `https://all.biyingapi.com`）已作为 `@epoch/datasource` 的厂商 `biying` 接入。用户把它定位为**未来的主力数据源**，当前为「接入 + 离线/短探针验证」，因此所有 endpoint 都是 `probation`，且**代码里的默认 capability 顺序只在一处按计划前移**（分钟线，见下）：

| endpoint                       | capability              | 内容                                     | tier        | 传参形状                                    |
| ------------------------------ | ----------------------- | ---------------------------------------- | ----------- | ------------------------------------------- |
| `cn.equity.daily_biying`       | `equity.daily.cn`       | 单标的日线历史（前/后/不复权）           | `probation` | `{ symbol, from?, to?, limit?, adjust? }`   |
| `cn.equity.quote_biying`       | `quote.snapshot.cn`     | 单标的实时快照                           | `probation` | `{ symbol }`                                |
| `cn.quote.batch_biying`        | `quote.batch.cn`        | 多股实时快照（一次请求 1–20 只）         | `probation` | `{ symbols: string[] }`                     |
| `cn.equity.universe_biying`    | `equity.universe.cn`    | 沪深 A 股列表（一次全量）                | `probation` | `{}`                                        |
| `cn.equity.minute_bars_biying` | `equity.minute_bars.cn` | 5/15/30/60 分钟 K 线（不复权）           | `probation` | `{ symbol, interval?, from?, to?, limit? }` |
| `cn.equity.depth_biying`       | `quote.depth.cn`        | 五档盘口                                 | `probation` | `{ symbol }`                                |
| `cn.equity.pools_biying`       | `equity.pool.cn`        | 涨停/跌停/强势/次新/炸板池               | `probation` | `{ pool, date }`                            |
| `cn.equity.sectors_biying`     | `equity.sector.cn`      | 板块列表（primary）/板块成分股（detail） | `probation` | `{ level, sector? }`                        |
| `cn.index.daily_biying`        | `index.daily.cn`        | 指数日线（`hsindex/history`）            | `probation` | `{ symbol, from?, to?, limit? }`            |
| `cn.index.quote_biying`        | `index.quote.cn`        | 指数实时快照（`hsindex/real/time`）      | `probation` | `{ symbol }`                                |

- 凭据：`BY_API_KEY`，由 `loadRootEnv()` 从 `.epoch/secret.json` 载入。**licence 在 URL 路径里**（不是 header），所以「请求 URL 本身是密钥」：本层不打印 URL、错误消息不回显 licence、探测/缓存/日志/文档/fixture 一律不含真实值。
- 默认不改主源顺序：`biying` 的 `costTier` 暂标 `free`（与 `fuyao` 同一处理），避免「付费源自动排最前」在 `probation` 期就把未长期验证的源变成主源。切换用 `VENDOR_PRIORITY=biying`（推荐长期顺序 `VENDOR_PRIORITY=biying,fuyao`），**不改业务调用点**。验证稳定后再把 `costTier` 改为 `paid`，即可正式接管主源。
- **默认前移只有两处**：分钟线 `cn.equity.minute_bars_biying` 声明 `fallbacks: ["cn.equity.minute_bars"]`，因此在 `equity.minute_bars.cn` 链中排在已认证的新浪之前（`primary` 为 biying）；指数实时 `cn.index.quote_biying` 声明 `fallbacks: ["cn.index.quote.tencent"]`，因此在 `index.quote.cn` 链中排在已认证的腾讯行之前（`primary` 为 biying，腾讯保留为声明的备用源）。两处在无 `BY_API_KEY` 时都会被整厂排除，链首回到原免费源，**未配置密钥的安装行为与接入前完全一致**。API `/instruments/{symbol}/minute-bars`、`/index/quotes` 与 `/market/overview` 都走能力解析，因此有密钥即自动用必盈。
- 未配置密钥时：capability 解析按 `requiresEnv` 把 biying 整体排除（`vendor_unconfigured`），链落到既有免费源；直接调 endpoint 会在 `buildRequest` 阶段失败为 `invalid_request`，**不发起请求**。
- 范围：日线（`level=d`）、5/15/30/60 分钟、五档盘口、指数日线、指数实时快照、涨跌股池（涨停/跌停/强势/次新/炸板）、板块列表/板块成分股、多股实时快照（`/hsrl/ssjy_more`，一次 ≤20 只）已接；**周/月/年（`w/m/y`）尚未接**。北交所列表/日线/盘口在厂商的另一组 `/bj/*` 路径上，标的参数型接口**明确拒绝 `.BJ`**，不做「用沪深路径查北交所」的猜测；但池/板块响应里的 `dm` 由厂商直接给出（实测次新池含 `920319.BJ`），不是调用方传入的 symbol，因此按 920xxx→`.BJ` 归一化，不受该限制。

## 凭据与 URL

```text
GET https://api.biyingapi.com/hsstock/history/{code}.{market}/{level}/{fq}/{licence}?st=YYYYMMDD&et=YYYYMMDD&lt=N
GET https://api.biyingapi.com/hsstock/real/five/{code}/{licence}
GET https://api.biyingapi.com/hsindex/history/{code}.{market}/d/{licence}?st=YYYYMMDD&et=YYYYMMDD&lt=N
GET https://api.biyingapi.com/hsindex/real/time/{code}.{market}/{licence}
GET https://api.biyingapi.com/hsrl/ssjy/{code}.{market}/{licence}
GET https://api.biyingapi.com/hsrl/ssjy_more/{licence}?stock_codes={code1},{code2},…
GET https://api.biyingapi.com/hslt/list/{licence}
GET https://api.biyingapi.com/hslt/{ztgc|dtgc|qsgc|cxgc|zbgc}/{yyyy-MM-dd}/{licence}
GET https://api.biyingapi.com/hslt/primarylist/{licence}
GET https://api.biyingapi.com/hslt/sectors/{板块指数名称}/{licence}
```

- `{licence}` 来自 `process.env.BY_API_KEY`（36 位字符串，实际值只在 `.epoch/secret.json`）。
- `buildRequest` 是唯一拼接 licence 的地方；endpoint 的 `sourceUrl` 只写不带 licence 的路径前缀，所以 `GET /api/v1/datasource/interfaces` 的序列化描述不会泄露它。
- 厂商的错误响应可能把 licence **原样回显**（实测 404 响应体含 `licence` 字段），因此本层从不透传原始响应体，只保留 `code`/`message` 的语义。

## 日线（`cn.equity.daily_biying`）

### 请求参数

| 平台参数      | 上游参数               | 约定                                                                                                                                                                                     |
| ------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `symbol`      | 路径 `{code}.{market}` | 平台形 `600519.SH` 直用；裸码按前缀补交易所（`600519`→`.SH`，`000001`→`.SZ`）。9xxxxx 前缀有歧义，北交所必须显式 `.BJ`，而本端点对 `.BJ` 抛错（未接 `/bj/*`）。                          |
| `from` / `to` | `st` / `et`            | `YYYY-MM-DD` → `YYYYMMDD` 闭区间。缺省时按 `limit` 估算窗口（≈5 交易日/7 自然日 + 余量，最少 30 天），`to` 缺省取「今天（东八区）」。**不会**发不带 `st/et` 的请求（那会返回全部历史）。 |
| `limit`       | `lt`                   | 1–500，默认 120。语义是「窗口内最新 N 条」（实测 `lt=2` 返回窗口最后 2 个交易日，升序），不是取回后再裁尾。上限 500 与其它 `equity.daily.cn` 成员对齐。                                  |
| `adjust`      | `{fq}`                 | 默认 `forward`；`forward`/`qfq`→`f`（前复权，厂商默认），`backward`/`hfq`→`b`（后复权），`none`→`n`（不复权）。分钟级只允许 `n`，本轮未接分钟。                                          |
| —             | `{level}`              | 固定 `d`。                                                                                                                                                                               |

窗口跨度上限 **10 年**：厂商 docx 没有给硬上限（并说明「不设置开始/结束时间则为全部历史数据」），本端点为**平台侧保守上限**，超过在参数校验阶段以 `invalid_params` 拒绝，避免一次拉全历史。错误消息会说明这是平台上限而不是厂商拒绝。

### 响应（裸 JSON 数组，无信封）

```text
[ { a: 成交额(元), c: 收盘, h: 最高, l: 最低, o: 开盘, pc: 前收, sf: 停牌标志, t: "YYYY-MM-DD", v: 成交量(手) }, … ]
```

归一化：`{ symbol?, bars: [{ date, open, high, low, close, volume, amount? }] }`

- `t` → `date`（兼容 `YYYY-MM-DD`，也接受厂商紧凑形 `YYYYMMDD`）；行按日期升序、同日去重（后出现者胜出）。
- **`v` 单位是「手」→ ×100 为股**。依据：实测 2026-01-05 的 `v=70949`、`a=10,018,086,372` 元，`a / (v×100)` ≈ 1411.9 元落在当日 1356.98–1403.86 的价格区间；同时与已入库腾讯 qfq（手×100=7,094,900 股）以及 Fuyao 返回的精确股数 7,094,942 一致。
- `a` → `amount`（元）；`pc`（前收）与 `sf`（停牌）不进入归一化 bar——平台 `Candle` 没有这两个字段。
- `sf=1` 的停牌行保留为真实 bar（`volume=0`）；坏行（日期不可用、价格非正、`high < low`、成交量负数）丢弃；同日多条取最后一条；**空数组合法**（无交易日的空窗口），全坏才 `decode_error`。
- 响应里没有 symbol：从 `Response.url` 的路径段回填；transport 不暴露 URL 时省略该字段（不猜）。

## 实时快照（`cn.equity.quote_biying`）

### 响应（裸 JSON 对象）

```text
{ t: "YYYY-MM-DD HH:mm:ss", p: 现价, pc: 涨跌幅(%), ud: 涨跌额, v: 成交量(万手), cje: 成交额(元),
  hs: 换手率(%), pe, o, h, l, yc: 前收, sz: 总市值(元), lt: 流通市值(元), zf: 振幅(%), lb, fm, zs, sjl, zdf60, zdfnc }
```

归一化：`{ symbol?, price, prevClose, change, changePercent, open, high, low, volume, amount, turnoverRate?, amplitude?, pe?, pb?, marketCap?, floatMarketCap?, date?, time?, timestamp? }`

- **`v` 单位是「万手」→ ×1,000,000 为股。这是实测结论，与厂商 docx 表格不一致**：docx 的「实时交易(公开数据)」字段表写的是 `v | 成交量（手）`，但 2026-12-06 实测 600519.SH 返回 `v=5.75`、`cje=8,658,151,399` 元、现价 1513 元。交叉验证：`cje ÷ 成交均价` ≈ 5.72–5.75M 股（用收盘价 1513 算得 5,722,506；用日内均价算更接近 5.75M），`v=5.75 万手`=5,750,000 股，两者一致；若按 docx 的「手」理解（575 股）则荒谬。同场 Fuyao 快照返回 5,751,546 股。**厂商若修正文档需复核乘数**，复核方法就写在这里：`v × 1,000,000 ≈ cje ÷ 当日成交均价`，且与另一源成交量同量级。
- `p`/`yc`/`o`/`h`/`l` 为当日**不复权**原始价；`pc` 是百分数（`1.89` = +1.89%），归一化为比率 `changePercent = pc / 100`（与平台 `QuoteSchema.changePercent` 一致）；`ud` 缺失时用 `p − yc` 推导。
- `hs`（换手率 %）与 `zf`（振幅 %）同样 `/100` 归一化为比率；`sz`/`lt` 映射总/流通市值（元）；`pe`/`sjl` 映射 `pe`/`pb`。其余字段（`lb`/`fm`/`zs`/`zdf60`/`zdfnc`）未纳入归一化。
- `t`（交易所本地时间，实测格式 `2026-12-04 15:35:03`）→ `date` + `time` + `timestamp`（按 `+08:00` 解析成 ISO-8601 UTC）；`t` 不可解析时三者省略，不伪造时钟。
- **响应没有中文名，也没有 symbol**：不伪造 `name`；`symbol` 从请求 URL 回填，无 URL 时省略。盘后返回的是最近一个交易日的收盘快照（实测周末读到周五 15:35 的数据），不是「当前时间」。
- 未知/停牌代码若以 `200 + {code}` 返回，按下面的错误映射分类；空对象/空响应/非数值必填字段 → `decode_error`，绝不返回 0 价。
- 不带 `fallbacks`：声明 fallback 会改变 `quote.snapshot.cn` 的解析顺序；默认主源仍是 `cn.quote.sina`，用 `VENDOR_PRIORITY=biying` 切换。

## 多股实时快照（`cn.quote.batch_biying`）

`GET /hsrl/ssjy_more/{licence}?stock_codes=code1,code2,…`，**一次请求 1–20 只股票、只计 1 次额度**；本层绝不把一批拆成 N 次单标的请求（那既违背厂商配额口径，也会把 host governor 成本乘以 N）。capability `quote.batch.cn`（新能力），缓存 **1s**（实时场景，接口层同时合流并发同参请求）。

### 请求参数

| 平台参数                    | 上游参数      | 约定                                                                                                          |
| --------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------- |
| `symbols`（string[]，1–20） | `stock_codes` | **裸 6 位码**、逗号分隔。平台形 `600519.SH`/`600519` 都接受，发送前统一去掉市场后缀；重复代码去重后只发一次。 |

- **必须用裸码（实测结论）**：2026-12-06 一次混发 `stock_codes=600519.SH,000001`，返回 2 行——带后缀的 `600519.SH` 那行是 `{"error":"…"}`，裸码 `000001` 那行是正常行情；厂商 SDK 文档亦写明「传给 stock_ssjy_more 前要去掉后缀」。因此 `buildRequest` 绝不把 `.SH/.SZ` 塞进 `stock_codes`。
- 一次请求的响应是**裸 JSON 数组**，每行一只；**单只错误在数组内用 `{ "error": "不存在 000300的数据，请检查股票代码是否正确" }` 表达**（实测 000300 是指数，不是股票），不会让整批失败。手工调用样例：`?symbols=600519,000001,000300`。

### 响应（归一化）

```text
{ quotes: [ { symbol, price, prevClose, change, changePercent, open?, high?, low?, volume, amount, time } ], skipped? }
```

| 上游字段          | 归一化                           | 说明                                                                                                                                                               |
| ----------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dm`              | `symbol`                         | 裸码 → 平台后缀（`600519`→`.SH`，`000001`→`.SZ`，`920xxx`→`.BJ`，与池接口同一套规则）。                                                                            |
| `p` / `yc` / `ud` | `price` / `prevClose` / `change` | `change` 优先用 `ud`，缺失时 `p−yc`。                                                                                                                              |
| `pc`              | `changePercent`                  | 百分数 → **比率**（`1.8855` → `0.018855`）。                                                                                                                       |
| `o`/`h`/`l`       | `open`/`high`/`low`              | 可选；厂商无有效值时省略（不填 0）。                                                                                                                               |
| `pv` / `v`        | `volume`（股）                   | **`pv` 是精确股数**（实测 600519 `pv=5,751,546`），优先用它；缺失才用 `v`（手）×100（`57,515 手×100=5,751,500`，两者只差手取整）。两个字段同时给出时**不可混用**。 |
| `cje`             | `amount`（元）                   | 实测 600519 `8,658,151,400`。                                                                                                                                      |
| `t`               | `time`                           | `YYYY-MM-DD HH:mm:ss`（交易所本地）→ ISO-8601 `+08:00`（如 `2026-12-04T15:30:10+08:00`）。                                                                         |

- **`tr` 不映射**：厂商文档把 `tr` 标成“换手率”，但实测 600519 `tr=0.24`，而单标的 `ssjy` 同场 `hs=0.46`（`pv/总股本≈0.46%`），两者对不上；宁缺勿错，需要换手率请走单标的 `cn.equity.quote_biying`。`pe`/`pb_ratio`/`zf`/`tv` 同样不纳入统一 quote 形状（本能力只承诺价格/成交量/成交额/时钟；`tv` 实测恒为 0，语义未确认）。
- 坏行（非对象、`dm` 不可映射、`p≤0`、缺 `yc`/`cje`/时钟、`pv` 与 `v` 都不可用）与**厂商 `{error}` 行**一律丢弃并计入 `skipped`；重复 `dm` 后者胜出；**空 `quotes` 不是错误**（全部代码都无行情时保留 `skipped` 证据），API 层把它转成 `unavailable`。
- 缓存 1s；`tier=probation`；capability `quote.batch.cn`；**无 `fallbacks`**——当前没有第二个批量源，而一个假 fallback 会把“1 次请求”退化成 N 次单标的请求。
- API：`GET /api/v1/quotes?symbols=600519.SH,000001.SZ`（≤20，逗号分隔）返回可降级块 `{ status, data?:{ quotes, asOf, skipped? }, note? }`，响应头 `Cache-Control: no-store`；>20/非 A 股/空列表是 400，缺 `BY_API_KEY` 或上游失败是 200 + `unavailable`（不 5xx）。`quotes` 按请求顺序重排，`asOf` 为响应封装组装时间。

### quote 快照 TTL 统一 ≤2s

本批把 A 股实时快照类（capability `quote.snapshot.cn`）的缓存从 5s 降到 **2s**：`cn.quote.sina`、`cn.equity.quote_fuyao`、`cn.equity.quote_biying` 均为 2s；新的批量能力为 1s。`/instruments/{symbol}/profile` 的 quote 区块本来就带厂商最近成交时钟（`quote.data.timestamp`），降 TTL 后新鲜度与之一致。索引/美股/港股 quote 属于各自 capability，不在本次 A 股实时行情范围内，未改。

## 股票列表（`cn.equity.universe_biying`）

`GET /hslt/list/{licence}`，裸 JSON 数组，一次返回沪深全量：

```text
[ { dm: "000001.SZ", mc: "平安银行", jys: "SZ" }, … ]
```

- 2026-12-06 实测：**5,229 条、250,589 bytes、HTTP 200、137ms**；`jys` 实测为大写 `SZ`(2907)/`SH`(2322)，docx 写的是小写 `sh`/`sz`——两种都接受，`dm` 里已有的后缀优先。
- 归一化 `{ total, symbols: [{ symbol, name }] }`；`total` 是解析出的条数（**派生值**，厂商列表无 total 字段）。
- 名称去掉用于对齐的空格（实测 36 条含空格，如 `万 科Ａ` → `万科Ａ`）；无语义的价格/涨跌幅**不输出**（不发 `null` 冒充「已取到但为空」）。
- 无分页、无北交所（京市是另一个 `/bj/list/all` 接口，未接）。200 + 空数组按 `decode_error` 处理（A 股列表为空=故障）；全坏行同理。
- 列表每日 16:20 更新，故缓存 TTL 1 小时（`cacheTtlSec=3600`）。

## 分钟 K 线（`cn.equity.minute_bars_biying`）

### 请求参数

| 平台参数      | 上游参数               | 约定                                                                                                                                                                                                                       |
| ------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `symbol`      | 路径 `{code}.{market}` | 同个股日线：平台形直用，裸码按前缀补交易所；`.BJ` 拒绝（北交所走 `/bj/*`）。                                                                                                                                               |
| `interval`    | 路径 `{level}`         | `5m`/`15m`/`30m`/`60m` → `5`/`15`/`30`/`60`，默认 `5m`。                                                                                                                                                                   |
| —             | 路径 `{fq}`            | **固定 `n`**：厂商文档明确「分钟级无除权数据，对应的参数为 n」。                                                                                                                                                           |
| `from` / `to` | `st` / `et`            | `YYYY-MM-DD` → `YYYYMMDD` 闭区间。缺省按 `limit` 与周期推导有界窗口（5m 48 根/日、15m 16、30m 8、60m 4，加周末/假期余量，最少 10 天）；**不会**发不带 `st/et` 的请求。显式窗口 >2 年按平台侧上限以 `invalid_params` 拒绝。 |
| `limit`       | `lt`                   | 窗口内最新 N 条，1–500，默认 240（≈5 个交易日的 5m）。                                                                                                                                                                     |

### 响应（裸 JSON 数组，无信封）

```text
[ { a: 成交额(元), c: 收盘, h: 最高, l: 最低, o: 开盘, pc: 前收, sf: 停牌, t: "YYYY-MM-DD HH:mm:ss", v: 成交量(手) }, … ]
```

归一化：`{ symbol?, interval, bars: [{ time, open, high, low, close, volume, amount? }], skipped? }`，与 `cn.equity.minute_bars`（新浪）**同一契约**，能力调用方切换厂商无需改代码。

- `t`（bar 时钟，交易所本地）→ 带 `+08:00` 的 ISO-8601；行按时间升序、同一时刻后者胜出；坏行（时钟不可用/价格非正/`high<low`/成交量负）丢弃并计入 `skipped`；`sf=1` 的停牌行保留（`volume=0`）；空数组合法、全坏才 `decode_error`。
- **`v` 单位是「手」→ ×100 为股**。2026-12-06 实测：2026-12-04 14:50 的 5m bar `v=2610`、`a=394,756,563` 元 ⇒ `a/(v×100)` ≈ 1512.48 元，落在该 bar 的 1511.01–1513.85 区间；若按「股」理解则均价 15.1 万元/股，荒谬。
- body 不含 `symbol`/`interval`：两者都从 `Response.url` 回读（真实 `Response.url`；测试替身无 URL 时 `decode_error`，不猜周期）。
- 缓存 30s（与新浪分钟线一致）；`tier=probation`；`fallbacks: ["cn.equity.minute_bars"]`。

## 五档盘口（`cn.equity.depth_biying`）

`GET /hsstock/real/five/{code}/{licence}`，**code 不带市场后缀**（`600519.SH` → `600519`），licence 仍只在路径里。

### 响应（裸 JSON 对象）

```text
{ ps: [卖一…卖五 价格, 升序], pb: [买一…买五 价格, 降序], vs: [卖量…], vb: [买量…], t: "YYYY-MM-DD HH:mm:ss" }
```

归一化：`{ asks: [{ price, volume }], bids: [{ price, volume }], time, skipped? }`

- **量单位「手」→ ×100 为股**。2026-12-06 实测 600519：`vb=[5,2,1,2,1]`、`vs=[1,1,4,1,1]`；同一时段新浪 quote 五档买量为 `464/200/100/200/100` 股，**四个档位正好 ×100 吻合**（首档差异来自两次快照相差 4 分钟：15:34:58 vs 15:30:10）；若按股理解则卖一仅 1 股，不符合 1,500 元股票的盘口。
- `asks` 按价格升序、`bids` 按价格降序（厂商本身已是卖一→卖五/买一→买五，解析器仍显式排序）；价格/量坏行丢弃并计入 `skipped`；单边可以为空（涨停无卖单/跌停无买单），**双边皆空 → `decode_error`**（不伪造空盘口）。
- `time` 由 `t` 转成带 `+08:00` 的 ISO-8601；`t` 不可解析 → `decode_error`（无时钟的"最新"盘口会误导）。实测盘后 `t` 停在最近交易日 15:30 左右，不是请求时刻。
- 缓存 **3s**；`tier=probation`；capability `quote.depth.cn`；无 `fallbacks`（当前没有第二个盘口源，不臆造备胎）。API `GET /api/v1/instruments/{symbol}/depth` 返回可降级区块 `{ status, data?, note? }`，非 A 股 / 无密钥都优雅降级。

## 指数日线（`cn.index.daily_biying`）

`GET /hsindex/history/{code}.{market}/d/{licence}?st&et&lt`。指数无复权段（路径只有 `d`）。

- `symbol` **必须带交易所**（`000300.SH` / `399001.SZ`）：000300 与 399001 分属沪/深，裸 6 位无法判定，按 `cn.index.quote.tencent` 的同一原则拒绝；`.BJ` 未接。
- 响应与个股 history 同一字段集（裸数组 `[{a,c,h,l,o,pc,sf,t,v}]`，指数 `sf` 恒 0）；归一化 `{ symbol?, bars: [{ date, open, high, low, close, volume, amount? }] }`（`Candle` 数组 + 成交额），`limit` 1–500、默认 120，窗口上限 10 年。
- **`v` 单位也是「手」→ ×100 为股**。2026-12-06 实测 000300.SH 的 2026-11-30：`v=273,424,267`、`a=703,119,399,465` 元；`a/(v×100)` ≈ **25.71 元/股**（成分股加权均价合理量级），而 `a/v` ≈ 2,571 元/股不合理。指数成交量因此与个股统一为股。
- 缓存 300s；`tier=probation`；capability `index.daily.cn`（新能力）；无 `fallbacks`。

## 涨跌股池（`cn.equity.pools_biying`）

`GET /hslt/{ztgc|dtgc|qsgc|cxgc|zbgc}/{yyyy-MM-dd}/{licence}`，裸 JSON 数组，一行一只股票；参数 `{ pool, date }`，`date` 必须是交易日，厂商池历史从 **2019-11-28** 起（更早按参数错误拒绝）。

| `pool`       | 厂商路径 | 含义   | 实测 2026-12-04 |
| ------------ | -------- | ------ | --------------- |
| `limit_up`   | `ztgc`   | 涨停池 | 37 行           |
| `limit_down` | `dtgc`   | 跌停池 | 57 行           |
| `strong`     | `qsgc`   | 强势池 | 137 行          |
| `new`        | `cxgc`   | 次新池 | 155 行          |
| `broken`     | `zbgc`   | 炸板池 | 27 行           |

- **跌停池路径是 `dtgc`，不是 `dtg`**：实测 `GET /hslt/dtg/2026-12-04` 返回 HTTP **502**、body `{"code":502,"message":"bypass miss; FastAPI removed"}`；`/hslt/dtgc/...` 返回 57 行。docx 也写 `dtgc`，`/dtg` 属旧路径。
- 归一化统一行：`{ symbol, name, price, changePercent, amount?, turnoverRate?, boardCount?, firstSealTime?, lastSealTime?, sealAmount?, brokenCount?, reason? }`。
  - `symbol`：厂商池的 `dm` 是**裸 6 位代码**（与股票列表的 `000001.SZ` 不同），补 `.SH`/`.SZ`；`920xxx` 归 `.BJ`（北交所新代码段，必须先于「9→沪」通用规则判定，否则会被错标成沪市 B 股）。实测次新池含 `920319.BJ`。
  - `name` ← `mc`（去对齐空格）；`price` ← `p`；`changePercent` ← `zf/100`（`broken` 池例外，见下）；`amount` ← `cje`（元）；`turnoverRate` ← `hs/100`；`sealAmount` ← `zj`（封板/封单资金，元）；`brokenCount` ← `zbc`（涨停池为炸板次数、跌停池为开板次数）；`boardCount` 优先 `lbc`（连板数/连续跌停次数），缺失时取 `tj` 的第二个数（**实测 `tj` 是 `"5/3"` 形式**，docx 写 `x天/y板`，两种都接受）；`reason` ← `rx`（仅强势池）。
  - `firstSealTime`/`lastSealTime` ← `fbt`/`lbt`。**实测是 `HHmmss`（`"092500"`），docx 写 `HH:mm:ss`**；两种都归一化为 `HH:MM:SS`，不可解析则省略（不伪造时钟）。
  - **`broken` 池的涨跌幅是 `zdf`，`zf` 是振幅**：实测 2026-12-04 的 002104 `zdf=8.025`、`zf=4.435`。解析器优先 `zdf`，仅当 `zdf` 缺失时才回退 `zf`（docx 把 `zf` 标成涨跌幅，两种厂商版本都能正确落位）。同理 `broken` 池没有 `lbt`/`zj`，这些字段省略。
  - 各池字段差异：涨停池 `lbc/fbt/lbt/zj/zbc`；跌停池 `lbc/lbt/zj/fba/zbc`（无 `fbt`，有 `pe`）；强势池 `ztp/zs/nh/lb/rx`；次新池 `ztp/nh/kb/od/ipod`（`od/ipod` 实测是 `YYYY-MM-DD`，docx 写 `yyyyMMdd`）；炸板池 `ztp/zdf/zf/fbt/zbc`。
  - 未纳入统一行的字段（无归属）：`lt`/`zsz`/`pe`/`ztp`/`zs`/`nh`/`lb`/`kb`/`od`/`ipod`/`fba`/`hy`。需要时另开专用端点，不在通用行里塞半填字段。
- 空数组合法（某日某池可以真的没有股票，例如强势普涨日的跌停池为空）→ `rows: []`，不是错误；坏行丢弃并计 `skipped`；非空却全坏 → `decode_error`。API 层把空池转成 `status: "unavailable"` + `note`（避免前端把「未发布」读成「没有涨停」）。
- 缓存 **60s**（厂商交易时段每 10 分钟更新池）；`tier=probation`；capability `equity.pool.cn`（新能力）；无 `fallbacks`（当前没有第二个池数据源，不臆造备胎）。API：`GET /api/v1/market/pools?pool=&date=`，`date` 缺省为东八区今天。

## 板块列表与明细（`cn.equity.sectors_biying`）

参数 `{ level, sector? }`：

| level     | 上游                                         | 说明                                               |
| --------- | -------------------------------------------- | -------------------------------------------------- |
| `primary` | `GET /hslt/primarylist/{licence}`            | 板块目录；**裸 JSON 数组，每行只有 `mc` 一个字段** |
| `detail`  | `GET /hslt/sectors/{板块指数名称}/{licence}` | 某板块的成分股；`sector` 取 primary 的 `code`      |

- `primary` 归一化为 `{ level:"primary", count, rows:[{ code, name }] }`。**实测 2026-12-04：8,637 行 / ≈174KB / 142ms**，行形如 `{"mc":"000809"}`、`{"mc":"GN玻璃"}`、`{"mc":"1000SW1交通运输"}`。docx 合作方文档写的 `{dm,mc,jys}` 三字段**在实测响应里不存在**；`mc` 是厂商的「板块指数名称」，也正是 `sectors` 路径接受的 token。因此 `code` 与 `name` 填同一个真实 token（`code` 供 detail 下钻、`name` 供渲染），**不臆造第二个标识符，也不拆分前缀猜代码**。
- `detail` 归一化为 `{ level:"detail", sector, count, rows:[{ symbol, name }] }`。响应形如 `{"sector_name":"GN玻璃","count":29,"stocks":[{"dm":"000012.SZ","mc":"南 玻Ａ","jys":"SZ"},…]}`：
  - `sector_name` 实测**只是回显请求 token**（`000809`→`"000809"`、`GN玻璃`→`"GN玻璃"`），**不是**解析后的中文名；本层不据此造名字。
  - `stocks` 的行是**成分股**（`dm` 已带 `.SH/.SZ` 后缀，`mc` 是股票名）；docx 字段表把 `dm`/`mc` 写成「板块代码/板块名称」，与实测不符。
  - `count` 用解析出的行数（派生值），不信任厂商 `count`；名称去对齐空格；坏行计 `skipped`。
- primary 空数组 → `decode_error`（板块目录为空是故障）；detail 返回 0 个可用成分股 → `decode_error`（通常意味着 `sector` token 不存在），都不伪造成功。
- 缓存 **60s**（厂商每日 16:20 更新板块，60s 只会更不陈旧）；`tier=probation`；capability `equity.sector.cn`（新能力）；无 `fallbacks`。API：`GET /api/v1/market/sectors?level=primary|detail&sector=`，`level=detail` 缺 `sector` 是 400。
- 实测另测了 `GET /hslt/sectors/000809`（primary 里唯一一类 6 位数字 token）→ `{"sector_name":"000809","count":49,"stocks":[…]}`，成分股为农林牧渔；说明 numeric token 与文本 token 走同一路径。

## 错误映射

上游错误分两层：

1. **HTTP 状态非 2xx**：由 `executeEndpoint` 既有规则分类（429→`rate_limited`；403/501→`upstream_blocked`；其它→`http_error` 并保留 `httpStatus`）。
2. **HTTP 200 但 body 是错误对象**：本层 `parse` 识别 `{ code, message, … }` 并按下表映射（防御性；docx 只写了成功结构）。

实测：**无效 licence** 返回 HTTP **404**、约 5.2s、body `{"code":404,"message":"Licence证书不存在","licence":"…","reason":"not_found"}`（`licence` 字段是回显，本层绝不透传）。由于非 2xx 在读取 body 之前就被分类，这条真实路径落到 `http_error` + `httpStatus=404`（可降级，备胎源可以接手）；如果厂商以后改成 `200 + {code:404}`，则按下表落到 `upstream_blocked`。

| 上游情况                   | 包内 `code`        | 说明 / 处理                                                                             |
| -------------------------- | ------------------ | --------------------------------------------------------------------------------------- |
| body `code` 400/422        | `invalid_params`   | 参数问题；调用方可修复，不重试、不降级。                                                |
| body `code` 401/403/404    | `upstream_blocked` | licence 无效/无权限/不存在；换源可救，消息不含回显的 licence。                          |
| body `code` 429 / HTTP 429 | `rate_limited`     | 上游显式限流（基础档 300 次/分钟）。                                                    |
| body `code` 5xx            | `network_error`    | 上游异常，可降级；本层不重试，节奏交给 host governor。                                  |
| 其它 body `code`           | `decode_error`     | 未知业务码，不猜测含义。                                                                |
| HTTP 404（实测坏 licence） | `http_error`       | `httpStatus=404`；非 2xx 不解析 body，故保留 HTTP 语义。                                |
| 空响应 / 非 JSON / 空对象  | `decode_error`     | 日线空**数组**例外：合法空窗口。                                                        |
| 缺 `BY_API_KEY`            | `invalid_request`  | `buildRequest` 抛错，**不发请求**；capability 解析期整厂排除（`vendor_unconfigured`）。 |

## 限速与礼貌

`api.biyingapi.com` 与 `all.biyingapi.com` 在 `DEFAULT_HOST_POLICY_RULES` 中登记为：**串行（maxConcurrent=1）、最小间隔 500ms（+0–300ms 抖动）、每 UTC 自然日 5000 次**，熔断沿用默认规则（连续 3 次 429/403/501/网络/超时 → 打开 15 分钟，半开只放 1 个探测）。

厂商基础档是 300 次/分钟；500ms + 串行远低于该上限，5000/日按「会同时服务 capability 链与灌数」的保守预算设定。批量接口（`all.` 主机，1 次/分钟）本轮未接，但预算按同一张表预留。

## 默认顺序与切换

未设 `VENDOR_PRIORITY` 时，已有三个 capability 的解析顺序**与接入前完全一致**；新增的三个 capability 中只有分钟线按计划把 biying 放在链首（因为它声明了新浪回退）：

- `equity.daily.cn`：`cn.equity.daily`（pin blocked）→ `cn.equity.daily_tx`（pin blocked）→ `cn.equity.kline_sina` → `cn.equity.daily_tushare`（无 token 时排除）→ `cn.equity.daily_fuyao` → `cn.equity.daily_biying`；
- `quote.snapshot.cn`：`cn.quote.sina` → `cn.equity.quote_fuyao` → `cn.equity.quote_biying`；
- `equity.universe.cn`：`cn.equity.universe`（pin blocked）→ `cn.equity.universe_sina` → `cn.equity.universe_biying`；
- `equity.minute_bars.cn`：**有 `BY_API_KEY`** 时 `cn.equity.minute_bars_biying`（probation）→ `cn.equity.minute_bars`（certified，声明为 biying 的 fallback）；**无密钥**时 biying 被 `vendor_unconfigured` 排除，链首仍是新浪（与接入前一致）；
- `quote.depth.cn`：`cn.equity.depth_biying`（唯一成员；无密钥时整条能力不可运行，API 区块降级）；
- `quote.batch.cn`：`cn.quote.batch_biying`（唯一成员且只做批量；无密钥时整条能力不可运行，API `/api/v1/quotes` 返回 `unavailable` 并提示 `BY_API_KEY`）；
- `index.daily.cn`：`cn.index.daily_biying`（唯一成员；同上）；
- `equity.pool.cn`：`cn.equity.pools_biying`（唯一成员；无密钥时 API `/market/pools` 区块降级）；
- `equity.sector.cn`：`cn.equity.sectors_biying`（唯一成员；无密钥时 API `/market/sectors` 区块降级）。

前移（只动环境变量/配置）：

```bash
# 推荐长期顺序：必盈在前、Fuyao 次之；两者都排在免费源之前
VENDOR_PRIORITY=biying,fuyao
```

```ts
import { resolveCapabilityChain } from "@epoch/datasource";
resolveCapabilityChain("equity.daily.cn", { env: process.env }).primary;
// → "cn.equity.daily_biying"（BY_API_KEY 已配置 + VENDOR_PRIORITY=biying,fuyao）
resolveCapabilityChain("equity.minute_bars.cn", { env: process.env }).primary;
// → "cn.equity.minute_bars_biying"（有密钥即如此，无需 VENDOR_PRIORITY；biying 声明了新浪回退）
```

- `tier` 仍是 `probation`：探针样本还不够长，`certified` 要等连续多日稳定后再人工推进（probe/pin 只降不升的规则见 [tier-policy](../operations/tier-policy.md)）。
- `costTier` 是代码默认排序的一部分：现在标 `free`，**刻意不使用「付费源自动排最前」**；要正式接管主源时，把 vendor 的 `costTier` 改为 `paid` 并补足探针证据。
- 灌数/回填直接指定 endpoint id，需要同时覆盖：

```bash
INGEST_DAILY_ENDPOINT=cn.equity.daily_biying \
INGEST_DAILY_WINDOW_ENDPOINT=cn.equity.daily_biying \
pnpm db:ingest --symbol 600519.SH --from 2026-01-05 --to 2026-01-10 --dry-run
# [ingest] usedId=cn.equity.daily_biying degraded=false adjustment=qfq
```

## 真实联调与证据（2026-12-06）

第一批（daily/quote/universe）每接口 ≤2 次计划内请求、间隔 ≥500ms；实际共 6 次（daily 3 / quote 2 / universe 1，其中多出的 1 次 daily 是灌数 dry-run 验证）：

| 调用                                                 | 结果                                                                                                                                                                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daily`，600519.SH，`st=20260105&et=20260110&lt=100` | HTTP 200、215ms、592 bytes，**5 根**（01-05…01-09）；01-05 `o=1356.98 c=1397.98 v=70949 a=10,018,086,372`；`x-served-by: history-redis`                                                                           |
| `daily` 同窗口 `lt=2`                                | HTTP 200、89ms、237 bytes，返回窗口**最后 2 个交易日** 01-08、01-09（升序）→ 确认 `lt` 语义                                                                                                                       |
| `quote`，600519.SH                                   | HTTP 200、59ms、313 bytes；`t=2026-12-04 15:35:03 p=1513 pc=1.89 ud=28 v=5.75 cje=8,658,151,399 hs=0.46 zf=3.08 o=1489.88 h=1518.51 l=1472.8 yc=1485 sz=lt=1,891,373,462,313`                                     |
| `quote`，篡改 1 位 licence                           | HTTP **404**、5.2s、108 bytes：`{"code":404,"message":"Licence证书不存在","reason":"not_found"}`；确认错误格式与回显风险                                                                                          |
| `universe`（`/hslt/list`）                           | HTTP 200、137ms、**250,589 bytes、5,229 条**；`jys` 全部大写 SH/SZ；36 条名称含对齐空格                                                                                                                           |
| `db:ingest --dry-run`（biying daily）                | `usedId=cn.equity.daily_biying`、`degraded=false`、`tier=probation`、`adjustment=qfq`、`fetched=5 mapped=5 dropped=0`，与库内 5 根**逐字段一致**（`inserted=0 updated=0 skipped=5`）→ 手→股的换算与已入库数据对齐 |

- 与 Fuyao 对比：同一 01-05 交易日成交量 `biying 70949 手 ×100 = 7,094,900 股` vs `Fuyao 7,094,942 股`（差 42 股，属手/股取整差异）；快照成交量 `5.75 万手 = 5,750,000` vs `Fuyao 5,751,546`（差 1,546 股，同量级）。

第二批（分钟线 / 五档 / 指数日线）同样每接口 ≤2 次**有效数据请求**、间隔 ≥500ms。诊断期有 1–2 次因 PowerShell `Invoke-WebRequest` 破坏查询串导致厂商按坏 licence 返回 404 的无效请求（改用 Node `fetch` 后复现成功，未重试轰炸）：

| 调用                                                                      | 结果                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `depth`，`/hsstock/real/five/600519`                                      | HTTP 200；`ps=[1513.66,1513.96,1514.70,1514.77,1514.88]`、`pb=[1513.00,1512.44,1512.28,1512.25,1512.12]`、`vs=[1,1,4,1,1]`、`vb=[5,2,1,2,1]`、`t=2026-12-04 15:30:10`；同场新浪 quote 五档买量 464/200/100/200/100 股 ⇒ 四个档位 ×100 吻合 → 确认量单位手 |
| `minute`，600519.SH，5m，`st=20261201&et=20261206&lt=3`                   | HTTP 200、370 bytes、**3 根**（14:50/14:55/15:00，升序）；14:50 `v=2610 a=394,756,563` ⇒ `a/(v×100)≈1512.48` 落在 1511.01–1513.85 → 确认手→股；`lt` 语义=窗口内最后 N 条                                                                                  |
| `index`，000300.SH，`st=20261120&et=20261206&lt=5`（`lt` 参数）           | HTTP 200、620 bytes、5 根（11-30…12-04）；11-30 `v=273,424,267 a=703,119,399,465` ⇒ `a/(v×100)≈25.71` 元/股 → 确认手→股                                                                                                                                   |
| `index` 同窗口改用 `&%3C=5`（文档里的 `<` 参数原名）                      | HTTP 200、1,362 bytes、返回 11-20… 而不是"窗口最后 5 条" → 说明 `lt` 才是"尾部 N 条"，`<` 是旧文档字段，本层统一用 `lt`                                                                                                                                   |
| API `GET /api/v1/instruments/600519.SH/depth`（curl，热重载后的本地 API） | HTTP 200 `{"status":"ok","data":{"asks":[5 档],"bids":[5 档],"time":"2026-12-04T15:30:10+08:00"}}`；量均为股（100/400/500…）                                                                                                                              |
| API `GET /api/v1/instruments/600519.SH/minute-bars?interval=5m&limit=3`   | HTTP 200 `{"status":"ok","data":{"symbol":"600519.SH","interval":"5m","bars":[3 根]}}`，与上面的 biying 探针逐字段一致（含 `1512.1200000000001` 这类原始浮点）→ API 已通过能力链取到必盈分钟线                                                            |
| API `GET /api/v1/instruments/AAPL/depth`                                  | HTTP 200 `{"status":"unavailable","note":"Order book unavailable (invalid_params)."}` → 非 A 股优雅降级，不 5xx、不伪造盘口                                                                                                                               |

- 离线回归：`pnpm --filter @epoch/datasource test` **456 条全绿**（原 414），其中 `src/__tests__/biying-batch2.test.ts` 新增 **42 条**（分钟时间解析/升序/去重/坏行/skipped、volume 手→股换算、五档排序与坏档/单边空/时钟缺失、指数 v 单位与坏行、缺密钥 0 请求、body 错误码映射、三条能力链顺序与回退、descriptor 不泄露 licence）；离线探针 sweep 的 fixture 同步覆盖三个新接口。
- API 回归：`pnpm --filter @epoch/api test` **486 条全绿**（原 476；新增 `routes/instruments-depth.test.ts` 10 条：depth 区块正常/降级/非 A 股/坏 payload、minute-bars 能力解析与 15/30/60、超必盈上限走新浪、整链失败降级、非法 interval 400、OpenAPI operationId），datasource 接口清单计数 29→32。

第三批（涨跌股池 + 板块列表/明细）每池/接口 1 次有效请求、顺序执行且间隔 ≥500ms；共 9 次（池 5 + 板块 3 + 旧路径诊断 1）：

| 调用                                           | 结果                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `/hslt/ztgc/2026-12-04`（涨停池）              | HTTP 200、8,216B、197ms、**37 行**；首行 `000555 神州信息 zf=9.972 p=11.8 fbt=lbt=092500 zj=251,135,860 lbc=2 tj="6/3"`                     |
| `/hslt/dtg/2026-12-04`（旧路径，诊断 1 次）    | HTTP **502**、54B：`{"code":502,"message":"bypass miss; FastAPI removed"}` → 核对 docx 后确认正确路径是 `dtgc`，未在旧路径重试              |
| `/hslt/dtgc/2026-12-04`（跌停池）              | HTTP 200、13,463B、203ms、**57 行**；首行 `002199 东晶电子 zf=-10.009 lbt=143906 zj=50,509 zbc=1 lbc=1`                                     |
| `/hslt/qsgc/2026-12-04`（强势池）              | HTTP 200、31,857B、105ms、**137 行**；首行 `688489 三未信安 zf=20.005 tj="5/3" rx="60日新高且近期多次涨停"`                                 |
| `/hslt/cxgc/2026-12-04`（次新池）              | HTTP 200、35,714B、106ms、**155 行**；首行 `920319 天广实 zf=-11.07 kb=2 od=ipod=2026-12-03` → 证实北交所 920xxx 需映射 `.BJ`               |
| `/hslt/zbgc/2026-12-04`（炸板池）              | HTTP 200、6,268B、57ms、**27 行**；首行 `002104 恒宝股份 zdf=8.025 / zf=4.435 fbt=092500 zbc=4` → 证实 `broken` 涨跌幅是 `zdf`、`zf` 是振幅 |
| `/hslt/primarylist`（板块目录）                | HTTP 200、**174,256B、142ms、8,637 行**；行只有 `mc`：`000809`、`GN玻璃`、`1000SW1交通运输`…                                                |
| `/hslt/sectors/000809`（板块明细，数字 token） | HTTP 200、2,397B、61ms：`{sector_name:"000809",count:49,stocks:[49 只农林牧渔]}` → numeric token 与文本 token 走同一路径                    |
| `/hslt/sectors/GN玻璃`（板块明细，文本 token） | HTTP 200、1,440B、59ms：`{sector_name:"GN玻璃",count:29,stocks:[南玻Ａ、安彩高科…]}` → `sector_name` 只是回显请求 token                     |

- 离线回归：`pnpm --filter @epoch/datasource test` **489 条全绿**（原 456；新增 `src/__tests__/biying-batch3.test.ts` **33 条**：五种池的字段差异与坏行/空池、920→.BJ、fbt/lbt 两种时钟、tj→boardCount、日期下界、缺密钥 0 请求、licence 不泄露、板块 primary/detail 解析与空/坏包、两条能力链与离线 probe sweep fixture），离线探针 sweep 同步覆盖两个新接口。
- API 回归：`pnpm --filter @epoch/api test` **497 条全绿**（原 486；新增 `src/routes/market-pools.test.ts` **11 条**：pools 正常/缺省日期/空池 unavailable/上游失败降级/非法 pool 与日期 400/坏 payload、sectors primary/detail/缺 sector 400/降级、OpenAPI operationId）；`/api/v1/datasource/interfaces` 接口总数 32→34，equity 类别清单已同步。

第四批（多股实时快照 `/hsrl/ssjy_more`）共 5 次请求（1 次混发诊断 + 2 次把 licence 误放 query 的 404 诊断 + 1 次三码批量有效请求 + 1 次单标的对照），顺序执行且间隔 ≥500ms：

| 调用                                                                  | 结果                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 混发诊断 `/hsrl/ssjy_more/{licence}?stock_codes=600519.SH,000001`     | HTTP 200、252B、187ms、**2 行**：`{"error":…}`（带后缀那行）与 `dm="000001" p=12.19 yc=12.1 t=2026-12-04 15:30:00` → 确认 **stock_codes 必须裸码**                                                                                                                                                                                                                                |
| 三码批量 `/hsrl/ssjy_more/{licence}?stock_codes=600519,000001,000300` | HTTP 200、460B、196ms、**3 行**：600519（`p=1513 yc=1485 ud=28 pc=1.8855 o=1489.88 h=1518.51 l=1472.8 v=57515 pv=5751546 cje=8,658,151,400 zf=3.0781 tr=0.24 pb_ratio=6.84 t=15:30:10`）、000001（`p=12.19 yc=12.1 v=1533255 pv=153325541 cje=1,849,947,000`）、000300（`{"error":"不存在 000300的数据，请检查股票代码是否正确"}`）→ 一次请求同时验证「部分可用」与 `pv`/`v` 关系 |
| 单标的对照 `GET /hsrl/ssjy/600519.SH/{licence}`                       | HTTP 200、313B、63ms：`p=1513 yc=1485 ud=28 v=5.75 cje=8,658,151,399 t=15:35:03` → 现价/昨收/涨跌额与批量逐字段一致；`57,515 手 ≈ 5.75 万手` 互洽                                                                                                                                                                                                                                 |
| 诊断：licence 误放 query（`?licence=…`，2 次）                        | HTTP 404、81B：`{"code":404,"message":"Licence证书不存在","licence":"<被回显的段>","reason":"not_found"}` → 改为路径段后一次成功；本层不向调用方透传该响应体                                                                                                                                                                                                                      |

- 离线回归：`pnpm --filter @epoch/datasource test` **513 条全绿**（原 489；新增 `src/__tests__/quote-batch.test.ts` **24 条**：裸码请求契约/单请求不拆分、`pv` 精确股数与 `v×100` 回退、`{error}` 行与坏行计数、空批/全坏批、`ud/pc` 缺失推导、重复码、body 错误码映射与 licence 不泄露、20 上限、缺密钥 0 请求、1s 缓存窗口、能力链），离线探针 sweep 的 fixture 同步覆盖新接口；A 股 quote 快照 TTL 断言由 5s 同步为 2s。
- API 回归：`pnpm --filter @epoch/api test` **507 条全绿**（原 497；新增 `src/routes/quotes.test.ts` **10 条**：批量 ok/请求顺序重排/`no-store`、部分成功 `skipped`、空批与坏 payload 降级、缺密钥提示、上游错误码、21 个代码与非法代码 400、OpenAPI operationId）；`/api/v1/datasource/interfaces` 接口总数 34→35，equity 类别清单已同步。

## 指数实时快照（`cn.index.quote_biying`）

`GET https://api.biyingapi.com/hsindex/real/time/{code}.{market}/{licence}`，一次一个指数；licence 仍在路径里。`capability=index.quote.cn`（该能力此前只有腾讯 `cn.index.quote.tencent`，本端点加入后**声明腾讯行为 fallback**，因此有 licence 时它是能力链首、腾讯是声明的备用源；无 `BY_API_KEY` 时 biying 被整厂排除，链首回到腾讯，行为与接入前一致）。`tier=probation`、`cacheTtlSec=2`。

- 参数：`{ symbol }`，必须是 `000001.SH`/`399001.SZ` 这类带交易所的指数代码；裸 6 位在沪深之间歧义，按参数错误拒绝（不猜）。
- 归一化：`{ symbol?, price, prevClose, change, changePercent(比率), open?, high?, low?, volume?(股), amount?(元), time }`。`ud` 缺失用 `p−yc` 推导，`pc` 百分数 → `/100`；`time` 必须可用（`t` 坏 → `decode_error`，实时报价不能没有打印时钟），输出 ISO-8601 `+08:00`。
- **成交量单位在交易所之间不一致**（实测见下表）：沪市指数 `pv == v` 且 `v` 是手；深市指数 `pv ≈ v × 100` 且 `pv` 是股。因此 `volume` 仅在 `pv ≥ v×50` 时直接采用 `pv`，否则用 `v×100`；无 `v` 时按股票接口惯例把 `pv` 当股。`o/h/l/cje` 缺失时省略字段而不是补 0。
- 响应无 `symbol`，从 `Response.url` 回填（无 URL 时省略，不猜）；错误消息不回显 licence。
- 消费方：`GET /api/v1/index/quotes?symbols=000001.SH,399001.SZ,399006.SZ`（≤10 个代码，**无批量上游** → 每个代码一次能力调用），返回 `{status,data?:{quotes,asOf,skipped?},note?}` 且 `Cache-Control: no-store`；任一失败只计 `skipped`，全失败仍 200 `unavailable`。`GET /api/v1/market/overview` 的 `indices` 优先用该能力的实时快照覆盖 DB 摘要的 `quote` 字段（价格/前收/涨跌/涨跌幅/当日高低/成交量/`updatedAt`，**保留 DB 日线派生的 `sparkline`**），并返回 `live: { indices: "live"|"cached"|"missing", asOf, staleSymbols? }`：`asOf` 取最新**行情打印时间**而非请求时间；部分指数未刷新时 `staleSymbols` 列出回退到 DB 的代码；实时不可用或未配置 licence 时回退 DB 摘要、`live.indices="cached"` 且**不发起网络请求**，绝不 5xx。

2026-12-06 直连实测（每代码 1 次请求，间隔 ≥500ms；`cje` 元、`v`/`pv` 原始值）：

| 指数        | p         | yc        | pc(%)   | v           | pv             | pv/v | cje               | 均价校验                |
| ----------- | --------- | --------- | ------- | ----------- | -------------- | ---- | ----------------- | ----------------------- |
| `000001.SH` | 3618.689  | 3664.021  | -1.2372 | 538,890,760 | 538,890,760    | 1    | 934,160,268,200   | cje/(v×100)≈17.33 元/股 |
| `000300.SH` | —         | —         | —       | 203,372,759 | 203,372,759    | 1    | 530,201,972,300   | cje/(v×100)≈26.07 元/股 |
| `399001.SZ` | 10701.059 | 11035.204 | -3.028  | 710,847,894 | 71,084,789,361 | 100  | 1,089,100,414,200 | cje/pv≈15.32 元/股      |
| `399006.SZ` | 2354.088  | 2464.506  | -4.4803 | 221,027,885 | 22,102,788,468 | 100  | 524,088,869,400   | cje/pv≈23.71 元/股      |

- `curl /api/v1/index/quotes?symbols=000001.SH,399001.SZ,399006.SZ` → HTTP 200、`status:"ok"`、3 行；`000001.SH`：`price=3618.689`、`prevClose=3664.021`、`change=-45.332`、`changePercent=-0.012372`、`volume=53889076000`、`amount=934160268200`、`time=2026-12-04T15:00:06+08:00`；`asOf=2026-12-04T07:00:06.000Z`（最新打印时钟 15:00:06+08，不是请求时间）；399001/399006 `time=15:00:03+08`。
- `curl /api/v1/market/overview?market=cn` → `000001.SH` 的 DB 摘要（12-03 收盘 3664.02）被实时覆盖为 `3618.689`，`sparkline` 仍是 DB 日线（30 点）；`live={"indices":"live","asOf":"2026-12-04T15:00:06+08:00"}`；`staleSymbols` 不出现（三个指数都刷新成功）。

- 离线回归：`pnpm --filter @epoch/datasource test` **529 条全绿**（原 513；新增 `src/__tests__/index-quote.test.ts` **16 条**：路径/licence/裸码拒绝、缺密钥 0 请求、p/yc/ud/pc 归一化与手↔股混合单位、缺时钟 decode_error、body 错误码映射、能力链（有/无 licence、VENDOR_PRIORITY、biying 失败回退腾讯）、descriptor 不泄露 licence），离线 probe sweep fixture 同步覆盖新接口。
- API 回归：`pnpm --filter @epoch/api test` **520 条全绿**（原 507；新增 `src/routes/index-quotes.test.ts` **8 条** 与 `src/services/market-overview.test.ts` **5 条**：按请求顺序/每码一次调用/`no-store`、部分 `skipped`、全失败 `unavailable`、无时钟备用行推导、坏 payload、非法代码 400、OpenAPI operationId；实时覆盖只改 `quote` 并保留 sparkline、`asOf` 取打印时钟、部分刷新 `staleSymbols`、整链失败回退 `cached`、无 licence 不发请求、无 DB 行时 `missing`）；`/api/v1/datasource/interfaces` 接口总数 35→36。

## 未来可接能力

厂商 docx 里已公开、尚未接入（按价值排序）：

1. **周期扩展**：`level=w/m/y`（周/月/年线）；分钟线已接 5/15/30/60（1 分钟为 Pro/企业版 `/pro/history`、`/hsstock/history/full`，需深度行情包，未接）。
2. **北交所**：`/bj/list/all`、`/bj/history/...`、`/bj/stock/real/time/...`（与沪深分路径）。
3. **实时多股**：`/hsrl/ssjy_more`（≤20 个代码一次）已接入（见「多股实时快照」）；`all.biyingapi.com/hsrl/ssjy/all`（白金/包年版，约 1 次/分钟）仍未接。
4. **逐笔/资金流/涨跌停价/行情指标**：`/hsrl/zbjy`、`/hsstock/history/transaction`、`/hsstock/stopprice/history`、`/hsstock/history/{macd,ma,boll,kdj}`。
5. **基本面**：`/hscp/*`（公司简介、分红、解禁、业绩预告、财务指标、股东）与 `/hsstock/financial/*`。

接入方式不变：新增 endpoint + vendor/capability 标注 + 离线 fixture + 探针，不改业务调用点。

## 全市场快照的可筛字段（`cn.quote.all_biying`）

`GET https://all.biyingapi.com/hsrl/real/all/{licence}` 是选股器（[screener](screener.md)）的唯一实时信号源：一次返回全市场约 5,930 行，除价格/成交额外还带 `hs`（换手率）、`pe`、`lb`（量比）、`zf`（振幅）、`sjl`（市净率）、`zdf60`（60 日涨跌幅）、`zdfnc`（年初至今涨跌幅）。这些列已归一化为 **optional** 字段：`turnoverRate`（`hs/100`）、`amplitude`（`zf/100`）、`pe`、`pb`（`sjl`）、`volumeRatio`（`lb`）、`pct60`（`zdf60/100`）、`pctYtd`（`zdfnc/100`），缺失一律省略、绝不填 0——选股器把缺失理解为「不参与该条件」。归一化实现在 `packages/datasource/src/endpoints/cn.quote-all-biying.ts`，字段口径与 `cn.equity.quote_biying` 的单标的映射一致。

## 事件类数据可用性（经济日历 / 公告 / 快讯 / 龙虎榜）

针对「事件页」需求，逐项核对厂商 docx（沪深 A 股 API 文档，含行情、资金流、两融、龙虎榜、基金等章节）并做最小联网实测：每个接口 1 次有效请求、串行、间隔 ≥800ms（龙虎榜每日详情为确认 docx 缺失的 `LhbDetail` 字段追加 1 次，共 5 次）；全部 HTTP 200。实测证据落在 [probe-report.json](../data/probe-report.json) 的 `eventsResearch` 键下，**不含 URL 与 licence**。

| 事件类别 | 厂商是否有         | 接口                                                                              | 更新 / 限流                                                 | 实测                                                                                                                          |
| -------- | ------------------ | --------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 经济日历 | **无**             | —                                                                                 | —                                                           | docx 无宏观/财经日历条目；最接近的「日历」是 `GET /hslt/new/{licence}` 新股日历（发行日历，4,040 行 / 1.88 MB，非宏观事件）。 |
| 公告     | **部分**           | `GET /hitc/jrts/{licence}`「今日交易提示」                                        | 每日 15:40；300 次/分钟（体验版等），包年 3,000，白金 6,000 | HTTP 200、279ms、102 KB；`t=2026-12-04`；`szgg` 305 条 / `shgg` 351 条，另有 `gddh` 74、`jjcx` 36、`jjdj` 35 等。             |
| 快讯     | **无**             | —                                                                                 | —                                                           | docx 无 7x24 快讯/新闻/资讯类接口（无标题、正文、时间戳型条目）。                                                             |
| 龙虎榜   | **有**（5 个接口） | `/hilh/mrxq`、`/hilh/ggsb/{n}`、`/hilh/yybsb/{n}`、`/hilh/jgxw/{n}`、`/hilh/xwmx` | 每日 20:00（每日详情）/ 15:40（其余）；300 次/分钟          | 每日详情 HTTP 200、53ms、7.5 KB，`t=2026-12-04`；个股上榜统计（n=5）HTTP 200、90ms、21 KB、168 行。                           |

### 龙虎榜接口与字段

- `GET /hilh/mrxq/{licence}`（每日详情，`tier` 候选 `probation`）：对象，键为 `t` + 12 个上榜类别数组：`dpl7` 跌幅偏离 7%、`zpl7` 涨幅偏离 7%、`z20` 三日涨幅偏离累计 20%、`df15` 三日跌幅偏离累计 20%、`h20` 换手率 20%、`zf15` 振幅 15%、`st15`/`st12`/`std15`/`std12` ST 类偏离、`wxz` 无涨跌幅限制、`wxztp` 无涨跌幅限制异常波动停牌。2026-12-04 实测行数：5 / 10 / 20 / 0 / 15 / 10 / 0 / 0 / 0 / 0 / 26 / 0。
- **`LhbDetail` 行字段在 docx 中是「见下表」但表缺失**，以实测行为准：`{ dm 代码, mc 名称, c 收盘价(元), val 涨跌幅(%), v 成交量(万股), e 成交额(万元) }`。单位交叉验证：`e / (v × 10^4) ≈ c`（如 `z20` 首行 `000158`：`1853361.97 万元 / 80423.04 万股 ≈ 23.04 元`，收盘 24.19 元，落在当日 VWAP 量级）。
- `GET /hilh/ggsb/{n}`（个股上榜统计，`n` 取 5/10/30/60）：裸数组，行 `{ dm, mc, count 上榜次数, totalb 累积买入额(万), totals 累积卖出额(万), netp 净额(万), xb 买入席位, xs 卖出席位, t }`；实测 168 行。
- `GET /hilh/yybsb/{n}`（营业部上榜统计）：`{ yybmc, count, totalb, bcount, totals, scount, top3 买入前三股票 }`。
- `GET /hilh/jgxw/{n}`（机构席位追踪）：`{ dm, mc, be 累积买入额(万), bcount, se 累积卖出额(万), scount, ende 净额(万) }`。
- `GET /hilh/xwmx/{licence}`（机构席位成交明细，近五个交易日）：`{ dm, mc, t 交易日期, buy 机构买入额(万), sell 机构卖出额(万), type }`。

### 公告接口的边界

`/hitc/jrts` 是**当日全市场聚合**的公告/事项清单：`szgg`/`shgg` 是字符串数组（格式「(代码) 名称：说明」），只给一句摘要，**没有标题/正文/URL/公告编号，也不能按标的查询或分页**。因此：

- 按标的的历史公告继续使用已接入的巨潮资讯 `cn.equity.announcements`（`orgId` + 60s 缓存，见 [symbol-profile](symbol-profile.md)），不把 `/hitc/jrts` 当公告检索源；
- 若事件页需要「今日停牌/股东大会/股权登记/恢复上市」这类清单，`/hitc/jrts` 是现成的单请求来源（一张表覆盖 16 类事项），可封装为 `cn.events.today_tips`。

### 经济日历与快讯的结论

厂商**没有**宏观日历（CPI/PMI/利率/财报披露日等）与 7x24 快讯。平台现有的 `cn.calendar.trade_dates` 只是交易日历；事件页若需要宏观日历/快讯，必须另找官方或第三方源（如交易所公告页、国家统计局/央行发布日历、持牌资讯源），并在数据源层按「官方 > 公开网页 > 付费」的顺序接入（见 [crawl-policy](../operations/crawl-policy.md)），本轮不做。

### 接入建议

| 能力              | 建议                                                                                                                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 龙虎榜            | **现成可接**。厂商标的覆盖沪深两类并且单请求给出「每日详情 + 个股/营业部/机构统计」；可作为 `lhb.cn` 能力的成员与交易所官方源（`cn.lhb.sse`/`cn.lhb.szse`）组成链。接入前先按本节的单位口径做 fixture，`tier=probation` 起。 |
| 今日交易提示/公告 | **部分可接**。`/hitc/jrts` 适合「今日事项」清单；历史公告仍走巨潮。耗时小、字段为字符串数组，需前端解析「(代码) 名称：说明」。                                                                                               |
| 新股日历          | **可接但优先级低**。1.88 MB / 4,040 行、每日 17:00 更新，适合缓存 1 天，不宜作为页面首屏同步请求。                                                                                                                           |
| 经济日历 / 快讯   | **厂商没有**。需要外部源，不能在必盈上伪装实现。                                                                                                                                                                             |

## 相关文档

- [capability / vendor 抽象](../design/vendor-abstraction.md)
- [数据源清单与接入要求](../design/data-sources.md)
- [主机级限速与熔断](../operations/host-politeness.md)
- [爬虫礼貌与访问预算](../operations/crawl-policy.md)
- [运行期密钥](../operations/secrets.md)
- [同花顺 Fuyao 数据源](fuyao.md)

### 已接入的新增能力（2026-12-09）

必盈是唯一付费源，产品默认把它排在链路最前（`DEFAULT_PAID_PRIORITY=["biying","fuyao"]`；`VENDOR_PRIORITY` 可覆盖）。本轮补齐 3 个此前未接的接口：

| endpoint                     | capability            | 上游                                                | 实测（2026-12-08） | 归一化要点                                                                          |
| ---------------------------- | --------------------- | --------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------- |
| `cn.equity.ticks_biying`     | `equity.ticks.cn`     | `/hsrl/zbjy/{裸码}/{licence}`                       | 4,776 逐笔 / 288KB | 只返回最新交易日；`ts=0` 竞价累计量不可求和；收盘竞价取 15:00:0x；15:05+ 盘后仅计数 |
| `cn.equity.stopprice_biying` | `equity.stopprice.cn` | `/hsstock/stopprice/history/{code}/{licence}?st&et` | 6 行 / 235B        | `{h,l,t}`→`{limitUp,limitDown,date}`；无涨跌幅限制行丢弃                            |
| `cn.market.lhb_biying`       | `market.lhb.cn`       | `/hilh/mrxq/{licence}`                              | 12 类别 / 5.7KB    | v 万股→股、e 万元→元、val%→比率；类别键透传不翻译                                   |

**链路优先级（2026-12-09 起恒定生效）**：必盈 `costTier = "paid"`（订阅付费源），链路解析进入 `paidReady` 桶，付费端点永远排在免费端点之前；同桶内按优先厂商顺序。其余厂商保持各自声明的 fallback 顺序（不做全局重排，避免把东财之类顶成主源）。`VENDOR_PRIORITY` 可整体替换顺序；tier（certified/probation）只表示证据等级，不再决定谁在前。实测：`equity.daily.cn` 主源 = `cn.equity.daily_biying`，`quote.snapshot.cn` 主源 = `cn.equity.quote_biying`，`market.tips.cn` / `market.lhb.*.cn` 也全部指向必盈。

仍在 backlog（需先确认字段口径或体积）：`/hsstock/history/transaction`（资金流日线）、`/hscp/*` 基本面、`/hsstock/history/{macd,ma,boll,kdj}` 指标、`/hslt/new` 新股日历（1.5MB/次）、`/hilh` 其余 4 个龙虎榜统计接口。

### 第三批接入（2026-12-09）：龙虎榜聚合、交易提示、新股日历

| endpoint                                  | capability                  | 上游                        | 实测              | 归一化要点                                                                              |
| ----------------------------------------- | --------------------------- | --------------------------- | ----------------- | --------------------------------------------------------------------------------------- |
| `cn.market.lhb_stock_rank_biying`         | `market.lhb.stock.cn`       | `/hilh/ggsb/{n}/{licence}`  | 156 行            | 金额万元→元（可负）；count 上榜次数                                                     |
| `cn.market.lhb_branch_rank_biying`        | `market.lhb.branch.cn`      | `/hilh/yybsb/{n}/{licence}` | 240 行            | top3 为买入前三股票名（自由文本）                                                       |
| `cn.market.lhb_institution_biying`        | `market.lhb.institution.cn` | `/hilh/jgxw/{n}/{licence}`  | 82 行             | be/se/ende 万元→元                                                                      |
| `cn.market.lhb_institution_trades_biying` | `market.lhb.trades.cn`      | `/hilh/xwmx/{licence}`      | 107 行            | buy/sell 万元→元；type 原样保留（docx 未定义）                                          |
| `cn.market.tips_biying`                   | `market.tips.cn`            | `/hitc/jrts/{licence}`      | 16 类别 / 50.8KB  | 只做结构归一化：类别键 + 原句数组，不解析句式                                           |
| `cn.market.new_listings_biying`           | `market.new_listings.cn`    | `/hslt/new/{licence}`       | 4,042 行 / 1.52MB | `st/et` 被厂商忽略 → 端点内按窗口裁剪（3–120 天，默认 -7..+30）；只归一化单位明确的字段 |

**新股日历的体积处理**：这是目前最重的必盈响应（1.5MB），且厂商不接受日期参数。端点固定缓存 1 小时、默认只回 37 天窗口、`limit` ≤ 500，实测 2026-12-01..2027-01-10 窗口返回 7 行。

累计接入：必盈 **22 个端点 / 28 条能力**（含 3 条为其他厂商同能力提供备选）。
