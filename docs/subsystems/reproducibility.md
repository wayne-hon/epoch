# 可复现登记（Reproducibility Registry）

> 依据：[`registry.ts`](../../packages/db/src/repositories/registry.ts) · [`registry.ts`](../../apps/api/src/services/registry.ts)

## 一、为什么需要它

原有的研究账本（hypotheses → experiments → trials）记录了"跑过几次"，但没有记录"用什么配置、看到哪一天的数据、用什么随机种子"跑出来的。这带来两个具体问题：

1. **复现不可验证**：同一条 trial 只能看到 `params/metrics`，无法证明它是由某份配置在某份数据上产生的；换个人重跑，即使结果不同也无法判定是代码漂移还是数据漂移。
2. **重复"发现"**：同一个配置在同一份数据上被反复登记，看起来像多次独立实验，实际是同一份证据——DSR 的试验次数会被虚增。

登记表用**内容寻址**解决这两点：`(configHash, dataAsOf, seed)` 唯一，三元组相同就是同一个运行。

滚动验证的登记配置含 `executionVersion: 2`，区分成交成本和历史容量的计算口径，旧记录不回填。用[服务测试](../../apps/api/src/services/__tests__/registry.test.ts)和[路由测试](../../apps/api/src/routes/registry.test.ts)核对同版本去重。只读短线回测返回独立的配置与数据哈希，不写入此表；若没有保存原数据，哈希只能检测变化，不能还原历史。

## 二、表与索引

迁移文件：`packages/db/drizzle/0001_early_leader.sql`（`pnpm --filter @epoch/db db:generate` 生成，未手改）。

### `experiment_registry`

| 列                  | 类型                        | 说明                                                 |
| ------------------- | --------------------------- | ---------------------------------------------------- |
| `id`                | text PK (uuid)              | 行 id                                                |
| `run_id`            | text NOT NULL               | 调用方的运行标识（如 `trial:<uuid>`），**唯一**      |
| `hypothesis_id`     | text → research_hypotheses  | 可空；假设删除时 SET NULL（证据不随级联消失）        |
| `experiment_id`     | text → research_experiments | 可空；实验删除时 SET NULL                            |
| `code_version`      | text NOT NULL               | 引擎/代码版本（当前取 API 包版本）                   |
| `config_hash`       | text NOT NULL               | 规范化 JSON 的 sha256（64 位小写 hex）               |
| `data_as_of`        | text NOT NULL               | 数据截止日 `YYYY-MM-DD`（运行能看到的最新 bar 日期） |
| `universe_snapshot` | JSON                        | 冻结的标的/市场/合约乘数快照                         |
| `seed`              | integer NOT NULL default 0  | 随机种子；确定性引擎为 0                             |
| `config`            | JSON                        | 完整配置文档（哈希输入）                             |
| `created_at`        | integer (timestamp_ms)      | UTC 毫秒，仓储层返回 ISO 字符串                      |

索引：

- `experiment_registry_triple_uq` **UNIQUE** `(config_hash, data_as_of, seed)` —— 可复现性的硬约束。
- `experiment_registry_run_id_uq` **UNIQUE** `(run_id)`。
- `experiment_registry_experiment_idx`、`experiment_registry_hypothesis_idx`、`experiment_registry_created_idx`（列表按创建时间倒序）。

### 规范化 JSON 与哈希

`canonicalJson()` 递归排序对象键、丢弃 `undefined` 成员、数组保持顺序；`computeConfigHash()` 对其做 sha256。因此：

- 同样的配置**用不同键序构造**得到同一个哈希（仓储测试覆盖）；
- 数组顺序是数据，交换 `[5,10]`/`[10,5]` 会改变哈希（同样被测试覆盖）；
- 非有限数字、循环引用、函数等不可 JSON 化的值会**抛错**，而不是被静默哈希成一个有歧义的文档。

## 三、仓储 API（`@epoch/db`）

`packages/db/src/repositories/registry.ts`：

| 函数                                                                | 行为                                                                                             |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `registerExperiment(db, input)`                                     | `BEGIN IMMEDIATE` 内先查后插；三元组已存在 → 返回原行 `created: false`；否则插入 `created: true` |
| `getByRunId(db, runId)`                                             | 按运行标识读；不存在返回 `null`                                                                  |
| `listRegistry(db, {experimentId?, hypothesisId?, limit?, offset?})` | 创建时间倒序，可按实验/假设过滤                                                                  |
| `canonicalJson` / `computeConfigHash`                               | 规范化 JSON 与哈希，供调用方自证                                                                 |
| `normalizeDataAsOf`                                                 | 接受 `YYYY-MM-DD` 或带时间的 ISO，统一截为日期；非法格式抛错                                     |

**唯一性语义**：`runId` 重复但三元组不同 → 数据库唯一约束报错（调用方 bug，不做静默覆盖）。三元组重复但 `runId` 不同 → 返回**第一次登记的行**（内容地址优先于调用方标识）。这样做的好处是重跑幂等、且不可能出现"同一配置的第二次发现"。

## 四、接线：验证成功即登记

`apps/api/src/routes/registry.ts` 的 `recordValidationEvidence()` 被 `POST /api/v1/research/experiments/{id}/validate` 调用（`apps/api/src/routes/research.ts`）：

