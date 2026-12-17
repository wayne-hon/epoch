# 多端设计（Web / 桌面 / 移动）

> 依据：[`platforms`](../../platforms) · [`platform.ts`](../../apps/web/src/lib/platform.ts)

## 结论 / 契约

一份业务代码，三种壳：UI、领域逻辑、Agent 与验证引擎全部复用，只在「壳」上做差异。

| 端  | 技术        | 内容来源             | 目标交付物                                             |
| --- | ----------- | -------------------- | ------------------------------------------------------ |
| Web | Next.js 16  | 服务端渲染           | 部署到任意 Node 主机 / 容器                            |
| EXE | Tauri 2     | 加载部署好的 Web URL | Windows `.msi` / `.exe`（约 10–20MB，用系统 WebView2） |
| APK | Capacitor 7 | 加载部署好的 Web URL | Android `.apk` / `.aab`                                |

表中「目标交付物」是目标形态；仓库交付物是远程 URL 壳的可构建骨架与文档，不是安装包（见「边界与非目标」）。

### 共享内核与平台适配层

行情表、验证报告、Agent 会话的复杂度已经很高，复制三份必然发散，最终三端行为不一致。因此：

- **业务代码只有一份**：`apps/web`。UI、领域逻辑、Agent、验证引擎全部复用。
- **壳只负责**：窗口、托盘、快捷键、文件导出、推送、生物识别、安全区、自动更新。
- **能力探测而不是平台判断**：业务代码问「有没有这个能力」，不问「是哪个端」；
  **不允许组件里出现 `if (isAndroid)`**。

### 壳的运行形态

壳启动后加载**远程** Web 应用（`apps/web`，服务端渲染），页面、API、鉴权都在服务器上。
包里只有一张**占位入口页**（`platforms/desktop/web-dist/index.html`、
`platforms/mobile/web-dist/index.html`）：让打包器有 `index.html` 可嵌入 / 可同步，
并把窗口或 WebView 指向部署地址，不含任何业务代码。

### 目录

```text
platforms/
├─ desktop/            # Tauri 2 壳（不在 pnpm workspace 内，按需安装）
│  ├─ package.json
│  ├─ README.md        # 加载顺序、打包命令、原生能力清单、签名
│  ├─ web-dist/
│  │  └─ index.html    # 内置入口占位页：meta refresh 到 Web 地址
│  └─ src-tauri/
│     ├─ Cargo.toml
│     ├─ tauri.conf.json   # frontendDist=../web-dist，窗口 url=index.html
│     ├─ build.rs
│     ├─ capabilities/
│     │  ├─ default.json   # 内置入口页（tauri://localhost）的最小权限集
│     │  └─ remote.json    # 远程 Web 页面（remote.urls）的最小权限集
│     ├─ icons/
│     │  └─ icon.ico       # 占位图标（多尺寸，非最终品牌稿）
│     └─ src/main.rs
└─ mobile/             # Capacitor 7 壳
   ├─ package.json
   ├─ capacitor.config.ts
   ├─ web-dist/
   │  └─ index.html    # webDir 占位页（远程模式下不显示）
   └─ README.md        # Android 变量、远程模式限制、签名、构建命令
```

`platforms/` 不在 `pnpm-workspace.yaml` 的 `apps/*` / `packages/*` 匹配范围内，
因此不会拖慢常规安装与 CI；需要打包时再单独 `npm install`。

## 规则与不变量

### 能力矩阵

`apps/web/src/lib/platform.ts` 导出：

- `capabilities`：`{ platform, isNative, hasShare, hasFileExport, hasNotifications }`
- `safeArea()`：读取 CSS `--safe-*`，返回 `{ top, right, bottom, left }`（px）
- `goBack(fallback?)`：移动端优先 `history.back()`，返回是否已处理
- `isMobile()`：`platform` 是否为 `android` / `ios`

探测优先级：先看原生桥（`window.__TAURI__` → desktop；`window.Capacitor.isNativePlatform()`
→ `getPlatform()`），没有桥再看 `navigator.userAgent`。**服务端一律返回 web 档案**；
`layout.tsx` 里 SSR 输出 `data-platform="web"`，`platformInitScript` 在首帧前改写成真实值，
所以业务代码只应在 effect / 事件回调里读 `capabilities`，不要在 SSR 的 JSX 里分支。

