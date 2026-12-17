# API 双语：错误文案、说明文案、`/docs` 与 OpenAPI

> 依据：[`i18n.ts`](../../apps/api/src/lib/i18n.ts) · [`openapi-messages.ts`](../../apps/api/src/lib/openapi-messages.ts) · [`api-i18n.test.ts`](../../apps/api/src/lib/__tests__/api-i18n.test.ts)

## 结论 / 契约

- 语言是**请求级**属性，只支持 `zh`（默认）与 `en`；不落库、不跨设备同步，也不进入业务数据。
- 机器可读的 `code` 是契约，**任何语言下都不变**；只有 `message` 会随语言变化。
  错误响应形状保持 `{ error: { code, message, details?, requestId } }`。
- 错误响应、`/docs`、`/openapi.json` 三处共用同一个协商函数 `resolveLocale(c)`，因此同一个请求里它们不会出现语言不一致。
- 响应里的**说明文案**（`note`、`warnings[]`、`method.caveats[]`）同样按 locale 输出 zh/en：服务层用语义 key + `t(locale, key, params)` 生成，路由把 `resolveLocale(c)` 显式传下去。响应契约不变（仍是 `string[]` / `string`），只是文案语言随请求变化。
- 英文是**源语言**：路由契约里的 summary/description、错误调用点传入的 message、服务层 key 表的 `en` 都是英文原文；中文来自独立的覆盖表。缺翻译时回退原文，而不是回退成空字符串或通用占位。

## 语言协商

优先级从高到低：

| 顺序 | 来源                   | 说明                                                                                                                               |
| ---- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `?lang=zh\|en`         | 显式参数，深链、API 客户端使用；非法值被忽略而不是报错。                                                                           |
| 2    | `cookie: epoch.locale` | 与 Web 外壳共用偏好，见 [多语言与主题](../design/i18n-theme.md)。浏览器切换界面语言后，错误、`/docs`、`/openapi.json` 会一起切换。 |
| 3    | `Accept-Language`      | 按 `q` 值排序后取第一个受支持的语言；`zh` / `zh-CN` / `zh-Hant` 等前缀都归一到 `zh`，`en-*` 归一到 `en`，`*` 与未知语言跳过。      |
| 4    | 默认                   | `zh`。                                                                                                                             |

规则与不变量：

- 非法 `?lang=`（例如 `ja`、空串）**不会**让请求失败：继续看 cookie，再看 header，最后回默认值。
- 协商是纯函数 `negotiateLocale({ query, cookie, acceptLanguage })`；`resolveLocale(c)` 只负责从 Hono context 取这三个来源。两者都有单元测试。
- cookie 名 `epoch.locale` 与 Web 外壳一致；不要在 API 侧另造 cookie。

## 错误文案本地化

错误文案的落点是 `app.ts`；服务层不读请求上下文，locale 只作为显式参数用于下面的说明文案：

| 位置                       | 处理                                                       |
| -------------------------- | ---------------------------------------------------------- |
| OpenAPI `defaultHook`      | 校验失败 → `VALIDATION_ERROR` 的本地化文案。               |
| `notFound`                 | 未匹配路由 → `NOT_FOUND`，`{detail}` 为 `METHOD path`。    |
| `onError`：`HTTPException` | 400 → `VALIDATION_ERROR`，其余 → `HTTP_ERROR`。            |
| `onError`：`HttpError`     | 按 `error.code` 从文案表取；`details` 原样返回并用于插值。 |
| `onError`：其他异常        | 500 兜底 `INTERNAL_SERVER_ERROR`，不泄漏堆栈。             |

文案表在 `messages.ts`，结构是 **key = code**：

```ts
export const ERROR_MESSAGES: Record<string, ErrorMessageTemplate> = {
  BUDGET_EXCEEDED: {
    zh: "本次会话的 token 预算已用尽：已使用 {used}/{limit}，剩余 {remaining}，本次请求 {requested}。……",
    en: "Token budget exhausted for this session: {used} of {limit} tokens used (remaining {remaining}, requested {requested}).……",
  },
};
```

插值规则：

