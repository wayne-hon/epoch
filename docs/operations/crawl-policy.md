# 爬虫礼貌与访问预算规范（Crawl Policy, M20 / task-45）

> 一句话：**能少发就少发，能缓存就不发，被封就停手——不换身份硬闯。**
>
> 这份文档把「爬虫式访问、高频会被官方拦截」固化成可执行的默认值：谁在什么间隔访问哪个 host、
> 一天最多发多少请求、什么情况下必须立刻停、停完怎么处置。它不是建议清单，而是仓库默认行为
> 的说明书——`packages/datasource`、`packages/db` 的实现与本文档不一致时，按「先修代码或先改文档，
> 不允许两套说法并存」处理。

## 零、为什么要有这份规范（证据）

| 时间       | 事件                                                                                                                | 证据                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 2026-12-03 | 东财 `push2his` 在本机出口 IP 上「突发约 130–150 个请求」后整域断连（clist 冷却 ≥29 分钟）                          | [real-market-ingest.md](./crawl-policy.md)、[m12-review.md](../history.md)           |
| 2026-12-03 | 东财 `push2` / `push2his` WAF 持续封禁本机出口，`cn.equity.daily` / `cn.equity.universe` 降为 `blocked` 并人工 pin  | [interface-probes.md](../data/probe-report.json)、[tier-policy.md](./tier-policy.md) |
| 2026-12-04 | 腾讯 `fqkline`（`web.ifzq.gtimg.cn`）返回 **HTTP 501**，疑似反爬/接口下线；`cn.equity.daily_tx` 被 pin 为 `blocked` | `config/tier-pins.json`                                                              |

结论：**免费公开接口的频控是真实瓶颈，不是理论风险。** 一次「全量加速跑」的收益远小于一次封禁的
代价（被封后整条链降级、数据口径混用、还要等冷却和人工确认）。因此默认值必须保守，激进必须显式。

## 一、访问等级与合规边界

### 1.1 三级来源，默认按等级用

| 等级                        | 典型 host                                                                                                                                                                | 性质                                                     | 默认用法                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------- |
| **L1 官方 JSON / 文件接口** | `www.szse.cn`、`query.sse.com.cn`、`www.cninfo.com.cn`、`oss-ch.csindex.com.cn`                                                                                          | 交易所 / 官方披露主体提供的公开数据；口径权威、可追溯    | **首选**；同一数据 L1 能拿到就不要用 L2                       |
| **L2 公开网页 / 行情接口**  | `push2*.eastmoney.com`、`datacenter-web.eastmoney.com`、`qt.gtimg.cn`、`web.ifzq.gtimg.cn`、`hq.sinajs.cn`、`money.finance.sina.com.cn`、`vip.stock.finance.sina.com.cn` | 免费、快、字段齐全，但**没有对外契约**、有 WAF、随时改版 | **补充与降级**；只在 L1 缺口或需要盘中快照时用                |
| **L3 付费 / 授权源**        | 商业 EOD、交易所授权行情、数据商 API                                                                                                                                     | 有 SLA、可再分发（按合同）                               | **生产级全量需求的正解**：当 L1/L2 撑不住时采购，而不是加速抓 |

**为什么优先官方（L1）：**

1. **口径权威**：涨跌幅、复权、公告时点以官方为准；L2 的复权价/成交量单位（手 vs 股）经常不一致，
   混用会污染 `candles` 表（口径见 [接口层规范](../design/interface-layer.md)）。
2. **PIT 可审计**：验证引擎要「数据在决策时刻是否可知」，官方披露时间戳比第三方聚合更可追溯。
3. **封禁风险低**：交易所官网接口是给公众查询用的，正常频率下不会被 WAF 整域封；L2 的 WAF 是按出口
   IP 触发的（2026-12-03 已实测）。
4. **条款更清晰**：官方站点通常明确「公开数据可查询」，再分发另有授权要求，边界比第三方行情页清楚。

### 1.2 robots / ToS 合规边界（红线）

**允许：**

- 只取**公开、免登录、免费**即可访问的数据；
- 抓取前看一次目标站 `robots.txt` 与使用条款，站点改版后复查；
- 按站点公开页面的常规行为发送请求头（例如 `szse.cn` / `sse.com.cn` 的部分接口要求 `Referer` 为
  其官网页面——这是**接口的调用约定**，不是伪装）；
