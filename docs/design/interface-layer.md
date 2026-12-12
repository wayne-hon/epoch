# 数据源接口层规范

> 状态：现行 | 最后核对：2026-12-05 | 相关代码：`packages/datasource/src/{definition,registry,execute,probe,client,catalog,host-policy}.ts`、`apps/api/src/routes/datasource.ts`

## 结论 / 契约

**先注册、再探测、按 tier 放行；业务代码不允许直接 `fetch` 任意上游 URL。** 接口层把“上游函数”变成声明式数据（元数据 + zod 契约 + 一个纯函数 `buildRequest`），执行只发生在白名单注册表内。

三条结构性契约：

1. **白名单**：只有 `registerEndpoint` / `builtinCatalog` 注册过的接口能被执行；不存在“按名字调用任意函数”或“按 URL 代理”的入口。
2. **目录与执行分离**：目录是只读元数据快照（可离线构建、可搜索），执行只发生在 `/run`；目录元数据不代表接口可用。
3. **唯一执行入口**：业务只调用 `DatasourceClient.run(endpointId | capability, params)`；它统一做参数校验、tier 门禁、缓存/合流、降级链与结果标注。

`EndpointDefinition` 的契约字段（`definition.ts`）：

```ts
{
  id: "cn.equity.daily",            // 点分稳定标识
  title: "个股日线",
  category: "equity",               // market | equity | index | macro | fund | alternative
  provider: "eastmoney",            // 封闭枚举（与 vendor 不同：这是实现来源，不是采购主体）
  sourceUrl: "https://...",
  params: z.object({ ... }),        // 唯一参数真相；sampleParams 必须能通过校验
  sampleParams: { symbol: "600519.SH", limit: 5 },
  response: z.object({ ... }),      // 归一化后的响应契约
  rateLimitClass: "eastmoney_push2",// none | eastmoney_push2 | vendor
  cacheTtlSec: 60,                  // 0 = 不缓存；上限 86400
  authRequired: false,
  tier: "certified",                // certified | probation | blocked
  fallbacks: ["cn.equity.daily_tx"],// 可选，最多 8 个
  capability: "equity.daily.cn",    // 可选；业务依赖它而不是 id
  vendor: "eastmoney",              // 可选；谁提供服务
  notes: "前复权价会在除权后追溯重算，非 PIT"
}
```

错误码是封闭集合（`DATASOURCE_ERROR_CODES`），调用方按 code 分支，不解析 message：

`unknown_endpoint` / `duplicate_endpoint` / `blocked_endpoint` / `invalid_params` / `invalid_request` / `invalid_definition` / `no_transport` / `network_error` / `timeout` / `aborted` / `http_error` / `rate_limited` / `upstream_blocked` / `host_blocked` / `decode_error` / `schema_error`。

## 规则与不变量

### 2.1 注册即校验

`defineEndpoint` 在 import/启动期完成校验，失败即抛 `invalid_definition`，不等到第一个用户请求：

- id 必须匹配点分小写模式；category/provider/tier/rateLimitClass 必须是枚举值；
- `sampleParams` 必须通过 `params` 校验（探测不能拿一个建不出请求的样本）；
- `fallbacks` 最多 8 个、不能含自身、不能重复；目标可以晚于定义注册（解析时再检查存在性）；
- `cacheTtlSec` 是 0–86400 的整数；`vendor`/`capability` 有独立格式约束；
- 重复 id 直接抛 `duplicate_endpoint`，批量注册是全有或全无。

### 2.2 tier 语义

等级强弱是有序的：`certified`(2) > `probation`(1) > `blocked`(0)，用 `tierRank` / `tierRelation` 比较，不维护手工迁移表。

- `certified`：探测持续通过、结构稳定、口径明确，可被业务与 agent 调用。
- `probation`：可用但未证明；执行结果必须带 `probation: true` 与提示文案，调用方不得静默当作可信。
- `blocked`：拒绝执行（返回 `blocked_endpoint`），**不返回空数据冒充成功**——空结果与“市场休市”无法区分。

### 2.3 执行路径与缓存

