# capability / vendor 抽象

> 依据：[`capabilities.ts`](../../packages/datasource/src/capabilities.ts) · [`vendors.ts`](../../packages/datasource/src/vendors.ts) · [客户端](../../packages/datasource/src/client.ts) · [历史导入](../../packages/db/src/scripts/ingest-datasource.ts) · [每日更新](../../packages/db/src/scripts/ingest-daily.ts) · [导入契约](../../packages/db/src/scripts/__tests__/ingest-datasource.test.ts)

## 结论 / 契约

同一能力下，默认优先使用已配置、未禁用且未被阻断的必盈。按[客户端](../../packages/datasource/src/client.ts)返回的 `usedId` 判断实际来源，不能用采购顺序替代。能力缓存键包含实际解析出的有序端点链，切换优先级或禁用后不会复用旧链数据。

[历史导入](../../packages/db/src/scripts/ingest-datasource.ts)和[每日更新](../../packages/db/src/scripts/ingest-daily.ts)默认使用 `equity.daily.cn`，可用 `INGEST_DAILY_ENDPOINT` 显式指定。京市不能拿沪深专用窗口补缺；每日更新不把不复权结果写入前复权序列。验证：`pnpm --filter @epoch/db test src/scripts/__tests__/ingest-datasource.test.ts`。

**业务只依赖「能力」，厂商可插拔。** 换源（免费 → 付费、主源被封 → 备用源）是改元数据 + 环境变量，不是改业务调用点。

```text
业务（app / agent / 研究）
    │  只认 capability：equity.daily.cn
    ▼
Capability 解析（capabilities.ts）
    │  读 vendor 元数据 + endpoint tier + fallbacks + pin + env
    ▼
Vendor endpoint 链（按优先级排序的 endpoint id）
    │  cn.equity.daily_biying → 其余可用提供方 → 备用源（示意）
    ▼
执行层（execute.ts：降级链、HostGovernor、缓存、错误分类）
    ▼
厂商 API
```

三层职责：

| 层             | 回答的问题                               | 数据                                                                |
| -------------- | ---------------------------------------- | ------------------------------------------------------------------- |
| **Capability** | 我要什么数据？                           | 点分 id（`equity.daily.cn`），与厂商无关                            |
| **Endpoint**   | 哪个厂商的哪个接口能提供？               | `vendor` + `capability` 标注、params/response 契约、tier、fallbacks |
| **Vendor**     | 这个厂商怎么付费、要不要凭据、能不能用？ | `costTier`（free/paid）、`requiresEnv`、`status`、docs              |

契约：

- `DatasourceClient.run(name, params)`：`name` 是已注册 endpoint id 时**完全按旧语义执行**（同一缓存键、同一 tier 门禁、同一提示文案）；否则按 capability 解析执行。
- capability 调用额外返回 `capability` / `vendor`，并按 `capability:<cap>` 作用缓存键——切换厂商不会把不同契约的缓存串在一起。
- 解析是**纯同步函数**：不联网、不探测、不写 registry；执行由 `client` 负责。

## 规则与不变量

### 分层与命名规则

| 对象       | 格式                                    | 规则/示例                                                                           |
| ---------- | --------------------------------------- | ----------------------------------------------------------------------------------- |
| endpoint   | `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$` | `cn.equity.daily`：市场.域.东西，稳定不复用                                         |
| capability | 同上                                    | `equity.daily.cn`：描述数据，不含厂商名                                             |
| vendor id  | `^[a-z][a-z0-9_]*$`                     | 扁平小写 slug：`eastmoney`、`tencent`、`sina`、`szse`、`tushare`、`fuyao`、`biying` |

- `provider` 与 `vendor` 是两件事：`provider` 是 `ENDPOINT_PROVIDERS` 封闭枚举（执行实现来源），`vendor` 是采购/凭据主体。新增厂商若不在 provider 枚举内，必须先扩枚举再写定义。
- 归属标注优先写在 endpoint 定义里；也可以集中在 `ENDPOINT_ANNOTATIONS` 一行一条。**定义里的显式字段优先于集中表**；标注会重新走一遍 `defineEndpoint` 校验，笔误在 import 期就失败。
- 未标注的 endpoint 仍然只能用 id 调用，不参与 capability 解析；`vendorOf()` 对未标注接口返回 `undefined`，**不猜**。

Vendor 状态（`resolveVendorStatus`）：

- `active`：公共源，无需凭据；
- `configured`：声明了 `requiresEnv` 且凭据齐全；
- `disabled`：被 `VENDOR_DISABLE` 关闭，或 `requiresEnv` 缺失。契约里没有单独的 “unconfigured” 状态，缺凭据统一表现为 `disabled`，用 `vendorStates()` 查缺哪个变量。