- 带真实标识的 `User-Agent`（说明自己是谁，便于对方联系/放行）。

**禁止（任何一条都算违规，且会把封禁升级到整域/整 IP 段）：**

| 禁止行为                            | 说明                                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| 绕过登录、付费墙、验证码、签名/鉴权 | 包括复用他人 Cookie、破解 `Referer`/token 校验                                    |
| 伪造身份                            | 轮换 `User-Agent`、伪造 `Referer` 冒充站内来源、伪装成浏览器/他人客户端以规避封禁 |
| 通过换 IP / 代理池 / 多出口绕封     | 这不是「解决限流」，是规避对方的访问控制；一旦被识别会扩大封禁范围                |
| 高并发 / 高频轰炸                   | 见 §二、§三的预算表；超过预算的脚本不允许进仓库默认路径                           |
| 分布式并行抓同一 host               | 本仓库所有批量任务**单进程、串行、并发 1**                                        |
| 整站镜像 / 二次分发                 | 需要再分发时看 ToS 或走 L3 授权                                                   |

> 判据很简单：**你做的这件事，换成一个普通用户在浏览器里正常点，会不会触发对方的风控？**
> 会，就不做。做不到合规时，正确动作是**申请官方接口、购买授权、或降低频率/减少字段**，不是换身份。

### 1.3 与仓库现有机制的关系

| 机制                                               | 位置                                                        | 作用                                                                                                                                                                                                                                                                                |
| -------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HostPolicy` / `HostGovernor`（主机级限速 + 熔断） | `packages/datasource/src/host-policy.ts`（task-44，已落地） | 兜底：走 `DatasourceClient` 的调用（API 按需取数、`ingest`/`ingest:universe`/`backfill`）默认自带 governor，受 host 级最小间隔、并发、日预算、熔断约束。**探针尚未接线**（`probeAll` 仍按 `rateLimitClass` 冷却串行，见 §2.2 脚注），接线列为本轮遗留：`ProbeOptions.governor` 透传 |
| tier / pin                                         | `config/tier-pins.json`、`applyTierPins()`                  | 把「这个接口现在不可用」变成配置：pin 的接口不参与自动升级，业务走 fallback                                                                                                                                                                                                         |
| fallback 链                                        | `defineEndpoint({ fallbacks })`                             | 被封时换**官方/其他源**，而不是重试原源（`cn.equity.daily` → `daily_tx` → `kline_sina`）                                                                                                                                                                                            |
| 本文档                                             | `docs/operations/crawl-policy.md`                           | 规范与默认值的唯一出处；代码默认值必须与 §二/§三 一致                                                                                                                                                                                                                               |

## 二、频率预算表（默认值）

### 2.1 host 级默认（`HostPolicy`，与 task-44 对齐）

> **状态**：`HostPolicy` 由 task-44 实现（`packages/datasource/src/host-policy.ts`），默认表已与
> 实现方（data-core-r20）逐项确认并复核代码常量，下表即代码常量表的意图来源。**代码为最终准**：
> 若代码常量与本表不一致，以代码为准并回改本表（不允许两套数）。
>
> **匹配规则**：按 hostname **后缀匹配**、**最长后缀优先**、大小写不敏感；未命中任何后缀即走
> 「未知 host」兜底。例如 `push2his.eastmoney.com` 命中 `push2his.eastmoney.com`（3000ms），
> 而 `datacenter-web.eastmoney.com` 命中自己的 800ms 条目——**不会**因为都叫 `eastmoney.com`
> 就被一并按 3000ms 处理。

| host 后缀                      | 代表接口                                                                        | `minIntervalMs` | `jitterMs` | `maxConcurrent` | `dailyBudget` | 说明                                                        |
| ------------------------------ | ------------------------------------------------------------------------------- | --------------- | ---------- | --------------- | ------------- | ----------------------------------------------------------- |
| `push2.eastmoney.com`          | `cn.equity.universe`                                                            | **3000**        | 0–300      | 1               | **500**       | 已被 WAF 封过；双倍冷却，日预算最小                         |
| `push2his.eastmoney.com`       | `cn.equity.daily`                                                               | **3000**        | 0–300      | 1               | **500**       | 同上（2026-12-03 突发 130–150 请求后整域断连）              |
| `datacenter-web.eastmoney.com` | `cn.market.hsgt_deal`                                                           | **800**         | 0–300      | 1               | 2000          | 另一台主机，未在报价 WAF 内，但仍属东财                     |
| `szse.cn`                      | `cn.calendar.trade_dates`、`cn.lhb.szse`、`cn.margin.szse`                      | **600**         | 0–300      | 1               | 2000          | 官方；分页多，注意页数预算                                  |
| `sse.com.cn`                   | `cn.lhb.sse`、`cn.margin.sse`                                                   | **600**         | 0–300      | 1               | 2000          | 官方；JSONP，需 `Referer: https://www.sse.com.cn/`          |
| `gtimg.cn`                     | `cn.equity.daily_tx`、`cn.index.quote.tencent`                                  | **1500**        | 0–300      | 1               | 2000          | 腾讯；2026-12-04 起 `fqkline` 501，已 pin blocked           |
| `sina.com.cn`                  | `cn.equity.kline_sina`、`cn.equity.universe_sina`                               | **1000**        | 0–300      | 1               | 2000          | 需 `Referer`；分页列表易触发限流，≤60 页/轮                 |
| `sinajs.cn`                    | `cn.quote.sina`                                                                 | **1000**        | 0–300      | 1               | 2000          | 文本快照接口（`hq.sinajs.cn`）                              |
| `fuyao.aicubes.cn`             | `cn.equity.daily_fuyao`、`cn.equity.quote_fuyao`                                | **400**         | 0–300      | 1               | 2000          | 同花顺 Fuyao；需 `X-api-key`，默认不抢主源                  |
| `api.biyingapi.com`            | `cn.equity.daily_biying`、`cn.equity.quote_biying`、`cn.equity.universe_biying` | **500**         | 0–300      | 1               | 5000          | 必盈数据；licence 在 URL 路径（`BY_API_KEY`），默认不抢主源 |
| `all.biyingapi.com`            | 批量 all 接口（未接入，预算预留）                                               | **500**         | 0–300      | 1               | 5000          | 同厂 `all.` 主机；批量接口上游限 1 次/分钟                  |
| `cninfo.com.cn`                | `cn.equity.announcements`                                                       | **1000**        | 0–300      | 1               | 1000          | 巨潮；POST 检索 + orgId 查询，一轮多请求                    |
| `csindex.com.cn`               | `cn.index.constituents`、`cn.index.valuation.csi`                               | **2000**        | 0–300      | 1               | 300           | 静态文件（xls），体积大、更新慢，没必要高频                 |
| （未知 host）                  | —                                                                               | **1000**        | 0–300      | 1               | 1000          | 新增 host 必须先在这里登记，再写进代码常量表                |

