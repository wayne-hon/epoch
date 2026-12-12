# MCP action 目录与外部 AI 接入

> 范围：`apps/api/src/mcp/{catalog,server}.ts`、`apps/api/src/routes/mcp.ts`、
> `apps/api/src/routes/index.ts`、`apps/api/src/env.ts`（`MCP_TOKEN`）、`turbo.json`、
> 测试 `apps/api/src/mcp/{catalog,mcp}.test.ts`。
> 目标：把平台已有的行情/研究能力收进**一份手写、可审阅的 action 目录**，用 MCP
> （Model Context Protocol）JSON-RPC over HTTP 暴露给外部 AI 客户端（Claude、Cursor 等），
> 而不是让每个客户端各自拼 REST 请求或看到一整套内部接口。
> 本轮**不改数据库 schema**，REST 端点一个都不改；MCP 只是同一批 service 的第二个传输层。

## 一、为什么是「目录」而不是新接口

平台已有 REST。如果 MCP 再实现一遍取数逻辑，两份实现很快会漂移（字段、降级语义、缓存水位）。
因此 `mcp/catalog.ts` 是**唯一的一份清单**，每条 action 声明：

| 字段          | 作用                                                                                  |
| ------------- | ------------------------------------------------------------------------------------- |
| `name`        | 线上名字（`get_quotes` 等），MCP 客户端按它调用                                       |
| `description` | 给 AI 读的说明：参数含义 + 返回结构 + 降级/错误语义                                   |
| `schema`      | zod 校验器，`tools/call` 真正执行的校验                                               |
| `inputSchema` | 由同一个 zod 校验器 `z.toJSONSchema(..., {target:"draft-7"})` 派生，`tools/list` 返回 |
| `effects`     | Talyx 风格副作用标签，客户端据此决定是否需要人工审批                                  |
| `handler`     | 调用 `services/*`；只有 loader 私有在路由里的只读 action 走同源内部子请求             |

`inputSchema` 与 `schema` 同源是关键：**广告出去的契约就是执行的契约**，不存在「文档说可选、
实现却必填」的缝隙。目录上限 15 条，当前 14 条；新增 action 必须同时补描述、副作用标签、测试与本文档。

## 二、Action 清单（14 条）

| action                   | 副作用            | 参数（除标注外都可选）                                      | 返回                                                                             |
| ------------------------ | ----------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `get_quotes`             | `read` `external` | `symbols`: 1–20 个 A 股代码                                 | 批量实时快照块：`{status,data:{quotes,asOf,skipped?},note?}`                     |
| `get_index_quotes`       | `read` `external` | `symbols`: 1–10 个指数代码（需 `.SH`/`.SZ`）                | 指数实时快照块（无批量上游，每符号一次）                                         |
| `get_candles`            | `read`            | `symbol`；`interval`（1h/1d/1w/1M）；`limit`（≤2000）       | `{symbol,interval,candles:[{time,open,high,low,close,volume}]}`                  |
| `get_instrument_profile` | `read` `external` | `symbol`                                                    | `{instrument,quote,history,stats,announcements}`（各块可独立降级）               |
| `get_intraday`           | `read` `external` | `symbol`                                                    | `{status,data:{symbol,date,prevClose?,points[]},note?}`                          |
| `get_minute_bars`        | `read` `external` | `symbol`；`interval`（5m/15m/30m/60m）；`limit`（≤1000）    | `{status,data:{symbol,interval,bars[]},note?}`                                   |
| `get_depth`              | `read` `external` | `symbol`                                                    | `{status,data:{asks[],bids[],time},note?}`（五档盘口）                           |
| `get_market_overview`    | `read` `external` | `market`（默认 `cn`）                                       | 仪表盘快照：`{asOf,market,session,indices,watchlist,movers,breadth,totals,live}` |
| `get_market_boards`      | `read`            | `market`（仅 `cn`）                                         | `{asOf,tradingDate,universe,limitUp[],nearLimit[],broken[]}`                     |
| `get_market_pools`       | `read` `external` | `pool`（limit_up/limit_down/strong/new/broken）；`date`     | `{status,data:{pool,date,rows[]},note?}`                                         |
| `get_market_sectors`     | `read` `external` | `level`（primary/detail）；`sector`（detail 必填）          | 板块目录或成分股块：`{status,data:{level,count,rows[]},note?}`                   |
| `screen_stocks`          | `read` `external` | `filters[]`；`sort`；`limit`（≤200）；`universe`            | 选股块：`{status,data:{rows,total,matched,asOf,source,fieldsAvailable},note?}`   |
| `research_validate`      | `read` `write`    | `experimentId`；可选覆盖 `symbol/periods/folds/capital/...` | `{report,trial,trialCount}`；**每次调用写一条 trial**                            |
| `run_backtest`           | `read` `code`     | `symbol`；`strategy{fast,slow}`；`interval`；资金/费率      | `{symbol,currency,interval,strategy,period,metrics,equityCurve,trades}`          |

