# Epoch 知识库

新同事先按[上手指南](../README.md#新同事上手)跑通演示会话，再沿[架构地图](architecture.md#沿一次请求读代码)定位实现，按[接手 Agent 开发](conventions.md#接手-agent-开发)选回归用例。这里描述仓库当前的实现；变更过程查 Git，待办放在 Issue 或 PR。

## 两个知识库，一个入口

网页入口：系统 → 知识库（`/knowledge`）。[工程库与业务库的维护和授权](subsystems/knowledge.md) 说明哪些内容公开、谁可以修改以及 Agent 能检索什么。[目录配置](../config/knowledge.json) 由 API 与索引共用。`business/` 只放可公开的研究方法，不放个人笔记、内部实现细节或工作区文件。

## 按问题查找

| 我要做什么               | 从哪里开始                                                                             | 需要确认什么                                   |
| ------------------------ | -------------------------------------------------------------------------------------- | ---------------------------------------------- |
| 理解一条研究请求如何执行 | [架构地图](architecture.md) → [Agent 运行时](subsystems/agent-harness.md)              | 谁选择工具、谁保存文件、断线如何恢复           |
| 增加工具或报告区块       | [工具与报告](subsystems/agent-harness.md#新增工具与报告) → [开发规范](conventions.md)  | 默认授权、数据来源、空结果、故障路径           |
| 排查模型选择或成本       | [路由与用量](subsystems/model-routing.md) → [团队角色](subsystems/team-roles.md)       | 会话模型、自动路由和用量归因是三个不同的问题   |
| 解释两处报价为何不同     | [市场首页](subsystems/market-board.md) → [数据降级](subsystems/interface-fallback.md)  | 市场、时间截面、复权、单位与回退来源           |
| 判断回测能否复现         | [时点快照](subsystems/pit-snapshot.md) → [复现登记](subsystems/reproducibility.md)     | 当时可知的数据、输入参数、代码版本与证据缺口   |
| 数据源报错或不再更新     | [探针排障](operations/probe-operations.md) → [主机治理](operations/host-politeness.md) | 先辨别访问限制、预算和上游故障，再决定是否重试 |
| 调整数据表或发布         | [SQLite](design/database.md) → [发布检查](release-checklist.md)                        | 备份、迁移、级联关系和恢复验证                 |

## 怎样保持准确

1. 在仓库根运行 `pnpm docs:impact` 查看暂存、未暂存和未跟踪的改动。开发前可直接传路径，例如 `node scripts/check-docs.mjs --impact apps/api/src/agent/service.ts`。
2. 行为、边界或排障方法改变时，更新对应正文和测试。纯重构无需改写结论；入口移位时更新页首的「依据」链接。一项规则只在一个地方解释，其他页面链接过去。
3. 找不到归属时先扩展相邻主题。确需独立页面时，在相应目录新建 Markdown，第一行写唯一的一级标题，下一段写 `> 依据：`，后接指向实现或测试的相对链接。写清适用场景、约束、失败行为与验证方法。
4. 运行 `pnpm docs:sync` 更新下方目录，再运行 `pnpm docs:check`。目录只从标题和文件位置生成；工具不会凭代码改动猜测业务含义，也不会自动刷新核对日期。

`docs/data/` 放运行时生成的本地报告，不纳入 Git。正文应链接生成脚本或操作说明，不直接链接本机报告。截图只保留有正文引用的示例。

PR 的 CI 会基于与目标分支的共同祖先列出关联主题和未映射文件。提示只按页首登记的文件或目录匹配，不分析依赖图。目录失步、依据失效、相同标题或重复正文会使检查失败；是否需要更新结论由维护者判断。

<!-- knowledge:start -->

## 全部主题

### 仓库与发布

- [架构地图：从行情到研究证据](architecture.md)
- [开发规范](conventions.md)
- [发布与回滚检查](release-checklist.md)

### 业务知识库 · 研究方法与数据口径

- [回测复核：把短线判断变成可证伪问题](business/backtest.md)
- [市场宽度：涨跌家数和热力图为什么对不上](business/breadth.md)
- [时间截面：当时真的能看到这条数据吗](business/point-in-time.md)
- [候选筛选：先定范围，再看排名](business/screening.md)
- [短线预期差：从盘前预案到竞价与分时](business/short-term-expectations.md)
- [短线结构：连板梯队、穿越与补涨的证伪](business/short-term-rotation.md)
- [短线生存：谁在接力，谁在承担最后一次分歧](business/short-term-survival.md)

### 设计原则与模块边界

- [A 股短线 playbook（方法论）](design/ashare-playbook.md)
- [A 股数据源目录（一手优先）](design/data-sources-catalog.md)
- [数据源清单与接入要求](design/data-sources.md)
- [数据库设计：全端单一 SQLite](design/database.md)
- [内置库与数据分发设计](design/embedded-db.md)
- [多语言与主题](design/i18n-theme.md)
- [数据源接口层规范](design/interface-layer.md)
- [定时数据面（jobs）](design/jobs.md)
- [市场模块设计](design/markets.md)
- [性能设计：热点消除、派生读模型与基准](design/performance.md)
- [多端设计（Web / 桌面 / 移动）](design/platforms.md)
- [量化方法学规范（Quant OS）](design/quant-os.md)
- [系统配置与数据源调用规则](design/system-config.md)
- [capability / vendor 抽象](design/vendor-abstraction.md)

### 业务契约与实现

- [Agent 自动化任务](subsystems/agent-automations.md)
- [Agent 运行时、模式与工作区](subsystems/agent-harness.md)
- [API 双语：错误文案、说明文案、`/docs` 与 OpenAPI](subsystems/api-i18n.md)
- [审计日志与策略生命周期](subsystems/audit-log.md)
- [必盈数据（biyingapi）数据源](subsystems/biying.md)
- [同花顺 Fuyao 数据源](subsystems/fuyao.md)
- [接口降级、等级与数据修复](subsystems/interface-fallback.md)
- [分时接口 + API（今日分时 / 5·15·30·60 分钟 K 线）](subsystems/intraday.md)
- [双知识库：发布、检索与个人笔记](subsystems/knowledge.md)
- [首页行情：来源、分母与刷新](subsystems/market-board.md)
- [MCP action 目录与外部 AI 接入](subsystems/mcp.md)
- [模型选择、调用预算与用量归因](subsystems/model-routing.md)
- [多资产数据基础设施（基金 / 期货）](subsystems/multi-asset.md)
- [时点数据与 as-of 快照](subsystems/pit-snapshot.md)
- [组合快照与团队输入](subsystems/portfolio-snapshot.md)
- [可复现登记（Reproducibility Registry）](subsystems/reproducibility.md)
- [角色权限与人工审批](subsystems/roles.md)
- [选股器（Screener）](subsystems/screener.md)
- [采集与数据包 CLI 的扩展边界](subsystems/script-layout.md)
- [个股页与个股档案 API](subsystems/symbol-profile.md)
- [研究团队：角色隔离与裁决](subsystems/team-roles.md)
- [验证引擎的取数与降级](subsystems/validation-datasource.md)

### 运行与排障

- [数据采集边界与批量任务规则](operations/crawl-policy.md)
- [每日 PIT 快照：登记、检查与补建](operations/daily-snapshot-ops.md)
- [主机限速、预算与熔断](operations/host-politeness.md)
- [数据源探针：运行、诊断和恢复](operations/probe-operations.md)
- [运行期密钥与本地配置](operations/secrets.md)
- [数据源等级：人工约束与自动建议](operations/tier-policy.md)

<!-- knowledge:end -->