**各字段语义（与实现一致）：**

- `minIntervalMs`：同一 host 两次请求**启动**之间的最小间隔（从**上一次请求开始**计时，
  不是等响应结束；对方限流器看到的就是请求到达节奏，响应读得慢不会让下一次提前）。
- `jitterMs = 300`：在最小间隔之上再叠加 `uniform[0, 300]ms` 的额外延迟（节奏不整齐，减少机器人特征；
  测试可注入随机源使其确定）。
- `maxConcurrent = 1`：同 host 串行。超限时**排队等待**（信号量），不丢请求、不失败。
- `dailyBudget`：**每 host 每 UTC 自然日**的请求上限，按进程本地计数，用尽后直接拒绝
  （`rate_limited`，报文含 `daily budget` 字样），**不发起请求**。

**熔断（breaker）默认：**

- `failureThreshold = 3`：同一 host 连续 **3** 次 429 / 403 / 501 / 网络错误（`timeout` 计入）→ 打开熔断；
- `cooldownMs = 900_000`（15 分钟）：冷却期内**不发起请求**，直接拒绝（`host_blocked`）；
- 冷却结束进入**半开**：只放 **1** 个探测请求；成功 → 关闭（恢复），失败 → 重新打开并再等一个冷却期；
- **成功清零**失败计数；其它失败（5xx、schema 等）既**不清零也不累加**。

**错误码（包内只给 code，HTTP 映射由 API 层决定）：**