**复用关系**：`get_candles` / `get_instrument_profile` / `get_market_overview` / `get_market_boards` /
`screen_stocks` / `run_backtest` / `research_validate` 直接调用 REST 路由也在用的 service（`getCandleSeries`、
`getInstrumentProfile`、`getOverview`、`loadBoardBars`+`computeBoards`、`queryScreener`、`executeBacktest`、
`validateExperiment`+`recordValidationEvidence`）。其余只读 action 的 loader 私有在
`routes/{quotes,instruments,market}.ts` 里，catalog 通过 `ToolContext.rest` 发**同源内部子请求**
复用同一段逻辑（不转发 cookie/Authorization，因为这些端点本身就是公开只读）。一句话：**两条传输，
一份业务逻辑**。

行为基准（单位、时间口径、降级规则）与 REST 完全一致，见
[symbol-profile](./symbol-profile.md)、[intraday](./intraday.md)、[screener](./screener.md)、[interface-fallback](./interface-fallback.md)。

## 三、副作用标签（Talyx 语义）

| 标签       | 含义                                                    | 是否触发写审批 |
| ---------- | ------------------------------------------------------- | -------------- |
| `read`     | 读平台数据，不改变任何记录                              | 否             |
| `write`    | 会持久化记录（当前只有 `research_validate` 的 trial）   | **是**         |
| `external` | 会访问外部行情/披露上游（无凭据或上游故障时按块降级）   | 否             |
| `code`     | 在存储数据上运行回测/验证引擎，不落业务记录             | 否             |
| `funds`    | 涉及资金划转（当前无此 action；交易/下单不在 MCP 范围） | 否             |

标签是**声明**，不是运行时观测：`tools/list` 把它放在 `annotations.effects` 里，客户端据此在调用前
弹审批。错误信封里的 `effects` 是「这次失败调用本会产生的副作用」，便于审计与重试判断。
`external` 的 action 在没有行情凭据时不会 5xx，而是返回 `status:"unavailable"` + `note` 的降级块。

## 四、协议：JSON-RPC 2.0 over HTTP

- 端点：`POST /api/v1/mcp`（别名 `POST /mcp`）。不支持 SSE、不支持批量数组（`400 INVALID_REQUEST`）。
- 方法：`initialize`、`ping`、`tools/list`、`tools/call`。
- 通知（无 `id`，如 `notifications/initialized`）返回 `202 Accepted` 空体。
- 成功：`{"jsonrpc":"2.0","id":…,"result":…}`，HTTP 200。
- 协议/参数错误：HTTP 200 + JSON-RPC `error`（`-32700` 解析、`-32600` 请求非法、`-32601` 方法不存在、
  `-32602` 参数/工具不存在），`error.data` 是统一错误格式。
- 工具执行失败：HTTP 200 + `result:{content:[{type:"text",text:"<JSON>"}],isError:true}`，
  `text` 里是统一错误格式（MCP 客户端的标准约定）。
- 传输/鉴权失败：HTTP `400/401/403/500` + `{error:{code,message,execution,effects,requestId}}`。

统一错误格式：

```json
{
  "code": "FORBIDDEN_ROLE",
  "message": "...",
  "execution": "authorization",
  "effects": ["read", "write"]
}
```

`execution` 取值：`transport`（请求本身不合法）、`authorization`（未认证/角色不足）、
`validation`（参数不满足 schema）、`tool`（handler 执行失败，如 `NOT_FOUND`）、`internal`（服务端 bug）。

`initialize` 回应 `protocolVersion`（支持 `2024-11-05`/`2025-03-26`/`2025-06-18`，未知值回落到最新）、
`capabilities.tools.listChanged=false`、`serverInfo{name:"epoch-mcp",version:<BUILD_ID/APP_VERSION>}`
以及给模型看的 `instructions`。

## 五、鉴权矩阵

| `MCP_TOKEN` | 调用方凭据                        | 读 action | 写 action（`research_validate`）                           |
| ----------- | --------------------------------- | --------- | ---------------------------------------------------------- |
| 已配置      | `Authorization: Bearer <token>`   | 200       | 200（token 是运维发放的机器凭据，可直接写）                |
| 已配置      | 浏览器 cookie（无/错 token）      | **401**   | **401**（配了 token 就不再走会话，避免 cookie 驱动机器面） |
| 未配置      | 登录会话（`viewer`）              | 200       | **403 FORBIDDEN_ROLE**（需要 `approver`+）                 |
| 未配置      | 登录会话（`researcher`）          | 200       | **403 FORBIDDEN_ROLE**                                     |
| 未配置      | 登录会话（`approver`/`executor`） | 200       | 200                                                        |
| 未配置      | 无会话（已配置 auth provider）    | **401**   | **401**                                                    |
| 未配置      | `auth: null` 的本地/测试 boot     | 200       | 200（与 REST 的 trusted-dev 规则一致；生产必须有 auth）    |

