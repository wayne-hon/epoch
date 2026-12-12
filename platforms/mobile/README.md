# mobile — Capacitor 7 壳

加载已部署的 Web 地址（或局域网地址），业务代码全部在 `apps/web`。App Router 依赖
`cookies()` 做语言/主题/鉴权，因此**不做静态导出**，用 `server.url` 远程加载。

**本阶段不交付安装包**：`webDir` 已补成真实目录、配置可被 CLI 解析，但没有生成 `android/`
工程，也没有执行 Gradle 构建。交付边界见 [docs/design/platforms.md](../../docs/design/platforms.md#本阶段交付边界)。

## 目录

```text
platforms/mobile/
├─ package.json            # @capacitor/* 依赖（不在 pnpm workspace 内，按需 npm install）
├─ capacitor.config.ts     # appId、server.url、webDir、状态栏、Android 选项
├─ web-dist/
│  └─ index.html           # webDir 占位页（远程模式下不会显示，见下）
└─ README.md
```

`webDir: "web-dist"` 里的 `index.html` 有两个作用：满足 Capacitor CLI 对 webDir 的要求
（缺目录时 `cap add` / `cap sync` 直接失败），以及在去掉 `server.url` 时作为说明页兜底。
之所以不叫 `dist`：仓库根 `.gitignore` 忽略了所有 `dist/` 目录，占位页会进不了版本库。

`android/` 目录由 `npx cap add android` 生成（尚未生成）。生成后按团队约定决定是否入库；
无论是否入库，签名文件、`local.properties` 都不能提交——当前根 `.gitignore` 还没有 `android/`
相关规则，生成前要先补（属于根配置，不归 platforms 维护）。

## 前置

- Node 20+、JDK 17（`JAVA_HOME` 指向它）
- Android Studio + SDK（`ANDROID_HOME`，或 `ANDROID_SDK_ROOT`；Platform 35 / Build-Tools 35）
- 设备或模拟器（`adb devices` 可见）
- 联网：`npm install` 要下载依赖；第一次 `./gradlew`（`cap build` / `cap run` / Android Studio 构建）
  会下载 Gradle 发行版与 Android 依赖

```bash
# 一次性的环境变量（Windows PowerShell 示例）
$env:JAVA_HOME = "C:\Program Files\Android\Android Studio\jbr"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:PATH = "$env:ANDROID_HOME\platform-tools;$env:PATH"
```

## 构建命令

```bash
cd platforms/mobile
npm install

# 1) 加 Android 平台（只需一次；会生成 android/ 目录）
npx cap add android

# 2) 同步配置与插件到原生工程（改 capacitor.config.ts 或升级依赖后都要执行）
npx cap sync android

# 3) 调试：Android Studio 里运行，或命令行装到已连接设备
npx cap open android
npx cap run android

# 4) 命令行走 Gradle（在 android/ 目录）
cd android
./gradlew assembleDebug     # android/app/build/outputs/apk/debug/app-debug.apk
./gradlew bundleRelease     # android/app/build/outputs/bundle/release/app-release.aab
```

`npm run sync` / `npm run open` / `npm run build` 是上面第 2、3 步与 `cap build android` 的快捷方式。

> `npx cap add android` 之前必须先有 `web-dist/index.html`（已提交）与 `npm install`，否则 CLI 会报
> 找不到 web 资源目录。`cap add` / `cap sync` 只复制模板、写 Gradle 配置，**不调用 Gradle**；
> JDK/SDK 是从 `./gradlew` 或 `cap build` / `cap run` 才开始需要的。本阶段没有执行这些步骤
> （CI 也不执行，见 `.github/workflows/ci.yml`）。

## Android 变量说明

`capacitor.config.ts` 里与 Android 相关的变量：

| 变量 / 配置                  | 作用                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `EPOCH_WEB_URL`              | `server.url` 的来源。默认 `http://10.0.2.2:3000`（Android 模拟器访问宿主机的回环地址）；真机改成局域网 IP 或部署域名。 |
| `server.cleartext`           | 由 URL 协议推导：`https://` → `false`，`http://` → `true`（仅本地开发）。生产用 https 时自动关闭明文。   |
| `server.allowNavigation`     | 允许 WebView 跳转的主机白名单。默认含 `localhost` / `127.0.0.1` / `10.0.2.2`，并自动加入 `EPOCH_WEB_URL` 的 hostname；登录/API 若跳到别的域，要手动加进去，否则会被判为外部导航交给浏览器。 |
| `android.allowMixedContent`  | 是否允许 https 页面加载 http 资源；当前 `false`，不要为了图省事打开。                                    |
| `android.minWebViewVersion`  | 低于该 WebView 版本时提示升级。当前 `76`：本项目的 CSS（`env()`、`dvh`、Tailwind v4）需要较新的 WebView。 |
| `plugins.StatusBar.style`    | 原生状态栏图标/文字的亮暗风格（`DARK` / `LIGHT`）。当前 `DARK`；切换主题时若需要同步原生状态栏，需在壳内按 `data-theme` 调 `StatusBar.setStyle`，WebView 内的 CSS 不影响原生状态栏。 |
| `android.webContentsDebuggingEnabled` | 可选：release 包是否允许 chrome://inspect，默认 false，保持关闭。                              |

安全区：`layout.tsx` 的 viewport 已设置 `viewportFit: "cover"`，`globals.css` 用
`env(safe-area-inset-*)` 定义 `--safe-*`，页面内容不会被状态栏/手势条遮挡；`statusBar`
插件与 WebView 的叠放方式由 Capacitor 原生工程负责。

## 远程 URL 模式的限制

壳不打包前端资源，加载的是服务器上的页面，所以：

- **必须联网**：断网 = 白屏（本地 `web-dist/index.html` 只是占位页，不是离线应用）。
- **发版靠部署**：改功能重新部署服务器即可，但应用商店的更新机制用不上；`versionCode` 仍要递增，
  商店审核也仍然需要。
- **Web 与 API 必须同站**：认证是 Better Auth 的 cookie（`credentials: "include"`），SSE 用
  `EventSource` + `withCredentials`。Web 与 API 要在同一 registrable domain（本地
  `localhost:3000` + `localhost:4000` 即可，端口不参与 same-site 判定）。跨站部署会让 cookie
  变第三方，登录与 SSE 都会失败；`EventSource` 也不能带 `Authorization`，届时要改 fetch-SSE。
- **明文流量**：`cleartext` 只在 `http://` 时打开；Play 对明文流量会拦截，正式包必须 https。
- **商店风险**：纯 WebView 容器可能被 Google Play 按「最低功能」拒审；本阶段不解决该风险。
- **加载顺序**：`server.url` 设置时 WebView 直接加载它，`web-dist/index.html` 不会显示；
  要把它当兜底页就必须去掉 `server.url`，届时页面来自本地包，登录/SSE 会因跨站而不可用。

## 签名注意事项

1. **一次性生成 keystore**（不要提交到仓库）：

   ```bash
   keytool -genkeypair -v -keystore epoch-release.keystore -alias epoch -keyalg RSA -keysize 2048 -validity 10000
   ```

2. 在 `android/key.properties`（**加入 .gitignore**）里写：

   ```properties
   storeFile=../../epoch-release.keystore
   storePassword=...
   keyAlias=epoch
   keyPassword=...
   ```

3. 在 `android/app/build.gradle` 的 `signingConfigs.release` 读取该文件，并在 `buildTypes.release`
   里指定 `signingConfig`。CI 可用环境变量 `EPOCH_ANDROID_KEYSTORE`、`EPOCH_ANDROID_STORE_PASSWORD`、
   `EPOCH_ANDROID_KEY_ALIAS`、`EPOCH_ANDROID_KEY_PASSWORD` 注入，密钥只存在于 CI secret。
4. **AAB vs APK**：上架 Google Play 用 `bundleRelease`（`.aab`，Play 负责再签名）；侧载/内测用
   `assembleRelease` 并 `apksigner verify --print-certs` 检查。同一个 app 后续所有版本必须用同一把
   keystore，否则无法覆盖升级；keystore 丢失 = 无法更新已发布应用。
5. `versionCode` / `versionName` 在生成后的 `android/app/build.gradle` 中维护，每次上架递增 `versionCode`。
6. 应用图标：`android/` 生成后默认是 Capacitor 模板图标；用 `@capacitor/assets`（或手动替换
   `android/app/src/main/res/mipmap-*`）换成品牌图标。本阶段仓库里没有 Android 图标资源。

## 能力探测（与业务代码的约定）

`apps/web/src/lib/platform.ts` 通过 `window.Capacitor.isNativePlatform()` / `getPlatform()` 判断
`platform: "android"`，并据此给出：

- `isNative`：true（Capacitor 原生壳）
- `hasShare`：true（依赖 `@capacitor/share`，分享面板）
- `hasFileExport`：true（通过分享面板导出，而不是直接写文件系统）
- `hasNotifications`：false（尚未接入 `@capacitor/local-notifications` / FCM；接入后需在 `platform.ts`
  的 `detectNotifications` 里增加插件探测，并在此处补 README）

不要在组件里判断 `isAndroid`；只问 `capabilities.hasShare` 之类的布尔值。

## 打真包还缺什么

JDK 17 + Android SDK 35 → `npx cap add android` 生成原生工程 → 品牌图标 → keystore 与
`key.properties` → https 部署地址（`server.url` + `allowNavigation`）→ 商店资料/隐私政策 →
`.gitignore` 规则。本阶段这些都没做，所以**不承诺可安装的 APK**。完整清单见
[docs/design/platforms.md](../../docs/design/platforms.md#本阶段交付边界)。

## 不要执行

- 不要在 CI/本机无 Android SDK 的环境里跑 Gradle（会失败且耗时）；日常开发用 `pnpm dev` 的浏览器即可。
- 不要把 `server.url` 指向 http 生产地址。
