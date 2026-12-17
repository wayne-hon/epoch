# 必盈数据（biyingapi）数据源

> 依据：[日线与凭据](../../packages/datasource/src/endpoints/equity.daily-biying.ts) · [单股](../../packages/datasource/src/endpoints/equity.quote-biying.ts) · [全市场](../../packages/datasource/src/endpoints/cn.quote-all-biying.ts) · [逐笔](../../packages/datasource/src/endpoints/equity.ticks-biying.ts) · [资金分档](../../packages/datasource/src/endpoints/equity.moneyflow-biying.ts) · [股池](../../packages/datasource/src/endpoints/equity.pools-biying.ts) · [股池样本](../../packages/datasource/src/__tests__/biying-batch3.test.ts) · [行情契约](../../apps/api/src/contracts/market.ts) · [市场路由](../../apps/api/src/routes/market.ts) · [错误分类](../../packages/datasource/src/biying.ts) · [文档检查](../../packages/datasource/src/biying-docs-cli.ts) · [路径比对](../../packages/datasource/src/biying-docs.ts) · [契约测试](../../packages/datasource/src/__tests__/biying-contract.test.ts) · [编号清单](../../packages/datasource/src/endpoints/biying-manifest.ts) · [补充适配器](../../packages/datasource/src/endpoints/biying-catalog.ts) · [样本计划](../../packages/datasource/src/biying-verify.ts) · [验收入口](../../packages/datasource/src/biying-verify-cli.ts) · [离线覆盖](../../packages/datasource/src/__tests__/biying-catalog.test.ts) · [发布规则](../../packages/datasource/src/biying-schedule.ts) · [时钟回归](../../packages/datasource/src/__tests__/biying-schedule.test.ts) · [券商撮合](../../packages/datasource/src/broker-opening.ts) · [撮合验证](../../packages/datasource/src/__tests__/broker-opening.test.ts)

## 覆盖与验收

