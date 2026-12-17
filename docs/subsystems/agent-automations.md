# Agent 自动化任务

> 依据：[`automations`](../../apps/api/src/automations) · [`automations.ts`](../../packages/core/src/automations.ts) · [`automations-view.tsx`](../../apps/web/src/components/agent/automations-view.tsx) · [`agent.spec.ts`](../../apps/web/e2e/agent.spec.ts) · [调度装配](../../apps/api/src/index.ts) · [订阅路由](../../apps/api/src/routes/agent/automations.ts) · [数据日历](../../apps/web/src/components/agent/feed-calendar.tsx) · [轨迹](../../apps/web/src/components/agent/event-board.tsx) · [统计口径](../../apps/web/src/components/agent/trace-summary.ts) · [轨迹回归](../../apps/web/src/components/agent/trace-summary.test.ts)

Agent 页面左侧栏的「自动化任务」入口：把一次 Agent 分析变成**每天定时触发**或
**行情条件触发**的任务。点击入口后在右侧对话面板内直接切换展示，不跳转路由；
同一区域的「Agent 设置」也复用这套面板切换。创建时绑定本人同模式的活动会话，或一次性新建专属会话。后续定时、条件、竞价和手动执行均使用绑定会话。`sessionId` 是目标，`lastSessionId` 仅是上次运行记录。换绑不复制旧经验。归档或删除会话暂停任务，恢复会话后须手动重新启用；删除任务不删除研究会话。

## 任务与事件

从「新建任务」选择定时、行情条件或订阅事件。竞价订阅每个账号一份，重新打开编辑同一配置。系统页按时刻汇总已启用的批处理计划，后台周期任务单列；每日事件图按结束小时统计，点击小时筛选明细。验证见[系统任务测试](../../apps/api/src/automations/system.test.ts)。

系统任务读取[数据调度注册表](../../apps/api/src/jobs/definitions.ts)，由系统独立执行。Agent 任务属于当前账户，短线擒龙 09:25 是默认关闭的周一至周五模板，按服务器本地时间调度，不保证交易日或数据到齐。开盘留痕按系统计划运行（默认 09:26，可调整）；与 Agent 分析分开，窗口内要求至少 1000 只且覆盖库内股票 90%，不等于所有指标均已就绪。订阅与新建定时模板共用开盘研究问题：从市场反馈出发，给出竞争解释与反证，不预设某个题材或历史模板。已保存的自定义任务不会被改写。

## 数据日历与系统轨迹

在「Agent → 自动化任务」与「系统 → 数据源」复用同一日历和轨迹，均按上海日期。读取需登录（配置认证时），系统订阅管理需 approver。用户的 Agent 运行仅本人可见；数据源记录不展示请求参数或上游原文。

