# 验证引擎的取数与降级

> 依据：[`validation.ts`](../../apps/api/src/services/validation.ts) · [`validation.test.ts`](../../apps/api/src/services/validation.test.ts)

## 二、契约变化

| 位置                                    | 变化                                                                    |
| --------------------------------------- | ----------------------------------------------------------------------- |
| `ValidationRequestSchema.dataSource`    | 新增 `z.enum(["db", "datasource"]).optional()`；**不传 = `db`**         |
| `POST /api/v1/research/validate`        | 透传 `dataSource`；422 的 OpenAPI 描述补上「接口层取数失败」            |
| `executeValidation(db, request, deps?)` | 新增第三个可选参数 `deps: { client?, now? }`，用于注入 fake client/时钟 |
| `ValidationRequest.dataSource`          | 新增可选字段，值域 `"db"                                                | "datasource"`，默认 `"db"` |

向后兼容：老请求体不带 `dataSource` 时走原路径（DB + `DATA_PROVIDER`），行为与改动前逐字节一致；
`deps` 不传时使用进程内单例 client（`registerBuiltinEndpoints()` 幂等注册后 `createDatasourceClient()`）。

## 三、两条取数路径对比

| 维度                 | `db`（默认，行为不变）                             | `datasource`                                                                   |
| -------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------ |
| 数据来源             | `candles` 表（`getCandles`，最多 1200 根）         | `client.run("equity.daily.cn", { symbol, from, to, limit: 500 })` → 自动降级链 |
| 是否依赖本地标的     | 是：`instruments` 表必须有该 symbol，否则 `404`    | 否：库里没有也能跑（有则顺带用它的 `lotSize/priceLimitPct`）                   |
| 请求窗口             | 尾部 1200 根                                       | `to = 今天`，`from = 今天 − 1100 天`（≈500 根，覆盖 260 根门槛与 6 折切分）    |
| 复权口径             | 由灌数决定（东财 qfq / 合成）                      | 必盈默认前复权；新浪与 Tushare 不复权，按实际来源标注                          |
| volume 单位          | 股（灌数时已归一）                                 | 股：东财源按 `×100`（手→股）换算，腾讯/新浪源本来就是股                        |
| K 线时间戳           | `toIsoString(ts)`（`YYYY-MM-DDT00:00:00.000Z`）    | `YYYY-MM-DDT00:00:00.000Z`（与灌数同一约定）                                   |
| `dataQuality.source` | `DATA_PROVIDER`（`resolveDataQuality()`）          | **实际服务的 `usedId`**                                                        |
| `pointInTime`        | 按 provider 能力表（synthetic=true，其余 false）   | **恒为 false**；`delayMinutes=0`                                               |
| `degraded`           | `!pointInTime`                                     | `true`（非 PIT 必然降级；东财 blocked 时还会额外标注降级链）                   |
| GATE 01 数据 PIT     | 由 `pointInTime` 决定                              | **恒失败**（`checks["数据 PIT"].passed=false`）                                |
| 失败语义             | 未知标的 `404`；历史不足 `422`；周期网格非法 `422` | 接口层失败 `422`（带 `code` 与 attempts）；bars < 260 `422`；网格非法 `422`    |
| 落库                 | `/experiments/{id}/validate` 会写 trial            | **不写库**：validate 端点本就无状态；接口层数据不进入账本                      |

### 3.1 接口层映射细节（`apps/api/src/datasource/daily.ts`）

- 通过 `equity.daily.cn` 解析可用来源，默认必盈优先。显式起始日可能返回完整窗口；按日期过滤后只取最近 500 根，正常裁尾不算坏行。
- bars → `Candle[]`：日期必须是 `YYYY-MM-DD`，OHLC 必须为正、`high >= low`、`volume >= 0`，
  价格按 A 股报价精度取 2 位小数（与 `packages/db/scripts/ingest-datasource.ts` 一致），
  重复日期折叠、坏行丢弃并计数（进入 warnings），最终按日期升序。
- **volume 按「实际服务源」换算成股**：`cn.equity.daily`（东财）= 手 ×100，`cn.equity.daily_tx`
  （腾讯）/`cn.equity.kline_sina`（新浪）及 `cn.equity.daily_biying` 已归一为股。`averageDailyNotional = close × volume`
  只有在股口径下才有意义，所以这里不能用「请求的 id」判断单位。
- 交易摩擦：库里有标的行就用它的 `lotSize/priceLimitPct`（ETF/指数口径不同）；没有则按 A 股
  默认推断（100 股/手；`300`/`688` 涨跌停 20%，`4`/`8` 开头 30%，其余 10%），并在 warnings 里
  明说「这是推断值」。推断规则镜像 `packages/core/src/markets/cn.ts` 的 `priceLimitOf`。

### 3.2 数据质量口径（`resolveDatasourceQuality()`）

`dataQuality.source = usedId` 是「实测」而不是配置承诺；`warnings` 逐条写明：

1. 按实际来源标注复权口径；不复权源提醒除权跳变，所有在线日线均标记非 PIT。
2. 降级时追加 `主源 equity.daily.cn 不可用，接口层已降级到 <usedId>；本次结果按降级源标注。`
3. 透传接口层 notice（如 `Endpoint "cn.equity.daily" failed with blocked_endpoint; …`）。
4. 有丢弃行时注明数量；摩擦是推断值时注明默认口径。

这些 warnings 会被 `@epoch/quant` 原样写进 `report.dataQuality.warnings`，同时追加进
`report.notes`，只渲染 notes 的旧客户端也不会漏看。GATE 01 的「数据 PIT」检查由
`pointInTime=false` 直接判失败（沿用既有规则，不改阈值）。

## 四、失败语义

| 场景                                           | 返回                                                                                                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 接口层网络/超时/HTTP/解码/主源被封且备胎也失败 | `422 UNPROCESSABLE_ENTITY`，`message = 接口层取数失败（<code>）：<detail>`，`details.attempts` 只含 `{id, errorCode, latencyMs}`（不含 URL/header） |
| 非 A 股代码（如 `AAPL`）进接口层               | client 的 `invalid_params` → 同一条 `422`，message 里带「symbol must look like …」                                                                  |
| 接口层返回 bars < 260                          | `422`，message 带 `usedId` 与窗口，`details={usedId, degraded, from, to}`                                                                           |
| DB 模式：标的缺失 / 历史不足 / 网格非法        | 与改动前一致：`404` / `422` / `422`                                                                                                                 |

**不自动回落**：`dataSource` 是显式模式，接口层失败就如实失败，不会偷偷改读 DB——
否则报告里的 `dataQuality.source` 就不可信了。反之 `db` 模式也绝不调用接口层（有测试守卫）。

## 六、什么时候用 `datasource` 模式

适合：

- 本地库还没有这只 A 股（或历史不足 260 根），但想先跑一次流程、看统计量级；
- 存储源不可用，需要用降级源把验证流程走通；
- 演示「数据不可信」时 GATE 01 会怎样诚实地失败。

不适合：

- 任何要作为上线/评审依据的结论——前复权 + 无 PIT 快照，`pointInTime` 只能为 false；
- 与非接口层数据拼接成一条净值曲线（复权口径不同）；
- 非 A 股标的（必盈支持京市，`cn.equity.daily_tx` 不支持北交所）。
