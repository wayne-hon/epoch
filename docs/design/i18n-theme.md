# 多语言与主题

> 依据：[`i18n`](../../apps/web/src/lib/i18n) · [`theme`](../../apps/web/src/lib/theme) · [`globals.css`](../../apps/web/src/app/globals.css) · [`preferences.spec.ts`](../../apps/web/e2e/preferences.spec.ts)

## 结论 / 契约

语言与主题两个偏好走同一条路径：**cookie → 服务端读取 → 首屏 HTML → Provider 接管**。
没有客户端探测，因此不会出现闪白，也不存在 `localStorage` 与服务端渲染不一致的问题。

```text
用户切换
   │  writeCookie("epoch.locale", "en")
   ▼
cookie ──▶ app/layout.tsx (Server Component)
   │        getServerLocale() / getServerTheme()
   │        getDictionary(locale) → <html lang> + metadata
   ▼
<Providers initialLocale initialTheme>
   ├─ ThemeProvider   设置 data-theme / color-scheme
   ├─ I18nProvider    提供 t / formatDate / formatNumber / setLocale
   └─ QueryClientProvider
```

`themeInitScript` 在 `<head>` 中同步执行，先于 React 渲染，因此深色用户不会看到一帧白屏。

## 规则与不变量

### 文件结构

```text
apps/web/src/lib/
├─ cookie.ts                 # 唯一的 document.cookie 写入点
├─ i18n/
│  ├─ config.ts              # Locale、默认值、cookie 名
│  ├─ dictionary.ts          # 字典聚合 + 类型
│  ├─ dictionaries/zh/       # 中文按域拆文件，index.ts 聚合
│  ├─ dictionaries/en/       # 英文，同域同名
│  ├─ labels.ts              # 动态 key helpers、translate、localeTag
│  ├─ server.ts              # getServerLocale()
│  └─ index.tsx              # I18nProvider / useI18n
└─ theme/
   ├─ config.ts              # ThemePreference、resolveTheme、themeInitScript
   ├─ server.ts              # getServerTheme()
   └─ index.tsx              # ThemeProvider / useTheme
```

字典按**领域**拆到 `dictionaries/zh/<domain>.ts` 与 `dictionaries/en/<domain>.ts`，
`index.ts` 负责聚合；`dictionaries/zh.ts` / `en.ts` 只是兼容再导出。`zh` 是 key 的来源：
`TranslationKey` 由它推导，所以 key 只有在中文字典里声明过才合法。

### 新增一条文案

1. 在 `dictionaries/zh/<domain>.ts` 加 key 与中文；
2. 在 `dictionaries/en/<domain>.ts` 加同名 key 与英文；
3. 组件里 `const { t } = useI18n();` 后 `t("your.key")`。

`dictionary.test.ts` 强制三条不变量：

- 两种语言的 key 集合完全一致；
- 没有空字符串；
- 占位符（`{count}`、`{symbol}`…）完全一致。

服务端组件里用 `getDictionary(await getServerLocale())`，不要调用 hook——这样 `metadata`、`lang`
与首屏 HTML 保持一致。

### 新增一种语言

```ts
// config.ts
export const locales = ["zh", "en", "ja"] as const;
```

按中文的领域划分建 `dictionaries/ja/<domain>.ts`（普通对象，key 与 zh 同域文件一一对应），
再在 `dictionaries/ja/index.ts` 聚合并用 `satisfies` 封口——漏翻一个 key 是编译错误，不是运行时回退：

```ts
// dictionaries/ja/index.ts
import type { TranslationKey } from "../zh";
import { core } from "./core";

export const ja = { ...core } satisfies Record<TranslationKey, string>;
```

最后在 `dictionary.ts` 注册 `ja` 并补 `localeTag`；`dictionary.test.ts` 会再次校验 key 与占位符对齐。

### 动态 key

市场、资产类别、Agent 状态来自 API，不是编译期字面量。统一走 helper：

```ts
import { marketLabelKey, assetClassLabelKey, agentStatusKey } from "@/lib/i18n";

t(marketLabelKey(instrument.market));
t(assetClassLabelKey(instrument.assetClass));
t(agentStatusKey("ready"));
```

未知值会回退到安全文案（`market.label`、`markets.filter.all`、`agent.connecting`），
不会把 `market.sg` 直接显示给用户。工具名用 `toolLabelKey(tool, dictionary)`：字典里没有该工具时
返回 `null`，由调用方决定显示原文还是省略。

### 主题 token

- `theme`: `light` | `dark` | `system`，默认 `system`。
- `data-theme` 落在 `<html>` 上，`globals.css` 用同一组 CSS 变量覆盖；
  组件只使用 token 类，因此不需要为每种主题写条件样式。
- 图表（lightweight-charts）读 `useTheme().resolvedTheme`，在切换时重建实例，
  保证网格、坐标轴、十字线与 K 线颜色同步。
- `system` 模式监听 `prefers-color-scheme`，系统切换时实时跟随。

### 测试约束

新增页面时：

- [ ] 深色与浅色下都跑一遍 `pnpm --filter @epoch/web e2e`；
- [ ] 两种语言都检查一遍文案，不留硬编码；
- [ ] 移动端 390px 无横向溢出；
- [ ] 刷新后偏好保持；
- [ ] 无 console error。

自动化覆盖：

| 测试                  | 内容                                   |
| --------------------- | -------------------------------------- |
| `dictionary.test.ts`  | key 对齐、占位符对齐、默认 locale      |
| `settings.test.ts`    | 动态 key 回退、locale/theme 归一化     |
| `preferences.spec.ts` | 中英切换、刷新保持、深浅主题、导航翻译 |

E2E 在 `beforeEach` 里 `pinPreferences(context)`，避免语言/主题影响断言。

## 边界与非目标

- 偏好只存 cookie（`epoch.locale` / `epoch.theme`），不落库、不跨设备同步；清 cookie 即回默认值。
- 只支持 `zh` / `en` 两种语言与 `light` / `dark` / `system` 三种主题；`localeTag` 目前映射
  `zh → zh-CN`、`en → en-US`。
- 不做 RTL 布局，不接入 ICU MessageFormat / 复数规则：占位符替换由 `translate` 的 `{name}` 语法完成。
- 日期与数字必须走 `formatDate` / `formatNumber`（内部按 `localeTag` 调用 `Intl`，可传标准的
  `Intl.DateTimeFormatOptions` / `Intl.NumberFormatOptions`），不要直接写 `toLocaleString("en-US")`。
- 占位符替换只支持 `{name}` 形式的字符串插值，没有复数（plural）、选择（select）或嵌套消息语法。
