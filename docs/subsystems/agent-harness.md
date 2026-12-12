# Agent Harness（Epoch 研究 Agent）

## 专家模式（preset）与 SKILL / MCP

Agent 页的「模式」下拉绑定会话创建时的 `presetId`（`agent_sessions.preset_id`）。
内置模式：标准 / PTC / 极简 / 创造；用户可在「管理模式」里自建（如「长线运营」
「短线擒龙」），字段：名称、说明、系统提示词偏好、工具白名单、SKILL 集、MCP 集。

运行期装配（`apps/api/src/agent/presets.ts` + `service.loadRuntime`）：

1. **系统提示词** = 基础领域提示 + `## 专家模式：<name>` 偏好 + `## 启用的 SKILL`
   （每个 SKILL 一段方法提示词，来自内置 SKILL 目录）；
2. **工具** = 工具白名单（空 = 全部）∪ 所选 MCP 服务器的工具组；例如选
   `epoch-research` MCP 会在受限白名单上追加回测/验证/自选股工具；
3. 未识别的 tools / skills / mcpServers 在创建与更新时返回 400
   （`INVALID_TOOL / INVALID_SKILL / INVALID_MCP`）。

目录端点 `GET /api/v1/agent/tools` 返回 `tools`、`skills`、`mcpServers` 三个目录，
Agent 页编辑器据此渲染勾选项。SKILL 目录当前是内置提示词模块；MCP 目录用内置工具组
代表已注册能力，真正的外部 MCP 连接在后续批次接入。

失败关闭：绑定已删除模式的会话在运行期回退到标准模式。
