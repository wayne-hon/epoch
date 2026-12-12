# 个股页与个股档案 API

> 最后核对：2026-12-07

个股页（`/symbols/[symbol]`）是平台密度最高的一屏：满幅三栏、20+ 个指标、
日 K 画线、多股叠加对比、五档盘口和筹码估算。本文是该页面与其数据来源的
规范说明：每个数字来自哪个接口的哪个字段、哪些数字是反推/估算、失败时如何
降级。API 契约的 zod 定义在 `apps/api/src/contracts/instruments.ts`。

## 一、页面结构

满幅（不居中、不用 `page-shell` 的 86rem 窄栏），页面左右内边距 6px（`px-1.5`），
面板之间 6px（`gap-1.5`）。三栏断点：

| 视口          | 栅格                                                        | 实测列宽（1440×900） |
| ------------- | ----------------------------------------------------------- | -------------------- |
| `< 1024px`    | 单列，顺序：图表 → 关键指标/行业/档案 → 五档/资金/逐笔/公告 | 390 无横向溢出       |
| `1024–1279px` | `240px / minmax(0,1fr) / 220px`                             | —                    |
| `≥ 1280px`    | `300px / minmax(0,1fr) / 280px`                             | 300 / 836 / 280      |

- **左栏**：关键指标（两列 × 22px 行高）、同行业定位、公司档案；
- **中栏**：价格走势卡（分时 / 5日 / 日K / 对比 + 画线工具 + SMA 叠加）、
  筹码分布（估算）、研究入口；
- **右栏**：五档盘口（常驻，不再藏进分时 Tab）、资金、逐笔成交占位、最新公告。

面板外壳统一 `<SymbolPanel>`：标题 10px、竖向 padding 3px、边框 1px；表格/指标
行高 20–22px。报价头（最新价/涨跌额/涨跌幅/数据时间/三个研究入口）压缩到约 72px
高，页面首屏在 1440×900 内可同时看到报价、图表与右栏。

A 股口径：**红涨绿跌**走 token（`text-down` 红、`text-up` 绿，由
`components/symbol/tone.ts` 的 `quoteToneClass()` 统一）；颜色不允许写死 hex。

## 二、关键指标与来源

`components/symbol/metrics-model.ts`（纯函数，单测 `metrics-model.test.ts`）负责把
各数据块拼成面板行，每行带 `source`，UI 用 `*` 标注反推/估算并在 `title` 里写出来源。

| 指标                | 来源（接口 / 字段）                                                            | 单位 / 口径                                             | 缺失时 |
| ------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------- | ------ |
| 今开/昨收/最高/最低 | profile `quote.{open,prevClose,high,low}`（新浪快照）                          | 元，不复权                                              | 暂无   |
| 成交额 / 成交量     | profile `quote.amount / volume`                                                | 元 / 股                                                 | 暂无   |
| 市盈率(动)          | profile `stats.pe`（必盈 `cn.equity.quote_biying` `pe`）                       | 倍，厂商口径                                            | 暂无   |
| 市盈率(静)          | **无来源**（需要年报 EPS 源）                                                  | —                                                       | 暂无   |
| 市净率              | profile `stats.pb`（必盈 `sjl`）                                               | 倍                                                      | 暂无   |
| 换手率              | profile `stats.turnoverRate`（必盈 `hs / 100`）                                | 比率（`0.0046` = 0.46%）                                | 暂无   |
| 振幅                | profile `stats.amplitude`（必盈 `zf / 100`）                                   | 比率；无厂商值时用 `(high-low)/prevClose` 反推          | 暂无   |
| 总市值              | profile `stats.marketCap`（必盈 `sz`）                                         | 元；无厂商值时 `sharesOutstanding × price` 并标「反推」 | 暂无   |
| 流通市值            | profile `stats.floatMarketCap`（必盈 `lt`）                                    | 元                                                      | 暂无   |
| 总股本              | `instruments.sharesOutstanding`（库内真实值）；缺失时 `marketCap ÷ price` 反推 | 股；反推行标 `*`                                        | 暂无   |
| 流通股本            | `floatMarketCap ÷ price`，**反推**                                             | 股，标 `*`                                              | 暂无   |
| 每股收益            | `price ÷ pe`，**反推**                                                         | 元/股，标 `*`                                           | 暂无   |
| 股息率              | **无来源**（需要每股分红源）                                                   | —                                                       | 暂无   |
| 52 周最高/最低      | profile `history.high52w/low52w`（库内 250 根日线）                            | 元                                                      | 暂无   |
| 年初至今            | profile `history.changeYtd`（库内日线，见 §三）                                | 比率，红涨绿跌                                          | 暂无   |
| 量比                | **计算值**：`今日成交量 ÷ (近 5 日均量 × 已开市时间占比)`                      | 倍，标 `*`（公式在行 tooltip）                          | 暂无   |
| 30 日年化波动率     | detail `stats.volatility30d`（库内日线）                                       | 比率                                                    | 暂无   |