| capability         | Web                                         | EXE（Tauri 2）                                  | APK（Android）                                      | iOS（预留）                         |
| ------------------ | ------------------------------------------- | ----------------------------------------------- | --------------------------------------------------- | ----------------------------------- |
| `platform`         | `"web"`                                     | `"desktop"`                                     | `"android"`                                         | `"ios"`                             |
| `isNative`         | `false`                                     | `true`                                          | `true`                                              | `true`                              |
| `hasShare`         | Web Share 可用则为 `true`（Chrome/Android） | `false`                                         | `true`（`@capacitor/share` 分享面板）               | `true`（构建 iOS 工程后同 Android） |
| `hasFileExport`    | `true`（Blob / `<a download>`）             | `false`，接入 `dialog`/`fs` 插件后自动为 `true` | `true`（通过分享面板导出）                          | `true`                              |
| `hasNotifications` | `Notification` API 存在则为 `true`          | `false`，接入 `notification` 插件后为 `true`    | `false`，接入 FCM / local-notifications 后为 `true` | `false`（同上）                     |

矩阵取值来自运行时**实际探测**：桌面壳只授予 `core:default`——本地入口页走
`src-tauri/capabilities/default.json`，远程 Web 页面走 `src-tauri/capabilities/remote.json`
（`remote.urls` 白名单，远程 URL 模式下 IPC 的必要条件，缺了它 `window.__TAURI__` 不存在，
壳内页面会退回 `platform: "web"`）；文件/通知/更新插件未接入，所以对应布尔值为 `false`。
接插件时改三处（`Cargo.toml` + `.plugin()` + capability 权限），`capabilities` 会自动变 `true`，
业务代码无需改判断逻辑。

### 安全区与手势

`globals.css` 定义 `--safe-top/right/bottom/left: env(safe-area-inset-*, 0px)`，
`.page-shell` 用 `max(gutter, var(--safe-*))` 保留原有栅格；`env()` 在桌面解析为 `0px`，
因此桌面视觉不受影响。`html` 增加 `overscroll-behavior-y: contain`，避免 WebView 下拉刷新
或滚动链传到原生层。

| 能力     | 桌面（Tauri） | 移动（Capacitor）       | 业务代码落点                                 |
| -------- | ------------- | ----------------------- | -------------------------------------------- |
| 安全区   | 无需          | `viewport-fit=cover`    | 全局 CSS `env(safe-area-inset-*)`            |
| 返回手势 | 无需          | Android back → 路由回退 | `lib/platform.ts#goBack`                     |
| 导出报告 | 文件对话框    | 分享面板                | 待建 `lib/export.ts`（抽象在 capability 后） |
| 通知     | 系统通知      | 推送（FCM）             | 待建 `lib/notify.ts`（抽象在 capability 后） |
| 自动更新 | Tauri updater | 应用商店                | 壳内处理                                     |
| 离线缓存 | SQLite / 文件 | SQLite                  | 待建 `lib/cache.ts`                          |

### 安全边界

- 桌面壳**不内置**任何密钥；模型与行情凭证仍由 API 持有。
- 移动端启用 `server.allowNavigation` 白名单，禁止跳转到任意站点。
- 桌面远程页只在 `capabilities/remote.json` 的 `remote.urls` 白名单内才拿到 IPC；该白名单必须收窄到
  自有部署域名，**不要用通配符主机**（等于把核心 IPC 交给任意 https 站点）。
- 三端共用同一套 CSP 与 CORS 配置，桌面/移动不额外放宽。桌面 `app.security.csp` 目前为 `null`
  （部署域名未定，注入会牵连远程页）；确定域名后必须配置 CSP。
- 远程壳必须联网；Web 与 API 必须同站（cookie 认证与 SSE 依赖同站）。
- 打包产物不包含 `.env`；构建时通过环境变量注入。

### 桌面构建

前置：Rust（`rustup`，Tauri 2 要求 stable ≥ 1.77）、WebView2（Windows 11 自带，Windows 10 需
Evergreen Runtime）、已部署的 Web 地址或本地 `pnpm dev`。首次 `tauri build` 还需联网下载
WiX Toolset（msi）与 NSIS（exe），缺任一项构建失败。

```bash
cd platforms/desktop
npm install
npm run dev          # 窗口先打开内置占位页 web-dist/index.html，再跳到 http://localhost:3000
npm run build        # 产出 src-tauri/target/release/bundle/（msi + nsis）
```

加载顺序：`tauri.conf.json` 的 `build.frontendDist` 指向 `../web-dist`（随包嵌入），
`app.windows[0].url` 是 `index.html`，占位页的 meta refresh 默认跳 `http://localhost:3000`。
换部署地址要同步改 `web-dist/index.html` 一行与 `capabilities/remote.json`（否则远程页拿不到 IPC）。
打包命令、产物路径、原生能力清单与签名注意事项见
[`platforms/desktop/README.md`](../../platforms/desktop/README.md)。

