# 探针运营化：管理员触发 + 进程内应用 tier（task-38 / M17）

> 本轮主题：把探针从「手动脚本」变成可运营能力。此前只有两条路径：CI 里跑
> `pnpm --filter @epoch/datasource probe`（联网、产物进 git），或 API 启动时用
> `DATASOURCE_APPLY_TIERS=1` 应用磁盘上的旧报告。两者都要求人工/重启。
> 本轮新增 `POST /api/v1/datasource/probes/run`：运维 token 触发一次真实探针，
> **在当前进程内**应用人工 pin 与报告建议，并立刻在响应里给出结果与决策。

## 一、路由契约

### 1.1 `POST /api/v1/datasource/probes/run`

| 项目       | 内容                                                                                          |
| ---------- | --------------------------------------------------------------------------------------------- |
| 鉴权       | `Authorization: Bearer <DATASOURCE_ADMIN_TOKEN>`；**不经过全局 auth/session**                 |
| 功能开关   | `DATASOURCE_ADMIN_TOKEN` 未配置（或空串）→ `404 NOT_FOUND`（视为功能未开）                    |
| Token 错误 | 缺失/格式不对/值不符 → `401 UNAUTHORIZED`（常量时间比较，不泄露 token 长度）                  |
| 限流       | 每 IP 每分钟 **2 次**（`RateLimiter`；`x-forwarded-for` → `x-real-ip` → `local`）；超限 `429` |
| 并发       | 同一进程同时只允许一次扫描；第二次 `409 PROBE_IN_PROGRESS`                                    |
| Body       | 可省略。`{ "samples": 1..3 }`，默认 1；超出范围 `400 VALIDATION_ERROR`                        |
| 响应       | `200`，`{ ranAt, results, summary, tiers }`；不返回上游 URL、请求头或 token                   |
| 缓存       | `Cache-Control: no-store`                                                                     |

注册位置：`apps/api/src/routes/datasource.ts`，`registerDatasourceRoutes()` 末尾追加，
不改动已有 6 条路由的行为与响应形状。

### 1.2 执行流程

1. 取 registry 中**全部**已注册接口（当前 `builtinEndpoints` 共 13 个），按注册顺序。
2. 对每个接口调用框架的 `probeAll()`：严格串行、请求间使用默认冷却
   （`DEFAULT_PROBE_COOLDOWN_MS`：`none` 0ms / `vendor` 250ms /
   `eastmoney_push2` 1200ms）。`samples > 1` 时按「多轮 `probeAll`」实现，
   不并发、不 fan-out（对公开上游的硬性约束）。
3. `summariseProbes(results)` 得到每接口 `successRate / p50 / p95 / recommendedTier`。
4. **先应用人工 pin**：`loadTierPins(DATASOURCE_TIER_PINS)` + `applyTierPins()`；
   文件不存在 = 无 pin（loader 容错，不抛错）。
5. **再应用报告建议**：`tierOverridesFromSummary(summary)` 构造 overrides，
   `applyTierOverrides(registry, overrides, { policy })`，policy 为
   `resolveTierPolicy(process.env.DATASOURCE_TIER_POLICY, "downgrade-only")`。
6. 返回本次结果。tier 写入作用于**当前进程的 registry**，因此紧接着的
   `GET /interfaces`、`/interfaces/{id}`、`/interfaces/{id}/run` 立即看到新等级。

### 1.3 响应形状

```jsonc
{
  "ranAt": "2026-12-04T00:30:00.000Z",
  "results": [
    {
      "id": "cn.calendar.trade_dates",
      "status": "ok",
      "latencyMs": 45,
      "httpStatus": 200,
      "schemaOk": true,
      "rows": 30,
      "checkedAt": "2026-12-04T00:30:00.123Z"
    }
  ],
  "summary": {
    "rows": [
      {
        "id": "cn.calendar.trade_dates",
        "samples": 1,
        "ok": 1,
        "degraded": 0,
        "failed": 0,
        "successRate": 1,
        "p50LatencyMs": 45,
        "p95LatencyMs": 45,
        "lastStatus": "ok",
        "recommendedTier": "certified"
      }
    ],
    "totals": { "endpoints": 13, "samples": 13, "ok": 12, "degraded": 0, "failed": 1 }
  },
  "tiers": {
    "policy": "downgrade-only",
    "applied": [
      { "id": "cn.lhb.sse", "from": "probation", "to": "blocked", "source": "overrides" }
    ],
    "suppressed": [
      {
        "id": "cn.calendar.trade_dates",
        "from": "certified",
        "to": "certified",
        "reason": "same-tier"
      }
    ],
    "skipped": [{ "id": "cn.equity.universe", "reason": "pinned" }]
  }
}
```

说明（示意值，非实测）：

- `results` 每采样一条，顺序 = 注册顺序 × 采样轮次。
- `summary` 与 `GET /probes` 的 rows/totals 同源（不含 `title`/`tier` 展示字段）。
- `tiers.applied` 合并 **pin 写入**（`source: "pin"`）与 **报告写入**
  （`source: "overrides"`）；pin 条目可能携带 `reason`/`pinnedAt`。
