# Epoch 架构说明

> 本文是**现行架构的唯一权威**。其他文档只做局部展开：长期设计见 [design/](./design)，子系统契约见 [subsystems/](./subsystems)，运维规则见 [operations/](./operations)，时间线与关键决策见 [history.md](./history.md)。

## 一、一句话

Epoch 是一个 A 股优先的**个人量化研究平台**：数据 → 研究（多 Agent）→ 独立验证 → 分级闸门 → 模拟盘 → 组合与归因 → 迭代，每一步都留痕、可复现、可审计。

## 二、分层

```
apps/web            Next.js 16 + React 19（16 个页面）
apps/api            Hono + zod-openapi（约 60 条路由）
packages/core       市场/日历/格式/数据包编解码
packages/datasource 接口层：24 个接口、capability/vendor、tier、限速、降级
packages/db         SQLite（node:sqlite + drizzle）：30 张表、8 个迁移
packages/quant      验证引擎：切分/统计/摩擦/闸门/风控/执行/归因/生命周期
packages/agent      Agent harness（工具、provider 抽象）
packages/auth       Better Auth 会话与角色
packages/local-db   端侧 SQLite 缓存与 .epochpack 安装
packages/ui         设计系统基础组件
platforms/          桌面（Tauri）与移动（Capacitor）壳
scripts/            一次性工具（目录导入、探针）
```

## 三、数据链路

```
免费/付费源 ──► datasource 接口层（24 接口 / host 限速 / tier / 降级链）
                     │
                     ├─► insertCandles（记 ingested_at，PIT 边界）
                     ▼
               SQLite（candles 672k 行：日线 368k + 1h 304k）
                     │
                     ├─► 验证引擎（DSR/PBO/CPCV/摩擦）
                     ├─► 模拟盘（paper_nav / paper_fills）
                     └─► 组合快照（portfolio_snapshots）
```

关键性质：

- **PIT**：`candles.ingested_at` + `data_snapshots` 双重证据；`validate?asOf=` 只采信边界前已到达的数据（见 [subsystems/pit-snapshot.md](./subsystems/pit-snapshot.md)）。
- **礼貌访问**：所有外呼走 HostGovernor（主机级间隔/并发/日预算/熔断），tier 只降不升（见 [operations/host-politeness.md](./operations/host-politeness.md)、[operations/tier-policy.md](./operations/tier-policy.md)）。
- **厂商可替换**：业务只依赖 capability（如 `cn.equity.daily`），加付费源 = 新 endpoint + 标注 + env（见 [design/vendor-abstraction.md](./design/vendor-abstraction.md)）。

## 四、可靠性链路（这是本项目的核心差异）

```
假设 ─► 实验 ─► 验证报告 ─► GATE 01 ─► 模拟盘 ─► GATE 02/03 ─► 组合
                       │              │            │
                       └─ registry ───┴─ trial ────┴─ strategy_gates ─► strategy_state
                                     └─ audit_log（贯穿所有写操作）
```

- **诚实实验登记**：每次验证写 `research_trials`（试验次数真实计数，DSR 不被污染）；内容地址 `experiment_registry(configHash, dataAsOf, seed)` 防重复与可复现。
- **闸门有据**：GATE 01 自动；GATE 02/03 由模拟盘净值/回撤/成交计算并落 `strategy_gates`；`apply-gate` 可选自动晋级（只升不降，见 [subsystems/gates.md](./subsystems/gates.md)）。
- **风控可执行**：KILL SWITCH 冻结全部写路径（423），需具名人工解冻（见 [subsystems/risk.md](./subsystems/risk.md)）。
- **权限分级**：viewer < researcher < approver < executor；人闸审批与风控操作要求 approver（见 [subsystems/roles.md](./subsystems/roles.md)）。
- **归因可算**：用 paper 净值 + 组合快照 + 基准日线做近似 Brinson 与 Alpha 衰减（见 [subsystems/attribution.md](./subsystems/attribution.md)）。

## 五、Agent 层

团队编排：`proposer → gate1 → implementer → critic → replicator → factChecker → portfolioManager → gate2`（两道人闸）。

