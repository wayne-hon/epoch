# 市场模块设计

> 依据：[`markets`](../../packages/core/src/markets) · [`market`](../../packages/core/src/market)

## 结论 / 契约

A 股交易日校验需区分交易所休市日与普通工作日。对存量补缺先交叉核对沪深主要指数交易日期；例如 2026-02-23 不能作为开市日生成 K 线。

市场不是硬编码在页面里的枚举，而是一个可注册的 `MarketModule`：提供定义、交易日历、交易规则和标的目录，
市场注册是起点。新增市场还要检查接口枚举、交易日历、工具筛选时区和前端字典；没有对应能力的模块必须明确降级。

```ts
interface MarketModule {
  definition: MarketDefinition;
  instruments: readonly MarketInstrumentSeed[];
}
```

`MarketDefinition` 的关键字段：

| 字段                                            | 说明                                                    |
| ----------------------------------------------- | ------------------------------------------------------- |
| `id` / `name` / `shortName`                     | 市场标识与展示名，例如 `cn` / `中国 A 股` / `A股`       |
| `timezone`                                      | 交易所时区，例如 `Asia/Shanghai`                        |
| `sessions`                                      | 本地交易时段，支持午休（A 股 09:30–11:30、13:00–15:00） |
| `holidays`                                      | `YYYY-MM-DD` 休市日                                     |
| `exchanges`                                     | 交易所代码、名称与代码后缀（`.SH` / `.SZ` / `.BJ`）     |
| `indexSymbols`                                  | 首页指数卡片使用的标的                                  |
| `benchmarkSymbol`                               | 回测/基准使用的标的                                     |
| `featuredSymbols`                               | 新库默认自选                                            |
| `lotSize` / `tPlusOne` / `defaultPriceLimitPct` | 交易规则                                                |
| `hourlyUtcMinutes`                              | 合成 1h K 线的 UTC 起始分钟（A 股 4 根/日）             |
| `alwaysOpen`                                    | 加密市场 24/7                                           |

`MarketInstrumentSeed` 在通用行情字段之外增加：

- `market`：所属模块；
- `board`：主板 / 创业板 / 科创板 / 北交所 / index / etf；
- `lotSize`：整手规模；
- `priceLimitPct`：日涨跌停比例，指数为 `null`。

## 规则与不变量

### 注册表是唯一入口

`packages/core/src/markets/registry.ts` 维护单例，所有消费方都从这里读取，不各自维护市场清单：

```ts
export const marketRegistry = new MarketRegistry()
  .register(cnMarket)
  .register(usMarket)
  .register(hkMarket)
  .register(cryptoMarket);
```

| 消费方 | 读取方式                                               |
| ------ | ------------------------------------------------------ |
| 种子   | `marketRegistry.list()` 遍历所有模块                   |
| API    | `GET /api/v1/markets` 返回模块元数据与当前时段         |
| 查询   | `/instruments?market=cn`、`/market/overview?market=cn` |
| Agent  | 默认 `cn`，工具可传 `market=us\|hk\|crypto`            |
| UI     | 仪表盘与行情页的市场切换器                             |

### A 股模块（`cnMarket`）

| 维度   | 口径                                                                              |
| ------ | --------------------------------------------------------------------------------- |
| 标的   | 20 只股票（贵州茅台、宁德时代、比亚迪、中国平安、招商银行、中芯国际、金山办公等） |
| 指数   | 5 个（上证指数、深证成指、创业板指、沪深300、科创50）                             |
| ETF    | 2 只（沪深300ETF、上证50ETF）                                                     |
| 交易所 | 上交所 `SSE`、深交所 `SZSE`、北交所 `BSE`                                         |

### 代码与交易规则

| 规则     | 实现                                                        |
| -------- | ----------------------------------------------------------- |
| 代码后缀 | `600519.SH`、`000001.SZ`、`688981.SH`、`430047.BJ`          |
| 交易时段 | 09:30–11:30、13:00–15:00（Asia/Shanghai）                   |
| 涨跌停   | 主板 10%、创业板/科创板 20%、北交所 30%                     |
| 整手     | 100 股；回测 `lotSize=100`，不足一手不成交                  |
| T+1      | 模块声明 `tPlusOne: true`；回测在次日开盘执行，不会日内往返 |
| 日历     | 2022–2026 主要休市日；周末自动排除                          |
| 时区     | 会话状态通过 `Intl.DateTimeFormat` 按交易所时区计算         |

