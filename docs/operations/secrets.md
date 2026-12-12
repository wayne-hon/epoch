# 运行期密钥与本地配置

> 状态：现行 | 最后核对：2026-12-06 | 相关代码：`packages/db/src/load-env.ts`

## 约定

所有**运行期密钥**放在仓库根的 `.epoch/`，不进版本库；进程启动时由 `loadRootEnv()` 自动加载。

```
<repo>/.epoch/            # 启动时自动创建（git-ignored）
  secret.json             # 扁平 JSON：{ "VENDOR_API_KEY": "..." }
```

- `.epoch/` 不存在时自动创建（空目录无害）；`secret.json` 不存在也正常启动。
- 文件格式必须是扁平对象，key 必须匹配 `^[A-Z][A-Z0-9_]*$`，值为非空字符串；不符合的键被忽略。
- **优先级**：真实环境变量 > `secret.json`。CI/生产直接注入环境变量即可，无需写文件。
- 启动时不打印密钥；`secret.json` 解析失败只记录错误，不阻断启动。

## 加载路径

| 入口                                                | 何时加载                                         |
| --------------------------------------------------- | ------------------------------------------------ |
| `apps/api` 启动                                     | `loadRootEnv()`（`.env` → `.epoch/secret.json`） |
| `packages/db` 脚本（ingest/backfill/snapshot/pack） | 各脚本 `main()` 开头 `loadRootEnv()`             |
| `@epoch/datasource` probe CLI                       | 同上（走 `loadRootEnv`）                         |

Next.js 自己加载 `.env`；浏览器不接触任何密钥。

## 当前密钥

| 变量            | 用途                                                          | 缺失时行为                                                                                                                                 |
| --------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `FUYAO_API_KEY` | 同花顺金融数据 API（`https://fuyao.aicubes.cn`，`X-api-key`） | 直接调用相关 endpoint 返回 `invalid_request`（不发起请求）；capability 调用在解析期排除该厂商（`vendor_unconfigured`），自动走 fallback 链 |
| `BY_API_KEY`    | 必盈数据 licence（36 位；**在 URL 路径里**，不是 header）     | 直接调用相关 endpoint 返回 `invalid_request`（不发起请求）；capability 调用在解析期排除该厂商（`vendor_unconfigured`），自动走 fallback 链 |

`BY_API_KEY` 的特殊性：因为它出现在请求路径中，**请求 URL 本身就是密钥**。日志、错误消息、探针输出、fixture、文档一律不得打印 URL；厂商的错误响应可能回显 licence，本层只保留 `code`/`message` 语义。

## 轮换

1. 覆盖 `.epoch/secret.json` 中对应值（或更新部署环境变量）；
2. 重启 API / 重跑脚本；
3. 用 `pnpm --filter @epoch/datasource probe` 确认该源仍为 `certified`，必要时调整 tier pin。

## 安全边界

- 仅本机服务端读取；不写入日志、不返回给浏览器、不进数据库。
- 不把密钥写进文档、测试、fixture 或截图。
- 泄露后的处置：在供应商后台吊销 → 更新 `.epoch/secret.json` → 重启。
