# 数据源清单与接入要求

> 依据：[`provider.ts`](../../packages/core/src/market/provider.ts) · [`providers`](../../packages/core/src/market/providers) · [`sources`](../../apps/web/src/app/system/sources)

## 结论 / 契约

公开源是否可用取决于当前配置和上游状态。先分清业务使用的是哪条取数路径，再检查凭据和降级。候选数据的出处与授权边界见 [来源目录](data-sources-catalog.md)。

| 形态                 | 入口                                            | 用途                                                   |
| -------------------- | ----------------------------------------------- | ------------------------------------------------------ |
| 领域端口（provider） | `MarketDataProvider`（`@epoch/core`）           | 灌数、验证引擎取数；按 `DATA_PROVIDER` 选择            |
| 接口层（endpoints）  | `DatasourceClient.run()`（`@epoch/datasource`） | 目录化取数、降级链、tier、缓存；业务按 capability 调用 |

两者都必须显式声明能力，**不允许静默假设 PIT**。

### 1.1 provider 能力矩阵

`ProviderCapabilities` 的字段：`source`（来源标识）、`pointInTime`（能否重建当时可见数据）、`delayMinutes`（收盘到可见的典型延迟）、`asOf`（该声明的时点）。缺省 `capabilities` 表示“未知”，按非 PIT 处理（fail-closed）。

| `DATA_PROVIDER` | 需要 token | 日线                   | 复权                           | `pointInTime` | `delayMinutes` | 状态                                                |
| --------------- | ---------- | ---------------------- | ------------------------------ | ------------- | -------------- | --------------------------------------------------- |
| `synthetic`     | 否         | 合成（确定性、无前视） | —                              | **true**      | 0              | 默认；仅演示与测试，不宣称真实                      |
| `eastmoney`     | **否**     | 公开接口（`push2his`） | 前复权（`fqt=1`）              | **false**     | 0              | 可接入真实灌数                                      |
| `tushare`       | 是         | `daily` 接口           | 不复权（需 `adj_factor` 补齐） | **false**     | 15             | 适配器已实现；需 `TUSHARE_TOKEN` 并注入 `fetchImpl` |

- 验证引擎的 `resolveDataQuality()` 对未知 provider 一律返回 `pointInTime: false` 并附警告，绝不因为“没报错”就当作 PIT。
- `pointInTime: true` 只对 `synthetic` 成立（构造即 PIT）；真实源要成立必须补 as-of 快照，见 [PIT 快照](../subsystems/pit-snapshot.md)。
- 接口层取数（`dataSource: "datasource"`）的 `dataQuality.source` 是实际服务的 `usedId`，且恒为 `pointInTime: false`（日线接口提供前复权价，除权后会被追溯重算）。详见 [接口层验证取数](../subsystems/validation-datasource.md)。

### 1.2 接口层能力（capability → endpoint）

接口层按 **capability** 取数，同一能力可由多个厂商端点服务；排序由 vendor 元数据、tier、fallback 与 `VENDOR_PRIORITY` 决定，业务不改调用点。

