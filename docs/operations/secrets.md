# 运行期密钥与本地配置

> 依据：[`load-env.ts`](../../packages/db/src/load-env.ts) · [`env.ts`](../../apps/api/src/env.ts) · [模型提供方](../../apps/api/src/agent/provider.ts)

## 约定

本地开发使用[环境模板](../../.env.example)核对非敏感配置。运行期密钥放在仓库根的 `.epoch/`，不进版本库；进程启动时由 `loadRootEnv()` 自动加载。

```
<repo>/.epoch/            # 启动时自动创建（git-ignored）
  secret.json             # 扁平 JSON：{ "VENDOR_API_KEY": "..." }
```

- `.epoch/` 不存在时自动创建（空目录无害）；`secret.json` 不存在也正常启动。
- 文件格式必须是扁平对象，key 必须匹配 `^[A-Z][A-Z0-9_]*$`，值为非空字符串；不符合的键被忽略。
- **本地 API 与数据库脚本**：先读进程环境，再依次加载根 `.env` 和当前工作目录 `.env`，最后用 `secret.json` 补充未设置或空字符串的值。换了密钥没生效时，先检查上层是否已有非空同名变量，再重启进程。只检查是否设置，不输出值。CI/生产直接注入环境变量即可。
- 启动时不打印密钥；`secret.json` 解析失败只记录错误，不阻断启动。

## 加载路径

| 入口                                                | 何时加载                                         |
| --------------------------------------------------- | ------------------------------------------------ |
| `apps/api` 启动                                     | `loadRootEnv()`（`.env` → `.epoch/secret.json`） |
| `packages/db` 脚本（ingest/backfill/snapshot/pack） | 各脚本 `main()` 开头 `loadRootEnv()`             |
| `@epoch/datasource` probe CLI                       | 同上（走 `loadRootEnv`）                         |

Next.js 自己加载环境变量；`NEXT_PUBLIC_*` 可能进入浏览器，只放公开配置。不要把模型、数据源或身份密钥写入前端、工单、聊天、截图或源码包。每位同事按需申请独立开发凭据，不传递整份配置文件。

首次调试用 `AGENT_PROVIDER=mock`。确需真实推理时，确认授权和费用上限，再设置 `AGENT_PROVIDER=openai`、`AGENT_BASE_URL` 和 `AGENT_MODEL`；`AGENT_API_KEY` 仅由服务端读取。`AGENT_TOKEN_BUDGET=0` 表示不限额，不是零消费。先在关闭自动调度的测试库里验证单次请求，避免批量或定时消耗。参见[模型路由与预算](../subsystems/model-routing.md)。

## 当前密钥

| 变量            | 用途                                                          | 缺失时行为                                                                                                                                 |
| --------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `FUYAO_API_KEY` | 同花顺金融数据 API（`https://fuyao.aicubes.cn`，`X-api-key`） | 直接调用相关 endpoint 返回 `invalid_request`（不发起请求）；capability 调用在解析期排除该厂商（`vendor_unconfigured`），自动走 fallback 链 |
| `BY_API_KEY`    | 必盈数据 licence（36 位；**在 URL 路径里**，不是 header）     | 直接调用相关 endpoint 返回 `invalid_request`（不发起请求）；capability 调用在解析期排除该厂商（`vendor_unconfigured`），自动走 fallback 链 |

`BY_API_KEY` 的特殊性：因为它出现在请求路径中，**请求 URL 本身就是密钥**。日志、错误消息、探针输出、fixture、文档一律不得打印 URL；厂商的错误响应可能回显 licence，本层只保留 `code`/`message` 语义。

## 轮换

1. 覆盖 `.epoch/secret.json` 中对应值（或更新部署环境变量）；
2. 重启 API / 重跑脚本；
3. 先用单个已授权接口核对来源、时间和返回状态。全量探针会访问多个接口，不作为新同事的启动步骤；确有需要时遵循[探针排障](probe-operations.md)，不要通过调整层级掩盖权限问题。

## 安全边界

- 仅本机服务端读取；不写入日志、不返回给浏览器、不进数据库。
- 不把密钥写进文档、测试、fixture 或截图。
- 泄露后的处置：在供应商后台吊销 → 更新 `.epoch/secret.json` → 重启。
