# 接口降级与 tier 持久化（task-34）

> 日期：2026-12-03
> 写作用域：`packages/datasource/src/{definition,execute,client,probe,registry,index}.ts`、
> `packages/datasource/src/__tests__/**`、`docs/subsystems/interface-fallback.md`
> （+ 最小 API 适配：`apps/api/src/routes/datasource.ts`、`apps/api/src/contracts/datasource.ts`）

## 一、要解决的问题

接口层对本项目数据源可用性的结论很直接：目录里最有用的 `cn.equity.daily`
（东财 push2his）当前出口 IP 被 WAF 封，只能标 `blocked`；而 `blocked` 的语义是
**拒绝执行**。结果是「一个免费接口被封 → 整块数据不可用」。本轮补两件事：

1. **主源 + 替代源自动降级**：接口可以声明 `fallbacks`，主源按可降级错误失败时按序换源，
   并让调用方知道「这份数据来自备胎」。
2. **tier 持久化**：把探针报告里的 `recommendedTier` 变成注册表里的 `tier`，
   避免每次启动都靠手改 `tier` 字段。

两条都保持向后兼容：`fallbacks` 是可选字段；未声明的接口执行路径、缓存行为、
`EndpointRun` 既有字段全部不变。

## 二、接口声明：`fallbacks`

`EndpointDefinition` 新增可选字段 `fallbacks?: string[]`（注册表中其他 endpoint 的 id，
按尝试顺序排列）。`definition.ts` 在 **定义期** 校验：

| 规则                                                                        | 错误                                                       |
| --------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 每个 id 必须匹配 `ENDPOINT_ID_PATTERN`（`cn.equity.daily_tx` 这种点分小写） | `invalid_definition`，issue 路径 `fallbacks.N`             |
| 最多 8 个替代源                                                             | `invalid_definition`                                       |
| 不允许自引用                                                                | `invalid_definition`（"cannot list itself as a fallback"） |
| 不允许重复 id                                                               | `invalid_definition`（"lists a fallback more than once"）  |

**在 `src/endpoints/*.ts` 里怎么写**（task-35 已按此接线）：

```ts
export const equityDailyEndpoint = defineEndpoint({
  id: "cn.equity.daily",
  // ...metadata...
  tier: "blocked",
  fallbacks: ["cn.equity.daily_tx"], // 腾讯 qfq 日线
});

export const equityUniverseEndpoint = defineEndpoint({
  id: "cn.equity.universe",
  // ...metadata...
  tier: "blocked",
  fallbacks: ["cn.equity.universe_sina"], // 新浪 hs_a 列表
});
```

要点：

- **顺序即优先级**：数组顺序就是尝试顺序；替代源自己也可以声明 `fallbacks`，
  执行链按深度优先展开（主源 → 主源第 1 个备胎的整条链 → 第 2 个…），重复 id 只跑一次。
- **存在性/环在执行期检查**：注册顺序不要求被引用者先注册（`defineEndpoint` 时不可能知道
  全局注册表），解析 fallback 图时若目标未注册、或出现环，抛 `invalid_definition`
  （环错误会打印完整路径 `a -> b -> a`）。这两种情况在**任何请求发出之前**失败。
- **`blocked` 的主源不会被请求**：它的 tier 语义仍是「撤回」，执行链只把它记成
  `blocked_endpoint` 失败，然后尝试备胎。
- **`blocked` 的备胎仍然会被请求**：它就是备胎；但结果会标注未认证（见下）。
- **参数校验仍以主源 schema 为准**：备胎应接受主源的参数集（zod 默认丢弃未知键）。
  备胎若因参数不兼容抛 `invalid_params`，属于**不可降级**错误，链立即停止并返回该错误。

## 三、执行链（`execute.ts`）

新增纯函数：