量比的边界条件（`metrics-model.deriveVolumeRatio`）：至少要 5 个正成交量交易日；
开盘前 5 分钟内不显示（比值会爆炸）；行情时间戳与「今天」不同（收盘后/周末）时按
完整交易日 240 分钟计算。已开市分钟由快照自带的打印时钟换算，不用页面当前时间。

## 三、估值块与年初至今（API）

`GET /api/v1/instruments/{symbol}/profile` 仍是**一次往返 + 五块独立降级**：
`instrument / quote / history / stats / announcements`，每块 `{ status, data?, note? }`，
整体恒 200，未知 symbol 才是 404。

- `stats` 在原有 `marketCap` 之外新增可选字段：`floatMarketCap / pe / pb / turnoverRate /
  amplitude / marketCapSource("vendor"|"derived") / asOf`。数据来自接口层
  `cn.equity.quote_biying`（必盈单标的快照，`quote.snapshot.cn` 能力成员）；该调用失败
  或未配置 `BY_API_KEY` 时自动回退到 `sharesOutstanding × price`，并标
  `marketCapSource: "derived"`。
- `history` 新增可选 `changeYtd`（比率）：取窗口内「上一年最后一个收盘」为基期，
  用最新收盘除之；若 250 根窗口起点已在新的一年、或最新 bar 不是今年，则**省略该字段**
  而不是用年内第一根近似。
- 字段没有来源就不出现（`pe`/`pb` 缺失时没有该键），前端渲染「暂无」，绝不补 0。

## 四、画线工具

工具：趋势线、水平线、垂直线、矩形、斐波那契回撤 + 清除。选型是 **SVG overlay**，
不是 lightweight-charts 的 series/primitive：

- 图表暴露 `timeScale().coordinateToTime(x)` 与 `series.coordinateToPrice(y)`，覆盖层
  复用这两个换算把业务锚点（`{time, price}`）投影成像素；图表平移/缩放到新的可见区间时
  重新投影（订阅 `subscribeVisibleLogicalRangeChange`），不需要往图里塞 series；
- 覆盖层 `pointer-events` 仅在工具激活时打开，其余时间不拦截图表的拖拽/缩放；
  工具激活时滚动/缩放被临时关闭，单击落在价格轴/时间轴区域会被忽略；
- 画线不参与右侧价格轴计算：价格轴仍只由 K 线 series 决定（与分时图的
  `plausibleAverage` 同一条原则——异常值不得拉伸坐标轴）；
- 存储：`localStorage["epoch.symbol.drawings.<SYMBOL>"]`，按标的分键，最多保留 60 条；
  读取时逐条 zod 式校验（未知 kind、坏锚点、非正价格直接丢弃），JSON 损坏视为空画布；
  写入失败（隐私模式/配额满）只影响持久化，当前会话的画线仍可用；
- 爆击上限时**丢最旧一条**（用户可见旧线消失），不是静默拒绝。

手势：水平线/垂直线单击落点；趋势线/矩形/斐波那契需两次单击（第一点后显示虚线预览）。
画线只在日 K Tab 生效，分时/对比不叠加。

## 五、多股叠加对比

「对比」Tab 最多 4 条线（当前标的 + 3 只），数据用
`GET /api/v1/instruments/{symbol}/candles?interval=1d&limit=120` 的日线：

```text
base_i = 窗口内该标的第一个可用收盘
value_t = (close_t / base_i - 1) × 100   // 累计涨跌幅（%）
```