`@epoch/core` 统一导出 `isMarketTradingDay`、`marketTradingDays` 和 `nextTradingDay`。交易日键用 UTC 零点表示当地日历日；是否已收盘另看交易所时钟。短线跨日验证取紧邻交易日，不跳到下一根有数据的日线。用市场模块交易日测试与 `src/agent/attention.test.ts` 验证周末和缺日；超出已登记休市日年份不能当作权威日历。

### 合成数据口径

合成行情使用确定性 GBM，按市场日历生成交易日：

- A 股跳过周末和节假日，约 1371 根日线（2022-01 至 2026-12）；
- 日线收盘价按 `priceLimitPct` 截断，避免合成出超过涨跌停的日涨幅；
- 1h K 线按 `hourlyUtcMinutes` 生成，A 股为 01:30 / 02:30 / 05:00 / 06:00 UTC
  （对应 09:30 / 10:30 / 13:00 / 14:00）；
- 指数 `baseVolume=0`，不参与成交额统计。

同一份种子在任何机器上都生成同一批数据，因此文档与测试里的数字可复现。

### 扩展新市场

1. 在 `packages/core/src/markets/` 新建 `sg.ts`，导出 `MarketModule`：

```ts
export const sgMarket: MarketModule = {
  definition: {
    id: "sg",
    name: "新加坡市场",
    shortName: "SG",
    description: "新加坡交易所股票与指数。",
    timezone: "Asia/Singapore",
    currency: "SGD",
    locale: "en-SG",
    sessions: [{ start: "09:00", end: "17:00" }],
    holidays: [],
    exchanges: [{ code: "SGX", name: "Singapore Exchange", suffix: ".SI" }],
    indexSymbols: ["STI"],
    benchmarkSymbol: "STI",
    featuredSymbols: ["D05.SI"],
    lotSize: 100,
    tPlusOne: false,
    defaultPriceLimitPct: null,
    hourlyUtcMinutes: [60, 120, 180, 240, 300, 360, 420, 480],
    sortOrder: 4,
  },
  instruments: [
    /* ... */
  ],
};
```

2. 在 `registry.ts` 注册：`marketRegistry.register(sgMarket)`。
3. 运行 `pnpm db:seed`（或重启 API，`AUTO_SEED` 会补齐新市场）。

### 数据源契约

`MarketDataProvider` 是唯一的数据入口（`packages/core/src/market/provider.ts`）：

```ts
interface MarketDataProvider {
  readonly id: string;
  /** 可选的能力声明；缺省表示「未知」，不是「无限制」。 */
  readonly capabilities?: ProviderCapabilities;
  listInstruments(): Promise<MarketInstrumentSeed[]>;
  getCandles(request: CandleRequest): Promise<Candle[]>;
}
```

`ProviderCapabilities` 声明 `pointInTime`（能否重放历史某时刻真实可见的数据）、
`delayMinutes`（bar 收盘到可查询的延迟）、`source` 与 `asOf`。查询层与验证引擎依赖这份声明判断
「该数据源能否支撑 PIT 回测」，所以适配器必须如实填写，不能默认按实时或 PIT 处理。

默认适配器是 `createSyntheticProvider()`（确定性、按构造满足 PIT）。真实适配器为 **opt-in**，
位于 `packages/core/src/market/providers/`：Tushare（`createTushareProvider`）与
东方财富（`createEastmoneyProvider`）。扩展新数据源 = 实现该 interface，不需要改下游。

写入路径始终是 `getCandles() → insertCandles()`。约束：每个市场模块对应一个 provider 实例；
统一输出 UTC 时间戳；交易所时区、复权与停牌在适配器内处理。

## 边界与非目标

**当前实现边界**：A 股的交易日历是内置近似（2022–2026 主要休市日 + 周末），不是交易所官方日历。
生产环境必须替换为官方日历，并处理临时休市、半日市、新股上市前五日无涨跌幅限制等特殊规则。

非目标（本阶段）：

- 合成行情不模拟停牌、复权、ST 股票、涨跌停封板与集合竞价；
- T+1 只通过「次日开盘执行」保证，不建模持仓可卖数量；
- 港股每手股数因标的而异，合成口径统一 100；
- 多市场同时实时推送不做，行情侧为轮询 + Agent 侧 SSE 流。