| 上游情况                   | 包内错误码                              |
| -------------------------- | --------------------------------------- |
| 429                        | `rate_limited`                          |
| 403 / 501                  | `upstream_blocked`（新增）              |
| 熔断打开（含半开探测失败） | `host_blocked`（新增）                  |
| 日预算用尽                 | `rate_limited`（消息含 `daily budget`） |

**与 tier / pin 的关系**：`HostPolicy` 是**传输层礼貌**，tier/pin 是**接口可信度**——熔断/限速
**不改变** tier，只拒绝本次调用；若 fallback 落在**不同 host**，会继续尝试（这是设计目标：
被封的是 host，不是数据）。

> 预算语义补充：多副本部署时每个进程各自计数——多副本共用同一出口 IP 时，实际压力 =
> 副本数 × 预算，必须按副本数下调（见 §六.3）。

### 2.2 接口 → host 映射（16 个内置接口）

| 接口 id                   | 主 host                         | `rateLimitClass`* | 最小间隔（§2.1） | 缓存 TTL | 当前 tier（含 pin）                |
| ------------------------- | ------------------------------- | ----------------- | ---------------- | -------- | ---------------------------------- |
| `cn.calendar.trade_dates` | `www.szse.cn`                   | `none`            | 600ms            | 3600s    | certified                          |
| `cn.equity.universe`      | `push2.eastmoney.com`           | `eastmoney_push2` | 3000ms           | 60s      | **blocked**（pin）                 |
| `cn.equity.universe_sina` | `vip.stock.finance.sina.com.cn` | `none`            | 1000ms           | 30s      | certified                          |
| `cn.equity.daily`         | `push2his.eastmoney.com`        | `eastmoney_push2` | 3000ms           | 300s     | **blocked**（pin）                 |
| `cn.equity.daily_tx`      | `web.ifzq.gtimg.cn`             | `none`            | 1500ms           | 60s      | **blocked**（pin，2026-12-04 501） |
| `cn.equity.kline_sina`    | `money.finance.sina.com.cn`     | `none`            | 1000ms           | 60s      | certified                          |
| `cn.quote.sina`           | `hq.sinajs.cn`                  | `none`            | 1000ms           | 5s       | certified                          |
| `cn.index.quote.tencent`  | `qt.gtimg.cn`                   | `none`            | 1500ms           | 5s       | certified                          |
| `cn.index.constituents`   | `oss-ch.csindex.com.cn`         | `none`            | 2000ms           | 86400s   | certified                          |
| `cn.index.valuation.csi`  | `oss-ch.csindex.com.cn`         | `none`            | 2000ms           | 86400s   | certified                          |
| `cn.lhb.szse`             | `www.szse.cn`                   | `none`            | 600ms            | 600s     | certified                          |
| `cn.lhb.sse`              | `query.sse.com.cn`              | `none`            | 600ms            | 600s     | probation（pin）                   |
| `cn.margin.szse`          | `www.szse.cn`                   | `none`            | 600ms            | 300s     | certified                          |
| `cn.margin.sse`           | `query.sse.com.cn`              | `none`            | 600ms            | 600s     | certified                          |
| `cn.market.hsgt_deal`     | `datacenter-web.eastmoney.com`  | `none`            | 800ms            | 300s     | certified                          |
| `cn.equity.announcements` | `www.cninfo.com.cn`             | `none`            | 1000ms           | 60s      | certified                          |

\* `rateLimitClass` 是**探针框架**的粗粒度冷却（`none` 0ms / `vendor` 250ms / `eastmoney_push2` 1200ms）。
**口径现状**：探针当前**只**按 `rateLimitClass` 冷却（`probeAll` 未接 governor，task-44 遗留，
见 [operations/host-politeness.md](./host-politeness.md) §十.3）；走 `DatasourceClient` 的调用
（API/ingest）按 §2.1 的 `HostPolicy`。探针接线后按**两者取大**：
`max(rateLimitClass 冷却, HostPolicy.minIntervalMs)`。

### 2.3 任务级预算

