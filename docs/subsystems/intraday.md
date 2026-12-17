# 分时接口 + API（今日分时 / 5·15·30·60 分钟 K 线）

> 依据：[`intraday-model.ts`](../../apps/web/src/components/symbol/intraday-model.ts) · [`equity.intraday-today.ts`](../../packages/datasource/src/endpoints/equity.intraday-today.ts) · [`instruments.ts`](../../apps/api/src/routes/instruments.ts) · [撮合时间校验](../../apps/api/src/services/auction-live-window.ts) · [时钟测试](../../apps/api/src/services/auction-live-window.test.ts) · [分钟适配器](../../packages/datasource/src/endpoints/equity.minute-bars-biying.ts) · [小时灌数](../../packages/db/src/scripts/ingest-hourly.ts) · [分钟测试](../../packages/datasource/src/__tests__/biying-batch2.test.ts) · [路由测试](../../apps/api/src/routes/instruments-depth.test.ts)

[分钟适配器](../../packages/datasource/src/endpoints/equity.minute-bars-biying.ts)与[小时灌数](../../packages/db/src/scripts/ingest-hourly.ts)共用 `equity.minute_bars.cn`。分钟与五档区块附 `usedId/degraded`，京市五档走 `quote.depth.bse.cn`，各周期京市 K 线共享 `/bj/history`。错码或错周期不展示。小时线按收线时钟减一小时落库，记录实际来源分布；不能将 Pro 授权与普通分钟线混用。验证：`pnpm --filter @epoch/api test src/routes/instruments-depth.test.ts`、`pnpm --filter @epoch/db test src/scripts/__tests__/ingest-hourly.test.ts`。

## 一、两个 API 契约

两个路由都是**单块可降级**信封，与 `/profile` 的块约定一致：**恒为 HTTP 200**，
块失败只是 `status: "unavailable"` + `note`，绝不让整页/整块 5xx（日 K 仍可用）。

### 1.1 `GET /api/v1/instruments/{symbol}/intraday`

```json
{
  "status": "ok",
  "data": {
    "symbol": "600519.SH",
    "name": "贵州茅台",
    "date": "2026-12-03",
    "prevClose": 1481.78,
    "points": [
      {
        "time": "09:30",
        "price": 1477.02,
        "avgPrice": 1477.02,
        "volume": 16300,
        "amount": 24075426
      }
    ]
  }
}
```

- `time`：`HH:MM`（交易所本地时间），只覆盖连续竞价 **09:30–11:30 / 13:00–15:00**。
- `price`：该分钟**收盘价**（图上价格线）；`avgPrice`：该分钟的运行均价（VWAP，图上均价线，上游没给则省略）。
- `prevClose`：昨收，图上基准线（上游没给则省略，前端需自行兜底）。
- 失败：`{ "status": "unavailable", "note": "Intraday series unavailable (network_error)." }`（仍是 200）。
- 缓存：接口层 TTL **5s**（盘中刷新足够，避免打上游）。

### 1.2 `GET /api/v1/instruments/{symbol}/minute-bars?interval=5m&limit=240`

```json
{
  "status": "ok",
  "data": {
    "symbol": "600519.SH",
    "interval": "5m",
    "bars": [
      {
        "time": "2026-11-27T09:35:00+08:00",
        "open": 1469.99,
        "high": 1470,
        "low": 1459.99,
        "close": 1463,
        "volume": 247320,
        "amount": 362047580.2715
      }
    ]
  }
}
```

- `interval`：`5m | 15m | 30m | 60m`，默认 `5m`；`limit`：尾部根数，默认 **240**、上限 **1000**。
- `time`：K 线**结束时刻**的 ISO-8601，带 `+08:00` 交易所偏移（不是 UTC；前端按字符串时间轴画可避开午休空隙）。
- `volume` 单位**股**、`amount` 单位元，价格**不复权**（与 `cn.equity.kline_sina` 同一 feed）。
- 空数组 `bars: []` 是正常结果（停牌/无历史）；上游 `null`（未知代码）才是 `decode_error` → `unavailable`。
- 失败语义同上；缓存：接口层 TTL **30s**。

OpenAPI：`/openapi.json` 中可见两条新 path（`getInstrumentIntraday` / `getInstrumentMinuteBars`）。

## 二、字段来源与单位