```text
client.run(names)
  → 是已注册 endpoint id：按该定义执行
  → 否则按 capability：解析链 → 扁平化后交给 fallback 执行器
  → registry.assertRunnable / 参数 zod 校验
  → cache（TTL = cacheTtlSec；同 key 并发合流）
  → executeEndpoint：buildRequest → transport → read → parse → response.parse
  → 返回 usedId / capability / vendor / tier / probation / degraded / attempts / source / cached / latencyMs
```

- 缓存键 = 请求的 endpoint id（或 `capability:<cap>`）+ **归一化后**的 params；备用源返回结果仍记在主键下，同一查询只有一个缓存条目。
- `cache=0` 强制实时读取；`source` 为 `cache`/`inflight` 时 `latencyMs` 为 0，表示本次没有打上游。
- 参数校验失败是 `invalid_params`，不消耗备用源请求；上游失败不会把半成品写入缓存。

### 2.4 探针与分级规则

探测用 `sampleParams` 真实调用一次，记录 `status`（`ok` / `degraded` / `failed`）、`latencyMs`、`httpStatus`、`schemaOk`、`rows`、`checkedAt`。成功但慢于 `slowLatencyMs`（默认 1500ms）记为 `degraded`。

聚合后的推荐等级（`summariseProbes`，默认阈值）：

| 条件                                              | 推荐        |
| ------------------------------------------------- | ----------- |
| 从未成功（`successful === 0`）                    | `blocked`   |
| 样本全部成功、`successRate ≥ 0.9`、`p95 ≤ 2000ms` | `certified` |
| 其余（有失败/有降级/更慢）                        | `probation` |

探测纪律（对公共上游而言是硬要求）：

- 严格串行，一次一个请求；按 `rateLimitClass` 在请求之间冷却：`none` 0ms、`vendor` 250ms、`eastmoney_push2` 1200ms；整个 sweep 还有最小请求间隔与总时长上限。
- 失败的接口只采样一次，不重试轰炸——重试 WAF 封禁会升级封禁；探测失败本身不是异常退出条件，一个坏接口不能终止整轮探测。
- 推荐等级只是“建议”：写入 registry 必须是一次显式的 `setEndpointTier` / `applyTierOverrides`。

### 2.5 tier 持久化与优先级

优先级固定为：**人工 pin > 探针报告覆盖 > 代码默认**。

- 人工 pin 文件 `config/tier-pins.json`（`loadTierPins` + `applyTierPins`）表达“明确不可用/必须保守”，其 id 在 `applyTierOverrides` 中被跳过（`skipped: "pinned"`），过期报告无法自动解除人工降级。
- 探针报告 `interfaces[].recommendedTier` 是覆盖来源；只有 `DATASOURCE_APPLY_TIERS=1` 时启动阶段才应用（`loadTierOverrides` + `applyTierOverrides`），隐式改运行期等级不可接受。
- 应用策略 `DATASOURCE_TIER_POLICY`：`all` / `downgrade-only` / `upgrade-only`；启动应用与定时 sweep 默认 `downgrade-only`——报告可以降级，不能悄悄升级。
- 每次应用都产出 `applied` / `suppressed` / `skipped` 三类明细，作为“tier 变更可审计”的最低要求。详见 [tier 策略](../operations/tier-policy.md)。

### 2.6 降级链

- endpoint 通过 `fallbacks: string[]` 声明备胎顺序；链在**发请求前**先展开，循环、缺失 id、超过 8 个成员都以 `invalid_definition` 拒绝。
- 可降级错误集合：`blocked_endpoint`、`network_error`、`timeout`、`http_error`、`rate_limited`、`upstream_blocked`、`host_blocked`、`decode_error`、`schema_error`。`invalid_params` / `invalid_request` / `aborted` / `no_transport` 不降级——调用方错误或取消再打一次上游没有意义。
- 主源本身 `blocked`：不会被请求，记录为 `blocked_endpoint` 后继续试备胎；`blocked` 的**备胎**仍会被请求（备胎的定义就是最后手段）。
- 结果必须携带 `usedId`、`degraded`、`attempts`（逐次 `{id, errorCode, latencyMs}`）；失败时抛 `EndpointChainError`，保留主源分类并带完整尝试轨迹。详见 [接口降级](../subsystems/interface-fallback.md)。

### 2.7 限速与主机治理