[官方文档中心](https://www.biyingapi.com/doc-center#api-docs)各分类共享导航。按编号去重，不按页面、请求次数或端点计数。当前清单的 200 项中，40 项使用 37 个专用适配器（股池等共用端点，#247 和 #293 各分五个周期），150 项由参数族生成，共 187 个端点。#313–321 未购 Pro，#291 需要企业专属域名，这 10 项只保留文档审计，不注册、不调用、不进入探针或订阅。普通 VIP 全市场接口仍可用。编号是映射依据，不把上游标题当稳定标识。

- `pnpm --filter @epoch/datasource audit:biying`：只读公开导航，双向核对编号、主机、路径前缀，并核对授权范围内的标题和数据更新规则，不读取证书。新增、缺失、冲突或路径变化需人工审阅，不自动放行。
- `pnpm --filter @epoch/datasource test src/__tests__/biying-catalog.test.ts`：离线逐项验证样本路径、入参、响应识别、禁用、脱敏和截断。合成行只验证契约，不证明供应商实际有数据。
- `pnpm --filter @epoch/datasource verify:biying` 默认不联网。追加 `--live 243 247` 仅验指定编号；`--live --all` 才运行当前可执行的 198 个样本。直连白名单适配器，不用缓存或备用源；单进程串行，避免与其他采集重叠。按编号和分支读 JSONL：`ok` 表示非空，另看过滤数及截断；`empty` 不等于数据完整，`host_blocked` 未发出。限流、证书拒绝或取消中止批次。遇到 403 应核对相应产品和授权，不自动补跑。

厂商时钟是预计发布时间，不是可用证明。编号、标题、更新周期、发布时间窗同源；时段内更新与日终更新可共存。发布边界会切换慢数据缓存键，避免沿用上一期结果；只有按需读取或已启用的[刷新订阅](agent-automations.md#数据日历与系统轨迹)才会实际请求。文档未说明具体时刻的归档不编造时间。

### 补充数据的边界

在系统数据源按中文名或编号搜索，如 `cn.market.by_122`（概念板块资金路线图）。先查接口详情的参数与样本。开启身份认证时，手动执行补充接口至少需要 researcher；常规探针不扫描这些产品。业务要自动采用时，先确认单位、时间截面、复权、缺失语义和授权，再接到对应的标准能力，不能直接把供应商数值混入行情或回测。

补充响应保留 `documentId` 和 `units: vendor`，按厂商顺序返回前 N 条有效行，通常默认 100、最多 500，最新分时最多 5。`received` 是本次读取行数，`skipped` 是无法识别的行数，`truncated` 只标识本地截断，不证明上游完整性。#109/#110 默认超时 180 秒（普通接口 20 秒，调用方显式的更短期限仍优先），可指定最多 5000 行，按完整 JSON 元素读取，16 MiB 上限。截断结果只代表前缀，不能作为全市场持仓样本。#263 是分钟指标，最多两个连续自然日，逐行校验交易日期，不能推断每个股票都有数据。#313–321 属于深度行情，独立于普通行情与全市场快照；业务码 108 归为产品授权拒绝，单独的 HTTP 403 不足以确定原因。

## 结论 / 契约

必盈数据以 `biying` 接入，下面是常用能力，实时等级和授权以运行时为准。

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
- 付费源顺序、禁用与显式覆盖见[供应商解析规则](../design/vendor-abstraction.md)。配置了密钥不等于获得了所查产品授权；确认实际 `usedId`、数据时间和降级原因。
- 未配置密钥时：capability 解析按 `requiresEnv` 把 biying 整体排除（`vendor_unconfigured`），链落到既有免费源；直接调 endpoint 会在 `buildRequest` 阶段失败为 `invalid_request`，**不发起请求**。
- [长周期](../../packages/datasource/src/endpoints/equity.extended-bars-biying.ts)与[北交所](../../packages/datasource/src/endpoints/cn.bse-biying.ts)有单独适配，不能拿沪深股票裸码路由代替指数或其他市场。周、月、年线日期是厂商周期标签，可能落在休市日，不代表最后成交日，更不能作为当时可知时间。
- 单股公开快照、资金分档、逐笔在去掉市场后缀前检查代码范围。`000001.SH` 和 `399001.SZ` 不得进入这三条股票路径；裸 `000001` 按深市股票处理。前缀检查不能代替上市状态或历史股池证明。

## 凭据与 URL

```text
GET https://api.biyingapi.com/hsstock/history/{code}.{market}/{level}/{fq}/{licence}?st=YYYYMMDD&et=YYYYMMDD&lt=N
GET https://api.biyingapi.com/hsstock/real/five/{code}/{licence}
GET https://api.biyingapi.com/hsindex/history/{code}.{market}/d/{licence}?st=YYYYMMDD&et=YYYYMMDD&lt=N
GET https://api.biyingapi.com/hsindex/real/time/{code}.{market}/{licence}
GET https://api.biyingapi.com/hsrl/ssjy/{code}/{licence}
GET https://api.biyingapi.com/hsrl/ssjy_more/{licence}?stock_codes={code1},{code2},…
GET https://api.biyingapi.com/hslt/list/{licence}
GET https://api.biyingapi.com/hslt/{ztgc|dtgc|qsgc|cxgc|zbgc}/{yyyy-MM-dd}/{licence}
GET https://api.biyingapi.com/hslt/primarylist/{licence}
GET https://api.biyingapi.com/hslt/sectors/{板块指数名称}/{licence}
```

- 系统 → 配置中的必盈 API Key 对应 `BY_API_KEY`。进程环境优先于密钥文件，修改后重启 API 再做单接口验证。
- `buildRequest` 是唯一拼接 licence 的地方；endpoint 的 `sourceUrl` 只写不带 licence 的路径前缀，所以 `GET /api/v1/datasource/interfaces` 的序列化描述不会泄露它。
- 厂商的错误响应可能把 licence **原样回显**（实测 404 响应体含 `licence` 字段），因此本层从不透传原始响应体，只保留 `code`/`message` 的语义。

## 日线（`cn.equity.daily_biying`）

### 请求参数

| 平台参数      | 上游参数               | 约定                                                                                                                                                                                     |
| ------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `symbol`      | 路径 `{code}.{market}` | 沪深按市场后缀或裸码映射，北交所用显式 `.BJ` 进入 `/bj/history`。                                                                                                                        |
| `from` / `to` | `st` / `et`            | `YYYY-MM-DD` → `YYYYMMDD` 闭区间。缺省时按 `limit` 估算窗口（≈5 交易日/7 自然日 + 余量，最少 30 天），`to` 缺省取「今天（东八区）」。**不会**发不带 `st/et` 的请求（那会返回全部历史）。 |
| `limit`       | `lt`                   | 1–500，默认 120。无 `from` 才传 `lt`；显式起始日期取整个窗口，调用方若需尾部 N 根应自行裁剪。                                                                                            |
| `adjust`      | `{fq}`                 | 默认 `forward`；`forward`/`qfq`→`f`（前复权，厂商默认），`backward`/`hfq`→`b`（后复权），`none`→`n`（不复权）。分钟级只允许 `n`。                                                        |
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

- 单股与全市场公开快照的 `v` 同时兼容官方手数和历史万手样本。分别乘 100、1,000,000，只有一个候选让 `成交额 / 股数 / 现价` 落在 [0.5, 2] 才接受；成交量和金额同时为零例外。此为平台量级检查，不是用价格估算股数。冲突时单股拒绝，全市场跳过；重复代码隔离，全坏报错。不能把此规则套到逐笔、多股或日线。
- `p`/`yc`/`o`/`h`/`l` 为当日**不复权**原始价；`pc` 是百分数（`1.89` = +1.89%），归一化为比率 `changePercent = pc / 100`（与平台 `QuoteSchema.changePercent` 一致）；`ud` 缺失时用 `p − yc` 推导。
- `hs`（换手率 %）与 `zf`（振幅 %）同样 `/100` 归一化为比率；`sz`/`lt` 映射总/流通市值（元）；`pe`/`sjl` 映射 `pe`/`pb`。其余字段（`lb`/`fm`/`zs`/`zdf60`/`zdfnc`）未纳入归一化。
- `t`（交易所本地时间，实测格式 `2026-12-04 15:35:03`）→ `date` + `time` + `timestamp`（按 `+08:00` 解析成 ISO-8601 UTC）；`t` 不可解析时三者省略，不伪造时钟。
- `symbol` 来自校验后的请求，不是响应对身份的独立证明。盘后检查交易日，不把取数时间当作打印时间。
- 未知/停牌代码若以 `200 + {code}` 返回，按下面的错误映射分类；空对象/空响应/非数值必填字段 → `decode_error`，绝不返回 0 价。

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
- 无分页、无北交所（京市另走 `/bj/list/all`）。200 + 空数组或全坏行按 `decode_error` 处理。
- 列表每日 16:20 更新，故缓存 TTL 1 小时（`cacheTtlSec=3600`）。

## 分钟 K 线（`cn.equity.minute_bars_biying`）

### 请求参数

| 平台参数      | 上游参数               | 约定                                                                                                                                                                                                                       |
| ------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `symbol`      | 路径 `{code}.{market}` | 同个股日线：平台形直用，裸码按前缀补交易所；`.BJ` 拒绝（北交所走 `/bj/*`）。                                                                                                                                               |
| `interval`    | 路径 `{level}`         | `5m`/`15m`/`30m`/`60m` → `5`/`15`/`30`/`60`，默认 `5m`。                                                                                                                                                                   |
| —             | 路径 `{fq}`            | **固定 `n`**：厂商文档明确「分钟级无除权数据，对应的参数为 n」。                                                                                                                                                           |
| `from` / `to` | `st` / `et`            | `YYYY-MM-DD` → `YYYYMMDD` 闭区间。缺省按 `limit` 与周期推导有界窗口（5m 48 根/日、15m 16、30m 8、60m 4，加周末/假期余量，最少 10 天）；**不会**发不带 `st/et` 的请求。显式窗口 >2 年按平台侧上限以 `invalid_params` 拒绝。 |
| `limit`       | `lt`                   | 窗口内最新 N 条，1–1000，默认 240（≈5 个交易日的 5m）。                                                                                                                                                                    |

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
- 梯队只用 `consecutiveBoards`（`lbc` 为正整数才提供）。`boardCount` 仍兼容累计板数；用股池测试核对：只有 `tj=5/3` 时总板数为 3，连续板数未知，不得登记为三连板。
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

执行器在端点解码前统一处理 HTTP 错误和成功响应里的业务码。保留实际 HTTP 状态及受控原因，丢弃原始消息和凭据，不跟随重定向。证书拒绝先检配置，权限不足核对产品，数据缺失核对日期，不连续重试。

| 上游情况                         | 包内 `code`        | 说明 / 处理                                                                             |
| -------------------------------- | ------------------ | --------------------------------------------------------------------------------------- |
| body `code` 400/422              | `invalid_params`   | 参数问题；调用方可修复，不重试、不降级。                                                |
| 401、403、带证书或授权错误的 404 | `upstream_blocked` | `licence_rejected` 或 `entitlement_denied`；不代表市场无成交。                          |
| body `code` 429 / HTTP 429       | `rate_limited`     | 上游显式限流（基础档 300 次/分钟）。                                                    |
| body `code` 5xx                  | `network_error`    | 上游异常，可降级；本层不重试，节奏交给 host governor。                                  |
| 其它 body `code`                 | `decode_error`     | 未知业务码，不猜测含义。                                                                |
| 其他 404                         | `http_error`       | 区分 `data_missing`、`not_found` 和无可解析正文；不能仅凭状态码推断证书失效。           |
| 空响应 / 非 JSON / 空对象        | `decode_error`     | 日线空**数组**例外：合法空窗口。                                                        |
| 缺 `BY_API_KEY`                  | `invalid_request`  | `buildRequest` 抛错，**不发请求**；capability 解析期整厂排除（`vendor_unconfigured`）。 |

## 限速与礼貌

普通主机默认串行 500ms。全市场公开快照走 `vip.biyingapi.com`，要求对应授权；按[沪深文档](https://www.biyingapi.com/doc_hs)的独立频率限制，平台强制串行且起始间隔至少 21 秒，配置只能进一步放慢。缓存 30 秒，失败不能改为全市场逐只请求。

请求频率和预算见 [主机策略](../operations/host-politeness.md)，实际授权上限需以所用账号为准。

## 供应商切换

按 [供应商解析规则](../design/vendor-abstraction.md) 核对已配置的厂商和优先顺序。检查实际返回的来源、时钟和单位，不能从静态目录推断实时可用性。

## 指数实时快照（`cn.index.quote_biying`）

`GET https://api.biyingapi.com/hsindex/real/time/{code}.{market}/{licence}`，一次一个指数；licence 仍在路径里。`capability=index.quote.cn`（该能力此前只有腾讯 `cn.index.quote.tencent`，本端点加入后**声明腾讯行为 fallback**，因此有 licence 时它是能力链首、腾讯是声明的备用源；无 `BY_API_KEY` 时 biying 被整厂排除，链首回到腾讯，行为与接入前一致）。`tier=probation`、`cacheTtlSec=2`。

- 参数：`{ symbol }`，必须是 `000001.SH`/`399001.SZ` 这类带交易所的指数代码；裸 6 位在沪深之间歧义，按参数错误拒绝（不猜）。
- 归一化：`{ symbol?, price, prevClose, change, changePercent(比率), open?, high?, low?, volume?(股), amount?(元), time }`。`ud` 缺失用 `p−yc` 推导，`pc` 百分数 → `/100`；`time` 必须可用（`t` 坏 → `decode_error`，实时报价不能没有打印时钟），输出 ISO-8601 `+08:00`。
- **成交量单位在交易所之间不一致**：沪市指数 `pv == v` 且 `v` 是手；深市指数 `pv ≈ v × 100` 且 `pv` 是股。因此 `volume` 仅在 `pv ≥ v×50` 时直接采用 `pv`，否则用 `v×100`；无 `v` 时按股票接口惯例把 `pv` 当股。`o/h/l/cje` 缺失时省略字段而不是补 0。
- 响应无 `symbol`，从 `Response.url` 回填（无 URL 时省略，不猜）；错误消息不回显 licence。
- 消费方：`GET /api/v1/index/quotes?symbols=000001.SH,399001.SZ,399006.SZ`（≤10 个代码，**无批量上游** → 每个代码一次能力调用），返回 `{status,data?:{quotes,asOf,skipped?},note?}` 且 `Cache-Control: no-store`；任一失败只计 `skipped`，全失败仍 200 `unavailable`。`GET /api/v1/market/overview` 的 `indices` 优先用该能力的实时快照覆盖 DB 摘要的 `quote` 字段（价格/前收/涨跌/涨跌幅/当日高低/成交量/`updatedAt`，**保留 DB 日线派生的 `sparkline`**），并返回 `live: { indices: "live"|"cached"|"missing", asOf, staleSymbols? }`：`asOf` 取最新**行情打印时间**而非请求时间；部分指数未刷新时 `staleSymbols` 列出回退到 DB 的代码；实时不可用或未配置 licence 时回退 DB 摘要、`live.indices="cached"` 且**不发起网络请求**，绝不 5xx。

## 全市场快照的可筛字段（`cn.quote.all_biying`）

`GET https://vip.biyingapi.com/hsrl/real/all/{licence}` 为[选股器](screener.md)、市场地图和竞价窗口提供公开快照。换手率、振幅、60 日与年初至今涨跌幅换算为比率，量比、市盈率、市净率保持数值；缺失字段不参与筛选。多股批量和券商全市场属于不同契约，不能交叉套用单位。

## 事件类数据可用性（经济日历 / 公告 / 快讯 / 龙虎榜）

交易提示、龙虎榜与交易日历不能替代完整公告和宏观事件日历。核对各端点的实际字段后再做跨源合并。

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

厂商**没有**宏观日历（CPI/PMI/利率/财报披露日等）与 7x24 快讯。平台现有的 `cn.calendar.trade_dates` 只是交易日历；事件页若需要宏观日历/快讯，必须另找官方或第三方源（如交易所公告页、国家统计局/央行发布日历、持牌资讯源），并在数据源层按「官方 > 公开网页 > 付费」的顺序接入（见 [crawl-policy](../operations/crawl-policy.md)）。

## 相关文档

- [capability / vendor 抽象](../design/vendor-abstraction.md)
- [数据源清单与接入要求](../design/data-sources.md)
- [主机级限速与熔断](../operations/host-politeness.md)
- [爬虫礼貌与访问预算](../operations/crawl-policy.md)
- [运行期密钥](../operations/secrets.md)
- [同花顺 Fuyao 数据源](fuyao.md)

## 补充接口

以下接口的厂商选择见 [供应商抽象](../design/vendor-abstraction.md)。

| endpoint                     | capability            | 上游                                                | 实测（2026-12-08） | 归一化要点                                               |
| ---------------------------- | --------------------- | --------------------------------------------------- | ------------------ | -------------------------------------------------------- |
| `cn.equity.ticks_biying`     | `equity.ticks.cn`     | `/hsrl/zbjy/[yyyyMMdd/]{裸码}/{licence}`            | 最新或指定交易日   | 日期在裸码之前，非查询参数；见下文                       |
| `cn.equity.stopprice_biying` | `equity.stopprice.cn` | `/hsstock/stopprice/history/{code}/{licence}?st&et` | 6 行 / 235B        | `{h,l,t}`→`{limitUp,limitDown,date}`；无涨跌幅限制行丢弃 |
| `cn.market.lhb_biying`       | `market.lhb.cn`       | `/hilh/mrxq/{licence}`                              | 12 类别 / 5.7KB    | v 万股→股、e 万元→元、val%→比率；类别键透传不翻译        |

### 逐笔与开盘撮合

券商全市场 #245 最多允许 12000 行，不接受截断快照。仅在上海 09:25 至 09:30 前接收，严格要求当日 09:25 分钟成交、价等于开高低、精确股数 `pv` 与成交额 `cje` 能对应，冲突裸码隔离。迁移 `0031` 保存真实成交额和昨收；后到逐笔只为同价记录补曲线，不覆盖原价量与观察时间。公开 #292 如仍为前一交易日收盘，只有其收盘与券商昨收相符时才按价格等比例推算竞价流通市值，标 `previous_close_scaled`，不是厂商直接披露的实时流通市值。

无日期走最新逐笔，交易时段约每小时刷新，不能代替实时竞价。带日期走 2026-08-13 起的盘后归档；只用于回顾，不回写事前快照。倒序先归一为升序；错日、混日或多条冲突撮合拒绝。09:25 前 `ts=0` 只留指示曲线，不能累加或当成交；开盘要求 09:25 分钟内唯一的方向标记 1/2 成交（保守识别，可能漏掉中性撮合），收盘只取 15:00 分钟。连续交易的中性记录保留为未知方向。厂商方向不是资金身份。

### 主动成交分档

区间请求走不含日期的 `transaction` 路径，同时传 `st/et`，最多 365 个自然日；不拆分补抓。`t` 可为交易日或带时分秒，按上海日期归一。重复或超出显式请求日期的结果拒绝；返回最近 `limit` 条。缺日不填零。

[资金流日线](../../packages/datasource/src/endpoints/equity.moneyflow-biying.ts) 通过 `equity.moneyflow.cn` 返回主动买、主动卖与四个规模档，单位元。只用主动侧，不能重复相加被动侧或套用语义未核实的 `jlr`。大单口径含特大单。主动差与大单差均除以全档主动买卖总额，跨日压力用可用日差额之和除以总额之和。只描述订单方向，不能视作账户身份或市场净流入。

[研究工具](../../apps/api/src/agent/flow.ts) 仅取最近 1–20 个已收盘交易日。非目标日期、同日重复、零分母、分档与单侧合计超过 1 元及百万分之一两者中较大的容差时不纳入，逐日列缺口；请求失败只报告错误类别，不转发原始厂商错误。用[对照测试](../../apps/api/src/agent/attention.test.ts)验证总方向与大单方向相反、错日和断档。

### 龙虎榜聚合、交易提示、新股日历

| endpoint                                  | capability                  | 上游                        | 实测              | 归一化要点                                                                              |
| ----------------------------------------- | --------------------------- | --------------------------- | ----------------- | --------------------------------------------------------------------------------------- |
| `cn.market.lhb_stock_rank_biying`         | `market.lhb.stock.cn`       | `/hilh/ggsb/{n}/{licence}`  | 156 行            | 金额万元→元（可负）；count 上榜次数                                                     |
| `cn.market.lhb_branch_rank_biying`        | `market.lhb.branch.cn`      | `/hilh/yybsb/{n}/{licence}` | 240 行            | top3 为买入前三股票名（自由文本）                                                       |
| `cn.market.lhb_institution_biying`        | `market.lhb.institution.cn` | `/hilh/jgxw/{n}/{licence}`  | 82 行             | be/se/ende 万元→元                                                                      |
| `cn.market.lhb_institution_trades_biying` | `market.lhb.trades.cn`      | `/hilh/xwmx/{licence}`      | 107 行            | buy/sell 万元→元；type 原样保留（docx 未定义）                                          |
| `cn.market.tips_biying`                   | `market.tips.cn`            | `/hitc/jrts/{licence}`      | 16 类别 / 50.8KB  | 只做结构归一化：类别键 + 原句数组，不解析句式                                           |
| `cn.market.new_listings_biying`           | `market.new_listings.cn`    | `/hslt/new/{licence}`       | 4,042 行 / 1.52MB | `st/et` 被厂商忽略 → 端点内按窗口裁剪（3–120 天，默认 -7..+30）；只归一化单位明确的字段 |

**新股日历的体积处理**：该响应约 1.5MB，且厂商不接受日期参数。端点固定缓存 1 小时、默认只回 37 天窗口、`limit` ≤ 500，实测 2026-12-01..2027-01-10 窗口返回 7 行。
