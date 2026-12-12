# 验证引擎支持接口层取数（datasource 模式）

> 日期：2026-12-03
> 任务：task-41
> 写作用域：`apps/api/src/services/validation.ts`、`apps/api/src/datasource/daily.ts`（新建）、
> `apps/api/src/contracts/research.ts`、`apps/api/src/routes/research.ts`（仅 validate 端点）、
> `apps/api/src/services/validation.test.ts`、`docs/subsystems/validation-datasource.md`

## 一、要解决的问题

改动前 `POST /api/v1/research/validate` 只有一条取数路径：`findInstrumentBySymbol()` → `getCandles()`
→ `validateStrategySet()`。也就是说：

- 标的没灌进 `instruments` 表 → 直接 `404`；历史不足 260 根 → 直接 `422`；
- 而接口层（`@epoch/datasource`）这边，东财 `cn.equity.daily` 当前被 WAF 封禁（`blocked`），
  只剩腾讯 qfq 日线的降级链可用；
- 结果是「DB 缺数据」和「数据源被封」两件事同时发生时，验证跑不起来，连「这份数据不可信、
  但流程能跑通」的中间态都拿不到。

本轮给验证引擎加一条**显式**的接口层取数路径，并让报告如实标注：数据来自哪个接口、是否降级、
为什么不是 PIT。核心原则不变：**接口层数据永远不能被读成上线证据**。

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

| 维度                 | `db`（默认，行为不变）                             | `datasource`（本轮新增）                                                       |
| -------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------ |
| 数据来源             | `candles` 表（`getCandles`，最多 1200 根）         | `client.run("cn.equity.daily", { symbol, from, to, limit: 500 })` → 自动降级链 |
| 是否依赖本地标的     | 是：`instruments` 表必须有该 symbol，否则 `404`    | 否：库里没有也能跑（有则顺带用它的 `lotSize/priceLimitPct`）                   |
| 请求窗口             | 尾部 1200 根                                       | `to = 今天`，`from = 今天 − 1100 天`（≈500 根，覆盖 260 根门槛与 6 折切分）    |
| 复权口径             | 由灌数决定（东财 qfq / 合成）                      | 前复权（qfq）；除权后历史价会被追溯重算                                        |
| volume 单位          | 股（灌数时已归一）                                 | 股：东财源按 `×100`（手→股）换算，腾讯/新浪源本来就是股                        |
| K 线时间戳           | `toIsoString(ts)`（`YYYY-MM-DDT00:00:00.000Z`）    | `YYYY-MM-DDT00:00:00.000Z`（与灌数同一约定）                                   |
| `dataQuality.source` | `DATA_PROVIDER`（`resolveDataQuality()`）          | **实际服务的 `usedId`**（今天为 `cn.equity.daily_tx`）                         |
| `pointInTime`        | 按 provider 能力表（synthetic=true，其余 false）   | **恒为 false**；`delayMinutes=0`                                               |
| `degraded`           | `!pointInTime`                                     | `true`（非 PIT 必然降级；东财 blocked 时还会额外标注降级链）                   |
| GATE 01 数据 PIT     | 由 `pointInTime` 决定                              | **恒失败**（`checks["数据 PIT"].passed=false`）                                |
| 失败语义             | 未知标的 `404`；历史不足 `422`；周期网格非法 `422` | 接口层失败 `422`（带 `code` 与 attempts）；bars < 260 `422`；网格非法 `422`    |
| 落库                 | `/experiments/{id}/validate` 会写 trial            | **不写库**：validate 端点本就无状态；接口层数据不进入账本                      |

### 3.1 接口层映射细节（`apps/api/src/datasource/daily.ts`）

- 一次 `client.run`，不自己拼 vendor URL，也不绕开注册表白名单；`blocked` 的主源不会被请求，
  执行链把它记成 `blocked_endpoint` 尝试后自动用腾讯 qfq 服务，`run.degraded=true`。
- `limit=500`：取主源 `cn.equity.daily` 的上限（备胎 640），参数永远以主源 schema 为准；
  备胎收到同一组参数，不会因为上限不同而拒绝。
- bars → `Candle[]`：日期必须是 `YYYY-MM-DD`，OHLC 必须为正、`high >= low`、`volume >= 0`，
  价格按 A 股报价精度取 2 位小数（与 `packages/db/scripts/ingest-datasource.ts` 一致），
  重复日期折叠、坏行丢弃并计数（进入 warnings），最终按日期升序。
- **volume 按「实际服务源」换算成股**：`cn.equity.daily`（东财）= 手 ×100，`cn.equity.daily_tx`
  （腾讯）/`cn.equity.kline_sina`（新浪）本来就是股。`averageDailyNotional = close × volume`
  只有在股口径下才有意义，所以这里不能用「请求的 id」判断单位。
- 交易摩擦：库里有标的行就用它的 `lotSize/priceLimitPct`（ETF/指数口径不同）；没有则按 A 股
  默认推断（100 股/手；`300`/`688` 涨跌停 20%，`4`/`8` 开头 30%，其余 10%），并在 warnings 里
  明说「这是推断值」。推断规则镜像 `packages/core/src/markets/cn.ts` 的 `priceLimitOf`。

### 3.2 数据质量口径（`resolveDatasourceQuality()`）

`dataQuality.source = usedId` 是「实测」而不是配置承诺；`warnings` 逐条写明：

1. `数据来自接口层 <usedId>（前复权；除权后历史价格会被追溯重算），非 PIT。`
2. 降级时追加 `主源 cn.equity.daily 不可用，接口层已降级到 <usedId>；本次结果按降级源标注。`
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