- `tiers.suppressed` 是「合法但被 policy 拒绝」的建议，`reason` 为
  `would-upgrade` / `would-downgrade` / `same-tier`。
- `tiers.skipped` 是「无法应用」：`unknown_endpoint`（注册表里没有）、
  `invalid_pin`、`invalid_override`、`pinned`（人工 pin 保护，正常现象）。
- 单个接口探针失败**不会**让 HTTP 变成 5xx：它表现为 `results[].status =
  "failed"` + `errorCode`，扫描照常跑完 —— 一次坏上游不能拖垮整轮探针。

### 1.4 OpenAPI

`createRoute()` 已声明 body（`samples` 1–3，body 可省略）与响应 schema、
全部错误响应（400/401/404/409/429），错误体沿用共享 `errorContent`（`ApiErrorSchema`）。
`/openapi.json` 与 `/docs` 可直接查看，operationId 为 `runDatasourceProbes`。

## 二、环境变量

| 变量                      | 默认值                        | 作用                                                                      |
| ------------------------- | ----------------------------- | ------------------------------------------------------------------------- |
| `DATASOURCE_ADMIN_TOKEN`  | 未设置（功能关闭）            | 本路由的 Bearer token；空串等同未设置，未设置时路由返回 404               |
| `DATASOURCE_TIER_PINS`    | `config/tier-pins.json`       | 人工 pin 文件；相对路径按仓库根解析；文件不存在 = 无 pin                  |
| `DATASOURCE_TIER_POLICY`  | `downgrade-only`              | 报告应用策略：`all` / `downgrade-only` / `upgrade-only`；非法值回退 `all` |
| `DATASOURCE_PROBE_REPORT` | `docs/data/probe-report.json` | `GET /probes` 与**启动时** `DATASOURCE_APPLY_TIERS=1` 读取的报告路径      |
| `DATASOURCE_APPLY_TIERS`  | 未设置                        | `1` 时启动即按上面的 pin + 报告应用一次（本路由之外的路径）               |

> 进程内定时探针的两个开关 `DATASOURCE_PROBE_INTERVAL_MIN` /
> `DATASOURCE_PROBE_INITIAL_DELAY_SEC`（以及 scheduler 的报告落盘行为）见 §八。

注意：**本路由不写 `DATASOURCE_PROBE_REPORT`**。触发一次扫描不会悄悄覆盖 git 里
committed 的报告；扫描结果只在响应里 + 当前进程 registry 里。需要留档时见 §三。
这保证「运维触发」与「提交报告」两个动作仍然分离、可评审。

## 三、外部定时调用

推荐：每个交易日开盘前 30–60 分钟触发一次 `samples=1`；仅在排查上游质量时用
`samples=2/3`（耗时与上游压力成倍增加）。调用方必须是**服务端**（cron / 任务计划 /
CI runner），不要从浏览器发起。

> 超时预算：框架单接口默认 20s 超时，13 个接口全部超时的最坏情况约
> 260s + 冷却，已接近 Node `requestTimeout` 默认 300s；`samples=3` 的最坏情况
> 会超过它。生产建议固定 `samples=1`，并在反向代理上把该路径 read timeout
> 调到 ≥10 分钟（只在排查时才用多采样）。

### 3.1 Linux cron

```cron
# /etc/cron.d/epoch-probes —— 工作日 08:30（服务器时区 Asia/Shanghai）
SHELL=/bin/sh
PATH=/usr/local/bin:/usr/bin:/bin
30 8 * * 1-5 root . /etc/epoch/probe.env; \
  curl -fsS -m 900 -X POST "http://127.0.0.1:4000/api/v1/datasource/probes/run" \
    -H "Authorization: Bearer $DATASOURCE_ADMIN_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"samples":1}' \
    -o "/var/log/epoch/probes-$(date +\%F).json"
```

`/etc/epoch/probe.env` 只放 `DATASOURCE_ADMIN_TOKEN=...`（`chmod 600`）；`%` 在
crontab 里要写成 `\%`。`-m 900` 给足超时：13 个接口含 push2 冷却，单轮通常
几十秒级，但坏网络下可能更久。

### 3.2 Windows 任务计划（PowerShell）

```powershell
# scripts/probe-run.ps1（示例；放在受控目录，勿进 web 包）
$token = (Get-Content "C:\epoch\secrets\datasource-admin-token" -Raw).Trim()
$body  = '{"samples":1}'
$run   = Invoke-RestMethod -Method Post `
  -Uri "http://127.0.0.1:4000/api/v1/datasource/probes/run" `
  -Headers @{ Authorization = "Bearer $token" } `
  -ContentType "application/json" -Body $body -TimeoutSec 900
$run | ConvertTo-Json -Depth 8 |
  Set-Content "D:\epoch\logs\probes-$(Get-Date -Format yyyy-MM-dd).json"
