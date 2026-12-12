# Agent 自动化任务

Agent 页面左侧栏顶部的「自动化任务」入口：把一次 Agent 分析变成**每天定时触发**或
**行情条件触发**的任务。点击入口后在右侧对话面板内直接切换展示，不跳转路由；
同一区域的「Agent 设置」也复用这套面板切换。触发时按任务保存的提示词与专家模式新建
一个 Agent 会话并立即开始运行。

![自动化任务](../assets/screenshots/agent-panel-automations.png)

## 触发类型

| 类型                         | 配置                                                | 触发规则                                                                                     |
| ---------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 每日定时（`kind=schedule`）  | 本地时间 `HH:MM`，可选星期几（默认每天）            | 每天至多一次；`nextRunAt` 由服务端计算并推进                                                 |
| 条件触发（`kind=condition`） | 标的、指标（价格 / 涨跌幅%）、比较符（≥ / ≤）、阈值 | **边沿触发**：条件由「不满足」变为「满足」时触发一次，转假后重新武装；持久为真不会反复开会话 |

其它字段：名称、提示词（必填）、专家模式（可选，默认标准模式）、启用开关。

## 调度与执行

- 调度器在 API 进程内运行（`startAutomationScheduler`），默认每 **30s** 轮询一次；
  `AUTOMATIONS_ENABLED=0` 可关闭（手动「立即运行」仍可用）。
- 定时任务：到点后调用 `AgentService.createSession` + `prompt`，把 `lastSessionId` /
  `lastStatus` / `lastError` 写回任务；无论触发成功与否都会推进 `nextRunAt`，避免坏任务每 30s 重试。
- 条件任务：通过 `getSummaries` 读取该标的最新报价（走既有行情缓存），价格直接用，
  涨跌幅按百分比与阈值比较；无可用户报价时本轮跳过。
- 定时/条件只负责「启动会话」；运行过程、停止、token 统计与普通 Agent 会话完全一致，
  可从任务行「打开会话」跳回 Agent 页。

## 数据与端点

表 `agent_automations`（迁移 `0020`）：`kind / enabled / prompt / presetId /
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

## 界面入口

Agent 页左侧栏（`/agent`）顶部：「自动化任务」「Agent 设置」。点击后在主面板内切换，
URL 保持不变，`返回对话` 回到聊天。没有单独的 `/agent/automations` 或 `/agent/manage`
页面——两者都只是 Agent 页的内嵌面板。

## 测试

- `packages/core/src/automations.test.ts`：下一次触发时间、边界与条件比较语义；
- `apps/api/src/automations/service.test.ts`：CRUD、400 校验、手动运行、定时到点推进、
  条件边沿触发与重新武装；
- `apps/web/e2e/agent.spec.ts`：从 Agent 侧栏进入、创建定时与条件任务、刷新后持久化。