每只标的按**自身**首个收盘归一（不是按共同日期），因此比较的是区间涨跌幅而不是价格
水平；右侧坐标轴是**百分比轴**（`priceFormat: custom`），与主 K 线价格轴完全隔离。
颜色来自 token（`chart-palette.series`：accent / warning / 红 / 绿，仅作序列身份，
不代表涨跌）；图例可增删，输入支持裸 6 位码（6/9→.SH、0/3→.SZ、4/8→.BJ、920→.BJ），
非法代码保留图例行并标「未找到该标的」，不画假线。

## 六、筹码分布（估算）

两个付费源都没有筹码/持仓成本接口，所以该块是**估算值**：UI 标题带「估算」徽章，
副标题写明窗口，footer 打印公式。输入全部是真实数据：库内日线（≤250 根）与
自由流通股本（`floatMarketCap ÷ price` 反推）。

```text
对每日 t（旧→新）：
  turnover_t = clamp(volume_t ÷ floatShares × λ, 0, 1)   # 当日换手率 × 衰减系数 λ
  存量筹码  w_bin  ←  w_bin × (1 − turnover_t)            # 换手衰减
  新增筹码  volume_t 按三角分布铺在 [low_t, high_t]，峰值 = clamp((H+L+C)/3, L, H)
                         # 三角分布：f(p)=1-|p-peak|/peak距, 归一化
最后 w 归一化到 1，得到 60 个价格 bins 的筹码占比。
```

峰值取**典型价 `(H+L+C)/3`** 而不是区间中点：中点是纯区间位置，典型价把筹码拉向
当日实际成交区（收盘价落在区间边缘时差异最大）。日线表没有成交额列，所以用不了真
VWAP；这一点在公式说明里写明。衰减系数 `λ=CHIP_DECAY_FACTOR=1` 是教科书换手衰减；
`estimateChips({ decayFactor })` 允许调小以保留更久的历史成本。

面板是**横向成本阶梯**（价格纵轴、最高价在上），而不是竖柱状：读法是从现价往上下看
浮筹压在哪一档。现价画虚线标记，90% 成本区间用底色带标出，红=获利盘（成本低于现价）、
绿=套牢盘（A 股口径）。

输出指标（全部为估算）：

| 指标                | 定义                                                    |
| ------------------- | ------------------------------------------------------- |
| 获利盘 / 套牢盘     | 现价以下 / 以上 bins 的权重和，两者相加 = 1             |
| 平均成本            | Σ(bin 价格 × 权重)                                      |
| 主峰价格 / 主峰占比 | 权重最大的 bin 的中心价及其权重                         |
| 70% / 90% 成本区间  | bins 的 15/85、5/95 分位价                              |
| 90% 集中度          | `(high − low) / (high + low)`，越大越分散（同花顺口径） |

参数：`CHIP_WINDOW_BARS=250`、`CHIP_BINS=60`、`CHIP_MIN_BARS=20`、
`CHIP_DECAY_FACTOR=1`；不足 20 根日线、没有自由流通股本或价格区间退化时整块
「暂无」，不画近似分布。公式与参数即 `components/symbol/chips-model.ts` 的常量，
改动需同步本节。

### 6.1 异常日线与「干净段」规则

单日收盘涨跌超过 `CHIP_SUSPICIOUS_MOVE=50%` 是不可能的（A 股各板涨跌停为
10/20/30%），所以这类 bar 标记为**异常**而不是当作真实行情：

- 估算**只用最后一根异常 bar 之后的连续干净段**（筹码是成本基准读数，基准跳变之前
  的历史与当下无关）；干净段不足 20 根时才退回整个窗口，此时必须告警；
- 面板在分布下方显示黄色告警「窗口内有 N 根异常日线…估算可能失真，请先修数据」；
- 实测（2026-12-07）：296 个 cn 标的里 **9 个**在 `2026-02-23/24` 有 +58%~+330%
  的跳变（`002594.SZ` 最明显）。排查结论：必盈前复权序列在该窗口**缺少**
  2026-02-13~02-23 的 bar（疑似停牌或无成交），而腾讯降级源**有**这几天，两者对
  是否停牌口径不一致；不是随机坏 tick，而是**数据基准不一致**。
