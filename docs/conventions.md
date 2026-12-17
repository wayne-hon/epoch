# 开发规范

> 依据：[`biome.json`](../biome.json) · [`tsconfig.base.json`](../tsconfig.base.json) · [`check-docs.mjs`](../scripts/check-docs.mjs) · [`check-docs.test.mjs`](../scripts/check-docs.test.mjs) · [`package.json`](../package.json) · [浏览器配置](../apps/web/playwright.config.ts) · [会话验收](../apps/web/e2e/agent.spec.ts) · [跨日回归](../apps/api/src/automations/auction-flow.test.ts)

## 接手 Agent 开发

从[本地演示](../README.md#新同事上手)开始。先在工作分支上复现问题，再改代码。读根目录 [AGENTS.md](../AGENTS.md)；修改 Web 前再读 [Web 约定](../apps/web/AGENTS.md)。不要只凭页面文案猜测后端行为。

| 要改什么              | 先读哪里                                                                                                                                                           | 评审时重点检查                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 模式、SKILL、工具开关 | [预设与提示词](../apps/api/src/agent/presets.ts) → [能力依赖](../packages/agent/src/capabilities.ts) → [工具装配](../apps/api/src/agent/tools.ts)                  | 区分内置默认与用户覆盖。SKILL 描述判断方法，工具负责取数和计算，服务端执行授权；改提示词不能替代参数校验。                                            |
| 预案池与竞价          | [初筛](../apps/api/src/agent/prior-sample.ts) → [精筛](../apps/api/src/agent/focus-selection.ts) → [定向采集](../apps/api/src/agent/opening-focus.ts)              | 只用截止前可得数据；缺数保留原分母。不能把收盘补数当盘前已知，也不能把池内宽度说成全市场宽度。                                                        |
| 调度与持续复盘        | [会话绑定](../apps/api/src/automations/binding.ts) → [竞价流程](../apps/api/src/automations/auction-flow.ts) → [跨日核验](../apps/api/src/automations/handoff.ts)  | 普通定时按 API 进程本地时间，竞价按上海交易日。覆盖休市、重复触发、忙碌、断线、重启和换绑；详见[订阅规则](subsystems/agent-automations.md#竞价订阅)。 |
| 会话历史和研究结果    | [会话服务](../apps/api/src/agent/service.ts) → [消息仓储](../packages/db/src/repositories/agent.ts) → [前端报告](../apps/web/src/components/agent/report-view.tsx) | 压缩后仍可回看、预算不清零；本人会话经验不等于公共知识。测试跨账号拒绝、归档暂停和删除级联。                                                          |

**第一个回归练习**：在仓库根执行下列命令。第一组覆盖模拟时钟下的盘前准备、只重试缺失标的和次日复用会话；第二组检查工具取数、预案边界与压缩后的用量。测试使用夹具和隔离库，不需要启动页面、等待交易时段或消耗真实模型余额。

```bash
pnpm --filter @epoch/api test src/automations/service.test.ts src/automations/auction-flow.test.ts
pnpm --filter @epoch/api test src/agent/short-term.test.ts src/agent/short-plan.test.ts src/agent/budget-service.test.ts
```

读测试时先找三个断言：同一天触发两次是否只启动一次、缺一只股票是否只补这一只、次日是否仍只有一个会话。修改这些规则时应同时说明[研究假设](business/short-term-expectations.md)和工程行为各自改变了什么。模拟通过不代表真实供应商会在 09:25 准时发布。

## 总体原则

- **先改契约，再改实现**：跨进程对象在所属模块定义一次。市场类型放 `core`，Agent 报告与工作区协议放 `agent`。
- **依赖单向**：`web → api → core/db`，禁止反向导入。
- **纯函数优先**：能放进 `core` 的逻辑不要放进路由或组件。
- **显式优于魔法**：列名、错误码、缓存 key 都写清楚。

## TypeScript

- `strict: true`、`noUncheckedIndexedAccess: true`、`verbatimModuleSyntax: true`。
- 类型导入必须写 `import type`。
- 公共函数标注返回类型；局部变量依赖推断。
- 不用 `enum`，用 `as const` 数组 + `z.enum`。
- 索引访问可能为空时，用 `!` 前先确认不变量（例如测试夹具），生产代码优先显式检查。
- 不为"以后可能用到"加抽象；但跨模块的 seam（provider、cache、strategy）值得保留。

## 命名

| 对象       | 约定                  | 示例                      |
| ---------- | --------------------- | ------------------------- |
| 文件       | kebab-case            | `watchlist-table.tsx`     |
| 组件       | PascalCase            | `PriceChart`              |
| 函数       | camelCase，动词开头   | `getCandleSeries`         |
| Zod schema | PascalCase + `Schema` | `InstrumentSummarySchema` |
| 数据库表   | 复数 snake_case       | `watchlist_items`         |
| 缓存 key   | `域:对象`             | `market:summaries`        |
| 错误码     | SCREAMING_SNAKE       | `VALIDATION_ERROR`        |

## API

- 路由文件只做三件事：校验输入、调用服务、返回 JSON；不写 SQL。
- 每个 `register*` 函数保持泛型 `<S extends Schema, B extends string>`，
  否则组合后的 `AppType` 会丢失之前的路由。
- 成功响应直接返回领域对象（不再套 `data`），错误统一 `{ error: {...} }`。
- 新增状态码时同时补 `responses`，OpenAPI 与客户端联合类型都会受益。
- 所有 handler 必须有明确的 `return c.json(payload, status)`。

## 数据库

- 只允许 `repositories/` 直接使用 Drizzle 或原生 SQL。
- 写查询优先使用索引列；`candles` 的访问模式是 `(instrument_id, interval, ts)`。
- 迁移流程：

  ```bash
  # 修改 schema 后
  pnpm db:generate     # 生成 SQL，检查 diff
  pnpm db:migrate      # 应用到当前 DATABASE_URL
  ```

- 不要手改已提交的迁移；新增迁移修正。先确认当前终端的 `DATABASE_URL` 指向开发库，尤其不要在另一个未设置变量的终端执行迁移。`db:reset` 不是修复缺表的办法。
- 种子数据必须幂等：`ON CONFLICT` 或先判空。
- 时间统一 UTC；展示层再做本地化。

## 前端

- 数据请求集中在 `lib/queries.ts`，组件不直接拼 URL。
- 需要交互的组件加 `"use client"`；纯展示组件保持 Server Component 友好。
- 样式只用设计 token 对应的类：`bg-background`、`bg-surface`、`text-muted`、
  `text-up`、`text-down`、`text-accent`、`border-border`。不要写死十六进制颜色。
  浅色/深色主题通过 `html[data-theme]` 覆盖同一组 token，组件不需要感知主题。
- 金额、百分比、成交量统一用 `@epoch/core` 的格式化函数，避免各页面口径不一致。
- 表格中的数字加 `num` 类（等宽 + tabular-nums），保证纵向对齐。
- 可点击行必须同时提供可聚焦的链接或键盘处理。
- 新页面至少包含：`metadata`、loading 骨架、error 状态、空状态。

### 文案与本地化

- 所有面向用户的文案都走 `useI18n().t(key)`；不要在组件里写死中英文。
- 在 `apps/web/src/lib/i18n/dictionaries/zh/` 与 `en/` 的对应领域文件维护 `t()` 的 key，不要改兼容转出入口。
  两份字典的 key 与占位符由 `dictionary.test.ts` 强制保持一致。
- 动态 key（市场、资产类别、Agent 状态）用 `labels.ts` 的 helper，不要写
  ``t(`market.${id}` as TranslationKey)``。
- 服务端需要文案时用 `getServerLocale()` + `getDictionary()`，
  这样 `metadata`、`lang` 和首屏 HTML 与客户端一致。
- 日期、数字用 `formatDate` / `formatNumber`，不要直接 `toLocaleString("en-US")`。

### 主题与偏好

- 主题和语言都存在 cookie（`epoch.theme` / `epoch.locale`），刷新后保持。
- 首屏前由 `themeInitScript` 设置 `data-theme`，避免闪白；不要移除内联脚本。
- 新增偏好项时：`config.ts` 定义类型与默认值 → provider 读写 cookie →
  `preferences-menu.tsx` 增加控件 → E2E 覆盖一次切换与刷新。

### 页面组织

- 路由文件只做 `metadata` + 渲染一个 feature 组件，不写数据逻辑。
- 组件按领域分目录：`components/<domain>/`，通用原语放 `components/ui/`。
- 跨页面复用的展示组件优先做成纯展示 + props，数据获取留在页面级组件。
- 新增交互较多的页面时，把状态收敛在一个顶层组件里，子组件尽量无状态。

## 测试

- 新增指标/回测逻辑：必须补 `core` 单测，覆盖常数序列、单调序列、样本不足。
- 新增路由：补 `apps/api/src/app.test.ts` 风格的内存数据库集成测试。
- 新增纯函数/配置（字典、标签、主题解析）：补 `apps/web/src/**/*.test.ts`。
- 新增关键页面：补 `apps/web/e2e/`，断言标题、数据行、无 console error。
- E2E 默认在 `beforeEach` 里 `pinPreferences(context)`，避免语言/主题影响断言。
- 数据库集成测试使用隔离的内存 SQLite 和真实迁移，不依赖开发者的行情库。

### 浏览器测试隔离

Playwright 会注册账号并写入会话、任务等数据，默认**复用** 3000/4000 上已有的 Web 和 API。不要对正式服务执行 `pnpm e2e`。建议在独立副本中使用新库 `.data/epoch-e2e.sqlite`，保留[演示配置](../README.md#新同事上手)的模拟模型与关闭调度设置，不带密钥。

若默认端口已有服务，可在隔离副本按以下方式启动。每个终端从仓库根执行，先确认示例端口空闲。

```powershell
# A：先设置项目首页终端 A 的演示变量，改用以下库与端口，再启动 API
$env:DATABASE_URL = 'sqlite://.data/epoch-e2e.sqlite'
$env:API_PORT = '4109'
$env:API_URL = 'http://localhost:4109'
$env:BETTER_AUTH_URL = $env:API_URL
$env:WEB_ORIGIN = 'http://localhost:3109'
pnpm --filter @epoch/api start
```

```powershell
# B：前端必须指向测试 API；仅改测试脚本中的地址不会改变浏览器请求
$env:NEXT_PUBLIC_API_URL = 'http://localhost:4109'
pnpm --filter @epoch/web exec next dev --port 3109
```

```powershell
# C：设置自定义地址后 Playwright 不再代启服务
$env:PLAYWRIGHT_BASE_URL = 'http://localhost:3109'
$env:PLAYWRIGHT_API_URL = 'http://localhost:4109'
Invoke-RestMethod http://localhost:4109/health
pnpm --filter @epoch/web exec playwright install chromium
pnpm e2e
```

已有 Edge 时可用 `$env:PLAYWRIGHT_CHANNEL = 'msedge'` 替代安装 Chromium 的步骤。结束后分别停止 A、B；截图与跟踪文件只留在测试环境，分享前脱敏。

## 提交与评审

建议的提交前缀：

```text
feat(web): add screener sorting
fix(api): return 422 when history is too short
chore(db): add candles covering index
docs: document provider seam
```

提交前跑：

```bash
pnpm verify
```

`verify` 包含 lint、类型检查和单元/集成测试，不包含生产构建和浏览器测试。提交评审时写清改动入口、如何复现、实际跑过的检查和未验证边界；有数据变更时附迁移与回滚方案。发布前按[发布检查](release-checklist.md)验收。

## 扩展与验证

- 新指标先在 [核心计算](../packages/core/src/indicators) 实现纯函数，覆盖预热期、空序列和常数序列，再接入 [指标服务](../apps/api/src/services/indicators.ts)。
- 新路由在 [应用入口](../apps/api/src/app.ts) 组合；新 Agent 工具遵循 [工具契约](subsystems/agent-harness.md#新增工具与报告)。

- 行为变化同时更新对应主题和回归测试，提交前看 [知识库维护流程](README.md#怎样保持准确)。新接口同时维护中英文契约，见 [接口本地化](subsystems/api-i18n.md)。
- 开发默认 SQLite；不要提交 `.data/`、`.epoch/` 或本地密钥。部署边界见 [发布检查](release-checklist.md)。
