# 开发规范

## 总体原则

- **先改契约，再改实现**：任何跨进程对象先在 `packages/core/src/schemas.ts` 定义。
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

- 不要手改已提交的迁移；新增迁移修正。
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
- `t()` 的 key 必须存在于 `apps/web/src/lib/i18n/dictionaries/zh.ts`，英文在 `en.ts`。
  两份字典的 key 与占位符由 `dictionary.test.ts` 强制保持一致。
- 动态 key（市场、资产类别、Agent 状态）用 `label.ts` 的 helper，不要写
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
- 不 mock 数据库；PGlite 启动成本约 1 秒，值得为真实 SQL 付出。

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
pnpm lint && pnpm typecheck && pnpm test
```

CI 会重复这三步，并额外执行生产构建与 E2E。

## 环境

- 本地默认 PGlite，不要提交 `.data/`。
- 需要 Postgres 时用 `docker compose up -d`，并在 `.env` 覆盖 `DATABASE_URL`。
- `PGlite` 单进程：运行 `db:reset` 前先停掉 API。
- 生产环境 `AUTO_SEED` 必须为 `false`，`BETTER_AUTH_SECRET` 必须唯一且足够长。