- 修数据用 `pnpm db:repair:candles -- --dry-run` 先探测、再去掉 `--dry-run` 写库
  （默认用 `INGEST_DAILY_ENDPOINT=cn.equity.daily_biying` 重取受影响窗口并 upsert，
  只增改不删）。**注意**：若两家源对窗口是否存在 bar 本身有分歧，重取不会消除跳变——
  这种情况要人工确认停牌事实，不可让脚本「猜」出一个干净的序列。

## 七、五档、资金与逐笔

| 块       | 数据源                                                          | 状态与说明                                                                                               |
| -------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 五档盘口 | `GET /api/v1/instruments/{symbol}/depth`（必盈 `depth_biying`） | 常驻右栏；`asks/bids` 各 ≤5 档、价格元、量股、`time` 为 +08:00 快照；交易时段 2–3s 轮询，收盘/午休自动停 |
| 资金     | 成交额/成交量/换手率/量比/振幅（同 §二）                        | 展示已接入的能算的字段                                                                                   |
| 资金流向 | **无数据源**（需要逐笔或分单接口）                              | 明确「暂无（接口未接入）」+ note，不估算                                                                 |
| 逐笔成交 | 必盈 `/hsstock/history/transaction` **尚未接入本层**            | 保留入口，显示「暂无（接口未接入）」，不展示估算成交明细                                                 |

五档/逐笔/资金流向的缺失都在 UI 里如实说明，**不允许用买卖盘不平衡等近似冒充**。

## 八、失败语义

- `instrumentQuery` 决定页面是否存在：404 → 「未找到该标的」；其他错误 → 可重试错误态；
- 各数据块独立降级：报价/估值/历史/公告任何一块失败只影响自己的面板；估值失败时
  指标面板回退到本地字段并标「反推」；
- 行情/K 线/分时/分钟线/五档/市场地图都是「可降级区块」：接口 404（未部署）与 200
  `unavailable` 同等处理，不白屏、不 5xx；
- 图表侧沿用真实 bug 的防护：分时均价异常（必盈/腾讯 `avgPrice` 相差 100 倍）由数据层
  `sanitiseAveragePrice` + 视图层 `plausibleAverage` 双层拦截（回归测试
  `intraday-average.test.ts`、`intraday-average-scale.test.ts`），画线与对比不得绕过。

## 九、验证

```bash
pnpm --filter @epoch/web typecheck
pnpm --filter @epoch/api typecheck
pnpm --filter @epoch/web test        # metrics/drawing/compare/chips/peer 模型 + dictionary
pnpm --filter @epoch/api test        # instrument-profile 含估值合并/YTD/路由 3 组新用例
pnpm exec biome check apps/web apps/api
pnpm lint                            # biome + docs check（docs/subsystems ≤25 篇）
pnpm --filter @epoch/web e2e         # PLAYWRIGHT_CHANNEL=msedge PLAYWRIGHT_BASE_URL=http://localhost:3000
```

实测（dev API :4000 + Web :3000，2026-12-07）：`600519.SH` profile 返回
`pe=22 / pb=6.97 / turnoverRate=0.0046 / amplitude=0.0308 / marketCap=1.891e12
(marketCapSource=vendor) / history.changeYtd≈0.1007`；页面 390/1440/1920 均
`scrollWidth - innerWidth = 0`，1440 三列宽 300/836/280；画线刷新后从 localStorage 恢复。

截图：`docs/assets/screenshots/symbol-page-1440.png`、`symbol-page-1920.png`、
`symbol-page-390.png`、`symbol-page-drawings-1440.png`、`symbol-page-compare-1440.png`。

## 十、后续

1. 逐笔成交接入后，把「逐笔」占位换成真实明细（仍只渲染已到的成交，不估算）；
2. 资金流向需要付费逐笔/分单源，接入前保持「暂无」；
3. 筹码分布若拿到付费成本分布接口，用厂商数据替换估算并去掉「估算」徽章；
4. 静态市盈率/股息率依赖财报与分红数据源，接入后在 `stats.data` 追加可选字段即可。

### 6.2 图右侧筹码槽（随日期切换）

