# 数据源接口层规范

> 依据：[注册表](../../packages/datasource/src/registry.ts) · [执行器](../../packages/datasource/src/execute.ts) · [端点定义](../../packages/datasource/src/definition.ts) · [运行实例](../../apps/api/src/datasource/client.ts) · [接口路由](../../apps/api/src/routes/datasource.ts) · [执行观测](../../packages/datasource/src/feed-attempt.ts)

## 结论 / 契约

**先注册、再探测、按 tier 放行；业务代码不允许直接 `fetch` 任意上游 URL。** 接口层把“上游函数”变成声明式数据（元数据 + zod 契约 + 一个纯函数 `buildRequest`），执行只发生在白名单注册表内。

[必盈接入](../subsystems/biying.md)区分已归一化的业务能力与按文档编号登记的原始产品。后者走同一注册、校验、限流、缓存及权限入口，但不参加常规探测，不做标准能力的自动回退。

[系统轨迹](../subsystems/agent-automations.md#数据日历与系统轨迹)在执行器而非页面打点，覆盖 API 与已绑定的系统采集进程所有供应商；记录端点、文档分支、触发方式、耗时、返回行数、HTTP 状态和受控结果码。每次回退独立计数，缓存命中与在途合流不增加上游次数；未出站的执行拒绝只有错误分类，没有 HTTP 状态。未绑定账本的独立 CLI 或绕过执行器的调用不在范围内。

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

API 内业务默认使用同一个 `marketData`，同入口同参数共享在途请求、缓存与主机治理。测试仍可注入隔离实例。`read` 接收响应与已验证参数，日期和请求标的无需从含密钥的 URL 提取。主机租约与中止信号覆盖响应体读取，归一化并通过响应契约后才计成功；付费接口不透传底层传输异常。厂商拒绝和限流计入熔断，排队请求发出前复查预算与熔断。验证：`pnpm --filter @epoch/datasource test`。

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

### 执行策略由谁决定

- [供应商解析](vendor-abstraction.md) 决定候选端点；[等级策略](../operations/tier-policy.md) 解释人工约束和探针建议的优先级。
- [接口降级](../subsystems/interface-fallback.md) 规定可重试的错误类型和尝试记录。调用方取消、请求参数或定义错误不能靠换源解决。
- [主机治理](../operations/host-politeness.md) 跨端点约束同一主机的预算和熔断。[探针排障](../operations/probe-operations.md) 描述运行与恢复步骤。

### 审计与 API 面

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
- **可用性证据**只认探针报告：[探针报告与排障](../operations/probe-operations.md)（由 `pnpm --filter @epoch/datasource probe` 生成，API 每次请求从磁盘读取，重跑即可生效）。接口的当前 tier 以注册表和 pin 文件为准，本文不抄写某次探测结论。
- CI 不联网：测试注入 `fetchImpl` + fixture，只验证契约、链顺序、缓存与错误分类。

## 边界与非目标

- **不写数据库**：取数与存储解耦，入库仍由 `packages/db` 的 ingest 脚本负责。
- **不做文件导出、不做任意 URL 代理、不暴露任意函数名**：白名单之外没有执行路径。
- **不把 `probation` 当 `certified`**：调用方必须把 `probation`/`degraded` 透传给用户；`blocked` 接口不得出现在业务可选列表里。
- **目录新增只加数据，不改执行路径**：新增接口 = 定义文件 + 注册 + 标注，不改 `execute`/`client` 的代码路径。
- **不做跨源结果拼接**：同一 capability 的多个源必须形状/单位一致（见 [capability / vendor 抽象](./vendor-abstraction.md)），否则由调用方按 `usedId` 决定是否接受。
