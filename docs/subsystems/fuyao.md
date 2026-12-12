# 同花顺 Fuyao 数据源

> 状态：现行 | 最后核对：2026-12-06 | 相关代码：`packages/datasource/src/endpoints/equity.daily-fuyao.ts`、`packages/datasource/src/endpoints/equity.quote-fuyao.ts`、`packages/datasource/src/{vendors,host-policy}.ts`

## 结论 / 契约

同花顺金融数据 API（`https://fuyao.aicubes.cn`，请求头 `X-api-key`）已作为 `@epoch/datasource` 的厂商 `fuyao` 接入，先接两个能力：

| endpoint                | capability          | 内容                                   | tier        | 传参形状                                  |
| ----------------------- | ------------------- | -------------------------------------- | ----------- | ----------------------------------------- |
| `cn.equity.daily_fuyao` | `equity.daily.cn`   | 单标的日线历史（前复权/不复权/后复权） | `probation` | `{ symbol, from?, to?, limit?, adjust? }` |
| `cn.equity.quote_fuyao` | `quote.snapshot.cn` | 单标的实时快照                         | `probation` | `{ symbol }`                              |

- 凭据：`FUYAO_API_KEY`，由 `loadRootEnv()` 从 `.epoch/secret.json` 载入。密钥只进 `X-api-key` 请求头，**不进** URL、日志、notes、fixture、数据库或 API 响应。
- 默认不改主源顺序：`fuyao` 的 `costTier` 是 `free`（API key 免费额度源，没有付费源的排序特权），且两个 endpoint 在 capability 链中排在既有源之后。切换用 `VENDOR_PRIORITY=fuyao`（或对单点做 tier pin），**不改业务调用点**。
- 未配置密钥时：capability 解析按 `requiresEnv` 把 fuyao 整体排除（`vendor_unconfigured`），链落到免费源；直接调 endpoint 会在 `buildRequest` 阶段失败为 `invalid_request`，**不发起请求**。
- 范围：目前只接**日线**与**快照**。厂商的 `interval` 单标的 historical 仅支持 `1d`；批量接口支持 `1d/1w/1mo` 但未接入；分钟线只在同花顺客户端的「高频动向」能力里（端内专用），**本项目不接分钟**。

## 参数与时间戳约定

### 日线请求

| 平台参数      | 上游参数        | 约定                                                                                                                                                                                               |
| ------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `symbol`      | `thscode`       | 平台形 `600519.SH` 直接使用；裸码按前缀补交易所（`600519`→`.SH`，`000001`→`.SZ`，`830799`→`.BJ`）。响应里没有 thscode，symbol 从请求 URL 回填（可选字段）。                                        |
| `from` / `to` | `start` / `end` | `YYYY-MM-DD` → **东八区交易日零点**的毫秒时间戳（`Date.UTC(...) - 8h`）。缺省时互推：只给 `to` 或都不给时按 `limit` 估算窗口（≈5 交易日/7 自然日 + 余量），只给 `from` 时 `to = max(今天, from)`。 |
| —             | `interval`      | 固定 `1d`。                                                                                                                                                                                        |
| `limit`       | —（本地裁剪）   | 1–500，默认 120。**窗口由 `from/to` 决定**，`limit` 只裁尾；默认值/上限与 `cn.equity.daily` 一致，保证 capability 切源不改参数。                                                                   |
| `adjust`      | `adjust`        | 默认 `forward`；`forward`/`qfq`→前复权，`backward`/`hfq`→后复权，`none`→不复权。`qfq`/`hfq` 别名是为了与既有 `equity.daily.cn` 成员参数兼容。                                                      |

窗口跨度上限 **10 年**（上游 `end - start` 超过 10 年返回 `code=1003`）；超限在参数校验阶段就拒绝（`invalid_params`），不浪费一次上游请求。

### 日线响应

`{ symbol?, bars: [{ date, open, high, low, close, volume, amount? }] }`

- `date_ms`（东八区零点毫秒）→ `date: YYYY-MM-DD`（加 8 小时后取 UTC 日期）；
- `volume` 单位**股**，`turnover` 映射为 `amount`（元）。平台 `Candle` 没有 `amount` 字段，只需要 OHLCV 的消费方可忽略它；
- 行按日期升序、同日去重（后出现的行胜出）；非对象行、价格非正、`high < low`、`volume < 0`、`date_ms` 不可用的行被丢弃；整段 payload 全坏才报 `decode_error`；
- 空 `item` 是合法的空窗口（`{ bars: [] }`），不是错误。

### 快照请求/响应