| 归一化字段           | 今日分时（东财 primary）                                          | 今日分时（腾讯 fallback）                                 | 分钟 K 线（新浪）                                                   |
| -------------------- | ----------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------- |
| 上游                 | `push2his…/trends2/get`（`ndays=1&iscr=0`）                       | `web.ifzq.gtimg.cn/appstock/app/minute/query`             | `quotes.sina.cn/…/CN_MarketDataService.getKLineData`                |
| 列/行格式            | `fields2=f51..f58` 的 **CSV 字符串**：时间,开,收,高,低,量,额,均价 | `HHMM 价格 累计量 累计额`（累计量**手**、累计额**元**）   | `[{day, open, high, low, close, volume, amount}]`（全为数值字符串） |
| `time`               | `f51` 的 `YYYY-MM-DD HH:MM` → 只留 `HH:MM`                        | `HHMM` → `HH:MM`                                          | `day` = K 线结束时刻 → ISO +08:00                                   |
| `price`              | `f53`（分钟收盘）                                                 | 行内价格（= 分钟收盘）                                    | —                                                                   |
| `avgPrice`           | `f58` 运行均价                                                    | `累计额 / (累计量 × 100)`（实测与 `f58` 一致到 3 位小数） | —                                                                   |
| `volume`             | `f56` **手 ×100 → 股**                                            | 累计量差 **手 ×100 → 股**                                 | 上游已是**股**                                                      |
| `amount`             | `f57` 元                                                          | 累计额差 元                                               | 上游已是元                                                          |
| `date`               | 首行日期                                                          | `data.date`（`YYYYMMDD`）                                 | 逐根 `day` 自带日期                                                 |
| `name` / `prevClose` | `data.name` / `data.preClose`                                     | `qt[<code>][1]` / `qt[<code>][4]`                         | 无（此接口不需要）                                                  |

**单位约定（全平台一致）**：A 股 `volume` 一律**股**。东财 trends 的 `f56`、腾讯分钟的累计量都是**手**，
接口层已 ×100；新浪分钟线本身就是股。实测佐证：

- 东财 600519 2026-12-03：全天 29,835 手 = **2,983,500 股**、额 4,403,979,326 元；
- 腾讯累计 29,837 手 = **2,983,700 股**、额 4,404,361,347.94 元（与东财差 57 股，来自「手」取整）；
- 新浪 5m 当日合计 **2,983,443 股** / 4,403,979,322.23 元 = `cn.quote.sina` 当日总量。

**时区**：两个上游都是交易所本地时间（Asia/Shanghai，UTC+8 无夏令时）。分时点只保留 `HH:MM`；
分钟线转成带 `+08:00` 的 ISO，**不要**再用 `Date` 转 UTC 后画图（会把午休/收盘位置整体平移）。

**时间轴与清洗**：

- 东财 `trends` 时间为 `09:30…11:30、13:01…15:00`（共 **241** 点）；腾讯为 `09:30…11:30、13:00…15:00`
  并在 **15:06–15:30** 额外打印盘后固定价格行（量额不再变化）。接口层统一**只保留连续竞价时段**，
  09:25 集合竞价行、15:06+ 盘后行全部丢弃并计入 `skipped`。
- 坏行（列数不足、时间非法、价格 ≤0、非数值、累计量回退）**逐行丢弃并计数**，不让一行坏数据毁掉整包；
  **全部不可用**才 `decode_error`（让 fallback 接管，而不是画一条空线）。
- 分时按 `time` 升序、同一分钟保留最后一次出现；分钟线按 `time` 升序、同一时刻保留后者。

## 三、能看多久：只有今日 vs 可回看 N 日

| 数据                       | 范围                | 实测上限                            | 说明                                                                                                         |
| -------------------------- | ------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 今日分时（东财 `ndays=1`） | **最近 1 个交易日** | 241 点                              | 收盘后返回的仍是当日；非历史归档。上游 `ndays` 最多支持 5 天，当前**有意固定 1**（多日走分钟线，语义更清楚） |
| 今日分时（腾讯备胎）       | 最近 1 个交易日     | 242 点（裁盘后前 267 行）           | 与东财同一口径；15:00 后不再变化                                                                             |
| 分钟 K 线（新浪）          | **多日回看**        | `datalen=1000` 实测返回 **1000 根** | 5m：48 根/日 → **≈20.8 个交易日**；15m ≈41 日；30m ≈83 日；60m ≈250 日（4 根/日）                            |