筹码峰**画在日 K 图的右侧、与价格轴同高**，而不是只做一块独立面板。原因很直接：
筹码是「挂在价格上的分布」，只有和价格轴共用坐标，才能一眼读出套牢盘压在哪一档、
现价上方还剩多少浮筹。

**实现方式**

- `PriceChart` 不新增任何 series（新增 series 会拉伸价格轴），而是复用
  `series.priceToCoordinate()` 把每个 bin 画成一条横向 rect；槽位宽度 76px / 52px
  （按画布宽度自适应），紧贴右侧价格轴左缘；
- 颜色沿用 A 股口径：成本 ≤ 当日收盘 = 获利盘（红），> 收盘 = 套牢盘（绿）；
- 当日收盘画一条虚线 + 数值，槽底打印该日期（`MM-DD`）；
- 槽本身 `pointer-events: none`，不挡图表的拖拽、十字线与画线工具。

**开关**：日 K 工具条上的「筹码峰」按钮，状态存 `localStorage["epoch.chart.chips"]`；
关闭后槽位不渲染（而不是隐藏），避免残留 DOM 影响读图。

**选日期**：筹码每天都在变，所以槽展示的是**某一个交易日**的分布。

- 未选日期 = 最新一根 bar；
- 在图上点任意位置（未激活画线工具时）→ 选中指针下的交易日，槽随之重算，
  工具条显示「筹码 YYYY-MM-DD」并出现「最新」按钮复位；
- 计算是纯前端的 `estimateChipsAsOf({ candles, floatShares, date })`：把窗口
  截断到该日再跑同一套估算，**不请求服务端、不引入第二套算法**；
- 激活画线工具时点击优先交给画线，不会误改筹码日期。

**为什么这样最接近直觉**：同一条价格轴上，左边看 K 线走势、右边看成本分布，
选哪天就看哪天的形态 —— 这也是同花顺/东财的读图方式。

### 6.3 山峰形态与信息条（对照同花顺）

筹码块最终收敛成**图表内的一块**：图右侧的山峰 + 图下方的信息条，左侧不再有独立的筹码面板。

**山峰（`components/charts/chips-gutter.tsx`）**

- 横向柱从右边缘向左生长，柱高 = 相邻 bin 的像素间距，**连成一片**而不是稀疏细条，
  形状就是同花顺那种「山峰」；
- 颜色 A 股口径：成本低于当日收盘 = 获利盘（红），高于 = 套牢盘（绿）；
- 槽宽按画布自适应（`min(180, max(96, 12~22% 宽度))`），自选页的小面板更窄；
- 当日收盘画虚线 + 数值；槽底标该交易日。

**成本区间带**

`chipsBand` 决定高亮 90% 还是 70% 筹码所在的价位区间：画两条虚线边界 + 淡色带，
并在带内标出上下边界价（对应同花顺的「价格区间 3.66–4.65」）。

**信息条（图下方，`price-panel.tsx`）**

`90% 筹码 | 70% 筹码` 切换 + `获利盘` + `平均成本` + `价格区间` + `90% 集中度` + `估算` 徽标。
这些数字和山峰来自**同一次估算**（`chipsAsOf.distribution`），不会出现「图上是旧的、数字是新的」。

**开关**：工具条「筹码峰」按钮，状态存 `localStorage["epoch.chart.chips"]`，个股页与自选页共用。

**日期切换**：点图上任意位置 → 选中该交易日 → 山峰、区间带、信息条一起重算
（`estimateChipsAsOf`，纯前端截断窗口，无服务端请求）。画线工具激活时点击优先给画线。

## 九、全市场覆盖（未入库标的）

本地 `instruments` 只登记了 296 只，但用户可能打开**任意 A 股代码**。个股页因此有两条路径：

| 情况             | 行为                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| 已入库           | 走原路径：档案来自库，行情/估值/公告来自接口层（全部有缓存）             |
| 未入库但代码合法 | **临时档案**：`tracked: false`，行情/日线/估值实时取自数据源，**不写库** |
| 不是 A 股代码    | 404「未找到该标的」                                                      |

**判断依据**：`/^\d{6}\.(SH|SZ|BJ)$/`。合法代码不查库就直接组装，避免「搜不到 = 打不开」。