### 解析规则（`resolveCapabilityChain` 的不变量）

按顺序应用，结果是**唯一权威**的执行顺序：

1. **排除**：`VENDOR_DISABLE` 命中的厂商 → `excluded: vendor_disabled`；`requiresEnv` 未满足的付费厂商 → `excluded: vendor_unconfigured`，完全不出现在链里。
2. **付费可用端点排最前**：`costTier: "paid"` 且凭据齐全的非 blocked 端点；多个付费厂商按 `VENDOR_PRIORITY`，其次 paid 优先、目录顺序。
3. **其余可用端点按 `fallbacks` 声明的偏好顺序**：从“没有被别人当备胎的根”深度优先展开；显式 `VENDOR_PRIORITY` 会覆盖空闲源之间的顺序。
4. **blocked 端点作备胎排在最后**（“备胎的备胎”），仍保留在链里。
5. **pin blocked 永不作主源**：即使定义是 certified，也只出现在 `spares`，且排在其它备胎之后。
6. **全部不可执行** → `runnable: false`、无 `primary`；`client.run(capability)` 抛 `blocked_endpoint`，不假装成功。
7. **一个 endpoint 都没有** → `endpoints: []`；`client.run` 抛 `unknown_endpoint`。

`primary` 与实际执行顺序来自同一条链，所以“解析出的主源”和“真正先请求的源”永远一致。链被注入降级执行器时，每个成员的自身 `fallbacks` 会被屏蔽，避免已排除的厂商从成员内部漏回链上。

### 环境变量契约

| 变量              | 作用                    | 默认                    | 约束                                                                                                                           |
| ----------------- | ----------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `TUSHARE_TOKEN`   | Tushare Pro 凭据        | 无                      | 缺失时 `cn.equity.daily_tushare` 不可用、不进链、不联网                                                                        |
| `FUYAO_API_KEY`   | 同花顺 Fuyao 凭据       | 无                      | 缺失时 `fuyao` 在解析期被排除（`vendor_unconfigured`）、不进链、不联网；key 只进 `X-api-key` 头                                |
| `BY_API_KEY`      | 必盈数据 licence        | 无                      | 缺失时 `biying` 在解析期被排除（`vendor_unconfigured`）、不进链、不联网；licence 在 URL **路径**里，禁止出现在日志/错误/文档中 |
| `VENDOR_PRIORITY` | 逗号/空白分隔的厂商序   | paid 优先，然后目录顺序 | 显式顺序排在默认顺序之前；未知 id 不报错，只是排不上                                                                           |
| `VENDOR_DISABLE`  | 逗号/空白分隔的禁用厂商 | 空                      | 优先级最高：凭据存在也不启用                                                                                                   |

三个变量都在根 `turbo.json` 的 `globalEnv` 中，`turbo run typecheck/test/build` 会透传到子包。`DatasourceClient` 的 `env` 选项可注入确定性环境（测试），缺省每次调用读 `process.env`。

### 接入一个新的付费源（5 步）

以“某付费日线源 Acme”为例：

**第 1 步：登记 vendor（`src/vendors.ts` 的 `BUILTIN_VENDORS`）**

```ts
{
  id: "acme",
  name: "Acme Data",
  costTier: "paid",
  status: "configured",
  requiresEnv: ["ACME_API_KEY"],
  docsUrl: "https://acme.example/docs",
  notes: "日线复权数据，QPS 限制 5。",
}
```

**第 2 步：写 endpoint 定义（`src/endpoints/equity.daily-acme.ts`）**

- `defineEndpoint({ id: "cn.equity.daily_acme", provider: <枚举内值>, ... })`；
- 声明 `vendor: "acme"`、`capability: "equity.daily.cn"`；
- `params` 必须与同 capability 的其它端点**参数兼容**（见第七节）；
- `response` 必须是**归一化后**的同一形状（`{ symbol, bars: [{ date, open, high, low, close, volume }] }`）；
- `buildRequest` 从构造期捕获的凭据构造请求（请求期不再读 env，保持可复现）；
- `tier`：未验证前 `probation`；凭据缺失时由定义/注册逻辑落 `blocked`。

**第 3 步：集中标注（`ENDPOINT_ANNOTATIONS`）**

若定义里已写 `vendor`/`capability` 可跳过；否则加一行：

```ts
"cn.equity.daily_acme": { vendor: "acme", capability: "equity.daily.cn" },
```

**第 4 步：注册到内置目录**