- 占位符只支持 `{name}`；值来自 `HttpError.details`（以及 HTTP 层显式传入的少量参数，例如未匹配路由的 `detail`）。
- 占位符在所选语言里没有对应值时，**整条消息回退调用点原文**（不会输出半渲染的字符串）。
- 表里没有的 code 一律回退调用点原文：未知/局部错误也必须可读，不能被压成通用文案。

当前覆盖的 code（19 个，错误响应保持 code 不变）：

```text
UNAUTHORIZED, FORBIDDEN, FORBIDDEN_ROLE, NOT_FOUND, BAD_REQUEST,
UNPROCESSABLE_ENTITY, VALIDATION_ERROR, HTTP_ERROR, RATE_LIMITED,
BUDGET_EXCEEDED, PROBE_IN_PROGRESS,
UNSUPPORTED_MARKET, UNKNOWN_MARKET, AGENT_IDLE, AGENT_BUSY,
AGENT_DISABLED, AGENT_TEAM_NOT_CONFIGURED, INTERNAL_SERVER_ERROR
```

`keepDetail: true` 的 code（`NOT_FOUND` / `BAD_REQUEST` / `UNPROCESSABLE_ENTITY`）表示调用点 message 里带有请求级数据（标的代码、失败原因、前置条件）。本地化模板以 `{detail}` 结尾，把这段数据原样保留：**标识符与原因是数据，不翻译**。

- `NOT_FOUND` 示例：`请求的资源不存在：Unknown instrument "NOPE"`。前半句是本地化文案，后半句是调用点数据。
- 上游数据源错误（`UPSTREAM_*`、`ENDPOINT_*`、`INVALID_PARAMS`、`INVALID_REQUEST`）刻意不建条目：这些 message 是供应商/接口层的诊断数据，回退原文比泛化翻译更有用。

## 说明文案本地化

服务层显式接收 `locale`，使用 `NOTE_MESSAGES` 中的语义键生成说明。例如 `validation.datasourceDegraded` 使用 `primary` 与 `usedId` 解释实际来源。客户端依据结构化字段判断逻辑，不解析本地化文案。

## OpenAPI 本地化

英文来自路由契约本身（`createRoute({ summary, description })`），中文覆盖表在 `openapi-messages.ts`，**以 `operationId` 为键**：

```ts
operations: {
  getHealth: { summary: "存活状态与依赖健康检查" },
}
```

生成流程：

1. `app.ts` 用与之前相同的 `openapi` / `info` / `servers` / `tags` 配置调用 `app.getOpenAPI31Document(config)`；
2. 按请求 locale 调 `localizeOpenApiDocument(document, locale)`：
   - `en`：原样返回（英文就是源语言）；
   - `zh`：克隆后改写 `info.title` / `info.description`、`tags[].description`，以及每个 operation 的 `summary` / `description`；
3. `c.json(...)` 返回，`/openapi.json` 的路径与 OpenAPI 3.1 契约保持不变。

约束与回退：

- 没有覆盖条目的 operation 保留英文 summary/description——新增路由不会因为漏翻译而 500 或丢字段。
- `operationId` 是翻译键：重命名 `operationId` 等于放弃旧翻译，需要同步改表；移动 path/method 不影响。
- 中文 overlay 只覆盖 `summary` 与（有英文 description 的）`description`；schema、字段名、示例、`operationId` 永远不翻译。
- 覆盖范围由中英文 OpenAPI 契约测试逐个操作校验。

## `/docs`

`GET /docs?lang=zh|en` 返回 Scalar 页面（`@scalar/hono-api-reference`）：

- `spec.url` 携带 `?lang=`，页面拉取的正是同一语言版本的 `/openapi.json`；
- `pageTitle` 按语言取 `Epoch API 参考（中文）` / `Epoch API Reference`；
- **intro 由 OpenAPI 的 `info.description` 提供**，因此随 spec 一起本地化，不需要在页面里另写一份；
- `localization.locale` 交给 Scalar 翻译其自带 UI（搜索、Test Request 等）；
- 页面渲染后再注入语言切换条（`#epoch-docs-locale`，固定右上角）与 `<html lang>` / `hreflang` alternates：Scalar 没有任意 body HTML 插槽，注入比依赖其内部组件树更稳；
- 切换链接固定为 `/docs?lang=zh` 与 `/docs?lang=en`，当前语言带 `aria-current="page"` 与 `data-active="true"`。站点链接（Web 外壳里的 `/docs`）不传 `lang` 时按上面的优先级协商。