```ts
executeEndpointWithFallbacks(definition, params, {
  resolve: (id) => registry.get(id),   // fallback id → definition
  fetchImpl?, now?, timeoutMs?, signal?,
  maxChainLength?,                      // 默认 8
}): Promise<EndpointExecution>          // 额外带 usedId、attempts

buildFallbackPlan(definition, resolve, maxChainLength?): EndpointDefinition[]  // 环/缺失校验在此
```

**可降级错误集合**（`DEGRADABLE_ERROR_CODES`，`isDegradableErrorCode()` 可查）：

```
blocked_endpoint, network_error, timeout, http_error, decode_error, schema_error
```

**不可降级**：`invalid_params`、`invalid_request`、`invalid_definition`、
`unknown_endpoint`、`duplicate_endpoint`、`no_transport`、`aborted`。
理由：调用方参数错误/取消/环境错误换源没有意义，反而多打一次上游（对 `eastmoney_push2`
这类封 IP 的接口是额外风险）。

**结果语义**

- 成功：`data`、`httpStatus`、`latencyMs` 来自真正服务的那个接口；`usedId` 指出是谁；
  `attempts` 只记录成功前的失败（主源直接成功时为 `[]`）。
- 全链失败：抛 `EndpointChainError`（`extends DatasourceError`）：
  `code`/`message`/`httpStatus`/`issues` 原样保留**主源**的错误，附加
  `attempts: [{id, errorCode, latencyMs}]`（按执行顺序，主源在首位）。
  因此 API 侧既有的错误映射（403/502/429）不需要改。
- 不可降级错误：立即停止，抛该失败本身（仍是 `EndpointChainError`，带已有 attempts）。

**缓存**：缓存键仍是 `endpointCacheKey(主 id, 归一化参数)`，TTL 仍是主源的 `cacheTtlSec`。
所以同一查询只有一份缓存，命中时 `usedId`/`attempts` 一并复用，**不会**在缓存命中时重跑
fallback。`cache=false` 时整条链重新执行。

**`client.run` 返回结构（增量字段）**

```ts
{
  id,            // 请求的接口（缓存键所有者）
  usedId,        // 实际服务的接口（= id 或某个 fallback）
  degraded,      // usedId !== id
  attempts,      // 失败尝试列表（主源直接成功时 []）
  tier,          // 实际服务接口的 tier
  probation,     // tier !== "certified"（blocked 备胎也算未认证）
  notice,        // 降级/未认证说明（旧 probation 文案逐字保留）
  data, httpStatus, latencyMs, source, cached, checkedAt,
}
```

`run.tier` 现在可能是 `blocked`（当备胎本身是 blocked 时），API 契约因此把
`DatasourceRunResponseSchema.tier` 从二值扩到三值；语义是「这份数据的来源等级」，不是
「主源等级」。

## 四、API 变化（最小适配）

只改类型/响应字段，不改业务逻辑：

- `GET /api/v1/datasource/interfaces/{id}/run` 响应新增：
  `usedId`、`degraded`、`attempts: [{id, errorCode, latencyMs}]`；
  `tier` 放宽为 `certified|probation|blocked`。
- 目录响应（list/detail）的 interface 对象新增可选 `fallbacks: string[]`
  （空数组时省略，旧接口 payload 不变）。
- 错误响应**没有**新增 `attempts`：全链失败仍按主源错误码映射 403/502/429，
  错误体保持原样（内部 `EndpointChainError.attempts` 仅包内/日志可用）。

## 五、tier 持久化

### 5.1 读取（`probe.ts` + `registry.ts`）

```ts
loadTierOverrides(path, { readFile? }): Promise<TierOverride[]>
parseTierOverrides(report: unknown): TierOverride[]        // 纯函数
tierOverridesFromSummary(summary): TierOverride[]          // 纯函数
applyTierOverrides(registry, overrides): {
  applied: [{ id, from, to }],
  skipped: [{ id, reason: "unknown_endpoint" | "invalid_override" }],
}
```

`TierOverride = { id: string; recommendedTier: EndpointTier }`。