- `datalen=1000` 实测：144,625 bytes、226ms，覆盖 2026-11-05 10:15 → 2026-12-03 15:00（首根为半天，因窗口从中间截断）。
- 接口 `limit` 上限即 1000（`params` 校验 → `invalid_params`；API 层 query 校验 → 400）。
- **历史 1 分钟不可用**：免费源只有上述「今日」与「分钟 K 线 5/15/30/60」，没有可回溯的历史 1 分钟。UI 不要承诺。

## 四、历史 1 分钟的付费路径（未接入，仅方案）

`cn.equity.minute_bars` 只覆盖 5/15/30/60 分钟。若产品需要「历史逐分钟」：

1. **Tushare Pro `stk_mins`**（首选候选）：分钟行情，支持 `1min/5min/15min/30min/60min`，
   按 `ts_code + freq + start_date/end_date` 拉取；**需付费/积分**且有单次行数与频次限制。
   接入方式已由厂商抽象层铺好：新增 `vendor: "tushare"` 的 endpoint（`capability: "equity.minute_bars.cn"`），
   复用现有 `TUSHARE_TOKEN` 凭据与 `equity.daily_tushare` 的 `POST api.tushare.pro` 形式；无 token 时注册为
   `blocked` 且不进链（与现有占位源一致）。注意其分钟数据同样是**不复权**，且历史可能被供应商回溯修订（非 PIT）。
2. 其他付费源：聚宽/米筐/掘金/通联数据、Wind/iFinD（专业终端授权），均可按同样「vendor + endpoint + capability」
   三步接入；付费源按 `VENDOR_PRIORITY` 默认排在最前，业务代码不需要改。
3. 东财 `trends2` 的 `ndays` 可到 5（最多 5 天 1 分钟），但**随时可能被 WAF 封**，只能作为锦上添花，
   不能作为历史 1 分钟的长期承诺；真要历史分钟建议直接买付费源。

接入前建议先确认：复权口径（不复权 vs 前复权）、时间戳时区、成交量单位（手/股）、分钟线是「左开右闭」还是「右开左闭」。

## 五、接口层实现要点

| 接口 id                       | tier          | rateLimitClass    | cacheTtl | fallbacks                     | 说明                                                    |
| ----------------------------- | ------------- | ----------------- | -------- | ----------------------------- | ------------------------------------------------------- |
| `cn.equity.intraday_today`    | **probation** | `eastmoney_push2` | 5s       | `cn.equity.intraday_today_tx` | 东财 trends2；push2his 有 WAF 历史，走 host 限速/熔断   |
| `cn.equity.intraday_today_tx` | **certified** | `none`            | 5s       | —                             | 腾讯分钟（备胎），形状与主源完全一致                    |
| `cn.equity.minute_bars`       | **certified** | `none`            | 30s      | —                             | 新浪分钟 K 线，`scale=5/15/30/60` 映射 `5m/15m/30m/60m` |

- 不根据单次探针推断可用性，核对 [生效等级与人工约束](../operations/tier-policy.md)。
- 能力/厂商标注集中在 `packages/datasource/src/vendors.ts` 的 `ENDPOINT_ANNOTATIONS`：
  `equity.intraday.cn`（东财 + 腾讯两个端点）、`equity.minute_bars.cn`（必盈、新浪）。
  调用方可以只依赖能力（`client.run("equity.intraday.cn")`），将来换付费源不需要改调用点。
- `equity.minute_bars.cn` 现在有**两个** endpoint：`cn.equity.minute_bars`（新浪，**certified**，本文件上表的契约不变）与
  `cn.equity.minute_bars_biying`（必盈，`probation`，`history/{level}/n`，30s TTL，声明新浪为 `fallbacks`）。
  排序规则：配置了 `BY_API_KEY` 时必盈排在链首、新浪作为回退；未配置密钥时必盈被 `vendor_unconfigured` 整体排除，
  链首仍是新浪，**行为与接入必盈之前完全一致**。两者归一化契约相同（`time` 带 `+08:00`、`volume` 股、`amount` 元、价格不复权），
  切换厂商不需要改 API 或前端。两个来源均支持最多 1000 根，长窗口不绕过能力链；休市、上市时间或停牌可能使样本短于请求。
  细节见 [必盈数据](biying.md)。
- `cn.equity.intraday_today` 声明 `fallbacks` 而非硬编码降级：东财失败（网络/HTTP/schema/推流被拒）时
  `DatasourceClient` 自动按链执行并返回 `usedId`/`degraded`/`notice`。