## 五、真实接口层跑通证据（2026-12-03）

为了不动正在 4000 端口运行的 dev 实例，另起一个**临时**实例（4100，内存库、`AUTO_SEED=false`），
代码与本轮改动一致：

```
API_PORT=4100 API_URL=http://127.0.0.1:4100 DATABASE_URL=sqlite://:memory: \
RUN_MIGRATIONS=true AUTO_SEED=false pnpm --filter @epoch/api start
```

请求体（写文件后用 `curl --data-binary @file`，避免 PowerShell 引号把 JSON 弄坏）：

```json
{
  "symbol": "600519.SH",
  "dataSource": "datasource",
  "fastPeriods": [5, 10],
  "slowPeriods": [20, 30],
  "folds": 6,
  "capital": 1000000,
  "calibrate": true
}
```

`HTTP 200`，报告关键字段：

- `window`：`2024-11-13 .. 2026-12-03`，`bars=500`（腾讯按 `count=500` 返回尾部 500 根；
  请求窗口起点是 2023-11-29，窗口内历史充足所以恰好 500 根）。
- `dataQuality.source = "cn.equity.daily_tx"`，`pointInTime=false`，`delayMinutes=0`，
  `degraded=true`，warnings 共 5 条（前复权非 PIT / 已降级 / 接口层 notice / 推断摩擦 / 非 PIT 通用警告）。
- `gates[0]`（GATE 01）：`status="failed"`，
  `reason="数据源非 PIT，数据 PIT 检查未通过；样本外结论不可作为上线依据，退回重做。"`，
  `checks["数据 PIT"] = {value:0, threshold:1, passed:false}`。
- 同一份报告的统计（说明失败不只靠 PIT 兜底）：样本外 Sharpe `0.194`、DSR `0.466`、PBO `0.443`、
  净收益 `1.78%`、制造占比 `3.28`。

同实例上的边界验证：

- **不传 `dataSource`（默认 db）**：`404 {"code":"NOT_FOUND","message":"Unknown instrument \"600519.SH\""}`
  （内存库为空，与改动前语义一致；`/api/v1/research/experiments/{id}/validate` 的 DB 路径仍由
  `app.test.ts` 覆盖）。
- **`dataSource:"vendor"`**：`400 {"code":"VALIDATION_ERROR", … "Invalid option: expected one of \"db\"|\"datasource\""}`。
- **`dataSource:"datasource"` + `AAPL`**：`422`，`接口层取数失败（invalid_params）：… symbol must look like "600519" …`。

## 六、什么时候用 `datasource` 模式

适合：

- 本地库还没有这只 A 股（或历史不足 260 根），但想先跑一次流程、看统计量级；
- 存储源不可用（东财 blocked 的现状），需要用降级源把验证流程走通；
- 演示「数据不可信」时 GATE 01 会怎样诚实地失败。

不适合：

- 任何要作为上线/评审依据的结论——前复权 + 无 PIT 快照，`pointInTime` 只能为 false；
- 与非接口层数据拼接成一条净值曲线（复权口径不同）；
- 非 A 股标的（接口层日线只覆盖沪深；`cn.equity.daily_tx` 不支持北交所）。

## 七、测试与验收

- `apps/api/src/services/validation.test.ts` 从 6 条扩到 **20 条**，全部离线（fake client +
  内存 SQLite）：
  - `db` 模式：默认路径与显式 `dataSource:"db"` 都不调用注入的 client；未知标的仍 `404`；
  - `datasource` 模式：fake client 返回 400 根 bars → 报告 `dataQuality.source=usedId`、
    `degraded=true`、`pointInTime=false`、GATE 01 `failed` 且「数据 PIT」检查 `passed=false`；
    断言只发起一次 `cn.equity.daily` 调用且参数为 `symbol/from/to/limit=500`；
  - 库里没有该标的也能跑（用另一个未入库的 symbol 证明不依赖 DB），有标的则用其摩擦、不再提示推断；
  - 失败语义：`DatasourceError` → `422` 可读消息；链失败带 `attempts`；bars < 260 → `422` 点名源；
  - 映射：东财 `volume ×100`、腾讯/新浪按股、时间戳 UTC 零点、重复日期折叠、坏行丢弃；
  - 契约：`dataSource` 可省略/可取值/拒绝非法值。

- `pnpm --filter @epoch/api test`：本改动范围内 **96 原有 + 14 新增 = 110 条全绿**
  （同一套件里另有 task-40 并行新增的 `scheduler.test.ts` 独立文件，不属本轮）。
- `pnpm --filter @epoch/api typecheck`、`pnpm typecheck`（全仓）通过。

## 八、后续（PIT 快照后才能真正可信）

1. **PIT 快照**：接口层数据要落成「带 `asOf` 的快照」，且**原始未复权价 + 复权因子分开存**，
   才可能把 `pointInTime` 置为 true；在那之前 datasource 模式只能产出「非 PIT」报告。
2. **口径一致性**：跨源拼接前必须看 `usedId`（qfq vs 不复权不能混），本模块已按源换算 volume，
   但价格复权口径仍由源决定。
3. **证据链**：目前 datasource 模式不写 trial。若要让这类结果也进入账本，需要把
   `dataQuality`（source/degraded/warnings）与 trial 一起持久化，避免「非 PIT 结果被当成正常 trial」。
4. **窗口可配置**：现在固定「1100 天 / 500 根」；如果要验证更长的历史，等东财恢复后放宽
   `limit`，或按 640 根分片拉取（参考 `fetchDailyBarsViaDatasource` 的切片策略）。
