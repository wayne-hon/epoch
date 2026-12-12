# desktop — Tauri 2 壳

加载已部署的 Web 地址（或本地 `pnpm dev`），业务代码全部在 `apps/web`，这里只提供窗口与原生能力。
**本阶段不交付安装包**：配置与路径已修到可构建状态，但没有执行 Rust 构建，也没有产出 `.msi` / `.exe`。
交付边界见 [docs/design/platforms.md](../../docs/design/platforms.md#本阶段交付边界)。

## 目录

```text
platforms/desktop/
├─ package.json              # 只含 @tauri-apps/cli（不在 pnpm workspace 内，按需 npm install）
├─ web-dist/
│  └─ index.html             # 本地入口占位页：meta refresh 到 Web 地址，随包嵌入 exe
└─ src-tauri/
   ├─ Cargo.toml             # tauri 2 + serde；插件（dialog/fs/notification/updater）按需追加
   ├─ build.rs
   ├─ tauri.conf.json        # frontendDist=../web-dist、窗口、bundle 目标、withGlobalTauri
   ├─ capabilities/
   │  ├─ default.json        # 内置入口页（tauri://localhost）的最小权限集
   │  └─ remote.json         # 远程 Web 页面（remote.urls 白名单）的最小权限集
   ├─ icons/
   │  └─ icon.ico            # 占位图标（脚本生成，非最终品牌稿）
   └─ src/main.rs            # 窗口标题等壳逻辑
```

## 壳怎么加载页面

1. `build.frontendDist` = `../web-dist`：`tauri build` 把该目录嵌入 exe，Tauri 从中找 `index.html`；
2. `app.windows[0].url` = `index.html`：窗口先打开内置占位页（`tauri://localhost/index.html`）；
3. 占位页的 `<meta http-equiv="refresh">` 跳到 Web 应用，默认 `http://localhost:3000`
   （与 `pnpm --filter @epoch/web dev` 的 Web 端口一致）。

换成部署地址（二选一）：

- **推荐**：改 `web-dist/index.html` 里 meta refresh 的 URL，再重新 `npm run build`；
  同时把 `src-tauri/capabilities/remote.json` 的 `remote.urls` 改成同一个源。
- 或者：把 `tauri.conf.json` 的 `app.windows[0].url` 直接改成部署地址（此时内置占位页不再使用，
  仍然要改 `remote.json`）。

> 用 `tauri build --config xxx.json` 覆盖配置时注意：Tauri 的配置合并会整体替换数组，
> 覆盖 `app.windows` 需要写**完整的窗口对象**（`label`/`title`/尺寸/`url`），只写 `url` 会丢掉窗口配置。
> 仓库不提供覆盖配置，改 `web-dist/index.html` 一行即可，避免两份窗口定义漂移。

为什么保留本地入口页，而不是把远程地址写进 `frontendDist`：`frontendDist` 写 URL 时不会嵌入任何资源，
窗口白屏时没有本地兜底页，且远程域的 IPC（`window.__TAURI__`）仍需 `capabilities/remote.json` 显式授权。

## 前置

- Rust 工具链（`rustup update stable`；Tauri 2 文档要求 ≥ 1.77，较新的 2.x 版本 MSRV 可能更高）
- WebView2（Windows 11 自带；Windows 10 需安装 Evergreen Runtime）
- 一个可访问的 Web 地址：本地 `pnpm --filter @epoch/web dev`（默认 `http://localhost:3000`）或线上部署
- 首次 `tauri build` 需要联网：Tauri 会下载 WiX Toolset（msi）与 NSIS（exe）打包工具

## 开发与打包命令

```bash
cd platforms/desktop
npm install

# 开发：没有 devUrl，Tauri CLI 以内置 web-dist 为前端；窗口应打开占位页并跳到 Web 地址
# （本轮未执行 Rust 构建，命令与配置一致但未验证）
npm run dev

# 打包 Windows 安装包（msi + nsis，配置见 bundle.targets）
npm run build
# 等价于：npx tauri build

# 只打某一种 bundle
npx tauri build --bundles msi
npx tauri build --bundles nsis

# 用 debug profile 构建，产物在 src-tauri/target/debug/bundle/（排查壳的问题时用）
npx tauri build --debug
```

产物位置：`src-tauri/target/release/bundle/msi/*.msi`、`src-tauri/target/release/bundle/nsis/*-setup.exe`。

**没装 Rust / 没联网下载 WiX 与 NSIS 时，`npm run build` 会失败**，这是本阶段的已知边界，
不是配置错误；只想验证配置时用下面的静态检查：

```bash
node -e "JSON.parse(require('node:fs').readFileSync('src-tauri/tauri.conf.json'))"
ls src-tauri/icons/icon.ico        # Windows 打包必须有 .ico
```

## 图标

`bundle.icon` 指向 `src-tauri/icons/icon.ico`。仓库里那份是脚本生成的**占位图**（深色底 + 三根上升柱，
16/24/32/48/64/128/256 多尺寸），不是最终品牌稿。缺图标文件时 `tauri build` 会直接失败，替换方式：

```bash
# 1) 准备 1024x1024 透明 PNG
# 2) 生成整套图标（覆盖 src-tauri/icons/ 下的 png 与 ico）
npx tauri icon path/to/logo.png
```

## 原生能力（capabilities）

Tauri 2 按 webview **当前 URL** 判定权限，本壳有两个 capability 文件（`capabilities/` 下所有
`*.json` 默认全部生效）：

| 文件          | 作用域                                | 权限           |
| ------------- | ------------------------------------- | -------------- |
| `default.json` | 内置入口页（`tauri://localhost`）     | `core:default` |
| `remote.json`  | `remote.urls` 列出的远程源（Web 应用） | `core:default` |

`remote.json` 是「远程 URL 模式」的必要条件：没有它，远程页面拿不到 IPC；即使
`app.withGlobalTauri: true`，`window.__TAURI__` 在该页面也不可用，`apps/web/src/lib/platform.ts`
会把壳内页面判成普通浏览器（`platform: "web"`）。**上线时必须把 `remote.urls` 收窄成自己的部署域名**，
不要使用 `https://*.*` 这类通配主机——那等于把核心 IPC 交给任意 https 站点。

`core:default` 只是当前实际可用的最小集合：窗口、WebView、事件等核心 API。文件、对话框、通知、
自动更新都还没有接入，因此 `apps/web/src/lib/platform.ts` 的探测结果是 `false`：

| 业务能力           | 需要的 Tauri 插件                         | 探测依据（`window.__TAURI__.*`） |
| ------------------ | ----------------------------------------- | -------------------------------- |
| `hasFileExport`    | `tauri-plugin-dialog` + `tauri-plugin-fs` | `dialog` / `fs`                  |
| `hasNotifications` | `tauri-plugin-notification`               | `notification`                   |
| 自动更新           | `tauri-plugin-updater`                    | 壳内部处理，不暴露给业务代码     |

接入一个插件时三处都要改：`Cargo.toml` 依赖 + `src/main.rs` 里 `.plugin(...)`、
`capabilities/*.json` 增加权限（如 `"dialog:default"`）、`package.json` 增加对应 `@tauri-apps/plugin-*`。
之后前端探测自动变 true，**不需要在组件里判断平台**。

`app.withGlobalTauri: true` 让插件 API 挂到 `window.__TAURI__`，业务代码据此做能力探测。

安全提示：`app.security.csp` 目前是 `null`（不注入 CSP），因为远程部署地址未定、注入会连带影响
远程页；确定部署域名后应配置 CSP，并保留 `remote` 只授权自有域名。

## 签名与分发（未配置）

- 当前没有代码签名：`msi`/`exe` 首次运行会触发 SmartScreen 提示，内部分发可接受。
- 正式分发需要 Authenticode 证书（EV / OV），用 `signtool` 或 CI 里的签名步骤对产物签名。
- MSI 的 Tauri 签名走 `bundle.windows.certificateThumbprint`（证书已装进 Windows 证书库时）。
- `bundle.publisher` 目前是占位值 `Epoch`，正式分发要改成主体名称（MSI 的 Manufacturer）。

## 打真包还缺什么

按依赖顺序：Rust 工具链 + WebView2 → 首次构建联网下载 WiX/NSIS → 正式图标 → 真实部署地址
（`web-dist/index.html` 与 `remote.json` 同步）→ 代码签名证书。本阶段这些都没有完成，
所以**不承诺可安装的 EXE**。完整清单见 [docs/design/platforms.md](../../docs/design/platforms.md#本阶段交付边界)。

## 不要做

- 不要在壳里内置模型/行情密钥（见 docs/design/platforms.md「安全边界」）。
- 不要把 Web 页面改成静态导出：Next.js 的 App Router 依赖 `cookies()`。
- 不要把 `remote.urls` 写成通配符主机。