- **body 不含 symbol/interval**（新浪分钟线）：接口层从请求 URL（真实 `Response.url`）回读 `symbol` 与 `scale`，
  避免「猜周期」；测试替身不带 `url` 时 `decode_error`，不伪造。API 层在 payload 缺 `symbol` 时用路径参数补齐。

## 六、失败语义（供前端消费）

| 情况                                       | HTTP    | 响应                                                | 前端建议                                |
| ------------------------------------------ | ------- | --------------------------------------------------- | --------------------------------------- |
| 上游任一源成功                             | 200     | `status: "ok"` + `data`                             | 正常绘制                                |
| 全部源失败（封禁/超时/坏包）               | 200     | `status: "unavailable"` + `note`（含错误码）        | 显示「今日分时暂不可用」，日 K 不受影响 |
| 非法 symbol（如 `AAPL`）                   | 200     | `status: "unavailable"`，`note` 含 `invalid_params` | 同上；不弹全局错误                      |
| `interval` 非 5m/15m/30m/60m、`limit` 越界 | **400** | 统一错误信封                                        | 这是调用方 bug，应修请求                |
| 未知路由 / 其它系统错误                    | 404/5xx | 现有错误契约                                        | 按全局错误处理                          |

`note` 是诊断文本（英文、非本地化），前端应渲染自己的兜底文案；`status` 才是判定依据。

## L2 数据可用性（逐笔 / 资金流 / 筹码）

个股页需要「L2」时，先把需求拆成三件不同的事，因为三个来源的可用性完全不同。下表的探测都在 2026-12-07 用真实密钥做过，每接口 1 次请求、间隔 ≥800ms。

| 需求                       | 来源                                 | 状态                                                                         | 结论                                                                                      |
| -------------------------- | ------------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 五档盘口（买卖各 5 档）    | 必盈 `GET /hsstock/real/five/{code}` | **已接**：`cn.equity.depth_biying` → `GET /api/v1/instruments/:symbol/depth` | 可直接用，3s 缓存，`asks`/`bids` 各 5 档、`volume` 已从手换算成股、`time` 为 `+08:00` ISO |
| 逐笔成交                   | `equity.ticks.cn`                    | 最新及指定日期                                                               | 用于撮合留痕和开盘回放，非实时订单簿                                                      |
| 资金流（大单/特大单 买卖） | `equity.moneyflow.cn`                | 日频                                                                         | 用于已收盘分档复核                                                                        |
| 筹码峰 / 筹码分布          | 两个付费源都没有                     | **不可用**                                                                   | 只能按日线与换手率**估算**，UI 必须标注「估算」                                           |

