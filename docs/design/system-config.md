# 系统配置与数据源调用规则

> 依据：[`system-config.ts`](../../apps/api/src/services/system-config.ts) · [`system-config.ts`](../../apps/api/src/routes/system-config.ts) · [`system-config.ts`](../../apps/web/src/lib/system-config.ts)

系统配置页（`/system/config`）只保存**进程级运行参数**，数据源的调用规则归属
数据源页（`/system/sources`），两者边界如下。

## 配置页（`CONFIG_FIELDS` 白名单）

| 分组         | 字段                                                                  | 说明             |
| ------------ | --------------------------------------------------------------------- | ---------------- |
| `datasource` | `DATASOURCE_TIER_POLICY`、`DATASOURCE_PROBE_*` 等                     | 探测与 tier 策略 |
| `agent`      | `AGENT_PROVIDER`、`AGENT_BASE_URL`、`AGENT_API_KEY`、`AGENT_MODEL` 等 | LLM 运行参数     |

写入落在 `.epoch/secret.json`（`.epoch` 从仓库根向上查找，避免 API 进程 cwd 差异），
同时同步到 `process.env`；返回 `restartRequired` 提示。密钥只回显 `hint`（末四位），
响应里不回传明文。

**日请求预算已从系统配置移除**：它属于单个数据源，见下节。

## LLM 自定义提供商

除既有 `AGENT_PROVIDER / AGENT_BASE_URL / AGENT_API_KEY / AGENT_MODEL` 外，配置页支持
一组提供商档案字段：

- `AGENT_PROVIDER_ID`：提供商标识（小写）；
- `AGENT_PROVIDER_NAME`：显示名；
- `AGENT_PROTOCOL`：`openai` / `anthropic` / `gemini`，决定模型目录的探测协议。

「获取可用模型」调用 `POST /api/v1/system/models`：

| 协议      | 请求                                                    | 解析                                   |
| --------- | ------------------------------------------------------- | -------------------------------------- |
| openai    | `GET {base}/models` + `Authorization: Bearer`           | `data[].id`                            |
| anthropic | `GET {base}/models` + `x-api-key` + `anthropic-version` | `data[].id`                            |
| gemini    | `GET {base}/models?key=…`                               | `models[].name`（去掉 `models/` 前缀） |

安全约束：不落库、不缓存 Key；默认拒绝内网地址（`ALLOW_PRIVATE_MODEL_URL=1` 才放开）；
错误码区分 `invalid_base_url / private_host_blocked / missing_base_url / missing_api_key /
network_error / upstream_N / empty_catalog`。

## 数据源调用规则（按源配置）

`GET/PUT /api/v1/datasource/vendor-limits`，每个厂商（biying / fuyao / tushare /
eastmoney / tencent / sina）可单独设置：

- `DAILY_BUDGET`：日请求预算；
- `MIN_INTERVAL_MS`：最小请求间隔。

规则写入 `.epoch/secret.json` 并同步环境变量。`host-policy` 解析优先级：

```text
厂商级 DATASOURCE_<VENDOR>_*  >  全局 DATASOURCE_DAILY_BUDGET  >  内置默认表
```

`HostGovernor` 在首次访问某 host 时缓存策略，因此保存后返回 `restartRequired`，
重启 API 后对所有客户端完全生效。

## 相关端点

- `GET/PUT /api/v1/system/config` — 配置页读写（密钥脱敏）；
- `POST /api/v1/system/models` — 模型目录探测；
- `GET/PUT /api/v1/datasource/vendor-limits` — 按源调用规则；
- `GET /api/v1/system/coverage` — 市场 × 资产覆盖矩阵与端点注册分组。