## 维护规则

新增一条 error code：

1. 在 `messages.ts` 的 `ERROR_MESSAGES` 同时加 `zh` 与 `en`，两者都不能为空；
2. 两种语言的 `{placeholder}` 集合必须一致，值来源写进 `details`；
3. 只有 message 带请求级数据时才用 `keepDetail`，模板以 `{detail}` 结尾；
4. 跑 `pnpm --filter @epoch/api test`，本地化用例与既有契约测试都必须绿。

新增一条 note / warning / caveat key：

1. 在 `messages.ts` 的 `NOTE_MESSAGES` 加语义 key（`<domain>.<subject>.<situation>`，如 `validation.asof.noSnapshot`），同时写 `zh` 与 `en`；
2. 两种语言的 `{placeholder}` 集合必须一致，params 由服务层在调用处显式传入；`i18n.test.ts` 会遍历全表强制这两条；
3. 服务函数在末尾加/复用 `locale: Locale = "zh"` 参数，用 `t(locale, key, params)` 生成文案；**不要**在服务层读 Hono context，也不要翻译 params 里的数据；
4. 路由把 `resolveLocale(c)` 传进去；如果该 note 是持久化字段（如 `portfolio_snapshots.note`），保持英文源文，只本地化响应里的 `warnings`；
5. 更新本节覆盖表（前缀 + 条数），跑 `pnpm --filter @epoch/api typecheck / test` 与 `pnpm docs:check`。

新增一个 operation：

1. 在 `openapi-messages.ts` 的 `OPENAPI_ZH.operations` 加 `operationId` 键与中文 `summary`；
2. 若契约里有英文 `description`，同时加中文 `description`；
3. 新增 tag 时，在 `OPENAPI_TAG_ORDER` 与 `OPENAPI_EN.tags` / `OPENAPI_ZH.tags` 同步登记。

`apps/api/src/lib/__tests__/api-i18n.test.ts` 会遍历生成后的 spec：任何缺中文 summary/description 的 operation 都会让测试失败；`i18n.test.ts` 覆盖协商 6 种组合、未知 code 回退、占位符缺失回退、`NOTE_MESSAGES` 的 zh/en 占位符对齐与 OpenAPI overlay 的缺省回退。

## 边界与非目标

- 常规错误（`HttpError`、`HTTPException`、OpenAPI 校验失败、未匹配路由）的本地化落点是 `app.ts`。少数路由模块为限流**直接构造**了 429 响应（不走 `onError`），它们仍使用调用点原文；要纳入本地化需改为抛 `HttpError`，这是后续可选改造。
- **说明文案按 locale 本地化**：API 响应里的 `note`、`warnings[]`、`method.caveats[]` 由服务层 key 化（`NOTE_MESSAGES` + `t(locale, key, params)`），默认 `zh`、可切 `en`；响应契约不变。持久化字段（`portfolio_snapshots.note`）与成交回放的英文诊断 message 不随请求语言变化。
- **数据不翻译**：行情/分时 note、公告、供应商返回的文本、上游 `notice`、标的名称、`params` 里的代码与数值、错误 `details` 都是数据，按原样透出。API 只翻译「可读文案模板」。
- **第三方 webhook 不翻译**：出站 webhook / 通知载荷是外部系统的契约，语言由接收方决定；本机制只作用于 HTTP 响应。
- 服务层抛出的 `HttpError.message` 保持英文源文（错误文案仍在 `app.ts` 按 code 本地化）；服务层不读请求上下文，`locale` 是显式参数，只用于 note/warnings 模板。
- 不翻译 `code`、字段名、schema、`operationId`、代码示例；不做 RTL，不引入 ICU MessageFormat（只有 `{name}` 字符串插值，无复数/选择语法）。
- 只支持 `zh` / `en`；新增语言需要同时扩展 `LOCALES`、错误表、`NOTE_MESSAGES`、OpenAPI overlay 与 `/docs` 标题，并补协商测试。