| capability              | endpoint                       | vendor   | 需要凭据        | 数据口径                                                                                                                        | 状态                                                                           |
| ----------------------- | ------------------------------ | -------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `equity.daily.cn`       | `cn.equity.daily_fuyao`        | `fuyao`  | `FUYAO_API_KEY` | 日线，`forward`（默认）/`none`/`backward`，窗口 ≤10 年，volume 股、amount=turnover                                              | `probation`，默认排在既有免费链之后                                            |
| `quote.snapshot.cn`     | `cn.equity.quote_fuyao`        | `fuyao`  | `FUYAO_API_KEY` | 实时快照，原始价（不复权），percent→ratio，volume 股、amount=turnover                                                           | `probation`，默认在 `cn.quote.sina` 之后                                       |
| `equity.daily.cn`       | `cn.equity.daily_biying`       | `biying` | `BY_API_KEY`    | 日线，`forward`（默认）/`none`/`backward`，窗口 ≤10 年，成交量手→×100 股、amount=成交额                                         | `probation`，默认排最后；`VENDOR_PRIORITY=biying` 前移                         |
| `quote.snapshot.cn`     | `cn.equity.quote_biying`       | `biying` | `BY_API_KEY`    | 实时快照，原始价（不复权），percent→ratio，成交量**万手**→×1,000,000 股                                                         | `probation`，默认在 `cn.quote.sina` 之后                                       |
| `quote.batch.cn`        | `cn.quote.batch_biying`        | `biying` | `BY_API_KEY`    | 多股实时快照，一次请求 1–20 个裸 6 位代码，原始价（不复权），percent→ratio，volume 取 `pv` 股（缺失回退 `v` 手×100）、amount=元 | `probation`，该能力唯一成员且只做批量；无密钥时能力不可运行                    |
| `equity.universe.cn`    | `cn.equity.universe_biying`    | `biying` | `BY_API_KEY`    | 沪深 A 股列表，一次全量（无分页），只有代码/名称（无价格/涨跌幅）                                                               | `probation`，默认在 `cn.equity.universe_sina` 之后                             |
| `equity.minute_bars.cn` | `cn.equity.minute_bars_biying` | `biying` | `BY_API_KEY`    | 5/15/30/60 分钟 K 线，不复权，尾部窗口 ≤500 根，volume 手→×100 股                                                               | `probation`，声明已认证的新浪 `cn.equity.minute_bars` 为回退，有密钥时排在链首 |
| `quote.depth.cn`        | `cn.equity.depth_biying`       | `biying` | `BY_API_KEY`    | 五档盘口，price 元、volume 手→×100 股，快照时钟 ISO-8601（`+08:00`）                                                            | `probation`，该能力唯一成员；无密钥时能力不可运行                              |
| `index.daily.cn`        | `cn.index.daily_biying`        | `biying` | `BY_API_KEY`    | 指数日线，窗口 ≤10 年，volume 手→×100 股、amount=成交额                                                                         | `probation`，该能力唯一成员；无密钥时能力不可运行                              |

接入细节（参数、单位换算依据、错误码、限速与切换方法）见 [同花顺 Fuyao 数据源](../subsystems/fuyao.md) 与 [必盈数据](../subsystems/biying.md)；其他能力的 endpoint 清单以 `packages/datasource/src/endpoints/index.ts` 为准，不在本文手抄。

## 规则与不变量

### PIT 与 GATE 01 规则

验证引擎把数据质量当闸门条件，不是脚注：

- `pointInTime: true` → `dataQuality.degraded=false`，GATE 01 的「数据 PIT」检查通过。
- `pointInTime: false` → `degraded=true`，GATE 01 必失败，reason 明示“历史可能被事后修订，样本外结论不可作为上线依据”。
- `delayMinutes > 0` → 仅产生警告：成交假设需按延迟重算，不单独判失败。

例外与边界：

- 缺 `capabilities` 的 provider 或不认识的 `DATA_PROVIDER` 值按非 PIT 处理，不给“默认可信”。
- 声明与实测必须一致：`asOf` 只说明声明时点，不代表供应商承诺；供应商改行为后要重新核对并更新声明。
- 真实源要变成可信 PIT，需要 **as-of 快照**（按当时可见数据冻结一份）或保留 revision 日志，并把原始未复权价与复权因子分开存储。

### Tushare token 获取

1. 打开 <https://tushare.pro/register> 注册并完成邮箱验证。
2. 注册默认 **100 积分**；登录后在「个人中心 → 修改个人信息」补全资料 **+20 积分**。
3. 累计 **120 积分**即可调用 `daily` 等基础行情接口。
4. 「个人中心 → 账号与 TOKEN」复制 token（可点眼睛显示明文，或点「刷新」让旧 token 失效）。
5. 放进环境变量 `TUSHARE_TOKEN`，**不要提交到仓库**（`.env` 已 gitignore）。

积分不够时官方途径包括分享接口文档、参与社区/捐赠等，以 Tushare 站内「积分获取指南」为准。token 是唯一凭证，泄露后请在原页面刷新。