- `MCP_TOKEN` 在 `env.ts` 里校验（≥16 字符），路由**按请求**读取（`readMcpToken`），
  支持不重启进程轮换；空值等于「未配置」，不会退化成接受空 Bearer。
- 比较用 `node:crypto.timingSafeEqual`，长度不同也走一次比较，不提前泄露 token 长度。
- 写 gate 复用 `middleware/roles.ts` 的 `enforceRole(..., "approver")`，拒绝会写
  `auth.role_denied`（`entity:"mcp"`），与 REST 的权限语义一致。
- 所有 `tools/call` 都会追加一条 `audit_log`：`action:"mcp.call"`、`entity:"mcp"`、
  `entityId:<action 名>`、`actorId:"mcp:token:<sha256 前 12 位>"` / `"mcp:user:<userId>"` /
  `"mcp:anonymous"`（dev）。payload 只含 `name/effects/actorKind/ok/code?/durationMs/resultBytes?/argKeys?`，
  **不落参数值**（symbol、token 等都不进证据库）。

## 六、接入 Claude / Cursor

服务端只需 URL；生产加一个 Bearer token。

Claude Desktop（远程 MCP）`claude_desktop_config.json`：

```json
{
  "mcpServers": {
    "epoch": {
      "type": "http",
      "url": "http://localhost:4000/api/v1/mcp",
      "headers": { "Authorization": "Bearer <MCP_TOKEN>" }
    }
  }
}
```

Cursor（`.cursor/mcp.json`）形状相同（`url` + `headers`）。只支持 stdio 的客户端用 `mcp-remote` 桥接：

```bash
npx mcp-remote http://localhost:4000/api/v1/mcp --header "Authorization: Bearer $MCP_TOKEN"
```

客户端会按标准流程先 `initialize` → `notifications/initialized` → `tools/list`，再按需 `tools/call`。
本地无 `MCP_TOKEN` 时可用浏览器会话 cookie 调试（同一个 endpoint）。

## 七、调用示例与验证结果

```bash
# 1) 握手
curl -s http://localhost:4000/api/v1/mcp \
  -H 'content-type: application/json' -H "authorization: Bearer $MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

# 2) 发现动作
curl -s http://localhost:4000/api/v1/mcp \
  -H 'content-type: application/json' -H "authorization: Bearer $MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# 3) 取一次行情（无凭据时返回 status:"unavailable" 的降级块，不是错误）
curl -s http://localhost:4000/api/v1/mcp \
  -H 'content-type: application/json' -H "authorization: Bearer $MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_quotes","arguments":{"symbols":["600519.SH"]}}}'
```

## 八、边界

- **只读为主**：14 条 action 中 13 条是读/算，唯一写操作是 `research_validate`（写 trial，且必须已有实验）。
  外部 AI 能「看」和「算」，不能改配置、不能动交易。
- **写操作要审批**：会话模式下写 action 需要 `approver`+；token 模式等于运维显式授权给该客户端。
  MCP 没有「审批对话框」，审批语义落在角色与审计上。
- **交易/资金不在范围内**：没有下单、划转 action，`funds` 标签保留给未来且当前不出现。
- **行情可用性取决于凭据与上游**：`external` action 在无 `BY_API_KEY`/网络故障时返回降级块
  （HTTP 200 + `status:"unavailable"`），AI 应转述 note，而不是重试到 5xx。
- **无会话状态、无 SSE**：每次 `tools/call` 独立；不实现 MCP 的 resources/prompts、sampling、elicitation。
- **目录有硬上限**：≤15 条，手写审阅；不自动从 OpenAPI 生成，避免把内部接口意外暴露给外部模型。

## 九、测试

`apps/api/src/mcp/catalog.test.ts`（5 条）与 `apps/api/src/mcp/mcp.test.ts`（26 条）覆盖：
目录数量/schema/副作用标签、initialize/ping/通知/未知方法/批量与非法 JSON、鉴权矩阵（token 分支、
常量时间比较分支、会话分支、dev 分支）、14 条 action 的成功调用（行情/指数/K 线/画像/分时/分钟线/盘口/
概览/涨停板/股池/板块/选股/回测）、未知工具、非法参数、handler 失败、写操作 403（viewer/researcher）、
approver 与 token 放行、`source=agent` 的 trial 落库、以及 `mcp.call` 审计（含「参数值不落库」）。

> 最后核对：2026-12-07