`GET /api/a-share/prices/snapshot?thscodes=600519.SH`（厂商支持逗号批量，本端点按平台单标的 quote 契约只查一个）。

`{ symbol, price, prevClose, change, changePercent, open, high, low, volume, amount, timestamp? }`

- `last_price/prev_price/open_price/high_price/low_price` → `price/prevClose/open/high/low`（当日原始价，**不复权**）；
- `price_change_ratio_pct` 是**百分数**（`1.74` 表示 +1.74%），归一化为比率 `changePercent`（`0.0174`），与平台 `QuoteSchema.changePercent` 口径一致；缺失时用 `change / prevClose` 推导；
- `volume` 股、`turnover` → `amount` 元；
- `timestamp` 取 `data.timestamp`（毫秒→ ISO-8601 UTC），上游为 `null` 时省略；
- 快照**不返回中文名**，本端点不伪造 `name`；未知/停牌代码（`code=3001` 或空 `item`）映射为 `decode_error`，绝不返回 0 价。

## 错误码映射

上游业务错误走 **HTTP 200 + `code`**（HTTP 200 不代表成功）。`parse` 抛出的是已分类的 `DatasourceError`，`executeEndpoint` 保留其 code（否则会被压平成 `decode_error`）。

| 上游情况                    | 包内 `code`        | 说明 / 处理                                                                                                                                     |
| --------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `1001`/`1002`/`1003`/`1004` | `invalid_params`   | 参数缺失/格式/超范围/冲突；调用方可修复，不重试、不降级。                                                                                       |
| `2001`/`2003`/`2004`        | `upstream_blocked` | 未认证、Key 无效、凭据未获该能力授权；不重试，链可换源。                                                                                        |
| `3001`/`3002`/`3004`        | `decode_error`     | 标的不存在 / 数据未就绪 / 目标类型不支持。错误码集合没有 `no_data`，取语义最近的 `decode_error`（可降级，让备胎源再试一次），消息保留上游原意。 |
| `4001`                      | `rate_limited`     | 上游显式限流。                                                                                                                                  |
| `5xxx`（及未列出的 `4xxx`） | `network_error`    | 上游侧异常，可降级；本层不重试（由 governor 控制节奏）。                                                                                        |
| HTTP 429                    | `rate_limited`     | `executeEndpoint` 现有映射。                                                                                                                    |
| HTTP 403/501                | `upstream_blocked` | 同上。                                                                                                                                          |
| 缺 `FUYAO_API_KEY`          | `invalid_request`  | `buildRequest` 抛错，**不发请求**。                                                                                                             |
| 空 `item` / 无 thscode 行   | `decode_error`     | 不伪造行情。                                                                                                                                    |

`Retry-After` 尚未接入：官方参考客户端会读它做指数退避，本层保持「endpoint 内不重试」，重试/退避留给调用方与 host governor（见 [主机礼貌](../operations/host-politeness.md)）。

## 限速与礼貌

`fuyao.aicubes.cn` 在 `DEFAULT_HOST_POLICY_RULES` 中登记为：**串行（maxConcurrent=1）、最小间隔 400ms（+0–300ms 抖动）、每 UTC 自然日 2000 次**，失败熔断沿用默认规则（连续 3 次 429/403/501/网络/超时 → 打开 15 分钟，半开只放 1 个探测）。不绕过 governor：一次请求一个租约，预算用尽/熔断打开时不发请求。

## 复权口径差异（与已入库数据）

- `forward` 是前复权（qfq 同类）视图：除权后历史价会被同花顺按自己的基准日**追溯重算**，因此不是 PIT。
- 与已入库的腾讯/东财 qfq 序列**不是逐位一致**：各厂商的复权基准日与舍入不同。实测同一窗口（`600519.SH`，2026-01-05..2026-01-09）Fuyao `forward` 收盘与库内腾讯 qfq 收盘相差 <0.005（入库按 2 位小数取整后同值，例如 1397.97577 vs 1397.98）；成交量差异更明确：Fuyao 返回精确股数（7094942），入库的腾讯数据是手×100（7094900，差 42 股）。跨源拼接前必须看 `usedId`/`vendor`；`ingest` 已有 qfq/不复权混拼保护。
- `quote` 快照是当日实时**不复权**价：除权日前后不能直接拼到历史前复权序列上。
- 需要可复现的复权序列时，应按 [PIT 快照](pit-snapshot.md) 的规则冻结原始价 + 复权因子，而不是依赖任一厂商的 qfq 实时重算。

## 默认顺序与切换方法