- **日历**：按[必盈发布规则](biying.md#覆盖与验收)显示固定、每周、盘中、盘后时间窗；其他无发布时间的注册端点标为按需。当前规则投影不是历史运行证明。交易所休假不取消自然日发布、周六更新。无固定时刻不开放定时订阅。
- **刷新订阅**：选择编号、编辑并确认参数。仅接受端点白名单和对应参数，填入的历史区间不会滚动。相同编号和归一化参数共用一条绑定，暂停不取消在途请求。默认每 30 秒检查；遵守批处理总开关、循环开关、供应商配置与限流。按预计完成时刻触发，允许同一上海日内两小时补跑，不倒补启用前时段。每个订阅和发布时刻唯一领取，进程中断超过 15 分钟后标失败，不盲目重复收费。
- **结果**：强制读取指定 BY 产品，不走缓存或其他供应商。非空响应填充当前 API 实例的端点和能力缓存；完整结果最多保留一天并受发布边界与缓存淘汰约束，部分结果沿用普通 TTL。空数据不写入。不会自动把原始数据写进业务表、发起模型分析或宣称数据已就绪；持久入库仍由[系统任务](../design/jobs.md)负责。
- **系统轨迹**：区分计划、系统任务、当前账号 Agent 执行、循环、订阅刷新和接口执行。计划线不计入成功率；启动和结束跨日分开，按终态所在小时统计。接口和循环按分钟归并，展示次数、总行数与平均耗时，按次数计算成功 /（成功 + 失败），空、部分、跳过和中止单列。批任务和其请求是不同层次的事件，查请求量请筛选「接口请求」。支持按小时、失败、接口名、编号与运行 ID 查找。

验证：`pnpm --filter @epoch/api test src/automations/feeds.test.ts src/automations/system.test.ts`；用内存库模拟周六、并发领取、暂停、跨发布时间、缓存合流及空数据；`pnpm --filter @epoch/web test src/components/agent/trace-summary.test.ts` 检查时区和加权计数。

## 竞价订阅

[订阅执行器](../../apps/api/src/automations/auction-flow.ts)由自动化调度器驱动，需迁移至 `0032`。在 [Agent 任务](../../apps/web/src/components/agent/auction-flow.tsx) 保存后生效，不要同时启用同用途的固定时间任务。每个账号每天一条流程。默认全市场模式在上海交易日 09:25 至 09:30 前要求有效实时样本至少 1000 个，且达到配置的覆盖率。未达到则继续检查，超时不补跑。研究和通知分阶段保存，关闭订阅暂停推进。

勾选「09:00 预案池优先」后多启动一次模型研究。交易日 09:00–09:15 用[预案池](agent-harness.md)准备三组各最多 20 只参照。首轮可在末行以“追加：”列出不超过 60 个代码，09:15 前保存合并名单、首轮回答 ID 和实际冻结时刻，不替用户写私人账本。09:25 起按调度时钟分批核对；每组分别达到配置门槛才向原会话提交证据。保留首份有效记录，只重试缺失项，限流或拒绝停止。错过冻结、原会话被改动、超出开盘窗口均不自动改为全市场或重开研究。系统全市场留痕与模型订阅独立。盘中及收盘核对不自动追加付费轮次。

连续复盘需要 `compact_context`。在盘前新一轮研究前，按同一账号和会话从最近 20 个已完成研究日提取原案及竞价证据，与已入库且开盘同价的收盘日线配对。每组配对不足 90% 时不作中位数判断。只将最近原案和按日累计的反馈带入当前上下文；不继承旧指令、记忆操作授权或名单。工作区展示最近 20 次压缩中可回看的回复；历史归档随会话删除。验证见[跨日用例](../../apps/api/src/automations/auction-flow.test.ts)。

可选 `EPOCH_AUCTION_WEBHOOK` 是部署方受控的 HTTPS 接收地址。用户开启通知后只发送完成提示、日期和幂等 ID，不传报告。接收方按 `Idempotency-Key` 去重。失败最多尝试三次，不重新调用模型。用[隔离测试](../../apps/api/src/automations/auction-flow.test.ts)验证数据门槛与重试。

## 触发类型

[Agent 任务编辑区示例](../assets/screenshots/agent-panel-automations.png)

| 类型                         | 配置                                                | 触发规则                                                                                     |
| ---------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 每日定时（`kind=schedule`）  | 本地时间 `HH:MM`，可选星期几（默认每天）            | 每天至多一次；`nextRunAt` 由服务端计算并推进                                                 |
| 条件触发（`kind=condition`） | 标的、指标（价格 / 涨跌幅%）、比较符（≥ / ≤）、阈值 | **边沿触发**：条件由「不满足」变为「满足」时触发一次，转假后重新武装；持久为真不会反复开会话 |

其它字段：名称、提示词（必填）、专家模式（可选，默认标准模式）、启用开关。

## 调度与执行

- 调度器在 API 进程内运行（`startAutomationScheduler`），默认每 **30s** 轮询一次；
  `AUTOMATIONS_ENABLED=0` 可关闭（手动「立即运行」仍可用）。
- 定时任务：到点后校验绑定并调用 `prompt`，把 `lastSessionId` /
  `lastStatus` / `lastError` 写回任务；无论触发成功与否都会推进 `nextRunAt`，避免坏任务每 30s 重试。
- 条件任务：通过 `getSummaries` 读取该标的最新报价（走既有行情缓存），价格直接用，
  涨跌幅按百分比与阈值比较；无可用报价时跳过此次检查。
- 定时/条件只负责启动本轮分析；运行过程、停止、token 统计与普通 Agent 会话一致，
  可从任务行「打开会话」跳回 Agent 页。

## 数据与端点

表 `agent_automations`（迁移至 `0033`）：`kind / enabled / prompt / presetId / sessionId /
schedule(json) / condition(json) / nextRunAt / lastRunAt / lastSessionId / lastStatus /
lastError / conditionArmed`。

| 方法     | 路径                                 | 说明                        |
| -------- | ------------------------------------ | --------------------------- |
| `GET`    | `/api/v1/agent/automations`          | 列表（按创建时间）          |
| `POST`   | `/api/v1/agent/automations`          | 新建                        |
| `PUT`    | `/api/v1/agent/automations/{id}`     | 更新（启用/暂停也用该接口） |
| `DELETE` | `/api/v1/agent/automations/{id}`     | 删除                        |
| `POST`   | `/api/v1/agent/automations/{id}/run` | 立即运行一次                |

所有端点按会话用户隔离；未启用认证的本地/测试环境以 `null` 属主运行。

## 测试

- `packages/core/src/automations.test.ts`：下一次触发时间、边界与条件比较语义；
- `apps/api/src/automations/service.test.ts`：CRUD、400 校验、手动运行、定时到点推进、
  条件边沿触发与重新武装；
- `apps/web/e2e/agent.spec.ts`：从 Agent 侧栏进入、创建定时与条件任务、刷新后持久化。