**临时档案的字段来源**

- `instrument`：名称来自全市场清单（`equity.universe.cn`，主源分页只给 100 行，不足时再查
  `cn.equity.universe_biying` 全量），交易所由代码后缀推出，涨跌停按板块前缀（688/300 = 20%、
  BJ = 30%、其余 10%），行业/档案/描述为 `null`；
- `quote`：接口层实时快照；
- `history`：接口层日线（`equity.daily.cn`，必盈优先），窗口 250 根算 52 周高低与年初至今；
- `stats`：只有厂商快照给出的字段（市值/流通市值/PE/PB/换手/振幅），没有股本记录，
  所以**不做**「股本 × 价格」反推——缺失就 omitted；
- `announcements`：`unavailable`（无法从代码推出巨潮 orgId）。

**日线接口同样覆盖**：`GET /api/v1/instruments/{symbol}/candles` 在库里找不到标的时回退到
接口层取 300 根日线（周/月线由这段日线聚合），**不写库**；两条路径都取不到才是 404。

**前端表现**：页头保留名称与代码，图表/指标/筹码/五档全部可用；顶部一条黄色提示
「未入库 · 临时数据」，公司档案区显示「未入库标的没有公司档案」。纳入标的池后
自动切换为正式档案，无需改页面。

### 筹码峰随缩放始终对齐价格轴（2026-12-08 修订）

第一次「放大后不好看」的修法是错的：把整条分布压缩到槽高（compressed mode），
可读性上去了，但筹码不再跟随价格轴——用户放大后看不到它变化。筹码峰的核心语义
就是**和价格轴共用一把尺**，任何「锁死在框内」的渲染都违背它。

现在只有一种渲染：始终按价格轴映射，并用**相邻 bin 之间的线性插值**填满每一行。

- 60 个 bin 覆盖整段筹码范围，相邻 bin 可能相隔数个像素；直接画会出现缝隙，
  看起来是「零散」。插值后每个 ~2px 行都有值，任何倍率下都是一座连续的山；
- 行价格来自 `series.coordinateToPrice(rowY)`，即**实时价格刻度**，所以放大时
  同一座山被如实摊开、缩小时收拢，永远跟随；
- 视口之外的筹码在上下边缘以百分比块汇总（`▲x%` / `▼x%`），不丢弃；
- 峰值线只在峰值落在可见区间时绘制（否则由边缘汇总块表达），收盘线与 90%/70%
  成本带的边界价格都做了可见性裁剪。

验证：601857.SH 日 K 在默认/中度/深度三档缩放下，筹码条均与右侧价格轴一致，
放大时分布随之摊开且连续无缝隙。

### 全量入库后的查询性能（2026-12-08）

6.2M 根日线让两条「窗口函数扫全表」的查询从可接受变成瓶颈，实测并修复：

| 查询                                              | 改前        | 改后      |
| ------------------------------------------------- | ----------- | --------- |
| `listInstrumentSummaries`（30 根/标的，157k 行）  | **3,212ms** | **216ms** |
| `listIndustryMarketRows`（最新 + 前收，市场地图） | ~3,000ms    | **45ms**  |

做法：把 `row_number() OVER (PARTITION BY instrument_id ORDER BY ts DESC)` 换成
**走主键 (instrument_id, interval, ts) 的相关子查询**——先定位「第 30 根新」或
「最新 ts」，再按范围连接，排序规模从全表降到每标的 30–60 行。
`COALESCE(..., 0)` 保证新股（不足 30 根）与停牌股（最后一根很旧）仍然正确。

配套的三处首屏修复：

1. **概览接口 stale-while-revalidate**：实时指数要逐个请求（主机治理器串行，每个
   0.5–1.2s），原先每次请求都等它。现在先返回库内快照（状态标 `cached` + 真实
   时间），后台刷新写入缓存（10s TTL，临近过期才再刷），首屏不再被厂商链拖住。
2. **启动预热 + 周期保温**：进程启动后预热摘要/概览/地图/热点路由（首个 HTTP 请求
   还要付一次模块与 schema 初始化，约 2s）；摘要每 20s、地图每 45s 后台刷新，
   使缓存永不过期。摘要只读库（无厂商额度），地图每 45s 一次厂商快照。
