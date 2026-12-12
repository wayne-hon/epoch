# platforms

多端壳工程。**不在 pnpm workspace 内**，按需单独安装，避免拖慢常规开发与 CI。
当前两个壳都是「远程 URL 模式」：页面与 API 由服务端提供，壳只提供窗口/WebView 与原生能力。
**本阶段不交付离线安装包**（没有 `.msi` / `.exe` / `.apk` / `.aab`），边界见
[docs/design/platforms.md](../docs/design/platforms.md#本阶段交付边界)。

- `desktop/` — Tauri 2（Windows `.msi` / `.exe`）；`web-dist/index.html` 是内置入口占位页，
  打包命令、capabilities 与图标说明见 [desktop/README.md](./desktop/README.md)
- `mobile/` — Capacitor 7（Android `.apk` / `.aab`）；`web-dist/index.html` 是 `webDir` 占位页，
  Android 变量、远程模式限制与签名说明见 [mobile/README.md](./mobile/README.md)

前端通过 `apps/web/src/lib/platform.ts` 的 `capabilities` 做能力探测，不判断平台名。
三端能力矩阵见 [docs/design/platforms.md](../docs/design/platforms.md#能力矩阵)。

设计与取舍见 [docs/design/platforms.md](../docs/design/platforms.md)。

```bash
# 桌面（需要 Rust + WebView2，首次构建联网下载 WiX/NSIS）
cd platforms/desktop && npm install && npm run dev

# 移动（需要 JDK 17 + Android SDK 35，`cap add` 会生成 android/ 工程）
cd platforms/mobile && npm install && npx cap add android && npx cap sync android
```

两个壳都默认指向本地开发地址（桌面 `http://localhost:3000`、移动 `http://10.0.2.2:3000`），
打真包前必须先改成部署地址；没有 Rust/Android 工具链时配置仍可静态校验，但打不出包。
