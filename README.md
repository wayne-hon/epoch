# Epoch

以 Agent 为研究入口的市场分析平台。首页观察市场，`/agent` 用工具筛选标的、查询行情、回测和验证，工作区保存研究报告。默认可用演示模型运行；演示数据和历史模拟不代表实时行情或未来收益。

[知识库与问题索引](docs/README.md) · [架构地图](docs/architecture.md) · [开发规范](docs/conventions.md) · [发布检查](docs/release-checklist.md)

## 新同事上手

第一次运行的目标是**不用付费密钥，完成一次可回看的 Agent 研究**。请用独立的仓库副本和测试账号，不要复制同事的 `.env`、`.epoch/`、`.data/` 或 `node_modules/`。团队协作先确认基线分支和提交；若拿到的是源码压缩包，解压后可以运行，但它没有 Git 历史，提交改动前应对齐团队仓库。

### 1. 在仓库根目录安装

使用 Node.js 24（[.nvmrc](.nvmrc) 与 [CI](.github/workflows/ci.yml)）和 [package.json](package.json) 的 `packageManager` 指定的 pnpm。以下示例用 PowerShell；其他终端可将同名配置写入根目录 `.env`。

```powershell
node -v
pnpm -v
pnpm install --frozen-lockfile
```

### 2. 用独立演示库启动

先确认 3000、4000 端口空闲。以下配置只对当前终端有效；重开终端后需重新设置。**不要在正在运行正式服务的目录里执行。**

```powershell
# 终端 A：仓库根目录，启动 API
$env:DATABASE_URL = 'sqlite://.data/epoch-dev.sqlite'
$env:RUN_MIGRATIONS = 'true'
$env:AUTO_SEED = 'true'
$env:DATA_PROVIDER = 'synthetic'
$env:AGENT_PROVIDER = 'mock'
$env:AUTOMATIONS_ENABLED = '0'
$env:JOBS_ENABLED = '0'
$env:DATASOURCE_PROBE_INTERVAL_MIN = '0'
$env:SNAPSHOT_SCHEDULE = '0'
pnpm --filter @epoch/api dev
```

```powershell
# 终端 B：同一仓库根目录，确认 API 再启动 Web
Invoke-RestMethod http://localhost:4000/health
pnpm --filter @epoch/web dev
```

`status` 和 `database` 都应为 `ok`。API 首次启动会迁移并向空库写入演示数据。相对 SQLite 路径从仓库根解析，未配置时默认是 `.data/epoch.sqlite`。`mock` 只控制模型，`synthetic` 声明数据口径，两者都不是断网开关。开发时不要注入真实服务密钥；关闭后台调度也不禁止页面取数或手动执行。

| 入口       | 地址                           |
| ---------- | ------------------------------ |
| 行情首页   | <http://localhost:3000>        |
| Agent 研究 | <http://localhost:3000/agent>  |
| API 契约   | <http://localhost:4000/docs>   |
| 健康检查   | <http://localhost:4000/health> |

### 3. 验证第一次研究

1. 在本机[注册测试账号](http://localhost:3000/signup)，进入「研究」，用标准模式新建会话。不要使用正式账号或复用真实密码。
2. 点击「回测 600519.SH 20/50 SMA」。应能在对话或轨迹中看到 `run_backtest`、演示数据标识和回测结果。刷新页面，确认同一会话可以恢复。对应[浏览器用例](apps/web/e2e/agent.spec.ts)。
3. 要开发短线擒龙，先跑[定向回归](docs/conventions.md#接手-agent-开发)，无需等到开盘。演示库不保证具备全市场日线、真实竞价或隔夜消息；缺数不等于代码出错。

### 4. 常见问题

| 现象                               | 先检查什么                                                                                                                                                                                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 启动时提示删除依赖目录或改写锁文件 | 先核对 pnpm 版本、仓库根目录和本机 store 配置，不要在共享目录确认清空依赖或删除锁文件。                                                                                                                                                                       |
| 首页能开，但会话或事件读不到       | 先看 `/health` 的版本和数据库状态。确认浏览器访问的是同一套 Web/API，已登录，且没有混用 `localhost` 和 `127.0.0.1`。换端口时同步调整 [环境模板](.env.example) 中的 `API_PORT`、`API_URL`、`BETTER_AUTH_URL`、`WEB_ORIGIN`、`NEXT_PUBLIC_API_URL` 并重启两端。 |
| 看不到工程知识库或系统管理按钮     | 新账号不等于管理员。按[知识库权限](docs/subsystems/knowledge.md)申请所需角色，不要通过改数据库或关闭鉴权排错。                                                                                                                                                |
| 定时任务没有运行                   | 上面的开发配置关闭了调度。先检查绑定会话、归档状态和时区，优先使用模拟时钟测试，不要为调试启动第二个正式调度器。                                                                                                                                              |

需要长期保留配置时，参考 [.env.example](.env.example) 按需写入非敏感项，不要覆盖已有 `.env`。API 使用 `dev` 自动重载代码；修改环境变量后重启。若两端配置已持久化，也可在根目录用 `pnpm dev` 一起启动，不要与上述两个进程同时运行。

## 从哪里开始

- **查阅知识**：[业务与工程知识库](http://localhost:3000/knowledge) 共用阅读与检索界面。公开文章来自仓库，个人笔记默认不供模型检索。见 [权限与维护](docs/subsystems/knowledge.md)。
- **接入真实数据或模型**：先读[密钥与脱敏](docs/operations/secrets.md)、[数据源接入](docs/design/data-sources.md) 和 [模型路由](docs/subsystems/model-routing.md)。字段与默认值查 [环境定义](apps/api/src/env.ts)。
- **开发与验证**：按[开发规范](docs/conventions.md)选择测试，尤其注意[浏览器测试隔离](docs/conventions.md#浏览器测试隔离)。修改数据库前阅读 [SQLite 契约](docs/design/database.md)。
- **维护文档**：`pnpm docs:impact` 查受影响主题，修改对应正文；`pnpm docs:sync` 更新索引，`pnpm docs:check` 校验。完整目录只维护在 [知识库](docs/README.md)。

## 使用边界

本项目用于研究与工程演示，不构成投资建议。回测与验证结果均为历史模拟，不预示未来收益；系统不接入实盘下单。

![市场总览](docs/assets/screenshots/overview.png)
