# Epoch

> 面向中国 A 股研究的可组合市场情报平台 — TypeScript 全栈、端到端类型安全、零基础设施即可运行。

![Epoch A 股市场总览](docs/assets/screenshots/overview.png)

Epoch 不是一个静态的演示页面，而是一套为长期演进准备的项目基底：一个可运行的纵向切片
（行情 → 指标 → 图表 → 回测），加上清晰的模块边界、类型契约、迁移体系、测试与 CI。

## 30 秒了解

- **一条命令启动**：`pnpm dev` 自动建库、迁移、写入 49 个标的 / 约 7.3 万根 K 线；A 股默认 27 个标的。
- **模块化市场**：A 股（沪 / 深 / 北）是默认市场；US / HK / Crypto 作为独立 `MarketModule` 注册，新增市场只需提供定义、日历、交易规则与标的目录。
- **端到端类型安全**：Hono RPC 把 API 的路由类型直接带给 Next.js 客户端，改坏契约会在编译期报错。
- **零基础设施**：默认使用 SQLite（`node:sqlite` + Drizzle，单文件落盘）；`DATABASE_URL` 可指向任意受支持的数据库文件。
- **真实的技术指标**：SMA / EMA / RSI / MACD / Bollinger / ATR / 最大回撤 / 夏普比率，全部为纯函数并有单测。
- **可用的回测引擎**：信号在收盘计算、次日开盘成交，计入手续费与滑点，A 股按 100 股整手下单，并与买入持有基准对比。
- **完整的身份体系**：Better Auth + Drizzle，邮箱密码注册、会话、按用户隔离的 watchlist。
- **中英双语 + 深浅主题**：文案集中在类型化字典，主题走 CSS token；偏好存 cookie，首屏无闪白。
- **可组合的 Agent Harness**：流式模型/工具循环、SSE、steering、上下文压缩、会话持久化；参照 [pi](https://github.com/earendil-works/pi) 的 agent core 实现，默认用确定性 demo 模型离线运行。
- **可证伪的验证引擎**：Purged K-Fold / CPCV、Deflated Sharpe、PBO（CSCV）、A 股摩擦（费用/印花税/滑点/平方根冲击/涨跌停/T+1/ADV 容量）、零 alpha 校准与三级闸门，全部为纯函数并有单测。
- **可观测**：请求 ID、结构化日志、健康检查、OpenAPI 3.1 文档。
- **可发布（v0.1.0）**：发布前跑 `pnpm verify` 与 `pnpm e2e`，清单见 [发布检查清单](docs/release-checklist.md)。

## 技术栈

| 层       | 选型                                 | 选择理由                                                     |
| -------- | ------------------------------------ | ------------------------------------------------------------ |
| 运行时   | Node.js 24                           | 原生 ESM、现代 API、LTS                                      |
| 包管理   | pnpm 11 + catalog                    | workspace 精准依赖、全仓版本单一来源                         |
| 任务编排 | Turborepo 2                          | 增量构建与任务图，仓库变大后仍然可控                         |
| Web      | Next.js 16 App Router + React 19     | RSC、流式渲染、成熟的工程化                                  |
| 样式     | Tailwind CSS v4 + 自研 design tokens | CSS-first、零运行时、深色金融终端视觉                        |
| 数据请求 | TanStack Query v5                    | 缓存、重试、轮询、SSR 友好                                   |
| 图表     | lightweight-charts v5                | TradingView 出品，K 线性能与交互一流                         |
| API      | Hono 4 + `@hono/zod-openapi`         | 轻量、边缘可移植、RPC 类型 + OpenAPI 一份契约                |
| 校验     | Zod 4                                | 运行时校验与静态类型同源                                     |
| ORM      | Drizzle 0.45                         | SQL-first、类型安全、迁移可读                                |
| 数据库   | SQLite（node:sqlite + Drizzle）      | 单文件、零基础设施；K 线按 (instrument, interval, ts) 建索引 |
| 市场     | 模块化 `MarketModule`                | A 股默认；交易时段/日历/涨跌停/整手规则可插拔                |
| 国际化   | 自研类型化字典 + cookie              | 中英双语、零运行时依赖、key 与占位符有单测                   |
| 主题     | CSS 变量 + `data-theme`              | 深浅色共享设计 token，首屏脚本避免闪白                       |
| 认证     | Better Auth 1.7                      | TypeScript 原生、Drizzle 适配、可扩展                        |
| Agent    | 自研 harness + OpenAI-compatible     | 参照 pi：流式循环、工具协议、压缩、SSE                       |
| 验证     | 自研 `@epoch/quant`                  | DSR/PBO/CPCV + A 股摩擦，纯函数、可复现                      |
| 日志     | pino                                 | 结构化、低开销                                               |
| 测试     | Vitest 5 + Playwright                | 单元/集成 + 真实浏览器 E2E                                   |
| 质量     | Biome 2                              | lint + format + import 排序，一个工具                        |

## 快速开始

### 前置条件

- **Node.js ≥ 22.12**（推荐 24 LTS）
- **pnpm 11**

```bash
# 如果机器上还没有 Node（Windows 示例）
winget install OpenJS.NodeJS.LTS

# 启用 pnpm
corepack enable
corepack prepare pnpm@11.28.5 --activate
```

### 启动

```bash
git clone <your-repo> epoch
cd epoch
pnpm install
pnpm dev
```

打开：

| 服务             | 地址                           |
| ---------------- | ------------------------------ |
| Web 终端         | <http://localhost:3000>        |
| Research Copilot | <http://localhost:3000/agent>  |
| API              | <http://localhost:4000>        |
| OpenAPI 文档     | <http://localhost:4000/docs>   |
| 健康检查         | <http://localhost:4000/health> |

首次启动会自动执行数据库迁移并注入演示数据（`AUTO_SEED` 默认在非生产环境开启），
数据文件为仓库根目录的 `.data/epoch.sqlite`。API 会把相对 `sqlite://` 路径解析到仓库根，
因此从仓库根或 `apps/api` 启动都会打开同一个库。

### 自定义数据库路径

```dotenv
DATABASE_URL=sqlite://D:/data/epoch.sqlite
```

`DATABASE_URL` 缺省时会解析到 `<repo>/.data/epoch.sqlite`；冒烟与集成测试使用内存 SQLite。

## 研究工作台

![研究工作台](docs/assets/screenshots/workbench.png)

`/workbench` 是面向决策的主从布局：左侧密集信号表（代码/名称/最新价/涨跌/成交额/换手变化/信号强度/证据与限制），
右侧检视器展示选中标的的报价、日内位置、30 日动量与 sparkline，并提供「去验证」「问 Agent」两个下一步动作。
支持键盘 ↑↓ 切换、Enter 打开详情、多种刷新节奏；移动端检视器变为底部 sheet。

## 每日工作流

![每日工作流](docs/assets/screenshots/daily.png)

`/daily` 把「盘前准备 + 盘后复盘」固定为每日节律：左侧是市场时段、指数与宽度、涨跌榜、自选触发条件；
右侧复盘表单记录命中/未命中、偏差原因与明日约束，**服务端按交易日持久化**（`PUT /api/v1/daily/reviews`），
未登录时降级为本地草稿。下一步把它与研究域打通，形成「预案 → 执行 → 归因」闭环。

> 换手变化当前是「成交额相对全市场中位数」的代理值，已在表头与检视器显式标注；接入历史换手后单点替换即可。

## 真实数据

```bash
pnpm db:ingest -- --symbol 600519.SH --from 2018-01-01 --to 2025-12-31
DATA_PROVIDER=eastmoney pnpm dev   # 非 PIT，验证会如实降级
```

公开源（东方财富）无需 token；仓库已实测 600519.SH 2018–2025 共 1942 根日线灌库且幂等。
数据质量会进入验证闸门：非 PIT 数据下 GATE 01 必失败，不会给出「可信」假结论。

## Research Copilot

![Epoch Research Copilot](docs/assets/screenshots/agent.png)

`/agent` 是一个可恢复的研究会话：模型通过只读工具读取行情、计算指标、跑回测，所有工具调用在
transcript 中可见。默认面向 A 股（`AGENT_DEFAULT_MARKET=cn`），也支持切换到 US / HK / Crypto；
默认使用确定性 demo 模型，因此无需 API key 即可体验完整的流式、工具卡片、steering、上下文压缩
与 SSE 链路；设置 `AGENT_PROVIDER=openai` 即可切换到真实模型。

实现细节与 pi 源码对照见 [Agent Harness](docs/design/agent-harness.md)，市场模块见 [市场模块](docs/design/markets.md)。

## 多语言与主题

右上角「偏好设置」可以切换中文 / English 与深色 / 浅色 / 跟随系统，偏好写入 cookie，
刷新与切页都保持，首屏由服务端直接渲染正确的 `lang` 与 `data-theme`。

| 深色（默认）                                      | 浅色                                                    |
| ------------------------------------------------- | ------------------------------------------------------- |
| ![深色主题](docs/assets/screenshots/overview.png) | ![浅色主题](docs/assets/screenshots/overview-light.png) |

- 文案：`lib/i18n` 的类型化字典。中文是 key 的来源，英文用 `satisfies` 强制对齐；
  `dictionary.test.ts` 校验 key 与占位符一致。
- 主题：`html[data-theme]` 覆盖同一组 CSS 变量；组件只用 `bg-surface`/`text-muted` 这类语义类。
- 图表：`lightweight-charts` 订阅 `resolvedTheme`，切换主题时同步坐标轴、网格与 K 线颜色。

实现细节见 [多语言与主题](docs/design/i18n-theme.md)。

## 市场模块

```text
packages/core/src/markets/
├─ types.ts       # MarketDefinition / MarketModule / 交易规则
├─ calendar.ts    # 交易日、节假日、下一交易日
├─ session.ts     # 时区感知的开盘/午休/收盘/下一事件
├─ registry.ts    # 注册、查询、默认市场、统一标的目录
├─ cn.ts          # A 股：SSE / SZSE / BSE，27 个标的，100 股整手
├─ us.ts          # 美股：NASDAQ / NYSE / NYSE Arca
├─ hk.ts          # 港股：HKEX
└─ crypto.ts      # 加密：24/7
```

每个模块声明 `MarketDefinition`（时区、交易时段、节假日、指数、涨跌停、整手、T+1）和
`instruments`（标的目录与合成行情参数）。API、种子、Agent 工具和 UI 都通过 registry 读取，
新增市场不需要改路由或页面。A 股规则：

- 代码后缀：`.SH`（上交所）、`.SZ`（深交所）、`.BJ`（北交所）；
- 交易时段：09:30–11:30、13:00–15:00（Asia/Shanghai）；
- 主板 ±10%、创业板/科创板 ±20%、北交所 ±30%；
- 100 股整手；回测按整手下单；
- 演示日历包含 2022–2026 主要休市日，生产环境应替换为交易所官方日历。

## 项目结构

```text
epoch/
├─ apps/
│  ├─ web/                 # Next.js 16：仪表盘、行情筛选、标的情、回测、Research Copilot
│  └─ api/                 # Hono 服务：路由、服务层、agent runtime、OpenAPI、鉴权
├─ packages/
│  ├─ core/                # 领域核心：Zod 契约、指标、市场模块、行情抽象、回测引擎（无 I/O）
│  ├─ quant/               # 验证引擎：切分、DSR/PBO、A 股摩擦、零 alpha 校准、闸门
│  ├─ agent/               # Agent harness：循环、事件、工具协议、压缩、Provider
│  ├─ db/                  # Drizzle schema、双驱动客户端、仓储、迁移、种子
│  ├─ auth/                # Better Auth 配置（Drizzle adapter）
│  └─ ui/                  # 设计系统原语（Button / Card / Badge / Input…）
├─ docs/                   # 架构、市场模块、i18n/主题、Agent Harness、量化方法学、路线图
├─ platforms/              # Tauri 2 桌面壳 + Capacitor 7 移动壳（独立安装，不进 CI）
├─ scripts/                # Timescale 初始化 SQL
├─ docker-compose.yml
├─ turbo.json
└─ pnpm-workspace.yaml     # workspace + 依赖 catalog
```

依赖方向是单向的：

```text
web ──type──▶ api ──▶ core
                 └──▶ db ──▶ core
                 └──▶ auth ──▶ db
                 └──▶ agent
web ──▶ ui
```

`core` 不依赖任何框架或数据库，因此可以被 API、任务进程、CLI、测试甚至未来的
React Native 客户端复用。

## 架构一览

```mermaid
flowchart LR
  subgraph Browser
    UI[Next.js App Router]
    Q[TanStack Query]
    C[lightweight-charts]
  end
  UI --> Q
  Q -- "typed RPC (hc)" --> API[Hono API]
  API --> S[Service layer]
  S --> CORE["@epoch/core\nindicators · backtest"]
  S --> DB["@epoch/db\nDrizzle repositories"]
  DB --> DBFILE[(SQLite)]
  API --> AUTH[Better Auth]
  AUTH --> DB
  SEED[Seed job] -- "MarketDataProvider" --> CORE
  SEED --> DB
```

一次行情请求的生命周期：

1. Web 通过 `hc<AppType>` 发起带类型的请求；
2. Hono 中间件注入 request id、logger、DB、cache、session；
3. `@hono/zod-openapi` 校验输入，失败返回统一的 `VALIDATION_ERROR`；
4. 服务层读缓存（15s）或调用 Drizzle 仓储；
5. 响应经 Zod schema 约束后返回，客户端类型自动推导。

更多细节见 [架构说明](docs/architecture.md) 与 [开发规范](docs/conventions.md)。

## API 摘要

| 方法     | 路径                                      | 说明                                                   |
| -------- | ----------------------------------------- | ------------------------------------------------------ |
| `GET`    | `/health`                                 | 存活 + 数据库健康                                      |
| `GET`    | `/api/v1/markets`                         | 已注册市场模块、交易时段与当前状态                     |
| `GET`    | `/api/v1/instruments`                     | 标的列表与最新报价，支持 `q` / `assetClass` / `market` |
| `GET`    | `/api/v1/instruments/{symbol}`            | 标的详情、滚动统计、52 周区间                          |
| `GET`    | `/api/v1/instruments/{symbol}/candles`    | OHLCV；`1w` / `1M` 由日线实时聚合                      |
| `GET`    | `/api/v1/instruments/{symbol}/indicators` | SMA20/50/200、RSI14、MACD                              |
| `GET`    | `/api/v1/market/overview?market=cn`       | 指数、自选、涨跌榜、市场宽度、交易时段                 |
| `GET`    | `/api/v1/watchlists`                      | 登录用户的自选，未登录返回 Featured                    |
| `POST`   | `/api/v1/watchlists`                      | 创建自选（需登录）                                     |
| `POST`   | `/api/v1/watchlists/{id}/items`           | 添加标的（需登录）                                     |
| `DELETE` | `/api/v1/watchlists/{id}/items/{symbol}`  | 移除标的（需登录）                                     |
| `POST`   | `/api/v1/backtests`                       | SMA 交叉回测，返回净值曲线与逐笔成交                   |
| `POST`   | `/api/v1/agent/sessions`                  | 创建 Research Copilot 会话                             |
| `GET`    | `/api/v1/agent/sessions`                  | 登录用户的会话列表                                     |
| `GET`    | `/api/v1/agent/sessions/{id}`             | 会话 transcript 与运行状态                             |
| `POST`   | `/api/v1/agent/sessions/{id}/messages`    | 启动 run / steering / follow-up                        |
| `GET`    | `/api/v1/agent/sessions/{id}/events`      | SSE：snapshot + 实时 agent 事件                        |
| `POST`   | `/api/v1/agent/sessions/{id}/abort`       | 取消当前 run                                           |
| `POST`   | `/api/v1/agent/sessions/{id}/compact`     | 手动压缩上下文                                         |

所有接口都有 OpenAPI 3.1 描述，可在 `http://localhost:4000/docs` 直接调试。

## 常用脚本

| 命令                           | 作用                                          |
| ------------------------------ | --------------------------------------------- |
| `pnpm dev`                     | 同时启动 API 与 Web（Turbo persistent tasks） |
| `pnpm build`                   | 生产构建（Next.js）                           |
| `pnpm typecheck`               | 全仓 TypeScript 检查                          |
| `pnpm test`                    | 单元 + API 集成测试                           |
| `pnpm lint`                    | Biome 检查                                    |
| `pnpm lint:fix`                | 自动修复格式与安全建议                        |
| `pnpm db:generate`             | 根据 schema 生成新的 SQL 迁移                 |
| `pnpm db:migrate`              | 应用迁移                                      |
| `pnpm db:seed`                 | 写入演示数据（幂等）                          |
| `pnpm db:reset`                | 清空并重新写入演示数据                        |
| `pnpm --filter @epoch/web e2e` | Playwright E2E（自动拉起 API + Web）          |

E2E 默认使用 Playwright 自带 Chromium：

```bash
pnpm --filter @epoch/web exec playwright install chromium
pnpm --filter @epoch/web e2e
```

如果本机已装 Edge，可省去下载：

```bash
# PowerShell
$env:PLAYWRIGHT_CHANNEL="msedge"; pnpm --filter @epoch/web e2e
```

## 环境变量

全部有开发默认值；生产环境必须显式提供密钥。

| 变量                   | 默认值                        | 说明                                               |
| ---------------------- | ----------------------------- | -------------------------------------------------- |
| `DATABASE_URL`         | `sqlite://.data/epoch.sqlite` | 相对路径按仓库根解析；`sqlite://:memory:` 用于测试 |
| `RUN_MIGRATIONS`       | `true`                        | 启动时自动迁移                                     |
| `AUTO_SEED`            | 非生产环境为 `true`           | 空库时自动写入演示数据                             |
| `API_PORT`             | `4000`                        | API 端口                                           |
| `API_URL`              | `http://localhost:4000`       | 对外地址，用于日志与文档                           |
| `WEB_ORIGIN`           | `http://localhost:3000`       | CORS / Better Auth 信任来源，可逗号分隔            |
| `BETTER_AUTH_SECRET`   | 开发占位值                    | 生产必须替换（≥16 字符）                           |
| `BETTER_AUTH_URL`      | `http://localhost:4000`       | Better Auth 的 baseURL                             |
| `AGENT_PROVIDER`       | `mock`                        | `mock` 或 `openai`（任意兼容端点）                 |
| `AGENT_DEFAULT_MARKET` | `cn`                          | Agent 默认市场模块：`cn`/`us`/`hk`/`crypto`        |
| `AGENT_MODEL`          | `gpt-4.1-mini`                | openai provider 使用的模型 id                      |
| `AGENT_BASE_URL`       | `https://api.openai.com/v1`   | OpenAI-compatible API 地址                         |
| `AGENT_API_KEY`        | 无                            | `AGENT_PROVIDER=openai` 时必填                     |
| `AGENT_TEMPERATURE`    | 无                            | 采样温度                                           |
| `AGENT_CONTEXT_WINDOW` | `128000`                      | 触发自动压缩的上下文窗口                           |
| `AGENT_MAX_TOKENS`     | `4096`                        | 单次响应上限                                       |
| `AGENT_MAX_TURNS`      | `8`                           | 单次 run 的最大 turn 数                            |
| `AGENT_AUTO_COMPACT`   | `true`                        | 是否自动压缩上下文                                 |
| `NEXT_PUBLIC_API_URL`  | `http://localhost:4000`       | 浏览器访问 API 的地址                              |
| `LOG_LEVEL`            | `info`                        | pino 日志级别                                      |

## 测试与质量

```bash
pnpm lint        # Biome：格式 + lint + import 排序
pnpm typecheck   # 7 个 workspace 全量类型检查
pnpm test        # 190 core (+4 skip) + 129 web + 96 quant + 12 agent + 44 local-db + 348 datasource + 173 db + 431 API = 1423
pnpm build       # 生产构建
```

- **core 单测**覆盖指标边界（空窗期、常数序列、单调序列）、回测引擎（费用、滑点、基准、整手）与市场日历/时段。
- **quant 单测**覆盖正态分布反函数、purge/embargo、CPCV 路径数、涨跌停成交规则、平方根冲击、DSR 随试验次数下降、PBO 对噪声与持续信号的判别。
- **agent 单测**覆盖流式事件、工具调用、参数校验、并行执行、steering、abort 与压缩。
- **API 集成测试**使用内存 SQLite，真实执行迁移、写入行情、走完整 HTTP 栈，并跑通 mock agent。
- **web 单测**校验中英字典 key/占位符对齐、动态 key 回退与偏好归一化。
- **E2E** 覆盖 A 股仪表盘、市场切换、筛选器、标的详情、回测、注册会话、Research Copilot，以及中英/深浅主题切换与刷新保持。

## 扩展指南

### 新增一条文案 / 一种语言

文案统一走 `useI18n().t("key")`：

1. 在 `apps/web/src/lib/i18n/dictionaries/zh.ts` 加 key；
2. 在 `en.ts` 加同名 key；
3. 组件里 `const { t } = useI18n();`。

`dictionary.test.ts` 会强制两份字典的 key 与占位符一致。新增语言见
[多语言与主题](docs/design/i18n-theme.md)。

### 新增一个市场模块

1. 在 `packages/core/src/markets/` 实现 `MarketModule`（定义、日历、时段、规则、标的）；
2. 在 `registry.ts` `register()`；
3. `pnpm db:seed` 或重启 API 补齐数据。

API、种子、Agent 工具和 UI 自动读取新市场。完整字段与示例见 [市场模块](docs/design/markets.md)。

### 新增一个 API 路由

1. 在 `packages/core/src/schemas.ts` 定义请求/响应 Zod schema；
2. 在 `apps/api/src/routes/` 新建 `createRoute` 与 `register*` 函数（保持泛型 `S extends Schema`，让类型累积）；
3. 在 `apps/api/src/app.ts` 按顺序组合，Web 端立即可用 `hc` 获得类型。

### 新增一个指标

1. 在 `packages/core/src/indicators/` 写纯函数，返回与输入等长的 `Series`；
2. 添加单测（边界值、warm-up、常数序列）；
3. 在 `apps/api/src/services/indicators.ts` 加入序列映射，前端即可消费。

### 接入真实行情源

实现 `MarketDataProvider`（`packages/core/src/market/provider.ts`）并在
`apps/api` 的 ingest 任务/脚本中替换 `createSyntheticProvider()`。写入路径已经是
`provider.getCandles() → insertCandles()`，无需改动 API 与前端。市场元数据与规则放在对应的
`MarketModule`，数据源只负责返回规范化的 UTC K 线。

### 新增一个 Agent 工具

1. 在 `apps/api/src/agent/tools.ts` 用 `defineTool` 声明 Zod 参数与 `execute`；
2. 返回 `content`（模型可见）与 `details`（UI 可见）；
3. 加进工具数组，模型会自动收到 JSON Schema。

### 接入真实 LLM

```bash
AGENT_PROVIDER=openai
AGENT_API_KEY=...
AGENT_MODEL=deepseek-chat        # 或任意 OpenAI-compatible 模型
AGENT_BASE_URL=https://api.deepseek.com/v1
```

`mock` 是默认值，不需要密钥；真实 provider 只需实现 `StreamFn`。

### 修改数据库

```bash
# 1. 编辑 packages/db/src/schema/*
# 2. 生成迁移
pnpm db:generate
# 3. 应用
pnpm db:migrate
```

迁移文件会提交到仓库，CI 与生产使用同一份。

## 已知边界

- 演示数据由确定性 GBM + 趋势锚定生成，**不是真实行情，也不构成投资建议**。
- SQLite 是单写者嵌入式数据库：不要同时运行 `db:reset` 与写库任务；读请求走 WAL，长时间回填请串行。
- A 股交易日历是 2022–2026 的演示近似，未接入交易所官方日历、半日市、临时休市与新股无涨跌幅期。
- 行情仍是 30s 轮询；Agent 会话使用 SSE。行情实时流、限流、审计日志与后台任务队列在路线图中。
- Agent 没有 provider 级重试与 overflow 自动恢复；失败会以 assistant error 呈现。
- Better Auth 的邮箱验证在演示环境关闭；生产需接入邮件服务并开启验证。
- Scalar 文档页从 CDN 加载前端资源，离线环境只影响 `/docs` 页面。
- 目前只有中文与英文两种语言；第三方图表库的内置文案（如缩放提示）未本地化。

## 路线图

见 [docs/roadmap.md](docs/roadmap.md)。近期优先级：

1. 真实行情接入与增量 ingest（Tushare / AkShare / Polygon）
2. 交易所官方 A 股日历与公司行动（复权、停牌、ST）
3. SSE 实时报价与图表增量更新
4. 用户自选的前端交互（当前 API 已就绪）
5. 组合（Positions / P&L）与风险归因
6. 策略库与参数扫描（walk-forward）
7. 可观测性：OpenTelemetry、指标、告警

## 文档

- [架构说明](docs/architecture.md)
- [架构审计](./docs/architecture.md)
- [交付计划与团队](docs/delivery-plan.md)
- [量化系统设计](docs/design/quant-os.md)
- [数据源目录（一手优先）](docs/design/data-sources-catalog.md)
- [数据源接入与 token](docs/design/data-sources.md)
- [内置数据库与数据分发](docs/design/embedded-db.md)
- [数据库统一：全端 SQLite](docs/design/database.md)
- [A 股短线 playbook](docs/design/ashare-playbook.md)
- [市场模块](docs/design/markets.md)
- [多语言与主题](docs/design/i18n-theme.md)
- [Agent Harness](docs/design/agent-harness.md)
- [多端策略](docs/design/platforms.md)
- [开发规范](docs/conventions.md)
- [路线图](docs/roadmap.md)

---

Epoch 目前是一个可运行的基础框架与纵向切片。它的价值不在于页面数量，而在于：
当你要加第 20 个页面、第 5 个数据源、第 3 个客户端时，边界仍然清晰，类型仍然可靠。

## 免责声明

本项目用于研究与工程演示，**不构成任何投资建议**。回测与验证结果均为历史模拟，
不预示未来收益；系统不接入实盘下单，也不对任何交易结果负责。
