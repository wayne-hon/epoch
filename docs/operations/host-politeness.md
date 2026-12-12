# 主机级限速与熔断：把「礼貌访问」做成机制（M20 / task-44）

> 日期：2026-12-04
> 写作用域：`packages/datasource/src/{transport,execute,client,host-policy,index,errors}.ts`、
> `packages/datasource/src/__tests__/host-policy.test.ts`、`docs/operations/host-politeness.md`
> 验收：`pnpm --filter @epoch/datasource typecheck`、`pnpm --filter @epoch/datasource test`
> （259 条全绿：既有 229 + 新增 30）、`pnpm typecheck` 全仓。

## 一、要解决的问题

前几轮已经反复证明：免费公开接口的频控是**真实瓶颈**，不是理论风险。东财 `push2his` 在本机出口
突发约 130–150 个请求后整域断连（冷却 ≥29 分钟），腾讯 `fqkline` 直接回 HTTP 501，`cn.equity.daily`
与 `cn.equity.universe` 只能 pin 成 `blocked`。在此之前的做法是：

1. `docs/data/probe-report.json` 里**事后**记录「被封了」；
2. `probe.ts` 用 `rateLimitClass` 粗粒度冷却，`ingest.ts` 用固定 `sleep`；
3. 每个调用点各自决定间隔——漏一个就是一次封禁。

本轮把这件事**下沉到传输层，变成请求的前置条件**：任何走 `executeEndpoint` 的请求，必须先向该 host
申请一个租约（`acquire`），拿到后才允许 `fetch`，结束后把结果回填（`record`）。于是：

- 「高频」不再是调用方要记得的纪律，而是**拿不到租约就发不出去**；
- 「被封了还在打」不再是错误计数，而是**熔断器直接拒绝**（不发起请求）；
- 「同 host 并发轰炸」被 `maxConcurrent=1` 从结构上排除。

文件：`packages/datasource/src/host-policy.ts`（新建，纯逻辑、零依赖、可注入时钟/睡眠/随机源）。

## 二、模型

```text
executeEndpoint / DatasourceClient.run
        │  1. hostOf(request.url) → host
        ▼
   HostGovernor.acquire(host)                     ← 唯一的拒绝点
        │    ├─ 熔断 open            → throw host_blocked     （不发请求）
        │    ├─ 日预算用尽            → throw rate_limited     （不发请求）
        │    ├─ half-open 已有探针    → throw rate_limited     （不发请求）
        │    ├─ 并发槽满              → 排队等待（FIFO，不丢请求）
        │    └─ 距上次启动 < minInterval+jitter → sleep 到该时刻
        ▼
   fetch(url)  ──→ 响应/异常
        │  2. record(host, { ok, httpStatus | errorCode })
        ▼
   成功 → 清零失败计数、关闭熔断；429/403/501/网络错误 → 累加，达阈值打开熔断
```