| 任务                   | 入口                                                                                     | 请求节奏                                                                      | 单轮规模                              | 建议频率                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 接口探针（全量 16 个） | `pnpm --filter @epoch/datasource probe`、`POST /datasource/probes/run`、进程内 scheduler | 串行，`≥350ms` + push2 前后 1200ms（当前未接 HostPolicy；接入后按 §2.1 取大） | 16 请求 ≈ **20s**（含冷却与请求本身） | **每接口每天 ≤1 次**（scheduler `1440` 分钟或外部 cron 每日一次）                                                                                  |
| 单标的灌数             | `pnpm --filter @epoch/db ingest`                                                         | 1 次链式请求（主源失败才走 fallback，每次仍受 host 间隔约束）                 | 1 标的                                | 幂等，可重跑；同一标的 24h 内不重复跑（除非数据修订）。`--source eastmoney` 直连旧 provider、不经接口层（**不走** governor），属遗留路径，生产不用 |
| 全市场灌数             | `pnpm --filter @epoch/db ingest:universe`                                                | 单标的 `≥800ms + 0–300ms 抖动`；清单分页同间隔                                | 每片 ≤200 标的                        | 每市场每天 ≤1 轮；优先夜间（§三.3）                                                                                                                |
| 回填                   | `pnpm --filter @epoch/db backfill`                                                       | 单标的 `≥800ms + 0–400ms 抖动`（`backfill.ts` 默认，与 universe 同量级）      | 每片 ≤200 标的                        | 按需，夜间，断点续跑                                                                                                                               |

### 2.4 算一笔账（为什么 800ms 不慢）

296 个 `.SH/.SZ` 标的 × (800ms 间隔 + 平均 150ms 抖动 + ~300ms 请求) ≈ **6 分钟/轮**。
一天 3 轮 ≈ 18 分钟，只占 `dailyBudget=2000` 的一小部分。**礼貌的成本很低，被封的成本很高。**

## 三、批量任务规则（硬性）

1. **单标的间隔 ≥800ms + 抖动**：固定节奏（如每秒整点一次）比随机节奏更容易被识别为机器人；
   在 800ms 基础上加 `0–300ms` 均匀抖动（`backfill.ts` 当前用 `0–400ms`，同一量级）。
   可用 `INGEST_INTERVAL_MS` / `INGEST_JITTER_MS` 覆盖，但**不允许低于 800ms**（脚本会拒绝）。
2. **遇 `429` / `403` / `501` 立即停手**：不重试、不换出口、不降级到「更猛」的源。
   `INGEST_STOP_ON_BLOCK=1`（默认开）会让批量任务在第一个封锁响应上中止整轮，打印进度与失败清单；
   设 `0` 只用于人工排障（仍不重试封锁响应）。
3. **分片（每片 ≤200 标的）**：`--limit 200`（`ingest:universe` 的**默认值**）逐片跑，每片独立进程/独立 JSON summary。
   好处：单次失败只损失一片、日预算可控、便于按片错峰。
4. **优先夜间**：A 股公开接口的抓取窗口建议 **20:00–次日 07:00**，避开 **09:15–15:30 盘中**
   （盘中对方要承压实盘流量，且行情类接口在盘中更容易触发风控）。探针同理。
5. **断点续跑**：`ingest:universe --resume`（按最新 bar 判断，跳过 5 个交易日内已最新的标的）、
   `--universe-cache`（清单缓存 24h，避免每轮重拉 54 页）、`--max-consecutive-failures`（连续失败断路器）。
   **每次中断后从断点继续，不从头重跑。**
6. **失败清单**：每轮必须落 JSON summary（默认写 `$TEMP`，不进仓库），包含 `failed[]`（标的 + 错误）、
   `skippedNoBars[]`、`aborted`/`abortedReason`、`dailySources`。失败标的不在当轮重试，下一轮再试。
7. **单进程、串行、并发 1**：不允许 `Promise.all` 打同一 host；需要并行度时先改 §2.1 的预算并评审。
8. **停手后冷却 ≥30 分钟**：即使是 429 这种「看起来很快恢复」的状态，也按 §五 处置。

## 四、缓存优先（能不发请求就不发）

判定顺序：**磁盘/报告缓存 → 接口层 TTL 缓存 → 上游请求**。

- **同一数据 24h 内不重复抓**：清单类（`cn.equity.universe*`）用 `--universe-cache`（默认 24h 新鲜度）；
  日线/两融等按接口 TTL（§2.2）缓存；**重复的批量任务先看有没有 24h 内成功的报告**。