在 `src/endpoints/index.ts` 的 `builtinCatalog` 追加定义，`registerBuiltinEndpoints()` 会带上 vendor/capability 标注。新增接口会使 `GET /api/v1/datasource/interfaces` 的 `total` 增加；依赖数量断言的消费者需要同步更新期望值——这是新增接口的预期成本，不是回归。

**第 5 步：配置 + 验证**

```bash
# .env（根目录）
ACME_API_KEY=...
VENDOR_PRIORITY=acme
```

```ts
resolveCapabilityChain("equity.daily.cn", { env: process.env }).primary;
// → "cn.equity.daily_acme"（凭据齐全且未被 VENDOR_DISABLE）
```

离线验证：用 fixture `fetchImpl` 跑 `client.run("equity.daily.cn", …)`，断言 `usedId === "cn.equity.daily_acme"`、`vendor === "acme"`；再用不带凭据的 env 跑一次，断言它出现在 `excluded` 且链首回落到免费源。**CI 不用真实网络。**

### 替换厂商的流程

1. **先加新 endpoint，不删旧 endpoint**：旧 id 是稳定白名单，删掉会破坏调用方；新能力通过 capability 暴露。
2. **对齐口径再切主源**：形状、复权、单位、行数上限、空窗口表达全部对齐后才允许排到链首；不一致就先作备胎（`probation` 或较低厂商优先级）。
3. **让解析器排序，不改调用点**：`VENDOR_PRIORITY` / 凭据决定新源排第几；业务继续调用 capability。
4. **观察 `usedId` / `degraded` / `attempts`**：确认链首选择符合预期，且缓存没有跨源污染（缓存键按能力及解析链隔离）。
5. **下线旧源时只动优先级**：旧 endpoint 保留在注册表（白名单稳定），用 `VENDOR_DISABLE` 或 pin 让它退出主路径即可；datasource 包本身无需删除 id。

### 口径与契约要求（换源时的硬约束）

多个 endpoint 服务同一个 capability，**归一化契约一致是硬要求**，否则“无痛替换”会把静默错误带进回测：

| 维度     | 要求                                                                              | 各源差异（必须靠 `usedId`/`vendor` 区分）                                                                                                     |
| -------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 形状     | `{ symbol, bars: [{ date, open, high, low, close, volume }] }`；日期 `YYYY-MM-DD` | 新浪日线无 `symbol`（可选字段），其余有                                                                                                       |
| **复权** | 同一 capability 必须声明每个源是 qfq/hfq/不复权；默认参数一致                     | 腾讯 qfq、东财默认 qfq、新浪**不复权**、Tushare daily **不复权**、Fuyao `forward`（前复权，自有基准）/`none`/`backward`；跨源切换价格口径会变 |
| **PIT**  | 没有 as-of/公告时间的数据都不是 PIT；回测前要 as-of 快照                          | qfq 在除权后被追溯重算；Tushare 历史行可能被事后修订；Fuyao `forward` 同样随除权追溯重算                                                      |
| **单位** | 价格：元；成交量：**股**（不是手）                                                | 腾讯 `vol` 为手 → ×100；Tushare `vol` 为手 → ×100；新浪已是股；Fuyao `volume` 已是股，`turnover` 映射为 `amount`（元）                        |
| 行数上限 | 链上端点参数上限要兼容（`limit` 取交集/最小值）                                   | 东财 500、腾讯 640、新浪 640、Tushare 500、Fuyao 500（窗口由 `from/to` 决定，≤10 年）                                                         |
| 空窗口   | 空 bars 是合法结果，不能当解析失败                                                | 各源空数据表达不同，`parse` 必须归一                                                                                                          |
| 符号     | 平台形 `600519.SH`；北交所 `.BJ`                                                  | 腾讯/新浪不支持北交所日线，参数校验直接拒绝；Fuyao 按 `thscode`（`.SH`/`.SZ`/`.BJ`）直传                                                      |

因此：

- 业务侧要么只依赖“形状 + 单位”稳定的能力，要么读 `vendor`/`usedId` 决定是否接受该口径；
- endpoint 的 `notes` 是给人和 agent 看的口径声明，换源必须同步改它；
- 付费源的 `status`/`requiresEnv` 只表达“能不能用”，**不表达质量**；质量仍由 tier 表达。
- 免费额度但需要 API key 的厂商（如 `fuyao`）同样用 `requiresEnv` 声明就绪性，但 `costTier` 仍是 `free`：它不享有“付费源排最前”的特权，只决定解析期是否可用；默认偏好列表中排在必盈之后，可用 `VENDOR_PRIORITY` 调整。
- 凭据放在 **URL 路径**里的厂商（如 `biying` 的 licence）必须把「URL 即密钥」当硬约束：endpoint 不打印请求 URL、错误消息不回显凭据、`sourceUrl` 只用不带凭据的路径前缀，探测/日志/文档也不得粘贴真实 URL。