**接受的报告结构**（全部容错，缺失/非法条目跳过，不抛错）：

```jsonc
{ "interfaces": [{ "id": "cn.equity.daily", "recommendedTier": "blocked" }] }
{ "tiers":      [{ "id": "cn.equity.daily", "recommendedTier": "blocked" }] }   // 现有 probe-report.json
{ "summary": { "rows": [{ "id": "...", "recommendedTier": "..." }] } }
{ "probes":     [{ "id": "...", "recommendedTier": "..." }] }                   // 无推荐则跳过
[ { "id": "...", "recommendedTier": "..." } ]                                  // 裸数组
```

条目也接受 `tier` 字段代替 `recommendedTier`（手写覆盖文件方便）；同一 id 后出现者胜。

`loadTierOverrides`：文件不存在/不可读/JSON 非法/没有推荐字段 → `[]`。
「探针报告坏了不能阻止 API 启动」是硬要求。

### 5.2 API 启动接线（lead）

```ts
import { applyTierOverrides, endpointRegistry, loadTierOverrides } from "@epoch/datasource";

const overrides = await loadTierOverrides(
  process.env.DATASOURCE_PROBE_REPORT ?? "docs/data/probe-report.json",
);
const { applied, skipped } = applyTierOverrides(endpointRegistry, overrides);
logger.info({ applied, skipped }, "datasource tier overrides applied");
```

建议只在显式开启时应用（例如 `DATASOURCE_APPLY_TIERS=1`），否则「探针报告 → 运行期等级」
会变成隐式行为，和 `docs/design/interface-layer.md` 「tier 变更要可审计」的要求冲突。
`applyTierOverrides` 对每个 id 是一次显式 `setTier`，返回值可直接进日志。

## 六、测试（全部不联网）

新增 2 个测试文件，共 **29** 条（原有 101 条全部保留通过）：

`src/__tests__/fallback.test.ts`（17 条）

- 定义期：`fallbacks` 默认 `[]`、catalog summary 省略空值、自引用/非法 id/重复 id 拒绝。
- 执行期：主源成功不碰备胎；网络失败 → 备胎成功且 `attempts` 记录
  （`{id, errorCode, latencyMs}`）；主源 blocked → 备胎成功且**主源零请求**；
  无备胎的 blocked 主源仍按旧行为抛 `blocked_endpoint`；全链失败 → 返回主源错误码/文案 +
  两条 attempts；深度优先 + 菱形去重（第三个源只请求一次）；缓存命中不重跑 fallback
  且 `usedId/degraded` 从缓存恢复；blocked 备胎可被请求但标注未认证；
  调用方取消（`aborted`）不重试。
- 图校验：环检测（错误信息含完整环路径）、未注册 id、去重顺序、`maxChainLength` 上限。

`src/__tests__/tier-overrides.test.ts`（12 条）

- 解析：`interfaces` / `tiers`+`probes`（现有报告形状）/ `summary.rows` / 裸数组 /
  `tier` 别名；非法条目（坏 tier、缺 id、非对象）跳过；同 id 后者胜。
- 加载：注入 reader；缺文件、坏 JSON、无推荐字段 → `[]`。
- 应用：已知 id 生效并返回 `from→to`；未知 id / 非法条目进 `skipped`；
  重复应用幂等且不抛错。

`src/__tests__/endpoints.test.ts` 仅做无害放宽（task-35 新增 2 个接口后）：
「首批 6 个接口」由精确相等改为**子集包含** + tier `toMatchObject`，
探针 sweep 的 fixture transport 增加腾讯/新浪分支。

## 七、兼容性与已知边界

- **向后兼容**：未声明 `fallbacks` 的接口，`client.run` 走单点执行，返回值只多出
  `usedId`/`degraded`/`attempts` 三个增量字段；缓存键、TTL、错误码、probation 文案不变。
- **参数异构**：主源参数用于校验，备胎复用同一份参数；若两者参数语义不同（例如
  `limit` 含义不同），需要在备胎 `params` 里吸收差异，不要靠降级链兜底。