- **探针每天最多 1 次/接口**：`probe-cli` 默认 `--samples 1`，且**失败接口只采 1 次**（首次失败即停，
  不重试——重试 WAF 只会延长封禁）。
- **失败不重试、成功不重复**：`probe-cli` 一次运行覆盖全部接口后直接落报告；
  24h 内已有报告时，`GET /probes` 直接读盘，不要为了「看看现在怎样」再触发一轮扫描。
- **ingest 幂等**：`diffBars` 逐字段比对，重复跑 = `inserted=0 updated=0 skipped=N`（写 0 行）。
  因此「重跑」是安全兜底，但**不要用它代替增量**：能 `--resume` 就 `--resume`。
- **缓存 TTL 的例外**：盘中快照类（`cn.quote.sina` 5s、`cn.index.quote.tencent` 5s）本身 TTL 短，
  但调用方仍应**按页面/请求去重**，不要为同一 symbol 连续轮询。

## 五、被封（429 / 403 / 501 / 整域断连）后的处置

标准动作：**停止 → 记录 → 换源/冷却 ≥30 分钟 → 人工确认**。禁止换 UA/IP 绕过。

1. **停止**
   - 脚本/进程立即停止发起该 host 的请求（`INGEST_STOP_ON_BLOCK=1` 默认行为）；
   - **不重试**同一个请求（尤其是 403/501：重试等于告诉对方「我还在」）；
   - 不切换到「更激进的源」继续抓同一数据。
2. **记录**（缺一不可，写进当轮 JSON / 事故记录）
   - 时间（本地 + UTC）、host、接口 id、HTTP 状态/错误码、`usedId`/fallback 链；
   - 触发的请求量（本轮已发多少、间隔多少）、出口 IP（内网记录，不进公开文档）；
   - 现场报告路径（`docs/data/probe-report.json` 或 `$TEMP/epoch-ingest-universe-*.json`）。
3. **换源 + 冷却**
   - 走 fallback 链换到**另一个 host**（例：东财 → 腾讯/新浪；腾讯 501 → `cn.equity.kline_sina`；
     再不行 → 官方披露文件或 L3 付费源）；
   - 在该 host 上**冷却 ≥30 分钟**（熔断默认 15 分钟只是「半开探测」的下限，人工处置要更保守）；
   - 用 `config/tier-pins.json` 把确认不可用的接口 `pin: blocked`，让自动降级/业务都绕开它。
4. **人工确认**
   - 冷却后**只发 1 个探针请求**（`--samples 1`、单接口）确认是否恢复；
   - 恢复后**连续 2–3 天**探针正常，才解除 pin / 提升 tier（避免一次抖动就把接口放回生产）；
   - 若同一 host 反复被封，结论是「免费公开接口不适合这个数据量」，转 L1 官方接口或采购 L3。

**处置模板（抄进事故记录/提交说明）：**

```text
blocked_at:   2026-12-04T00:15:00+08:00
host:         web.ifzq.gtimg.cn
endpoint:     cn.equity.daily_tx
status:       HTTP 501 (upstream_blocked)
detected_by:  manual curl / probe / ingest:universe
requests_sent: 1（单次探针，无重试）
action:       停止 → pin blocked（config/tier-pins.json）→ 走 cn.equity.kline_sina
cooldown:     >= 30min，恢复需连续 2-3 天探针正常
```

**绝对不要做：** 换 `User-Agent` / 换出口 IP / 上代理池 / 并发多开 / 改随机 `Referer`。
这些是「规避访问控制」，不合规；而且会扩大封禁（2026-12-03 东财整域断连就是证据）。

## 六、落地映射与自查清单

### 6.1 规则 → 代码/配置（默认值一览）