### 失败语义

| 场景                            | 返回/行为                                                              |
| ------------------------------- | ---------------------------------------------------------------------- |
| 付费源缺凭据                    | 解析期排除（`vendor_unconfigured`），链不含它，不联网                  |
| `VENDOR_DISABLE` 命中           | 解析期排除（`vendor_disabled`），优先级高于凭据                        |
| capability 全部源被 pin/blocked | `blocked_endpoint`，消息里带 spares/excluded 摘要                      |
| capability 不存在               | `unknown_endpoint`                                                     |
| 主源失败、备胎成功              | 正常返回，`degraded: true`、`usedId` 指向备胎、`attempts` 记录失败轨迹 |
| 主源与所有备胎失败              | 抛 `EndpointChainError`，保留主源错误分类 + 完整 `attempts`            |

### 与 tier / pin / fallback 的关系

| 机制                                  | 职责                            | 与 capability 的关系                                                         |
| ------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------- |
| `tier`（certified/probation/blocked） | 单个 endpoint 的质量与可否执行  | 决定链内位置：可用端点在前、blocked 在链尾作备胎；**不决定**付费优先         |
| `fallbacks`                           | 运维声明的降级顺序              | capability 解析在“没有付费源可用”时按它排序；执行时仍复用它                  |
| `pin`（`config/tier-pins.json`）      | 人工强制某 endpoint 的 tier     | `pin blocked` 的端点永不作 capability 主源，只作链尾备胎；pin 优先于探针覆盖 |
| 探针 / `DATASOURCE_APPLY_TIERS`       | 用探测结果调整 tier             | 只改单个 endpoint 的 tier；capability 链会随之重排                           |
| `VENDOR_PRIORITY` / `VENDOR_DISABLE`  | 采购/运维旋钮：先买谁、先别用谁 | 在 tier/fallback 之上决定厂商顺序；`VENDOR_DISABLE` 直接移出链               |

一句话：**tier 说“这个源靠不靠谱”，fallback 说“失败了找谁”，pin 说“人工结论优先”，vendor 层说“我买的是哪个、先别用哪个”，capability 把它们合成一条可执行链。**

### 付费源示例：`cn.equity.daily_tushare`

- 目的：验证“付费源接入即生效”的完整链路，不是生产就绪的适配器。
- 请求：`POST https://api.tushare.pro`，`{ api_name: "daily", token, params: { ts_code, start_date?, end_date? }, fields }`；
- 归一化：`data.fields` 按列名映射（不按位置），`trade_date YYYYMMDD → YYYY-MM-DD`，`vol` 手 → 股（×100），行去重排序；
- 无 `TUSHARE_TOKEN`：`tier: "blocked"`、不读网络、capability 链排除；
- 有 token：`tier: "probation"`（未经探测不冒充 certified），解析链把它排到付费源最前；
- **口径警告**：Tushare `daily` 不复权，`adjust` 参数被忽略——替换免费 qfq 源前必须用 `adj_factor`/`pro_bar` 补齐复权或把该源降为备胎。

## 测试与证据

- `pnpm --filter @epoch/datasource test`：vendor 元数据/状态解析、`requiresEnv` 缺失、`VENDOR_DISABLE`/`VENDOR_PRIORITY`、标注完整性、链顺序（fallback/paid 优先/pin blocked/全 blocked）、client 的 capability 与旧 endpoint 双路径、缓存键隔离；全部离线。
- 内部接口清单以 `builtinCatalog` 为准：`packages/datasource/src/endpoints/index.ts`；capability 以 `listCapabilities()` 实时生成，不在此手抄。
- 线上可用性以 [探针报告与排障](../operations/probe-operations.md) 与 pin 文件为准。

## 边界与非目标

- **vendors/capabilities 模块不做 I/O**：只声明数据；网络只发生在 `execute`。
- **不做动态厂商发现**：厂商目录是代码常量，新增要改代码并过类型检查。
- **不做自动升级**：探测报告默认只能降级（`downgrade-only`），提升必须人工显式操作。
- **不做价格/成本优化器**：`VENDOR_PRIORITY` 是运维决策，不是运行时成本计算。
- **不保证跨源数值一致**：口径差异是事实，抽象只保证“形状与单位可校验、来源可追溯”，不保证不同源给出相同价格。