参考：[如何获取 token 凭证（Tushare 官方文档）](https://tushare.pro/wctapi/documents/39.md)、[如何高效获取数据（含 120 积分说明）](https://tushare.pro/wctapi/documents/230.md)

### 接入要求（任何外部源都适用）

1. **声明能力**：每个源必须显式给出 `source` / `pointInTime` / `delayMinutes`；未知源 fail-closed。
2. **走接口层**：外部 HTTP 只能发生在 `@epoch/datasource` 的 endpoint 内；业务代码直接 `fetch` 上游 URL 属于违规。
3. **限速与缓存**：公共接口有频控，读请求要有 TTL 缓存与并发合流；灌数脚本必须增量、可断点续跑；按主机遵守 [主机礼貌规则](../operations/host-politeness.md)（单并发、间隔、每日预算、熔断）。
4. **as-of 与来源**：任何入库数据都要记录 `source` 与 `fetchedAt`；进入 PIT 回测的数据必须带 as-of 时间戳。
5. **复权口径**：前复权价会随新分红追溯变化；回测需要“按当时快照的复权因子”或未复权价 + 逐日复权因子。跨源拼接前必须看 `usedId`，qfq 与不复权不能混。
6. **停牌/退市**：需要停牌日历与退市清单，否则生存者偏差仍在；停牌日无 bar 或成交量为 0 都要能表达。
7. **多源交叉校验**：同一标的用两个源对齐收盘价与成交量，发现异常先停下，而不是继续回测。
8. **可用性以 tier 与探针为准**：接口能不能调，看注册表 tier + [探针报告与排障](../operations/probe-operations.md) + pin 文件，不把某次人工结论写成永久事实。规则见 [接口层规范](./interface-layer.md) 与 [A 股数据源目录](./data-sources-catalog.md)。

### 真实数据验证用法（无需 token）

```bash
# 1. 抓取真实日线并灌库（幂等，可重复跑）
pnpm --filter @epoch/db ingest -- --symbol 600519.SH --from 2018-01-01 --to 2025-12-31

# 2. 声明数据源能力（非 PIT → 验证会如实降级）
DATA_PROVIDER=eastmoney pnpm dev

# 3. 打开 /validation 运行验证；报告里会显示数据源、PIT、降级警告与 GATE 01 结果
```

接口层取数（不依赖本地库是否有该标的）另见 [接口层验证取数](../subsystems/validation-datasource.md)：`dataSource: "datasource"` 会让验证走 capability 降级链，失败语义与警告字段都有明确契约。

## 边界与非目标

- **合成数据不等于真实数据**：`synthetic` 的 PIT 是构造属性，不能外推到任何供应商。
- **不把“能取到数”当“可信”**：非 PIT 数据只用于流程演练与量级判断，不作为上线/评审依据。
- **不做跨源净值拼接**：复权口径不同，混合会引入未来函数。
- **不承诺接口永久可用**：交易所官网接口不是公开 API 契约，改版/频控/封禁都可能发生；失败要显式报错并可降级，不能返回空数据冒充成功。
- **不绕过授权与合规**：付费/授权数据按合同使用，公告与研报仅内部研究、不再分发。

## 数据源控制台（/system/sources）

把「厂商 → 接口 → 能力 → 执行顺序」四件事收在一个页面里，并提供两种互补视角：

| 视角              | 回答的问题                           | 页面表现                                                                                                                             |
| ----------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| **数据源 → 接口** | 这个源（尤其付费源）到底提供了什么？ | 每个厂商一张卡片：付费/免费徽标、状态、端点数与能力数；卡内逐条列出「能力 id ↔ 端点 id」的对应关系，超过 6 条可展开                  |
| **接口 → 数据源** | 这条能力现在会请求谁？               | 按能力前缀分组（equity / quote / market / index …），每条能力一张卡：主源、备用、分级、主机治理（minInterval·并发·日预算）、缓存 TTL |

顶部还有：汇总行（数据源数 / 能力数 / 端点数 / 付费源数）、厂商优先级条（↑↓ 即写回
`VENDOR_PRIORITY` 并持久化到 `system_flags`）、搜索框（厂商 / 端点 / 能力实时过滤）、
环境开关表（密钥只显示是否配置）。

**付费源标记**：必盈（biying）是订阅付费源，`costTier = "paid"`；控制台显示「付费」徽标，
链路解析时进入 `paidReady` 桶（付费端点永远排在免费端点之前）。Tushare 同为 paid 占位源。
成本档不是展示装饰，而是排序语义的一部分——这正是本页要让人一眼看清的关系。

**读模型**：`GET /api/v1/datasource/overview` 一次返回
`{ totals, vendors[{ costTier, endpointCount, capabilityCount, capabilities[{id, endpointIds}] }],
capabilities[{ id, primary, endpoints[] }], env[], vendorPriority[] }`。
前端只渲染后端给出的顺序，不做链路推导；关系由后端从「解析后的链路」反推，
因此页面看到的顺序与真实请求顺序永远一致。