`HostGovernor` 把“礼貌”变成请求的前置条件，而不是事后解释：

- 每主机策略：最小请求间隔、并发上限、抖动、每日预算、熔断（连续阻塞失败 N 次后冷却）。默认单并发、1s 间隔、1000 次/天、3 次阻塞失败后熔断 15 分钟；具体表以 `host-policy.ts` 与 [主机礼貌](../operations/host-politeness.md) 为准。
- 阻塞信号：HTTP 403/429/501 与 `network_error`/`timeout`；这些会累计熔断计数。熔断打开或预算耗尽时，请求**不会发出**，直接返回 `host_blocked` / `rate_limited`。
- 429 与 403/501 分类不同：429 是要求降速（`rate_limited`），403/501 是上游拒绝这个客户端（`upstream_blocked`），两者都可触发降级链。
- 采集与探测共用同一套主机规则，避免“探测很礼貌、业务在猛打”。

### 2.8 审计与 API 面

一次运行的可审计字段必须完整：`id`（请求的接口）、`usedId`（实际服务者）、`capability`、`vendor`、`tier`、`probation`、`degraded`、`attempts`、`source`、`cached`、`checkedAt`。管理面 sweep 另外记录 pin/报告的应用结果与失败告警，且不泄露上游 URL、请求头与 admin token。

| 路由                                         | 作用                                                    |
| -------------------------------------------- | ------------------------------------------------------- |
| `GET /api/v1/datasource/interfaces`          | 目录搜索（`q` / `category` / `provider` / `tier`）      |
| `GET /api/v1/datasource/interfaces/{id}`     | 定义 + params JSON Schema + 最近探针                    |
| `GET /api/v1/datasource/interfaces/{id}/run` | 执行（tier 门禁 + 缓存 + 降级链，`cache=0` 绕过）       |
| `GET /api/v1/datasource/catalog`             | 离线目录快照搜索                                        |
| `GET /api/v1/datasource/catalog/{id}`        | 单条目录元数据                                          |
| `GET /api/v1/datasource/probes`              | 最近一次探针报告摘要                                    |
| `POST /api/v1/datasource/probes/run`         | 管理员触发联网 sweep（Bearer `DATASOURCE_ADMIN_TOKEN`） |

HTTP 映射：`blocked` 且无备胎 → 403；上游/传输失败 → 502；上游明确限流 → 429。路由层另有每客户端限流（run 比只读接口更紧）。定时探测与运维流程见 [探针运维](../operations/probe-operations.md)。

## 目录与证据

- **本地目录**是 AKShare docstring 的元数据快照（id/标题/来源 URL/参数/模块），离线解析生成，不做 Python 运行时依赖：[akshare-catalog.json](../../packages/datasource/src/catalog/akshare-catalog.json)，生成脚本 [import-akshare-catalog.mjs](../../scripts/import-akshare-catalog.mjs)，检索入口 `searchCatalog()` / `catalogStats()` / `getCatalogEntry()`。它是“有什么可接”的清单，不是“现在能用”的证据。
- **可用性证据**只认探针报告：[probe-report.json](../data/probe-report.json)（由 `pnpm --filter @epoch/datasource probe` 生成，API 每次请求从磁盘读取，重跑即可生效）。接口的当前 tier 以注册表和 pin 文件为准，本文不抄写某次探测结论。
- CI 不联网：测试注入 `fetchImpl` + fixture，只验证契约、链顺序、缓存与错误分类。

## 边界与非目标

- **不写数据库**：取数与存储解耦，入库仍由 `packages/db` 的 ingest 脚本负责。
- **不做文件导出、不做任意 URL 代理、不暴露任意函数名**：白名单之外没有执行路径。
- **不把 `probation` 当 `certified`**：调用方必须把 `probation`/`degraded` 透传给用户；`blocked` 接口不得出现在业务可选列表里。
- **目录新增只加数据，不改执行路径**：新增接口 = 定义文件 + 注册 + 标注，不改 `execute`/`client` 的代码路径。
- **不做跨源结果拼接**：同一 capability 的多个源必须形状/单位一致（见 [capability / vendor 抽象](./vendor-abstraction.md)），否则由调用方按 `usedId` 决定是否接受。