- **tier 与降级的关系**：`blocked` 主源 + 有备胎 = 可服务（`degraded: true`）；
  `blocked` 备胎 = 可服务但 `probation: true`。真正「不可用」只剩「没有任何可用源」。
- **未做的部分**：错误响应体不带 `attempts`（避免把内部尝试链暴露给未授权客户端）；
  探针本身不走 fallback（探针测的是**这个**接口的健康度，否则被封的主源会被备胎掩盖）；
  降级次数还没有 metrics/告警，后续可接 `attempts` 做统计。

## 八、验证命令

```bash
pnpm --filter @epoch/datasource typecheck
pnpm --filter @epoch/datasource test        # 148 tests（含新增 29 条）
pnpm --filter @epoch/api typecheck
pnpm typecheck                             # 全仓
```

> 注意：task-35 新增 `cn.equity.daily_tx` / `cn.equity.universe_sina` 并把它们接成
> `cn.equity.daily` / `cn.equity.universe` 的 fallbacks 之后，`apps/api` 既有测试里
> 「目录 total=6」「category=equity 精确列表」「blocked 接口 /run 返回 403」三处断言
> 需要同步更新（不在本轮写作用域内）——blocked 日线现在会经腾讯源返回 200 + `degraded: true`，
> 这正是本轮要的行为。

## 数据源权威顺序与异常处置（2026-12-07 策略）

产品策略原话：**以必盈为准；发现明显异常则用备用数据替换；历史综合以我们最终的数据库为准；实时数据以必盈为准。** 落成四条可执行规则：

### 1. 实时：必盈第一

`DEFAULT_PAID_PRIORITY = ["biying", "fuyao"]`（`packages/datasource/src/vendors.ts`）是未设置
`VENDOR_PRIORITY` 时的默认厂商顺序。`resolveCapabilityChain` 现在对 **实时能力**
（`REALTIME_CAPABILITIES`：`quote.snapshot.cn`、`quote.batch.cn`、`quote.all.cn`、
`quote.depth.cn`、`index.quote.cn`）也应用该顺序，于是配好 licence 时链头是必盈：

```text
quote.snapshot.cn: cn.equity.quote_biying → cn.equity.quote_fuyao → cn.quote.sina
quote.batch.cn:    cn.quote.batch_biying
index.quote.cn:    cn.index.quote_biying → cn.index.quote.tencent
quote.depth.cn:    cn.equity.depth_biying
quote.all.cn:      cn.quote.all_biying
```

未配置 `BY_API_KEY` 时必盈被 `vendor_unconfigured` 排除，链自动回落到同花顺/免费源，
行为与之前一致。

### 2. 历史：以库为准，链不动

`equity.daily.cn` 等**历史**能力**不**应用默认厂商顺序——历史行情读自己的库，
不去每次请求 vendor。需要重建历史时显式指定源：`INGEST_DAILY_ENDPOINT=cn.equity.daily_biying`
（`repair:candles` 的默认值）或 `cn.equity.daily`（走降级链）。

### 3. 异常：不写库，用权威源替换

- **入库守卫**（`packages/db/src/scripts/data-quality.ts`）：单日收盘涨跌超过
  `IMPLAUSIBLE_MOVE = 50%` 的 bar 不可能存在（A 股各板涨跌停 10/20/30%），
  `ingestDailyBars` 会把它**剔除**（保留库内上一次有效值）并打印
  `[ingest] WARNING dropped N implausible bar(s) …`。整批不拒绝：一年数据里 1–2 根坏行
  不该让其余真实数据进不了库。
- **替换**（`pnpm db:repair:candles`）：探测全库异常 bar → 用 `cn.equity.daily_biying`
  重取受影响窗口 → upsert 权威值 → **删除源里没有的幽灵行**（`--no-prune` 可关）→
  复检。`--dry-run` 用「投影序列」给出与真实执行一致的结论。