默认（未设 `VENDOR_PRIORITY`）`equity.daily.cn` 的解析顺序仍是既有免费链：`cn.equity.daily`（东财，pin blocked）→ `cn.equity.daily_tx`（腾讯，pin blocked）→ `cn.equity.kline_sina`（新浪）→ `cn.equity.daily_tushare`（无 token 时排除）→ `cn.equity.daily_fuyao`。`quote.snapshot.cn` 仍是 `cn.quote.sina` 在前，Fuyao 快照只作后继。

切换（只动环境变量/配置，不改调用点）：

```bash
# 厂商优先级：让 Fuyao 排在免费源之前（只影响 capability 解析；
# 根 turbo.json 的 globalEnv 已透传该变量，db 脚本/API 进程启动时生效）
VENDOR_PRIORITY=fuyao
```

```ts
import { resolveCapabilityChain } from "@epoch/datasource";
// 设置了 FUYAO_API_KEY + VENDOR_PRIORITY=fuyao 时
resolveCapabilityChain("equity.daily.cn", { env: process.env }).primary;
// → "cn.equity.daily_fuyao"
```

`config/tier-pins.json` 的 pin 只决定「能不能当主源/是否可信」，**不负责排序**：Fuyao 要前移仍靠 `VENDOR_PRIORITY`；人工验证稳定后再用 probe/pin 把 tier 提到 `certified`。

灌数与能力链是两条入口：`ingest`/`backfill` 直接指定 endpoint id，因此要让它走 Fuyao 需同时设置 endpoint 覆盖（默认值保持既有行为）：

```bash
INGEST_DAILY_ENDPOINT=cn.equity.daily_fuyao \
INGEST_DAILY_WINDOW_ENDPOINT=cn.equity.daily_fuyao \
pnpm db:ingest --symbol 600519.SH --from 2026-11-01 --to 2026-11-05 --dry-run
# [ingest] usedId=cn.equity.daily_fuyao degraded=false adjustment=qfq
```

同一窗口实测：4 根全部来自 Fuyao；由于复权基准差异，`updated=4`（值有微小差异），这与上节「不是逐位一致」的说明一致。

## 真实联调与证据

2026-12-06（每接口 ≤2 次请求、间隔 ≥400ms）通过 `DatasourceClient` 走 capability：

- `equity.daily.cn`，`600519.SH`，`2026-01-05..2026-01-10`：`usedId=cn.equity.daily_fuyao`、`vendor=fuyao`、`degraded=false`、HTTP 200、156ms，返回 **5 根**日线（01-05…01-09，首根 open 1356.97577 / close 1397.97577，末根 close 1391.07577），与直连上游返回逐值一致；
- `quote.snapshot.cn`，`600519.SH`：`usedId=cn.equity.quote_fuyao`、`vendor=fuyao`、`degraded=false`、HTTP 200、96ms，price 1513.00 / prevClose 1485.00 / change +28.00 / changePercent 0.01885522 / volume 5751546 股 / amount 8658151400 元，与直连上游一致（快照时间 `data.timestamp`=2026-12-06T02:42:00Z）；
- host governor 计数：`fuyao.aicubes.cn` 2 次请求、400ms 间隔、0 次拒绝、熔断 closed；
- `pnpm db:ingest` 用上面的 endpoint 覆盖后 `usedId=cn.equity.daily_fuyao`、`adjustment=qfq`，4 根全部来自 Fuyao；
- 离线回归：`pnpm --filter @epoch/datasource test` 在 `src/__tests__/fuyao.test.ts` 覆盖请求构造、时间戳换算、坏行/空窗口、业务错误映射、缺密钥不联网、厂商与 capability 顺序。

## 未来可接能力

厂商侧已公开、当前未接入（按价值排序）：财务三表与指标（`/api/a-share/financials/*`）、复权因子（`corporate-actions/adjustment-factors`）、集合竞价（`/api/a-share/auction/*`）、龙虎榜与营业部（`special-data/dragon-tiger-*`）、批量历史 K 线（`prices/historical-batch`，可一次 10 个标的、支持 `1w/1mo`）、指数行情、ETF/基金净值。接入方式不变：新增 endpoint + vendor/capability 标注 + 离线 fixture + 探针，不改业务调用点。

## 相关文档

- [capability / vendor 抽象](../design/vendor-abstraction.md)
- [数据源清单与接入要求](../design/data-sources.md)
- [主机级限速与熔断](../operations/host-politeness.md)
- [运行期密钥](../operations/secrets.md)
- [PIT 快照](pit-snapshot.md)
