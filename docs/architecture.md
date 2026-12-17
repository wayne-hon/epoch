# 架构地图：从行情到研究证据

> 依据：[`app.ts`](../apps/api/src/app.ts) · [`page.tsx`](../apps/web/src/app/page.tsx) · [`pnpm-workspace.yaml`](../pnpm-workspace.yaml) · [`layout`](../apps/web/src/components/layout) · [`next.config.ts`](../apps/web/next.config.ts) · [`layout.spec.ts`](../apps/web/e2e/layout.spec.ts)

Epoch 的[主导航](../apps/web/src/components/layout/nav.ts)在各屏幕宽度保持四个入口：市场 `/`、自选 `/watchlist`、研究 `/agent` 和系统菜单。首页回答市场发生了什么，自选跟踪关注的标的，Agent 负责组织研究，计算和数据访问由工具完成。**会话解释研究过程，工作区保存产物，验证记录说明结论能否复现。** 三者不能互相替代。

## 沿一次请求读代码

以「筛选 A 股涨幅靠前的标的，查看走势，保存报告」为例：

1. **请求和身份。** [Agent 页面](../apps/web/src/components/agent/agent-view.tsx) 提交消息，订阅会话事件。[会话路由](../apps/api/src/routes/agent/sessions.ts) 校验输入，服务按拥有者加载会话。前端隐藏按钮不能替代服务端校验。
2. **模型与工具。** [服务层](../apps/api/src/agent/service.ts) 组装模式、预算和工具；[运行时](../packages/agent/src/agent.ts) 负责模型流、参数校验、工具调度、取消和结束。模型决定提出什么请求，不能代替工具产生行情事实。详见 [Agent 契约](subsystems/agent-harness.md)。
3. **数据截面。** [筛选器](../apps/api/src/agent/screen.ts) 从行情摘要选择同一市场日期的可用记录，过滤后排名。分母是实际样本，不等同于交易所全部证券。历史走势来自 K 线，不能把最新报价的时间套到整段历史上。
4. **展示与保存。** [报告协议](../packages/agent/src/report.ts) 定义前端可呈现的结构，聊天和轨迹复用[渲染器](../apps/web/src/components/agent/report-view.tsx)。工具结果进入会话；只有保存文件才产生独立工作区文件。归档保留内容，永久删除作用于当前会话。
5. **验证与追溯。** 若研究涉及策略，沿 [验证取数](subsystems/validation-datasource.md) 和 [复现登记](subsystems/reproducibility.md) 检查数据与参数。团队意见不是独立验证结果；未取得人工批准不能当作通过。

## 修改应该落在哪里

| 变化                     | 首选位置                                           | 保持的边界                                                                     |
| ------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------ |
| 市场定义、交易日历和格式 | [core](../packages/core/src)                       | 领域规则不依赖界面或单一厂商                                                   |
| 上游字段、降级和访问预算 | [datasource](../packages/datasource/src)           | 按能力取数，厂商可替换；[人工 pin 优先](operations/tier-policy.md)             |
| 会话、行情和研究记录     | [db](../packages/db/src)                           | SQLite 迁移统一生成，查询放仓储；[端侧缓存](design/embedded-db.md)不是业务主库 |
| 回测、验证、闸门和风控   | [quant](../packages/quant/src)                     | 计算独立于模型，缺证据不得通过；[方法与假设](design/quant-os.md)区别于部署事实 |
| 业务编排、身份和接口     | [API](../apps/api/src)                             | 权限、预算和跨模块事务在服务端执行，HTTP 形状查运行中的 OpenAPI                |
| 交互、图表与本地化       | [Web](../apps/web/src) 和 [UI](../packages/ui/src) | 展示单位、数据日期和失败状态，不在组件里重写研究算法                           |

## 为什么保留这些边界

- 行情请求失败不代表涨跌幅为零。数据源降级要能追到来源，缓存必须保留原始时间；另见 [数据接口](design/interface-layer.md)。
- 行情所属日期不等于系统取得它的日期。按 [PIT 语义](subsystems/pit-snapshot.md) 区分两者，补录不能凭空恢复过去的可知性。
- 研究和执行分离。验证报告与[角色权限](subsystems/roles.md)分别约束研究证据和操作资格；团队意见不代表实盘成交。
- 目录和数字会变化。路由看 [API 入口](../apps/api/src/app.ts)，表结构看 [schema](../packages/db/src/schema)，脚本看 [package.json](../package.json)，部署状态以实际环境为准。