| 类型                  | 作用                                                                                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HostPolicy`          | 一个 host 的预算：`minIntervalMs`、`maxConcurrent`、`jitterMs`、`dailyBudget`、`breaker`                                                                       |
| `HostGovernorOptions` | 注入 `now` / `sleep` / `random` / `rules` / `overrides` / `defaultPolicy`（测试可完全离线、零等待）                                                            |
| `HostGovernor`        | 状态机：`acquire`（等间隔+并发槽+扣预算）、`acquireNow`（同步快路径）、`record`（回填结果）、`state(host)` / `hostStates()`（只读快照，供日志/API）、`reset()` |
| `HostLease`           | 租约；`release()` 幂等，释放并发槽                                                                                                                             |

## 三、默认表（代码常量 `DEFAULT_HOST_POLICY_RULES`，最终以代码为准）

**匹配规则**：hostname **后缀匹配**、**最长后缀优先**、大小写不敏感；未命中即「未知 host」兜底。
`push2his.eastmoney.com` 命中自己的 3000ms 条目，`datacenter-web.eastmoney.com` 命中自己的 800ms
条目——不会因为都叫 `eastmoney.com` 就被一并按 3000ms 处理。端口、`user:pass@`、IPv6 方括号都会被
`hostOf()` 规范化。

| host 后缀                            | 代表接口                                                                        | `minIntervalMs` | `maxConcurrent` | `jitterMs` | `dailyBudget` |
| ------------------------------------ | ------------------------------------------------------------------------------- | --------------- | --------------- | ---------- | ------------- |
| `push2.eastmoney.com`                | `cn.equity.universe`                                                            | **3000**        | 1               | 0–300      | **500**       |
| `push2his.eastmoney.com`             | `cn.equity.daily`                                                               | **3000**        | 1               | 0–300      | **500**       |
| `datacenter-web.eastmoney.com`       | `cn.market.hsgt_deal`                                                           | **800**         | 1               | 0–300      | 2000          |
| `szse.cn`                            | `cn.calendar.trade_dates`、`cn.lhb.szse`、`cn.margin.szse`                      | **600**         | 1               | 0–300      | 2000          |
| `sse.com.cn`                         | `cn.lhb.sse`、`cn.margin.sse`                                                   | **600**         | 1               | 0–300      | 2000          |
| `gtimg.cn`                           | `cn.equity.daily_tx`、`cn.index.quote.tencent`                                  | **1500**        | 1               | 0–300      | 2000          |
| `sina.com.cn`                        | `cn.equity.kline_sina`、`cn.equity.universe_sina`                               | **1000**        | 1               | 0–300      | 2000          |
| `sinajs.cn`                          | `cn.quote.sina`                                                                 | **1000**        | 1               | 0–300      | 2000          |
| `fuyao.aicubes.cn`                   | `cn.equity.daily_fuyao`、`cn.equity.quote_fuyao`                                | **400**         | 1               | 0–300      | 2000          |
| `api.biyingapi.com`                  | `cn.equity.daily_biying`、`cn.equity.quote_biying`、`cn.equity.universe_biying` | **500**         | 1               | 0–300      | 5000          |
| `all.biyingapi.com`                  | 批量 all 接口（未接入，预算预留）                                               | **500**         | 1               | 0–300      | 5000          |
| `cninfo.com.cn`                      | `cn.equity.announcements`                                                       | **1000**        | 1               | 0–300      | 1000          |
| `csindex.com.cn`                     | `cn.index.constituents`、`cn.index.valuation.csi`                               | **2000**        | 1               | 0–300      | 300           |
| （未知 host，`DEFAULT_HOST_POLICY`） | —                                                                               | **1000**        | 1               | 0–300      | 1000          |

**字段语义（与实现逐条对应）：**

- `minIntervalMs`：同一 host **上一次请求开始 → 下一次请求开始**的最小间隔（不是「响应结束」起算；
  对方限流器看到的就是请求到达节奏）。上一次请求的响应仍在读时，下一次也要等够间隔。
- `jitterMs = 300`：在间隔之上再叠加 `uniform[0, 300]ms`（`Math.floor(random() * 301)`，含 300）。
  整齐的「每秒一次」是最容易被识别的机器人特征；测试注入 `random: () => 0.5` 即确定性。
- `maxConcurrent = 1`：同 host 串行。超限**排队等待**（FIFO 信号量），不丢弃、不失败；
  槽位在租约发放时计数，因此两个等待者不会同时看到「空位」。
- `dailyBudget`：每 host 每 **UTC 自然日**的请求上限（`utcDayOf(now)` 换日归零），用尽后
  `acquire` 直接抛 `rate_limited`（消息含 `daily budget`），**不发起请求**。
- `breaker = { failureThreshold: 3, cooldownMs: 900_000 }`：见 §四。

默认值的选择理由：push2 系已被 WAF 封过 → 3s + 500/日（最小）；交易所/官方 → 600ms（页面本来就是
给人查的，正常频率不会触雷）；腾讯/新浪/cninfo → 1–1.5s；csindex 是大体积静态 xls，2s + 300/日。
「未知 host」不假设友好，按 1s + 1000/日 兜底。

## 四、熔断语义

**状态机**：`closed → open → half-open → closed | open`

| 转换                 | 触发                                                           | 行为                                                                                          |
| -------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `closed → open`      | `record` 收到第 `failureThreshold`（默认 3）个**连续阻断失败** | 记 `breakerOpenUntil = now + cooldownMs`；冷却期内 `acquire` 抛 `host_blocked`，**不发请求**  |
| `open → half-open`   | `now >= breakerOpenUntil`                                      | 只放 **1** 个探测请求；并发的第二个请求抛 `rate_limited`（`half-open ... already in flight`） |
| `half-open → closed` | 探测请求 `ok`                                                  | 清零连续失败计数、清空 `breakerOpenUntil`                                                     |
| `half-open → open`   | 探测请求失败（阻断失败**或** 5xx/schema 等非阻断失败）         | 重新打开并再等一个完整冷却期（探测没证明健康就继续保守）                                      |

**计数口径**（`isBlockingResult`）：

- 计入：HTTP **429 / 403 / 501**；传输层 `network_error`、`timeout`。
- 不计入：其它 HTTP 错误（5xx）、`decode_error`、`schema_error`、`aborted`（调用方取消不该怪上游）。
- **成功清零**；非阻断失败**既不清零也不累加**——只有一次成功才能证明 host 健康。

## 五、错误码与 HTTP 映射

包内只给 `code`，HTTP 映射由 API 层决定（`apps/api/src/contracts/datasource.ts` 的
`errorCode: z.enum(DATASOURCE_ERROR_CODES)` 已自动纳入新码）。

| 上游情况                                 | 包内 `code`                | 是否可降级（走 fallback） | 建议 HTTP |
| ---------------------------------------- | -------------------------- | ------------------------- | --------- |
| HTTP 429                                 | `rate_limited`（新增）     | 是                        | 429       |
| HTTP 403 / 501                           | `upstream_blocked`（新增） | 是                        | 502 / 503 |
| 熔断打开（含半开已有探针、半开探测失败） | `host_blocked`（新增）     | 是                        | 503       |
| 日预算用尽                               | `rate_limited`             | 是                        | 429       |
| 其它非 2xx                               | `http_error`（不变）       | 是                        | 502       |

三个新码都加入了 `DEGRADABLE_ERROR_CODES`：**被限流/被封/熔断的 host，正是备用源存在的理由**。
如果备用源在另一个 host（东财 → 腾讯 → 新浪），fallback 链会继续尝试；若备用源在同一 host，
`acquire` 会再拒绝一次（`host_blocked`），不会发出请求。

## 六、集成点与 API 变化

### 6.1 `executeEndpoint`（`execute.ts`）

```ts
export interface ExecuteOptions {
  // ...既有 fetchImpl / now / timeoutMs / signal 不变
  /** 共享的 host 治理器；不传 = 不做主机级限速（保持单请求语义）。 */
  governor?: HostGovernor;
}
```

- 顺序：参数校验 → `buildRequest` → **`acquireNow(host) ?? await acquire(host)`** → 起超时定时器 →
  `fetch` → `record`。等待排队的耗时**不计入**请求超时（`timeoutMs` 只量上游往返）。
- `acquireNow` 是同步快路径：host 空闲/预算足够时**当场发租约**，不把每个请求推到微任务之后
  （这也是既有并发/缓存测试不需要改动语义的原因）；需要等待或会被拒绝时返回 `undefined`，
  再走 `acquire` 拿到带分类错误的 `host_blocked` / `rate_limited`。
- `record` 在所有出口都执行：成功、非 2xx、网络异常、超时、取消。租约在 `fetch` 返回/抛错时释放
  （`finally`，幂等），响应体读取算本地工作。

### 6.2 `DatasourceClient`（`client.ts`）

```ts
export interface DatasourceClientOptions {
  // ...
  /**
   * 请求级 host 治理器。默认 = 本 client 自己 new 一个（同 client 的调用共享节奏）；
   * 传实例 = 与其它 client 共享；传 false = 关闭（离线测试 / 自己控节奏的调用方）。
   */
  governor?: HostGovernor | false;
}