- 只增改与定点删除，不整库重灌；异常清单进日志。

### 4. 实测（2026-12-07）

修复前：296 个 cn 标的里 **9 个**在 `2026-02-23/24` 有 +58%~+330% 跳变。
根因：库内比必盈多了**一根幽灵 bar**（必盈当天无 bar，春节休市；`600519` 库里该日
收盘 2,565.97，而前后真实值为 1,457.28 → 1,438.78）。

修复后：`repair:candles` 每只删 1 根幽灵行、写入 78 根权威值，**全库异常 bar = 0**；
筹码分布的「干净段」规则不再被触发（保留作为兜底）。

**仍然需要人工判断的情况**：若两家源对「某日是否有成交」本身有分歧且无法用休市
日历判定，脚本不会猜——只会复检并报 `failed`，由人确认后再决定删或补。

### 全市场历史入库与数据治理（2026-12-07）

产品要求：**所有股票都要有本地历史数据**（2022-01-01 起，含北交所），存储不做上限。
对应两条命令：

```text
DATASOURCE_DAILY_BUDGET=20000 pnpm db:backfill:all     # 全市场灌数（可续跑）
pnpm db:coverage                                       # 覆盖与质量报告
```

**为什么能一次拿全窗口**：必盈日线在给定 `st`/`et` 时返回**窗口内全部** bar
（实测 600519 的 2022→今天 ≈970 根，一次请求 1–3s），所以每只股票只要 1 次请求。
`lt`（最新 N 条）只在**没有指定窗口**时发送——指定了窗口就是要窗口内全部，这一点
在端点里写死并有用例覆盖。

**配额**：全市场 5,229 只 × 1 次 ≈ 5,229 次请求，超过默认 5,000/日的主机预算，
因此增加了显式逃生口 `DATASOURCE_DAILY_BUDGET`（只调整我们自己的治理器，不改变
厂商 300 次/分钟的授权上限）。不提高也能跑：脚本会停在配额内并打印续跑命令，
已完成的标的记录在进度文件里，重跑直接跳过。

**可续跑**：进度写 `.data/ingest-runs/backfill-all.json`（窗口 + 已完成/失败清单 +
请求数）。中断（ctrl-c、断电、配额）后原命令重跑即可；`--force` 强制全量重取。
断点单位是**标的**，不是请求：一只股票要么整体成功、要么记失败并留待重试。

**质量门**：写入前跑 `withoutImplausibleBars`（单日收盘涨跌 >50% 视为不可能，
A 股各板涨跌停 10/20/30%），命中就剔除该 bar、保留库内上一次有效值，并计入
`anomaliesDropped`；同一个阈值也被 `db:coverage` 用来统计存量异常。

**只增改不删**：`diffBars` + `writeBars` 是按 `(instrument, interval, ts)` 的 upsert，
重复跑不会产生重复行；唯一会删除数据的是 `db:repair:candles` 的定点幽灵行清理。

**覆盖报告**（`db:coverage`）给出每个市场的：标的数、有数据标的数、bar 总数、
平均每标的 bar 数、`full(>=900)` / `partial` / `empty` / `stale(>N天)` / `suspicious`
桶，以及库文件大小与时间范围。它是判断「全量是否真的完成」的唯一口径：

```text
[coverage] cn: instruments=5236 withBars=296 bars=340229 avg=1149 full(>=900)=280 \
           partial=16 empty=4940 stale(>30d)=0 suspicious=5 2022-01-04..2026-12-03
```

**容量**：实测约 **355 KB/标的**（≈970 根日线含索引），全市场约 1.8–2.0 GB；
SQLite 单文件、单写者，灌数期间避免同时跑其它写任务（`withBusyRetry` 会重试）。

### 全量入库实测结果（2026-12-08）