- 工具**只读**（行情/回测/验证），唯一写操作 `run_validation` 显式标 `source=agent` 并写审计；Agent 不能改假设/实验/策略。
- 预算：`AGENT_TOKEN_BUDGET` + `agent_usage_events` 按角色归因；模型路由 `AGENT_MODEL_ROUTING` 默认 off（可灰度）。
- 详见 [design/agent-harness.md](./design/agent-harness.md)、[subsystems/team-roles.md](./subsystems/team-roles.md)。

## 六、前端

16 个页面：总览、市场、自选分组（分组表 + 多图对比）、个股详情（分时/日 K/档案）、研究、验证、团队、工作台、每日复盘、观察台、模拟盘、归因、风控、研究账本、用量、Agent。

统一约束：A 股红涨绿跌（token 化）、zh/en 全量 i18n、390px 无横向溢出、三态（loading/empty/error）齐全、不可用数据显式说明而不造假。

自选分组页 `/watchlist` 的数据口径（诚实边界）：

| 项              | 口径                                                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 分组结构        | `GET /api/v1/watchlists` 是只读列表（服务端没有分组/重命名/删除端点），页面的新建、重命名、删除、移动是本机 overlay，存 `localStorage` 键 `epoch.watchlist.groups.v1`，以「本地」徽标标注  |
| 标的名称/缓存价 | `/api/v1/market/treemap?universe=watchlist`（分钟级缓存）；实时价/涨跌/成交额来自 `/api/v1/quotes` 批量快照，缺报价的行回退到 treemap 缓存并标注日期                                       |
| 走势列          | `/api/v1/market/sparkline` 的**已存日线收盘**（近 40 个交易日），不是当日分时；`Sparkline` 按 A 股口径反色（涨红跌绿）                                                                     |
| 换手            | `成交股数 ÷ 总股本` 的反推近似（总股本来自 `/api/v1/instruments?q=`），缺任一侧显示「暂无」；列头标注为反推                                                                                |
| 组统计          | 成分数、有报价成分的平均涨跌（简单算术平均，无报价不按 0 计入）、上涨/下跌/平盘家数、组内成交额合计（仅累加接口给出成交额的行）                                                            |
| 图表面板        | 点击标的在当前页打开，最多 4 个（第 5 个按 FIFO 淘汰最旧）；数据用 `/instruments/{symbol}/candles`（1D/1W），初始窗口为最近 120 根；支持上下/左右两种 grid 分割，面板宽度可拖拽（30%–65%） |
| 移动端          | 单列；图表面板打开为全屏层，关闭后回到列表                                                                                                                                                 |

## 七、数据现状（2026-12-05）

| 项                    | 状态                                                   |
| --------------------- | ------------------------------------------------------ |
| A 股日线              | 296 只真实（2026 全年，59,666 根起，后扩至 318 标的）  |
| A 股 1h               | 296/296 真实，295,880 根                               |
| A 股分时/分钟         | 今日分时（腾讯/东财）+ 5/15/30/60 分钟（新浪）         |
| 非 cn 日线            | 18/22 真实（US 14/15、HK 4/5）；SPX/HSI/BTC/ETH 仍合成 |
| 公告/两融/北向/龙虎榜 | 已接入                                                 |
| 基本面/舆情/宏观      | **未接入**（需付费源）                                 |

## 八、外部依赖与边界（诚实清单）

| 项                    | 状态                          |
| --------------------- | ----------------------------- |
| 券商执行通道          | 无，paper 成交仍人工/脚本写入 |
| 桌面/移动安装包       | 无工具链，仅壳工程与边界文档  |
| 基本面/舆情/宏观      | 未接，需付费源                |
| 真实行业分类/成分权重 | 未接，归因为近似 Brinson      |
| 多租户                | 未做                          |

## 九、工程约束

- pnpm 11 + Turborepo；Node 24（`node:sqlite`）；TypeScript strict；Biome（0 error / 0 warning）。
- 测试 **1,423**（8 个包）+ e2e **28**；每个 PR 必须全绿。
- 所有数据库写入走仓储层；脚本与 API 共享同一 SQLite 文件，写冲突用 `sqlite/busy.ts` 统一重试。
- 文档规则见 [README.md](./README.md)。