new DatasourceClient({ governor: new HostGovernor() }); // 想进程级共享时自己传同一个实例
client.hostStates(): HostState[]                          // 只读计数，供日志/运维接口
```

- 默认**开启**：`createDatasourceClient()`（API 的 `apps/api/src/datasource/daily.ts`、
  datasource 路由等）不需要任何改动就获得主机级礼貌访问。
- 默认 governor 读 client 注入的 `now`，但**用真实定时器 sleep**：因此「假时钟 + 默认 governor」
  会让它真的等满一个间隔（既有测试就是这么踩到的）。离线/单元测试请传 `governor: false` 或自己注入
  带假 sleep 的 governor（`host-policy.test.ts` 的做法）。
- 缓存命中不产生 `acquire`（根本不发请求），`cache: false` / 过期才会扣预算。
- 一次 `client.run` 若走 fallback 链，**每次尝试**分别 `acquire`/`record`（按各自 host 计账）。

### 6.3 新导出（`index.ts`）

`HostGovernor`、`createHostGovernor`、`hostOf`、`normalizeHost`、`utcDayOf`、`matchesHostRule`、
`resolveHostRule`、`resolveHostPolicy`、`isBlockingResult`、`UNKNOWN_HOST`、
`DEFAULT_HOST_POLICY`、`DEFAULT_HOST_POLICY_RULES`、`DEFAULT_BREAKER_POLICY`、
`BLOCKING_HTTP_STATUSES`、`BLOCKING_ERROR_CODES` 及全部相关类型
（`HostPolicy`、`HostPolicyRule`、`HostPolicyOverride`、`BreakerPolicy`、`BreakerState`、
`HostRequestResult`、`HostLease`、`HostState`、`HostGovernorOptions`）。

### 6.4 新增错误码（`errors.ts`）

`DATASOURCE_ERROR_CODES` 追加 `rate_limited`、`upstream_blocked`、`host_blocked`。

## 七、如何为新 host 配置

1. 先在 `docs/operations/crawl-policy.md` §2.1 登记（规范先于代码）。
2. 在 `DEFAULT_HOST_POLICY_RULES` 里加一行后缀规则；只写必填的 `minIntervalMs` / `dailyBudget`，
   其余继承 `DEFAULT_HOST_POLICY`（1 并发、300ms 抖动、3 次/15 分钟熔断）：

```ts
export const DEFAULT_HOST_POLICY_RULES: readonly HostPolicyRule[] = [
  // ...现有规则...
  { host: "newvendor.com", minIntervalMs: 1_200, dailyBudget: 800 },
];
```

3. 只想在某个调用点收紧、不改全局：传 `overrides`（键为精确 host 或规范化 host）：

```ts
const governor = createHostGovernor({
  overrides: { "push2his.eastmoney.com": { minIntervalMs: 5_000, dailyBudget: 200 } },
  defaultPolicy: { jitterMs: 500 }, // 全局基线
});
```

4. 完全自定义表（测试/特殊部署）：`new HostGovernor({ rules: [...] })`，`rules: []` 即全部走
   `defaultPolicy`——测试就是用它把间隔设成 0 + 注入假 sleep，做到零等待。

## 八、与 tier / pin 的关系

| 机制                                      | 回答的问题                         | 作用域              | 失败表现                                                       |
| ----------------------------------------- | ---------------------------------- | ------------------- | -------------------------------------------------------------- |
| `HostPolicy` / `HostGovernor`             | 「这个 host 现在允许我发请求吗？」 | 传输层，按 host     | 拒绝本次请求（`rate_limited` / `host_blocked`），**不改 tier** |
| tier（`certified`/`probation`/`blocked`） | 「这个接口的数据可信/可用吗？」    | 接口层，按 endpoint | `blocked` 拒绝执行，除非有 fallback                            |
| pin（`config/tier-pins.json`）            | 「运维已确认这个接口不可用」       | 配置，按 endpoint   | 覆盖探针报告，只降不升                                         |

三者互补，不互相替代：

- 熔断是**临时的、自动的、按 host** 的自我保护；15 分钟后会半开探测，恢复即关闭。
- pin 是**人工的、持久的、按 endpoint** 的判断；解除需要人工（连续几天探针正常）。
- 被熔断的 host 上的接口 tier **不会**自动降级——tier 反映数据质量，不是本次网络状态；
  本次调用靠错误码 + fallback 体现。
- 探针报告仍可把反复 429/403/501 的接口建议为 `probation`/`blocked`，那是**事后**的质量判断；
  熔断是**事前**的防封手段。

## 九、为什么这是「爬虫式访问」的最低礼貌

1. **给每个请求定价**：`dailyBudget` 让「多抓一点」变成有成本的决策，而不是免费。
2. **节奏不像机器**：`minIntervalMs` + 随机抖动，去掉「整点/整秒」这种最明显的机器人指纹。
3. **并发 1**：不出现「同一 IP 同时开 8 个连接打同一个 host」——这是 WAF 最直接的封禁依据。
4. **会自己停下来**：连续 3 次 429/403/501/网络错误就熔断 15 分钟，把「重试轰炸」从代码路径里删掉；
   冷却后只放 1 个探测请求，恢复是「证明」出来的，不是假设出来的。
5. **换源而不是硬闯**：错误码可降级，fallback 落到另一个 host；对原 host 的唯一正确动作是等。
6. **不换身份**：本层不碰 UA/IP/代理/cookie；被拒绝就是被拒绝（见 `docs/operations/crawl-policy.md` §1.2）。

代价是吞吐下降：单 host 最多 `minIntervalMs` 一条，push2 系 3s 一条。但对比一次封禁（整域冷却
≥29 分钟、fallback 口径混用、人工处置）——「礼貌的成本很低，被封的成本很高」。

## 十、局限与后续（如实记录）

1. **治理器是实例级的，不是进程级单例**：`DatasourceClient` 默认各自 `new` 一个，因此「同一进程内
   多个 client 打同一 host」不会共享预算。API 只有一个 `resolveDailyClient()` 单例，影响可控；
   需要真正全局限流时，由接线方创建**一个** `HostGovernor` 传给所有 client（已支持）。
2. **多副本部署各自计数**：预算/熔断是本进程内存态，N 副本共用出口 IP 时实际压力 = N × 预算，
   按 `docs/operations/crawl-policy.md` §6.3 下调或只在一个副本跑批量任务。
3. **探针未接入 HostPolicy**：`probeAll` 仍用自己的 `rateLimitClass` 冷却（`none` 0 / `vendor` 250 /
   `eastmoney_push2` 1200 + 调用方 `sleep`），因为 `probe.ts` 不在本轮写作用域。探针本身是串行 +
   有冷却的，但**不共享** HostPolicy 的日预算/熔断。接线方式：给 `ProbeOptions` 加 `governor` 并透传
   （下一轮，或由 probe-cli 构造 governor 后传入）。
4. **HTTP 映射在 API 层**：包内只给 code。建议 API 把 `rate_limited` → 429、`upstream_blocked`/
   `host_blocked` → 502/503，并带 `Retry-After`（取 `state(host).breakerOpenUntil` / `nextAllowedAt`）。
5. **`host_blocked` 的熔断状态不持久化**：进程重启即重置（这是有意的：重启后先试探一次比背着
   旧状态更合理；真正的持久封禁应该用 tier pin）。
6. **既有测试的两处最小适配**：`client.test.ts` 与 `fallback.test.ts` 的共享 harness 传
   `governor: false`——它们的主题是缓存/降级而非节奏，真实等待会拖慢且不增加覆盖；节奏与熔断由
   `host-policy.test.ts` 用注入 sleep 全覆盖（不含任何真实等待）。**断言没有放宽。**

## 十一、测试（`src/__tests__/host-policy.test.ts`，30 条，零网络零等待）

| 覆盖点                                  | 断言要点                                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hostOf` / `normalizeHost` / `utcDayOf` | URL → hostname、端口/账号/IPv6、无 scheme、垃圾输入 → `UNKNOWN_HOST`、UTC 日分桶                                                                                         |
| 默认表                                  | 13 个 host 的 `minIntervalMs`/`dailyBudget`/并发/抖动/熔断值、后缀匹配边界（`notszse.cn`、`szse.cn.evil.test` 不命中）、最长后缀优先、override、工厂                     |
| 间隔生效                                | 首发不等待；第 2/3 次 `sleep` 恰为 `minIntervalMs`；`lastStartedAt`/`nextAllowedAt` 正确                                                                                 |
| jitter                                  | 0 / 0.5 / ~1 三个随机源 → 0 / 150 / 300ms，且始终落在 `[0, 300]`                                                                                                         |
| 并发不超限                              | `maxConcurrent=2` 时第 3 个排队、`inFlight` 峰值 2、释放后继续、不丢请求                                                                                                 |
| 预算                                    | 用尽拒绝（`rate_limited`）、拒绝不计入 `totalRequests`、UTC 换日归零                                                                                                     |
| 熔断                                    | 3 次连续阻断 → open；403/501/network/timeout 各自可触发；5xx/aborted/decode 不触发；open 期拒绝且消息含 `circuit-broken`/`not sent`                                      |
| 半开                                    | 冷却后 `state()` 报告 half-open、放 1 个探测、并发第二个被拒 `rate_limited`、成功恢复为 closed、失败重开                                                                 |
| 错误码映射                              | `executeEndpoint` 收到 429 → `rate_limited`、403/501 → `upstream_blocked`、5xx → `http_error`（保留 `httpStatus`）                                                       |
| 端到端                                  | 429 两次后第三次 `host_blocked` 且 transport 只被调用 2 次；网络错误累计后熔断；primary host 熔断后 fallback 到 `gtimg.cn` 成功且 `attempts[0].errorCode = host_blocked` |
| client 接线                             | 默认自带 governor 并记录 host、`governor:false` 关闭、共享 governor 生效（`sleep` 恰一次 1000ms）、`host_blocked` 时不发请求                                             |

