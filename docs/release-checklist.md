# 发布检查清单（v0.1.0）

面向第一版发布的工程检查表：环境、安全、数据、门禁与已知边界。

## 1. 发布门禁

```text
pnpm verify     # biome + lint(docs) + 全包 typecheck + 全包单测
pnpm e2e        # Playwright（需 web :3000 + api :4000 已启动）
```

通过的基线（2026-12）：

| 检查         | 基线                                                                                                |
| ------------ | --------------------------------------------------------------------------------------------------- |
| biome / lint | 879 文件 0 / 0；docs 55 篇 0 warning                                                                |
| 单测         | 2,162（api 637 / web 413 / datasource 568 / db 201 / core 190 / quant 97 / local-db 44 / agent 12） |
| e2e          | 44/44                                                                                               |

## 2. 环境变量（生产必须显式设置）

| 变量                                               | 要求                                                     |
| -------------------------------------------------- | -------------------------------------------------------- |
| `NODE_ENV=production`                              | 关闭自动迁移与自动 seed                                  |
| `BETTER_AUTH_SECRET`                               | **必填**，≥16 字符；缺失时 API 拒绝启动（`env.ts`）      |
| `DATABASE_URL`                                     | 默认解析到 `<repo>/.data/epoch.sqlite`；生产建议绝对路径 |
| `BIYING_API_KEY` / `FUYAO_API_KEY`                 | 行情与公告源；缺失时相关能力降级并标注                   |
| `AGENT_PROVIDER` / `AGENT_API_KEY` / `AGENT_MODEL` | 真实模型；缺省为确定性 mock                              |
| `WEB_ORIGIN`                                       | CORS / Better Auth 信任来源，逗号分隔                    |

密钥写入方式：网页「系统配置」（需登录）或直接编辑 `.epoch/secret.json`；
`.epoch/`、`.data/` 已在 `.gitignore` 中。

## 3. 安全边界

- **运营端点需登录**：系统配置、数据源调用规则、任务触发在启用认证后要求会话
  （`requireOperator`）；未启用认证的本地/测试环境放行。
- 系统配置的 secret 只回显 `hint`（末四位），不返回明文；
- 模型目录探测默认拒绝内网地址（SSRF），Key 不落库、不缓存、不写日志；
- CORS 只允许 `WEB_ORIGIN` 中的来源，浏览器预检放行 `credentials`；
- 发布前确认 `NODE_ENV=production` 下没有 `RUN_MIGRATIONS/AUTO_SEED` 的意外开启。

## 4. 数据与迁移

- 首次启动：`pnpm db:migrate`（或非生产自动迁移）；
- 演示数据：`db:seed`（49 标的 synthetic）；
- 全市场 A 股历史：`DATASOURCE_DAILY_BUDGET=20000 pnpm db:backfill:all`
  （可续跑，进度在 `.data/ingest-runs/backfill-all.json`）；
- 基金/期货目录：`pnpm --filter @epoch/db ingest:multi-asset`；
- 读模型：`pnpm db:read-model:rebuild`；
- **迁移注意**：重建父表前先备份 `.data/epoch.sqlite`；SQLite 级联曾导致
  `candles`/`watchlist_items` 被清空，恢复方式见 `docs/subsystems/multi-asset.md`。

## 5. 已知边界（v1 不承诺）

- 外部 MCP 连接未接入：Agent 的 MCP 目录是内置工具组，SKILL 是提示词模块；
- 工具参数为「默认值」（模型参数优先），没有锁定/审批流；
- 温度覆盖未按会话生效；模型覆盖按模式在会话创建时生效；
- A股基金/期货已入库并在市场页目录浏览，但无行情/净值 K 线；
- 加密/外汇数据只有演示集，覆盖矩阵 `gaps` 仅剩外汇；
- 生产部署形态（Tauri/桌面、反向代理、Postgres）尚未在仓库内固化。

## 6. 发布步骤

1. `pnpm verify`、`pnpm e2e` 全绿；
2. 备份生产数据库，执行 `db:migrate`；
3. 设置第 2 节环境变量，启动 API 与 Web；
4. 冒烟：登录 → 首页地图 → 个股 K 线 → 回测 → Agent 对话 → 管理页保存模式；
5. 打 tag `v0.1.0`，记录构建号（`BUILD_ID`/`APP_VERSION`）。