| 规则                                 | 落地点                                                                                        | 默认值                                                                                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| host 最小间隔 / 并发 / 日预算 / 熔断 | `packages/datasource/src/host-policy.ts`（task-44，已落地）                                   | 见 §2.1（已与实现方确认并复核常量；代码为最终准）。生效范围：`DatasourceClient` 调用（API/ingest）；**探针未接线**（仍按 `rateLimitClass` 冷却） |
| 探针采样与超时                       | `packages/datasource/src/endpoints/probe-cli.ts`                                              | `--samples 1`；`--max-duration-ms 120000`；失败不重试                                                                                            |
| 探针每日 1 次 / 避免与 ingest 并发   | `docs/operations/probe-operations.md` §九、scheduler `DATASOURCE_PROBE_INTERVAL_MIN=1440`     | 默认关（`0`），开启后 1440 分钟                                                                                                                  |
| 单标的 ≥800ms + 抖动                 | `packages/db/src/scripts/ingest.ts`（常量与守卫）、`ingest-universe.ts`（`--sleep` 默认 800） | `INGEST_INTERVAL_MS=800`（下限 800）、`INGEST_JITTER_MS=300`                                                                                     |
| 遇 429/403/501 停手                  | `ingest.ts` 分类器 + `ingest-universe.ts` 中止逻辑                                            | `INGEST_STOP_ON_BLOCK=1`（默认开）                                                                                                               |
| 分片 ≤200 标的                       | `ingest:universe --limit`                                                                     | **默认 200**（一片）；见 §三.3                                                                                                                   |
| 断点续跑                             | `--resume`、`--universe-cache`（24h）                                                         | 见 §三.5                                                                                                                                         |
| 封禁记忆                             | `config/tier-pins.json`                                                                       | pin 优先于探针报告；只降不升（`downgrade-only`）                                                                                                 |
| 接口缓存                             | `packages/datasource/src/cache.ts` 的 `cacheTtlSec`                                           | 见 §2.2                                                                                                                                          |

### 6.2 提交前自查（8 条）

1. 新增的抓取路径是否**串行、并发 1**，且间隔 ≥ §2.1 该 host 的 `minIntervalMs`？
2. 新增 host 是否先在 §2.1 登记，再写进 `HostPolicy` 常量表？
3. 批量任务是否默认 `≥800ms` 且带抖动？有没有被 `--sleep 0` 之类的开关绕过（应拒绝）？
4. 429/403/501 是否**立即停止**且**不重试**？停手时是否打印进度与失败清单？
5. 是否有 24h 内可复用的缓存/报告，却仍然发请求？
6. 探针是否 `samples=1`、每天 ≤1 次、失败只采 1 次？
7. 被封后是否能**换源**（fallback 链存在）并 pin 掉坏接口？
8. 有没有任何「换 UA / 换 IP / 代理池 / 并发多开」的代码或文档暗示？（有就删）

### 6.3 部署注意

- **多副本**：每进程各自计数预算/熔断，多副本共用出口 IP 时压力 = 副本数 × 预算 → 只在一个副本跑批量
  任务，或按副本数下调 `dailyBudget`（例如 3 副本时按 2000/3 ≈ 600 配置）。
- **CI**：探针是「人工/运维触发」的动作，**不进 CI**（`docs/data/probe-report.json` 的约定：
  测试全部注入 fixture、零网络）。
- **日志**：只记录 host / 接口 id / 状态码 / 计数，**不记录** cookie、token、完整 URL 参数里的敏感值。

## 七、变更记录

| 日期       | 变更                                                                                                                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-04 | 首版（M20 / task-45）：访问等级、host 预算表、批量规则、缓存优先、封禁处置、落地映射。host 表与 task-44 `HostPolicy` 默认表逐项对齐（data-core-r20 确认并复核代码常量），**代码为最终准**。                |
| 2026-12-04 | 措辞校准（与 `host-politeness.md` 同口径）：`minIntervalMs` 明确为「请求开始 → 请求开始」；`HostPolicy` 生效范围明确为 `DatasourceClient` 调用，**探针未接线**（`ProbeOptions.governor` 遗留）。数值未变。 |

## 相关文档

- [interface-layer.md](../design/interface-layer.md)：接口层契约、fallback 链、tier 语义
- [operations/probe-operations.md](./probe-operations.md)：探针运维与 §九 访问预算
- [reviews/interface-probes.md](../data/probe-report.json)：各轮实测结果与请求间隔
- [operations/tier-policy.md](./tier-policy.md)：pin 与只降不升
- [operations/host-politeness.md](./host-politeness.md)：`HostPolicy` 设计（task-44）
- [reviews/real-market-ingest.md](./crawl-policy.md)：东财 WAF 实测记录（130–150 请求即封）
- [接口层规范](../design/interface-layer.md)：灌数走接口层与口径说明