既有 229 条测试全绿（未改断言），`pnpm --filter @epoch/datasource test` 约 0.6s；
`pnpm typecheck` 全仓通过（API 124 条测试亦不受影响）。

## 十二、变更记录

| 日期       | 变更                                                                                                                                                                                                                                |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-04 | 首版（M20 / task-44）：`host-policy.ts`（`HostPolicy`/`HostGovernor`/租约/预算/熔断）、`executeEndpoint` + `DatasourceClient` 接线、3 个新错误码、30 条离线测试、本文档。默认表与 `docs/operations/crawl-policy.md` §2.1 逐项对齐。 |
| 2026-12-06 | 新增 `fuyao.aicubes.cn` 行（400ms / 串行 / 2000 日预算，熔断沿用默认），同花顺 Fuyao 日线与快照接口使用。                                                                                                                           |
| 2026-12-06 | 新增 `api.biyingapi.com` / `all.biyingapi.com` 两行（500ms / 串行 / 5000 日预算，熔断沿用默认），必盈数据（`BY_API_KEY`，licence 在 URL 路径）日线/快照/股票列表接口使用。                                                          |

## 相关文档

- [crawl-policy.md](../operations/crawl-policy.md)：爬虫礼貌与访问预算规范（本层是其实施机制）
- [probe-operations.md](probe-operations.md)：探针运维与访问预算
- [tier-policy.md](tier-policy.md)：pin 与只降不升
- [interface-fallback.md](../subsystems/interface-fallback.md)：fallback 链与可降级错误码
- [interface-layer.md](../design/interface-layer.md)：接口层契约