if ($run.summary.totals.failed -gt 0) {
  Write-EventLog -LogName Application -Source "EpochProbe" -EventId 1001 -EntryType Warning `
    -Message "datasource probe: $($run.summary.totals.failed) failed interface(s)"
}
```

```bat
schtasks /Create /TN "Epoch datasource probe" /SC WEEKLY /D MON,TUE,WED,THU,FRI /ST 08:30 ^
  /TR "powershell -NoProfile -ExecutionPolicy Bypass -File D:\epoch\scripts\probe-run.ps1" ^
  /RL HIGHEST /F
```

### 3.3 Kubernetes CronJob（示意）

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: epoch-probes
spec:
  schedule: "30 0 * * 1-5" # UTC 00:30 = 北京时间 08:30
  concurrencyPolicy: Forbid # 不让两次扫描重叠（服务端还有 409 兜底）
  jobTemplate:
    spec:
      backoffLimit: 1
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: probe
              image: curlimages/curl:8.11.1
              env:
                - name: DATASOURCE_ADMIN_TOKEN
                  valueFrom:
                    secretKeyRef: { name: epoch-secrets, key: datasource-admin-token }
              command: ["sh", "-c"]
              args:
                - >-
                  curl -fsS -m 900 -X POST
                  "http://epoch-api:4000/api/v1/datasource/probes/run"
                  -H "Authorization: Bearer $DATASOURCE_ADMIN_TOKEN"
                  -H "Content-Type: application/json"
                  -d '{"samples":1}'
```

### 3.4 手动触发 / 冒烟

```bash
# 200：返回 13 个接口的扫描结果
curl -sS -X POST http://127.0.0.1:4000/api/v1/datasource/probes/run \
  -H "Authorization: Bearer $DATASOURCE_ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d '{"samples":1}' | jq '.summary.totals, .tiers'

# 404：功能未开（服务端未配置 token）
curl -sS -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4000/api/v1/datasource/probes/run

# 401：token 错误
curl -sS -o /dev/null -w '%{http_code}\n' -X POST \
  -H "Authorization: Bearer wrong" http://127.0.0.1:4000/api/v1/datasource/probes/run
```

## 四、安全注意

1. **token 只放服务端**：环境变量/密钥管理（systemd EnvironmentFile、Compose
   secret、K8s Secret、Windows 凭据文件）。不要提交进 git、不要打进 web 包、
   不要出现在浏览器网络面板里。建议 ≥32 字符随机串（`openssl rand -hex 32`）。
2. **只走内网/回环**：反向代理对该路径做 IP allowlist 或直接不对外暴露；
   `Epoch` API 本身是明文 HTTP 时，跨机器调用务必走 TLS 隧道 / 内网。
3. **不带 Cookie 鉴权**：本路由不读 session，也不依赖 CORS 凭据；它只看
   `Authorization` header。CORS 虽然放行 `Authorization`，但浏览器不是目标客户端。
4. **功能默认关闭**：未配置 token 时返回 404，部署时不会因为忘记关路由而暴露。
5. **无用户维度配额**：限流按 IP（2/min），适用于单机运维；多副本部署时每个进程
   各自计数（每个副本各自维护 in-flight），这是「每进程一次扫描」的语义。
6. **日志不含敏感信息**：审计日志只记录 `ranAt / samples / endpoints / totals /
   policy / applied / suppressed / skipped`，不记录 Authorization 头与 token；
   响应亦不回传上游 URL。
7. **轮换**：直接改环境变量并重启进程；旧 token 立即失效。pin 文件与 policy 改动
   同样在下次触发（或重启）时生效。

## 五、失败处理建议

| 现象                                     | 含义与处理                                                                                                                        |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `409 PROBE_IN_PROGRESS`                  | 上一轮还没结束。不要立刻重试；等上一轮返回。若长时间卡住，检查网络/超时并重启进程（in-flight 是进程内标志）。                     |
| `429 RATE_LIMITED`                       | 1 分钟内已触发 2 次。按 `Retry-After` 退避；定时任务不应出现该状态，出现说明有重复触发。                                          |
| `200` 但 `summary.totals.failed > 0`     | **正常的部分失败**。按 `results[].id/errorCode` 排查：网络/WAF/结构漂移。不要马上重跑轰炸（东财 WAF 的教训是重试会升级封禁）。    |
| 某接口连续多轮 `failed`                  | 用 `config/tier-pins.json` 人工 pin 为 `blocked`（或让 downgrade-only 自动降级），并检查 `notes`/fallback 链；修复后再解 pin。    |
| `401`                                    | 检查调用方读取 token 的方式（尾随换行、`Bearer ` 前缀、secret 未注入）。                                                          |
| `404`                                    | 服务端没配 `DATASOURCE_ADMIN_TOKEN`（或配成空串）。这是部署开关，不是客户端错误。                                                 |
| 请求超时（反向代理 504）                 | 一轮扫描可能超过默认 60s 代理超时。把该路径的 read timeout 调到 ≥10 分钟，或固定 `samples=1`、错峰触发。                          |
| 进程在扫描中重启                         | 没有副作用写入磁盘；in-flight 标志随进程消失。重启后 `DATASOURCE_APPLY_TIERS=1` 会用磁盘报告 + pin 恢复一次，之后重新触发即可。   |
| `tiers.skipped` 出现大量 `pinned`        | 正常：pin 优先是设计目标。需要让报告重获控制权时，从文件删除对应 pin 条目后再次触发。                                             |
| `tiers.applied` 为空 / `suppressed` 很多 | 默认 `downgrade-only`：升级与同级建议都会被压制。需要跟随报告升级时临时切 `DATASOURCE_TIER_POLICY=upgrade-only` 或人工 pin/批准。 |

监控建议：把每次响应的 `summary.totals`、`tiers.applied/suppressed/skipped` 数字
落时间序列；对 `failed` 连续 N 轮上升、`endpoints` 少于预期（注册表异常）告警。
服务端日志已有一条 `datasource probe sweep applied tiers` 结构化日志可用于采集。

## 六、测试与验证（不联网）

`apps/api/src/routes/datasource.test.ts` 新增 7 条（API 合计 **96** 条全绿）：

1. 未配置 `DATASOURCE_ADMIN_TOKEN` → `404`；
2. 缺失/错误 Bearer token → `401`；
3. 正确 token、body 省略 → `200`，返回 **13** 条 results / 13 行 summary，
   `tiers.policy = "downgrade-only"`，响应不含 `http(s)://` 与 token；
4. `samples=2` 透传给注入 runner；`samples=4` → `400 VALIDATION_ERROR`；
5. pin 先应用（`source: "pin"`，certified → probation），pinned id 在报告阶段
   `skipped: "pinned"`；真实失败触发的降级（probation → blocked）被应用；
6. 扫描进行中第二次请求 → `409 PROBE_IN_PROGRESS`（用可控 Promise 卡住 runner）；
7. 注入 1 次/分钟限流窗口 → 第二次 `429` + `Retry-After`。

测试通过 `configureDatasource({ probeRunner })` 注入确定性 runner，探针路径
**零网络**；registry 每个用例新建，避免 tier 写入跨用例污染。生产默认 runner 仍是
`probeAll`，读全局 `fetch`。

验收命令：

```bash
pnpm --filter @epoch/api typecheck
pnpm --filter @epoch/api test
pnpm typecheck            # 全仓（turbo）
```

## 七、边界与后续

- 本轮**没有**把扫描结果持久化（不写 `DATASOURCE_PROBE_REPORT`、不落库）：
  响应即结果，历史留档由调用方重定向保存；如需「最近一次触发」查询端点，可下一轮加。
- 多副本部署时 tier 写入只影响当前进程；跨副本一致性仍靠启动时
  `DATASOURCE_APPLY_TIERS=1` + 相同 pin/报告（或后续集中式配置）。
- 未做：按接口选择性触发（当前全量 13 个）、扫描进度 SSE、超时后取消（客户端断开
  不会中断服务端扫描）、token 多 scope/轮换期双 token。

## 八、进程内定时探针与报告落盘（task-40 / M18）

> 背景：§三 的外部 cron 能跑，但要求运维另配定时器、另管 token；§七 也明确
> "本轮不落盘"。本轮把同一套扫描做成**进程内 scheduler**：默认关闭，开启后按固定
> 间隔自动跑，并把每次报告**原子写盘**，`GET /probes` 与下次启动的
> `DATASOURCE_APPLY_TIERS=1` 都能直接读到，不再依赖人肉 curl。
>
> §七 的"HTTP 触发不落盘"仍然成立：落盘只发生在本轮的 scheduler 路径，两者是
> 可并存的独立开关（§8.4）。

### 8.1 环境变量

| 变量                                 | 默认值                        | 作用                                                                                            |
| ------------------------------------ | ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `DATASOURCE_PROBE_INTERVAL_MIN`      | `0`（关闭）                   | 扫描间隔（分钟，可为小数）。`>0` 时启动 scheduler；`0` 时行为与上一轮完全一致（只剩 HTTP 触发） |
| `DATASOURCE_PROBE_INITIAL_DELAY_SEC` | `60`                          | 进程启动后首次扫描的延迟（秒）。避免启动即打上游，也避免崩溃重启风暴反复打上游                  |
| `DATASOURCE_PROBE_REPORT`            | `docs/data/probe-report.json` | 报告落盘路径（相对路径按仓库根解析，与 `GET /probes` / 启动 tier 应用同一路径）                 |
| `DATASOURCE_TIER_PINS`               | `config/tier-pins.json`       | 人工 pin 文件（相对路径按仓库根解析；文件不存在 = 无 pin）                                      |
| `DATASOURCE_TIER_POLICY`             | `downgrade-only`              | 报告建议的应用策略；`downgrade-only` 下升级与同级建议只记入 `suppressed`，不改 tier             |

两个新变量已加入 `turbo.json` 的 `globalEnv`（与既有 `DATASOURCE_*` 一致），
否则 turbo 的缓存会忽略它们的变化。

```bash
# 每日一次（间隔语义，不是日历语义）：进程重启后重新从 initial delay 计时
DATASOURCE_PROBE_INTERVAL_MIN=1440 \
DATASOURCE_PROBE_INITIAL_DELAY_SEC=120 \
pnpm --filter @epoch/api start
```

> scheduler 只保证"每 interval 一次"，不保证"每天 08:30"。需要固定钟点、且希望
> 扫描与 API 解耦时，用 §三 的外部 cron；两者取舍见 §8.4。

### 8.2 每次扫描做什么

1. 取 registry 中**全部**已注册接口（当前 13 个，注册顺序）→ 框架 `probeAll()`：
   严格串行、按 `DEFAULT_PROBE_COOLDOWN_MS` 冷却，每接口 1 次采样；失败只采一次，
   不重试（东财 WAF 教训）。
2. `summariseProbes(results)` → 每接口 `successRate / p50 / p95 / recommendedTier`。
3. **先 pin 后报告**：`loadTierPins(DATASOURCE_TIER_PINS)` + `applyTierPins()`，
   再 `tierOverridesFromSummary(summary)` + `applyTierOverrides(registry, …, { policy })`；
   `policy = resolveTierPolicy(DATASOURCE_TIER_POLICY, "downgrade-only")`。
   顺序、语义与 §1.2 的 HTTP 触发完全一致（pin 保护 `skipped: "pinned"`）。
4. 若配置了 writer：把本轮报告**原子写**到 `DATASOURCE_PROBE_REPORT`
   （同目录 `*.tmp` 临时文件 + `rename`，见 §8.3）；未配置时只在内存与日志里。
5. 输出结构化日志 `datasource probe sweep finished`：
   `ranAt / endpoints / samples / totals / policy / applied / suppressed / skipped /
   elapsedMs / nextRunInMs`。

调度语义：

- `start()` 后先等 `initialDelayMs` 再执行首次，之后每 `intervalMs` 执行；
  定时器已 `unref()`，**不会**阻止进程退出；`stop()` 清理定时器。
- 优雅关闭：`apps/api/src/index.ts` 的 `shutdown()` 在关 server / DB 之前先
  `stopProbeScheduler()`；正在跑的一轮不会被打断，`process.exit` 给等待封顶。
- **同一时刻只跑一轮**：到点的 tick 若上一轮尚未结束，直接跳过并记 warn
  （`datasource probe scheduler skipped a tick: the previous sweep is still running`），
  不排队、不并发。下一 tick 仍按原节奏到点。
- **异常不致命**：扫描 / pin 读取 / tier 应用抛错 → 本轮失败，记
  `datasource probe sweep failed; the next interval will retry`，下个周期继续；
  报告写盘失败单独记 `datasource probe report write failed`，已应用的进程内 tier
  不受影响（旧报告仍完整）。

### 8.3 报告结构与原子写

落盘内容（示意值，非实测）：

```jsonc
{
  "generatedAt": "2026-12-04T00:30:00.000Z",
  "runner": "apps/api/src/datasource/scheduler.ts",
  "note": "进程内定时探针（scheduler）：串行 probeAll …",
  "declaredTiers": { "cn.calendar.trade_dates": "certified" },
  "probes": [
    {
      "id": "cn.calendar.trade_dates",
      "status": "ok",
      "latencyMs": 45,
      "httpStatus": 200,
      "schemaOk": true,
      "rows": 30,
      "checkedAt": "2026-12-04T00:30:00.123Z"
    }
  ],
  "summary": {
    "rows": [
      {
        "id": "cn.calendar.trade_dates",
        "samples": 1,
        "ok": 1,
        "degraded": 0,
        "failed": 0,
        "successRate": 1,
        "p50LatencyMs": 45,
        "p95LatencyMs": 45,
        "lastStatus": "ok",
        "recommendedTier": "certified"
      }
    ],
    "totals": { "endpoints": 13, "samples": 13, "ok": 12, "degraded": 0, "failed": 1 }
  },
  "tiers": [
    {
      "id": "cn.calendar.trade_dates",
      "title": "…",
      "declaredTier": "certified",
      "recommendedTier": "certified",
      "status": "ok",
      "latencyMs": 45,
      "httpStatus": 200,
      "rows": 30,
      "schemaOk": true
    }
  ],
  "interfaces": [{ "id": "cn.calendar.trade_dates", "recommendedTier": "certified" }],
  "tierDecisions": {
    "policy": "downgrade-only",
    "applied": [
      { "id": "cn.lhb.sse", "from": "probation", "to": "blocked", "source": "overrides" }
    ],
    "suppressed": [
      {
        "id": "cn.calendar.trade_dates",
        "from": "certified",
        "to": "certified",
        "reason": "same-tier"
      }
    ],
    "skipped": [{ "id": "cn.equity.universe", "reason": "pinned" }]
  },
  "intervalMs": 1440000,
  "elapsedMs": 42100
}
```

- `probes` + `summary` 与 `GET /api/v1/datasource/probes` 读取的结构一致；
  `tiers` + `interfaces` 与 `packages/datasource/src/endpoints/probe-cli.ts` 写出的报告
  一致（`interfaces` 即 CLI `--write-tiers` 的产物）。因此 scheduler 产出的文件可直接
  被 CLI 读取/对比，也能被下次启动的 `DATASOURCE_APPLY_TIERS=1` 消费（`loadTierOverrides`
  会从 `interfaces` / `tiers` 中读 `id + recommendedTier`）。
- `declaredTiers` 是**扫描前**的 tier 快照；`tiers[].declaredTier` 同理（不会被本轮
  pin/覆盖结果污染，便于对比"声明 vs 建议 vs 最终"）。
- `tierDecisions` 是 scheduler 额外写入的审计字段，不参与任何解析；`policy` 是本轮
  实际生效的策略。
- 某接口本轮没有结果时，`tiers[].status = "failed"`、`recommendedTier = declaredTier`
  （与 CLI 一致）；`probes` 只包含真实采样。

原子写细节（`atomicReportWriter`）：

1. 目标目录不存在则 `mkdir -p`；
2. 在**同目录**写 `<report>.<pid>.<uuid>.tmp`，内容是完整 JSON（2 空格缩进 + 结尾换行）；
3. `rename(tmp, report)` 覆盖目标 —— 同目录 rename 在 POSIX/NTFS 都是原子元操作，
   读取方（`GET /probes` 每请求读盘）只会看到旧报告或新报告，**不会**看到半截 JSON；
4. 任一步失败则抛错、旧报告保持完整、临时文件可能残留（不影响读取），scheduler 记录
   `report write failed` 并在下一轮重试。

> 部署提示：scheduler 常开后报告会不断变化。若不想让 git 里 committed 的报告被
> 部署机改写，把 `DATASOURCE_PROBE_REPORT` 指到仓库外的绝对路径
> （如 `/var/lib/epoch/probe-report.json`）；仓库里的报告继续由人工/CI 的 CLI 维护。

### 8.4 与 HTTP 触发（§一）的关系：并存，但建议二选一

- 两者走**同一套流程语义**（全量接口、pin 优先、policy 门控、失败不重试），但各自
  维护自己的进程内 in-flight 标志：HTTP 的 `409 PROBE_IN_PROGRESS` 只约束其他 HTTP
  触发；scheduler 的"跳过 tick"只约束自己。因此**同时开启**时，一轮 HTTP 扫描与一轮
  定时扫描**可能重叠**，上游负载翻倍。除非明确接受，否则不要把两条触发都挂成高频。
- 推荐组合：
  - 常驻单机 API，希望"每日体检"自动化：只开 scheduler（`INTERVAL>0`），停掉外部 cron；
  - 想让扫描与 API 生命周期解耦、有独立超时/重试/审计：只保留外部 cron +
    `POST /probes/run`，scheduler 保持 `0`；
  - 需要"定时 + 人工补跑"：scheduler 常开，HTTP 只做临时排查（不挂 cron），
    接受偶发重叠并知悉它会在响应里返回 `409` 之外的正常结果。
- 无论哪种组合，`GET /probes` 都只读磁盘上的 `DATASOURCE_PROBE_REPORT`；
  写入方不同（scheduler / CLI），读取契约不变。
- 多副本：每个进程各自跑自己的 scheduler，会在同一时刻一起打上游。生产多副本
  建议只在一个副本开启，或把 interval 错开；跨副本的 tier 一致性仍按 §七 的
  `DATASOURCE_APPLY_TIERS=1` + 共享 pin/报告处理。

### 8.5 失败处理与运维排查

| 现象 / 日志                                                   | 含义与处理                                                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `datasource probe sweep failed; the next interval will retry` | 本轮失败（网络/注册表异常等），无需人工干预；连续多轮出现按 §五 逐接口排查                                         |
| `datasource probe scheduler skipped a tick: … still running`  | 上一轮耗时超过 interval。调大 `DATASOURCE_PROBE_INTERVAL_MIN` 或减少接口数；**不要**为此多开并发扫描               |
| `datasource probe report write failed`                        | 磁盘/权限/路径问题。tier 已应用、本轮结果只在日志；修好路径后下一轮自动重试（旧报告仍是完整 JSON）                 |
| 报告 mtime 不更新                                             | 检查 `DATASOURCE_PROBE_INTERVAL_MIN > 0`、日志里出现过 `datasource probe scheduler enabled`、首次 60s 延迟是否已过 |
| 报告文件不是合法 JSON                                         | scheduler 的原子 rename 不会写出半截文件；检查是否有人用 `>` 直接重定向覆盖                                        |
| 进程内 tier 与报告不一致                                      | 预期：tier 只在启动时按磁盘报告 + pin 应用一次，运行期由 scheduler 改进程内 registry；多副本各自独立               |
| 想立刻体检一次                                                | 仍可用 §1.1 的 `POST /probes/run`（配 `DATASOURCE_ADMIN_TOKEN`，并注意 §8.4 重叠），或直接停进程跑 CLI             |

监控建议：采集 `datasource probe sweep finished` 的 `totals / applied / suppressed /
skipped / elapsedMs`；对"报告 `generatedAt` 年龄 > 2 × interval"与连续 `failed` 上升告警。

### 8.6 测试与验证（不联网）

`apps/api/src/datasource/__tests__/scheduler.test.ts` 新增 **14** 条：

1. 非法 `intervalMs` / `initialDelayMs` → `RangeError`（不会建立忙循环）；
2. 默认 60s 首次延迟，之后按 interval 执行（`vi.useFakeTimers()`，不真等 60s）；
   扫描输入 = registry 白名单；
3. `stop()` 清理定时器（`vi.getTimerCount() === 0`）且不再执行；重复 `stop()` 幂等；
4. in-flight：上一轮未结束时到点的 tick 被跳过并记 warn，且不排队；
5. 扫描抛错 → 记 error、下一周期继续；
6. 报告写盘失败 → 记 error、下一周期继续（tier 已应用）；
7. pin 先应用、`downgrade-only` 压制升级、pinned id 被跳过，`tierDecisions` 精确断言；
8. `DATASOURCE_TIER_POLICY=all` 时升级被应用；
9. 报告形状与 CLI / `loadTierOverrides` 兼容（`probes/summary/tiers/interfaces/declaredTiers`）；
10. 默认 runner（真 `probeAll` + stub `fetch`）能跑通并产出 ok 采样；
    11–14. `atomicReportWriter`：真实临时目录写盘且无 `.tmp` 残留、写出的文件可被
    `loadTierOverrides` 读取；stale 报告被整体替换；注入 fs 断言
    `mkdir → write(tmp) → rename(tmp, target)` 顺序（从不直接打开 target 写入）；
    `rename` 失败时 reject（由 scheduler 记 error 并重试）。

`pnpm --filter @epoch/api test` 全绿（写文档时 124 条，其中 `routes/datasource.test.ts`
既有 27 条行为与响应形状不变），`pnpm --filter @epoch/api typecheck`、
`pnpm typecheck`（turbo，10 个包）均通过。验收命令同 §六。

### 8.7 本轮边界与后续

- 未做：固定钟点（cron 语义）、扫描进度上报、跨进程互斥（多副本）、失败告警
  webhook；scheduler 的失败重试是"下一个 interval 再跑一轮"，不是退避重试。
- 若后续把 HTTP 触发与 scheduler 的 in-flight 合并为同一个进程级互斥锁，
  §8.4 的"可能重叠"就能消除；本轮为避免改动既有路由，仍保持两个独立标志。

## 九、访问预算（task-45 / M20）

> 背景：M20 确认「爬虫式访问、高频会被官方拦截」不是理论风险——腾讯 `fqkline` 返回 **501**、
> 东财 `push2/push2his` 触发 WAF 整域断连都是实测证据。本节把探针的**访问预算**写实：发多少、
> 多快、什么时候停。规范全文见 [../operations/crawl-policy.md](../operations/crawl-policy.md)，本节是它在探针侧的落地。

### 9.1 一次全量扫描的预算

| 项目         | 默认值                                                 | 说明                                                                                                                                                                                              |
| ------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 采样次数     | **每接口 1 次**（`--samples` 默认 **1**）              | `samples=2/3` 只用于临时排障：耗时与上游压力线性增加                                                                                                                                              |
| 请求间隔     | 串行；任意两次 `≥350ms`，push2 类端点**前后各** 1200ms | 取相邻两侧 `rateLimitClass` 冷却的较大值。**探针尚未接入 `HostPolicy`**（task-44 遗留，见 [host-politeness.md](host-politeness.md) §十.3）；接线后按 `max(本间隔, HostPolicy.minIntervalMs)` 生效 |
| 单请求超时   | 25s（`REQUEST_TIMEOUT_MS`）                            | 超时记为 `failed`，不重试                                                                                                                                                                         |
| 整轮时间上限 | **`--max-duration-ms` 默认 120000（2 分钟）**          | 到点停止发起新请求，报告照常落盘                                                                                                                                                                  |
| 一轮规模     | 16 个内置接口 ≈ **20s**                                | 16 次请求 + 冷却，典型网络下的量级；坏网络会更久，但有 2 分钟上限                                                                                                                                 |
| 失败处理     | 某接口**首次失败即停**，不重试                         | 一个接口失败不影响其他接口；报告里 `status=failed` + `errorCode`                                                                                                                                  |
| 触发频率     | **每接口每天 ≤1 次**（一轮全覆盖即可）                 | scheduler 建议 `DATASOURCE_PROBE_INTERVAL_MIN=1440`，或外部 cron 每日一次                                                                                                                         |
| 并发         | 单进程、串行、**并发 1**                               | 不允许 fan-out；HTTP 触发与 scheduler 不要同时挂高频（§8.4）                                                                                                                                      |
| 时间窗       | 建议 **20:00–次日 07:00**，避开 09:15–15:30 盘中       | 至少与灌数任务错峰（§9.4）                                                                                                                                                                        |

> 历史记录提示：`docs/data/probe-report.json` 里写的「每接口 3 次采样」是 M14–M18 时代的旧默认，
> **从 M20 起默认改为 1 次**；那份文档是历史实测记录，不回改。

### 9.2 `--max-duration-ms`：超时停止的语义

`probe-cli` 新增 `--max-duration-ms <n>`（默认 `120000`；`0` = 不限，**不推荐**）：

- **检查点**：每次请求**之前**、以及两次请求之间的等待里；已经在飞的请求允许跑完（不强杀在途 HTTP）。
- **到点行为**：不再发起新请求，**仍然写出报告**；
  `stopped = { reason: "max-duration", elapsedMs, probedEndpoints, skippedEndpoints }`。
- **未采样接口的表示**：`tiers[].status = "skipped"`，`recommendedTier` 保持声明值——
  这样半截报告**不会**把没测到的接口误判成 `blocked`（「没跑」≠「坏了」）。
- **`--write-tiers`**：`interfaces` 只包含本轮**真实采样**的接口，避免给未测接口写覆盖。
- 超时停止不是失败：退出码仍为 0；`summary.totals` 只统计本轮真实采样。

### 9.3 失败只采 1 次（不重试）

- 每个接口无论配置几次采样，**首次 `failed` 立即结束该接口**（`stopAfterFirstFailure: true`）。
- 不重试、不换 UA、不换出口、不并发补采——重试 WAF 响应只会延长/扩大封禁（M12 教训）。
- 连续两轮同一接口 `failed`：在 `config/tier-pins.json` pin 为 `blocked`，**不要**再触发探针「试试好了没」；
  冷却 **≥30 分钟**后单接口单次确认（处置流程见 [../operations/crawl-policy.md](../operations/crawl-policy.md) §五）。

### 9.4 避免与其他任务叠加（同一出口 IP）

探针、`ingest`、`ingest:universe`、`backfill` 共用同一个出口 IP，请求会**累加**在对方的 WAF 计数上。
2026-12-03 的实测是「突发约 130–150 个请求 → 整域断连」，而一轮探针只有 16 个请求——
**单独跑探针不危险，危险的是和批量灌数撞在一起。**

| 组合                                                | 结论                                        |
| --------------------------------------------------- | ------------------------------------------- |
| 探针 + `ingest:universe` 同时跑                     | **禁止**。串行安排，至少间隔 30 分钟        |
| scheduler（`PROBE_INTERVAL_MIN>0`）+ 外部 cron 探针 | 禁止同时高频；二选一（§8.4）                |
| 探针失败后立刻再跑一轮                              | **禁止**。冷却 ≥30 分钟，或直接 pin blocked |
| 单接口排障（`--samples 1`、只跑该接口）             | 允许，但同一 host 30 分钟内 ≤2 次           |

### 9.5 速查

```bash
# 默认即礼貌：每接口 1 次采样，整轮 2 分钟上限
pnpm --filter @epoch/datasource probe

# 排障：显式多采样 + 更长的整轮上限（仅人工使用）
pnpm --filter @epoch/datasource exec tsx src/endpoints/probe-cli.ts \
  --samples 2 --max-duration-ms 300000 --out "$TEMP/probe-debug.json"
```

| 参数 / 环境变量                      | 默认值                        | 作用                                       |
| ------------------------------------ | ----------------------------- | ------------------------------------------ |
| `--samples`                          | `1`                           | 每接口采样次数（>1 仅排障）                |
| `--max-duration-ms`                  | `120000`                      | 整轮时间上限，到点停止（`0`=不限，不推荐） |
| `--out`                              | `docs/data/probe-report.json` | 报告路径（相对仓库根）                     |
| `--write-tiers`                      | 关                            | 额外写出 `interfaces[].recommendedTier`    |
| `DATASOURCE_PROBE_INTERVAL_MIN`      | `0`（关）                     | scheduler 间隔；每日体检建议 `1440`        |
| `DATASOURCE_PROBE_INITIAL_DELAY_SEC` | `60`                          | 启动后首次扫描延迟                         |
| `DATASOURCE_TIER_PINS`               | `config/tier-pins.json`       | 人工 pin（被封接口的「记忆」）             |
| `DATASOURCE_TIER_POLICY`             | `downgrade-only`              | 报告建议只允许降级，升级靠人工             |