- `runId = trial:<trialId>`（每次验证都有自己的 trial，因此 runId 唯一）。
- `dataAsOf = report.window.to` —— 验证引擎实际看到的**最新 bar 日期**，不是"今天"；数据源/回填变化会自然地改变三元组。
- `seed = 0`（当前引擎是确定性的）。
- `config` 使用生效的参数网格、窗口、资金、校准设置、数据截止日和质量信息，结构见 [登记服务](../../apps/api/src/services/registry.ts)。
- 同一配置重复验证：trial 继续增加（每次尝试都是一次自由度，DSR 诚实计数），但 registry 只有一行——**attempt 与 discovery 分离**。
- 登记失败不改变验证结果：trial 已落库，此时返回 500 会让客户端重试并重复计数，因此路由捕获异常、`logger.warn` 后继续返回 200（可观测的失败，不放大成用户故障）。

## 五、HTTP 契约

| 方法 | 路径                                                                   | 说明                                                                                                                     |
| ---- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| POST | `/api/v1/research/registry`                                            | 登记一条运行；新建 → **201** `{entry, created:true}`；同三元组已存在 → **200** `{entry, created:false}`；body 非法 → 400 |
| GET  | `/api/v1/research/registry?experimentId=&hypothesisId=&limit=&offset=` | 列表（创建时间倒序，默认 50、上限 200）；GET 公开                                                                        |

写入沿用 `/api/v1/research/*` 的既有中间件：配置了 auth 时非 GET 需要登录；`auth: null`（测试/本地无鉴权）按 system 处理。每次登记（包括去重那次）都会追加 `registry.register` 审计条目。

## Agent 与 HTTP 的证据边界

登记记录的 universe 是此次运行传入的样本，不是全市场历史成分证明。配置与数据质量共同进入内容地址，代码版本单独记录；比较两次运行时同时核对构建版本、数据截止日与 [时点覆盖](pit-snapshot.md)。登记失败应检查审计和 trial，不能盲目重跑。

### 验证工具 run_validation

只有带实验 ID 的验证才追加实验 trial。保存工作区文件和账号记忆是另外的写入路径，见 [会话契约](agent-harness.md)。

- 带 `experimentId`：`validateExperiment(..., { source: "agent" })` 追加 trial，并把本次运行登记进 registry（`runId = trial:<trialId>`，config 含参数网格/`dataAsOf`/`dataQuality`）；同时写一条 `agent.validation` 审计（`actorId = "agent:<sessionId>"`，payload 含 `trialId`/`registryId`/`codeVersion`/`dataQuality`/指标）。
- stateless（无 `experimentId`）：只写 `agent.validation` 审计，不写 trial、不登记 registry；此类计算不是可复现证据。
- 被拒绝的运行（如 experiment 不存在）同样写 `agent.validation`（`payload.status="failed"`），失败尝试不能从审计里消失。
- 审计是 best-effort：trial 已落库后审计/登记失败不改变验证结果（否则模型重试会把同一个自由度记两次），结果里以 `auditRecorded:false` / `registryId:null` 暴露。
- 工具不接受 `dataSource`/`asOf` 参数：Agent 只能对本地库历史做验证，不能绕过数据质量声明。

### 版本标识与数据质量

- `codeVersion = BUILD_ID ?? APP_VERSION ?? package.json.version`；`BUILD_ID`（CI 构建号/git sha）优先，用于区分同一版本号下的多次部署。解析函数 `resolveCodeVersion()` 在 `apps/api/src/env.ts`，HTTP 与 Agent 两条路径写入同一个值。
- registry 的 `config` 冻结 `dataQuality: { source, pointInTime, delayMinutes, asOf }`，并参与 `configHash`：同样的参数、不同的数据来源/时点得到不同内容地址，不会被去重成同一次「发现」。
- HTTP validate 与 Agent `run_validation`（带 `experimentId`）共用 `services/registry.ts` 的 `registerValidationEvidence()` 构造 `config`/`configHash`，两条入口对同一组参数得到同一个哈希；HTTP 入口只额外写 `experiment.validate` 审计。

### 已知边界

1. 没有操作系统级强制层：沙箱边界是「工具面只暴露该暴露的写」，不是进程级只读连接；若未来 Agent 需要任意 SQL/插件，必须再加 DB 级授权。
2. Agent 写 trial 是设计允许的（诚实登记优先）；产品若要求 Agent 零写，应注入只读 `Db` 句柄，而不是逐个工具删逻辑。
3. `BUILD_ID` 未注入时 `codeVersion` 退化为版本号，同一版本下的多次部署共享 `codeVersion`——CI 必须注入。
4. `DATA_PROVIDER` 仍是能力声明；PIT 判定是测量（快照 + 迟到 bar 检查），不是对上游供应商的担保。
5. stateless Agent 验证不登记 registry：没有 `experimentId` 就没有可挂靠的 trial / `runId`，只写审计。要追溯这类计算，需要先给 stateless 运行引入独立账本。

证据位置：`apps/api/src/agent/tools.test.ts`（工具面/写边界/stateless 与带实验两条路径）、`apps/api/src/services/__tests__/registry.test.ts`（Agent 与 HTTP 同一 `configHash`、dataQuality 冻结）、`apps/api/src/env.test.ts`（`BUILD_ID`/`APP_VERSION` 解析）、`apps/api/src/routes/registry.test.ts`（HTTP 登记回归）。