3. **个股详情共享缓存键**：详情原先按「全部市场」读摘要（冷查询 ~2.2s），而首页
   预热的是 `cn` 键；改为按代码后缀推导市场，两条路径共用同一份缓存（实测
   2,211ms → 8ms）。

**首页地图探测移除**：`/market/map` 路由已随 API 部署，原先服务端渲染前会探测一次，
超时（2.5s）就把整块桌面降级成 treemap 兜底 30s——一次慢冷探测就能让「行业排行」
变成两行涨跌桶。现在客户端无条件请求地图，失败才走 pools/boards 兜底。

### 筹码峰改为图表内绘制（series primitive，2026-12-08）

用户反馈「分时图里筹码峰位置不对」：它被画在**成交量区域**、与价格轴错位。
根因不是数据，而是实现方式——筹码槽是一个绝对定位的 div + SVG 覆盖层，
位置来自 ResizeObserver 量出的 paneWidth/paneHeight 和
series.coordinateToPrice 反推。分时图的 pane 高度是「容器高度 − 时间轴」，
而成交量子图占了下半部分，于是 y 坐标整体偏移。

现在改为 lightweight-charts 的 **series primitive**，画在图表自己的画布上：

- 渲染器通过 attached().series 直接调用 priceToCoordinate() /
  coordinateToPrice() —— 这是库内部的权威映射，缩放、平移、子图布局全部由库负责，
  不存在第二套测量逻辑；
- 用 rightOffset 在时间轴右侧预留与槽宽等效的空白，K 线不再被筹码条盖住
  （预留按 barSpacing 换算成「根数」，因此与缩放级别无关地保持等比）；
- 三种图（个股日 K、分时、自选面板）共用同一个 primitive；旧组件
  chips-gutter.tsx 删除，chips-geometry.ts（柱宽几何）与其单测保留。

**顺带修掉的 dev 报错**：Next dev 默认开启 React StrictMode（mount → unmount →
remount），在 cleanup 里同步 chart.remove() 会让库内已排队的帧打到已销毁的
canvas 绑定上，抛 `Object is disposed`。新增 disposeChart()：把移除推迟一帧，
让排队帧先排空。切换 Tab 后控制台不再报错。

验证：601857.SH 分时/日 K、自选面板三处筹码条均与右侧价格轴对齐；
日 K 预留区从时间轴末端开始，K 线不被覆盖；无 pageerror。
**方向（2026-12-09）**：横条改为**从与 K 线的分界处向右生长**（山峰朝向价格轴）。
数据不变，只是锚点从「右缘向左」换成「左缘向右」——价格标价移到了槽的右端并加了
文字阴影，避免被长条压住。`chipBarGeometry(weight, maxWeight, gutterWidth, align)`
的 `align` 决定锚点，两种锚点都有单测（柱子必须落在槽内）。
**单一接线点（2026-12-09 重构）**：三种图（个股日 K、分时、自选面板）共用同一套
筹码显示，接线收敛到一个 hook `useChipsOverlay()`：

| 层   | 文件                                                             | 职责                                                                            |
| ---- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 渲染 | `charts/chips-primitive.ts`                                      | 唯一的 canvas 绘制逻辑（价格轴映射、插值、分色、区间带、标价）                  |
| 接线 | `charts/use-chips-overlay.ts`                                    | 挂载/卸载 primitive、同步模型、预留右侧空间、监听容器 resize、跟随主题重建      |
| 消费 | `price-chart.tsx` / `intraday-chart.tsx` / `watchlist-chart.tsx` | 各一行 `useChipsOverlay({ containerRef, chartRef, seriesRef, palette, chips })` |

新增一种带筹码的图时，只需要拿到 `chartRef/seriesRef/containerRef` 并调用这个 hook，
不需要再复制「attach/detach/requestUpdate/reserve」这套代码——这正是自选面板曾经
漏掉筹码的原因：接线分散在三处，某一次改动只补了其中两处。
`grep 'attachPrimitive\|reserveChipsSpace\|new ChipsPrimitive'` 现在只命中
`chips-primitive.ts` 与 `use-chips-overlay.ts`，其余组件不得再出现。