| 项                    | 结果                                                                              |
| --------------------- | --------------------------------------------------------------------------------- |
| 标的（cn）            | 5,236（含北交所）                                                                 |
| 有日线                | **5,235 / 5,236（99.98%）**                                                       |
| 日线总数              | **5,923,306 根**（2022-01-04 → 2026-12-07）                                       |
| 平均每标的            | 1,131 根                                                                          |
| 满窗口（≥900 根）     | 4,805（其余 430 只是 2022 年后上市的新股）                                        |
| 空数据                | **1**：`301661.SZ`（厂商对代码返回 HTTP 503「redis history miss」，属供应商缺口） |
| 异常 bar（单日 >50%） | 33（全库占比 0.0006%，未写入/已拦截）                                             |
| 库大小                | **996.9 MB**（实测 ≈190 KB/标的，低于估算）                                       |
| 耗时                  | 9,456s ≈ 2.6h（5,229 次请求，0 次配额拦截）                                       |
| 行业归属              | **5,197 / 5,236（99.3%）**，31 个申万一级行业（`db:sync-industries`，20.8s）      |

全量入库后，市场地图的覆盖从 289 只提升到 **5,222 只**（`/market/map` 的 `covered`），
选股器宇宙 `total` = 5,579，个股页对任意代码都有 2022 年起的 K 线与筹码。

**已知缺口**：`301661.SZ` 厂商返回 503（其历史库无该代码），resume 重试仍 503；
这是供应商侧缺口，不是本平台遗漏。可选后续动作：改用备用源（腾讯/新浪）单独补齐，
但会引入「不复权」基准，需单独标记，故暂不自动混入。

### 市场地图的面积必须对得上市值（2026-12-08）

用户反馈「银行明明占大头，在图里却只是中间一小片」。查到的是**三条独立缺陷叠加**：

1. **指数/ETF 混进方块**：快照里指数行也带一个类似市值的字段（成分股加总），
   于是「深证成指」一块吃掉近八成画布，把银行、电子全挤成小格。
   现在 **只有股票（`asset_class = equity`）是方块**；指数/ETF 仍计入
   `breadth` 与 `total`（全市场宽度口径不变），只是不占面积。
2. **库内兜底没有权重**：`stored` 路径当时只给 close/volume，客户端量到
   「市值覆盖率 < 80%」就退化成**等面积方块**——3 万亿的银行和 30 亿小盘一样大，
   而图例仍写着「面积 = 总市值」。
   现在库内路径输出 `marketCap`（= `shares_outstanding × close`）与
   `amount`（= `close × volume`），并按覆盖率如实声明 `weightBasis`。
3. **股本覆盖率只有 0.4%**：`instruments.shares_outstanding` 原本只有 296 只
   登记过。新增 `pnpm db:sync-caps`：从实时全市场快照反推
   **总股本 = 总市值 / 现价** 并落库（幂等、可 dry-run、缺值跳过不填充），
   覆盖率提升到 **99.7%**（5,222/5,236）。这是**反推值**，页面沿用既有「反推」标注。

一致性约束（都有单测）：

- 图例必须写**实际画出来的**基期——市值 / 成交额 / 等权，不能画等权却标「总市值」；
- 组间排序、组内排序、组面积、组涨跌幅加权都使用**同一个权重**，不允许出现
  「排序按成交额、面积按市值」这种自相矛盾的图；
- 两条路径（live / stored）的量级必须一致：同一只票在两条路径上的面积占比偏差来自
  市值口径本身（快照市值 vs 股本×收盘价），不接受任何路径退化成等权。

实测（2026-12-08 全市场 5,580 只，前 200 只）：

| 指标            | 结果                              |
| --------------- | --------------------------------- |
| 权重基期        | `marketCap`（200/200 节点带市值） |
| 最大方块        | 工商银行 3.17 万亿（50,963 px²）  |
| 四大行合计面积  | 约占绘制面积 **14.8%**            |
| 最大/最小方块比 | **122×**（等权时是 1×）           |
| 股票覆盖        | 5,221 / 5,580 只带行业分类        |