逐笔方向、归档时钟、竞价匹配和资金分档口径见[必盈契约](biying.md#逐笔与开盘撮合)。

### 筹码分布

必盈与同花顺 OpenAPI 都没有直接的筹码分布接口。可行的落法是**估算**，并在 UI 上明确标注：

- 输入：本地日线（`/api/v1/instruments/:symbol/candles`，≤250 根）；
- 每日筹码按 `high`/`low` 的三角分布分配到价格格点，历史筹码按当日换手率衰减（`1 - turnover`）；
- 输出：筹码峰、90%/70% 成本区间、当前价获利盘比例；
- 必须标注「估算值（日线换手衰减模型）」，禁止与厂商原始数据混排。

### 竞价块（2026-12-09 起）

`GET /instruments/{symbol}/intraday` 的 `data` 可带可选 `auction`：

```json
{
  "date": "2026-12-09",
  "source": "biying",
  "open": { "time": "09:25:01", "price": 12.59, "volume": 424900 },
  "close": { "time": "15:00:01", "price": 12.82, "volume": 2769200 }
}
```

数据来自 `auction_prints` 表：每日 `capture:auction` 任务从必盈逐笔抽取——
开盘取 09:25 撮合行，收盘取 15:00 撮合行；**金额不落库**（厂商不给
竞价成交额，`price × volume` 属于估算）。`session=open` 的行还带 `curve`：09:15–09:25
的**指示性序列**（`ts=0` 行，`volume` 是当时累计可成交量，可因撤单回落、**不可求和**），
供分时图画出「开盘竞价段」。

**采集范围只含股票**：指数没有单一竞价逐笔，而且厂商逐笔路径只用裸 6 位码——`000001.SH`（上证指数）会按前缀解析成 `000001.SZ`（平安银行）。2026-12-10 首次全市场采集实测发现 000001.SH / 000688.SH 被写入股票竞价，已删除并收窄为 `asset_class = equity`（覆盖 5,222/5,229 = 99.87%，缺的 7 只与日线采集的厂商缺口一致）。

### 竞价取数按交易日，不按自然日（2026-12-10）

分时左栏的竞价**跟随交易日（session），不是 00:00 翻页**：

- 当日竞价还没留痕时（00:30、09:00、甚至 09:15–09:25 盘中），接口回退到**最近一个已留痕
  交易日**的竞价，并把 `auction.date` 返回为该日——所以早上打开看到的是「昨天的竞价」，
  不会因为过了午夜而清空；
- 当日竞价一旦留痕就切到当日。为了不等 16:10 的收盘任务，关注列表在 **09:31**（开盘竞价）
  与 **15:01**（收盘竞价）各有一次幂等即时留痕任务；
- 09:25–09:31 与 15:00–15:06 尝试拉取股票当日逐笔。交易日必须同时匹配分时日期和上海当日，撮合时钟不能晚于现在。`live` 表示当次直接取到撮合，不保证逐笔实时刷新。未发布或错日时回落到带日期的留痕；
- 没有更早留痕的标的（从未采到）就不出现竞价块——不回退到猜测；
- 不同市场各有自己的会话周期（A 股 09:15–09:25 / 14:57–15:00，港股、美股不同）；当前
  只有 A 股，规则按「市场 + 客户端日历」实现，扩展到其他市场时沿用同一套"最近已留痕会话"
  的回退，而不是自然日。

### 集合竞价：图里只留价格线，匹配图放进左栏（2026-12-10）

- **主图不画逐笔**：竞价段不再占额外的横轴宽度（K 线/分时才是主体），只保留开盘/尾盘
  两条撮合价水平线。
- **开盘竞价侧栏（图左）**：参考价台阶（上）+ 累计匹配量柱（下）的**匹配图**；
  **尾盘竞价侧栏（图右）**：15:00 最终撮合价/量（厂商无盘中序列，只有单点）。
  两个侧栏的未匹配区都是中线以上卖量（绿）、以下买量（红）。
- **未匹配量从哪来**：逐笔只有价格 + 累计匹配量，厂商不给未匹配量。API 内置一个
  采样器，在 **09:15–09:25 / 14:57–15:00 每 5 秒**抓一次五档盘口（买一量/卖一量 =
  未匹配余量），写 `auction_book_snapshots`，随分时 payload 的 `auction.open.book` /
  `auction.close.book` 返回。
- **覆盖范围**：只采关注列表（featured watchlist）+ `AUCTION_BOOK_SYMBOLS` 显式配置的
  标的（全市场 × 每 5 秒会直接打爆日预算）；历史从采样器上线后累积。
- **没有采样就没有数据**：样本缺失时左栏显示「未匹配量待采样」，不补猜。

分时图的呈现（2026-12-10 起）：

- **左侧明细栏**：与筹码峰同一交互层级的开关（默认开、偏好持久化在 `epoch.chart.auction`）。栏内展示
  撮合结果（09:25 价/量、相对昨收）、竞价区间、**逐笔变化**（每个指示 print 的价格与累计匹配量增量，
  负增量标记「撤」并计入撤单统计）、末笔指示价，以及尾盘竞价结果。厂商逐笔不带委托笔数/未匹配量，
  面板只做厂商数字之间的算术，不推断；开关关闭时恢复顶部图例条的紧凑样式。

- 图例上方一行：`开盘竞价 09:25 · 价 · 量` / `尾盘竞价 15:00 · 价 · 量` /
  `开盘竞价过程 09:15–09:24` / `竞价留存 {date}`；
- 图上：开盘/收盘两个撮合价画水平虚线并带轴标签；`curve` 画成 **09:15–09:25 的点线**，
  位于连续竞价（09:30）之前——横轴为负 slot，竞价段与 09:30 之间由轴标签自然分界；
- 竞价段不参与均价线/成交量直方图：指示量是累计值，当分钟量画会误导；
- 没有采集到的日期**不出现该字段**，分时图只画实时线与昨收线，绝不补一个猜测的竞价价。
  ——开盘取
  最后一条 `ts=0` 累计量的终值，收盘取 `15:00:0x` 撮合行；**金额不落库**（厂商不给
  竞价成交额，`price × volume` 属于估算）。没有采集到的日期**不出现该字段**，
  分时图此时只画实时线与昨收线，绝不补一个猜测的竞价价；采集到则画两条虚线并
  标注「开盘竞价 / 尾盘竞价 / 竞价留存日期」。