### 移动构建

前置：Android Studio / SDK（Platform 35 / Build-Tools 35）、JDK 17。

```bash
cd platforms/mobile
npm install
npx cap add android      # 需要 webDir 已存在：web-dist/index.html 已提交；会生成 android/
npx cap sync android
npx cap open android     # 在 Android Studio 里签名并打包
```

`capacitor.config.ts` 的 `server.url` 默认 `http://10.0.2.2:3000`（模拟器访问宿主机），来源是
`EPOCH_WEB_URL`；`webDir` 是 `web-dist`（占位页，不是静态导出）；`cleartext` 由 URL 协议推导
（`https://` → `false`），`allowNavigation` 自动包含 `EPOCH_WEB_URL` 的 hostname。Android 变量、
远程模式限制、Gradle/SDK 前置与签名流程见
[`platforms/mobile/README.md`](../../platforms/mobile/README.md)。

### 选型说明

**桌面为什么是 Tauri 而不是 Electron**：

|          | Tauri 2            | Electron            |
| -------- | ------------------ | ------------------- |
| 安装包   | ~10–20MB           | ~120–180MB          |
| 常驻内存 | 低（系统 WebView） | 高（自带 Chromium） |
| 需要     | Rust 工具链        | Node 即可           |

代价是构建需要 Rust。因此**桌面构建是可选能力**：日常 `pnpm dev` 完全不依赖它。

**移动端为什么用远程 URL 模式**：Next.js 的 App Router 使用 `cookies()` 做语言/主题/鉴权，
属于动态渲染，无法 `output: "export"`。Capacitor 的 `server.url` 模式直接加载线上/局域网地址，
避免维护第二套静态构建。

## 边界与非目标

**本阶段不承诺安装包。** 仓库只有「远程 URL 壳」的可构建骨架，不产出可安装的
`.msi` / `.exe` / `.apk` / `.aab`，也不在仓库内执行 Rust 或 Android/Gradle 构建。
对外只能承诺「Web 可用 + 壳的配置与文档可交付」，不能承诺「下载即用」。

产出安装包还缺的前提（按依赖顺序）：

1. **Rust 工具链**：`rustup update stable`（Tauri 2 文档要求 ≥ 1.77，较新的 2.x 版本 MSRV 可能更高）；
   Windows WebView2；首次构建联网下载 WiX 与 NSIS。
2. **正式图标**：`platforms/desktop/src-tauri/icons/icon.ico` 是脚本生成的**占位图**（多尺寸、
   可被 Windows 打包器接受，但不是品牌稿），替换用 `npx tauri icon path/to/logo.png`；
   Android 图标要等 `android/` 生成后用 `@capacitor/assets` 生成。仓库没有品牌图源。
3. **真实部署地址**：两个壳默认指向本地开发地址（桌面 `http://localhost:3000`、
   移动 `http://10.0.2.2:3000`），终端用户机器上没有这些服务。改部署地址要同步：
   `web-dist/index.html` 的跳转 URL、Tauri `capabilities/remote.json` 的 `remote.urls`、
   Capacitor 的 `server.url`（`EPOCH_WEB_URL`）与 `allowNavigation` 白名单。
4. **签名**：Windows 需要 Authenticode 证书（否则 SmartScreen 拦截），Android 需要 keystore 与
   `android/key.properties`（不入库）。流程写在两个 README 里，证书、密钥与版本号策略需在发布前确定。
5. **Android 原生工程**：`npx cap add android` 生成的 `android/` 未入库；生成后要定
   `applicationId`、`versionCode`、图标、`networkSecurityConfig`，并先给根 `.gitignore` 补规则
   （`local.properties`、`*.keystore` 等不能提交）。
6. **商店前提**：Google Play 对「仅 WebView」应用有拒审风险，需在发布前评估。

非目标：

- 离线安装包、应用商店元数据与上架流程（属于发布侧，不在仓库内完成）；
- 离线优先架构（若要做，需评估两条路径：为移动端单独静态导出并用客户端取数，或做成
  「原生渲染 + API 客户端」，共享 `@epoch/core` 与 `@epoch/quant` 而不是共享 DOM）；
- 原生插件深度接入（`dialog` / `fs` / `notification` / `updater` 均未接入）、Tauri 自动更新与
  商店更新；
- iOS 工程（能力矩阵中为预留位）。
