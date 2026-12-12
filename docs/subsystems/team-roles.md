# Agent 团队角色扩展：事实核查 / 组合风控与少数派记录

> 范围：`apps/api/src/agent/team/**`（纯编排层，无新 I/O、无新依赖、不联网）。
> 目标：按参考架构 L1 把「4 角色」补到「6 角色」，并让少数派意见可追溯。
> 本轮**不接**真实组合数据、记忆复盘与新的 LLM provider；所有模型调用仍走注入的 `RoleRunner`。

## 一、角色总览

| 角色（`RoleName`） | 阶段           | 职责                         | 输入（隔离 JSON）                                                              | 输出（zod 校验）                                                       | 禁止                                           |
| ------------------ | -------------- | ---------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------------- |
| `proposer`         | 研究           | 提出一条可证伪假设           | `question`、可选 `hypothesisId`                                                | `HypothesisSpec`                                                       | 读行情、写代码、看下游产物                     |
| `implementer`      | 实现           | 把已批准假设写成策略规则     | `hypothesis`、`dataContract`                                                   | `StrategySpec`（`dataContractId` 必须回显冻结契约）                    | 看历史实现/结果、改假设或契约                  |
| `critic`           | 反方审计       | 只读审计，输出问题清单       | `hypothesis`、`dataContract`、`strategy`、`results`（外部执行结果，可为 null） | `Finding[]`（0..100 条）                                               | 修改任何东西、执行回测                         |
| `replicator`       | 独立复现       | 只按假设 + 冻结契约独立复现  | `hypothesis`、`dataContract`                                                   | `ReplicationResult`（含 `refutations`）                                | 看实现、看 findings、复用实现代码              |
| `factChecker`      | 证据核查（新） | 核对证据是否真的支持结论     | `hypothesis`、`dataContract`、`strategy`、`replication`                        | `{ verified, issues[], missingEvidence[] }`                            | 看 findings/研究问题、修改任何东西、猜测通过   |
| `portfolioManager` | 组合风控（新） | 决定进组合/搁置/否决         | `strategy`、`factCheck`、`existingPortfolio`（本轮恒为 `null`）                | `{ decision: include\|park\|reject, weight?, rationale, riskFlags[] }` | 看 findings/replication 细节、改策略、编造权重 |
| 人工               | 两道闸门       | hypothesis gate / final gate | 结构化请求（final gate 含 dissent）                                            | `{ approved, reason }`                                                 | 不允许「默认通过」                             |

隔离原则不变：每个角色都拿到 `createRoleContext()` 新建的深拷贝 JSON，没有 messages、工具状态或别的角色产出。
`factChecker` 与 `portfolioManager` 不投票，它们的结论只用于 fail-closed 判定与少数派记录。

## 二、流水线

```text
proposer
  → gate 1（人工批准假设）
  → implementer
  → critic
  → replicator
  → factChecker        ← 证据核对
  → portfolioManager   ← 组合与风险
  → gate 2（人工批准最终 verdict）
```

失败语义：任一角色输出不是合法 JSON 或不符合 schema → 该 run `status="failed"`、`verdict="no_trade"`，
不会把半成品传给下一个角色。

> 持久化的 `stage` 仍是 7 值（4 个研究角色 + 2 道门 + `aggregation`）。`factChecker` / `portfolioManager`
> 属于「证据聚合」阶段：它们输出非法时 `stage="aggregation"`，`reason` 里点名具体角色
> （例如 `Role "factChecker" failed: ... No trade (不交易).`）。这样历史 `team_runs.result` 不必迁移。

## 三、两个新角色的契约

### 3.1 `factChecker`

```json
{
  "verified": false,
  "issues": ["复现的成本假设没有依据"],
  "missingEvidence": ["费用模型与滑点参数"]
}
```

- **只核对证据，不给结论**：没有 `pass/reject` 字段，避免事实核查变成第二张投票。
- **fail-closed 不变量**：`verified=true` 同时 `missingEvidence` 非空会被 schema 直接拒绝
  （`FactCheckResultSchema.refine`）。因此「嘴上说通过、其实缺证据」连 schema 都过不了，run 直接 failed。
- 证据不足时唯一合法答案就是 `verified=false`；`issues` / `missingEvidence` 会进入最终 reason 与 dissent。

### 3.2 `portfolioManager`

```json
{
  "decision": "park",
  "rationale": "没有组合数据，先搁置而不是给一个编造的权重",
  "riskFlags": ["no-portfolio-data"]
}
```

- `decision` 三态：`include`（可进组合）/ `park`（继续研究，本轮不交易）/ `reject`（放弃该候选）。
- `weight`（0..1，NAV 占比）**可省略**：没有组合/仓位证据时必须省略，不能编造；本轮 `existingPortfolio=null`。
- `riskFlags` 是具体约束（集中度/行业暴露/流动性/regime/数据缺失），不是泛泛的提醒。

## 四、fail-closed 判定顺序（`aggregateVerdict`）

顺序即优先级，越靠前的规则越保守：

1. critic 有 `severity=high` 且未被可信复现反驳 → `reject`；
2. 没有独立复现 → `no_trade`；
3. 复现报告 `evidenceSufficient=false` → `no_trade`；
4. 复现 `reproduced=false` → `reject`；
5. 复现 `consistentWithImplementer=false` → `reject`；
6. `factChecker.verified=false` → `reject`；
7. `portfolioManager.decision=reject` → `reject`；
8. `portfolioManager.decision=park` → `no_trade`；
9. 否则 `pass`（非阻塞 findings 只写进 reason）。

「反驳」只有在复现本身可信（`evidenceSufficient && reproduced`）时才作数；不可信复现不能清掉 high finding。

**第 2/3 条优先于第 6–8 条**是有意的：证据根本不足时，答案应是「无法判断 → 不交易」，
而不是用下游角色（可能本身也没证据）去补一个 reject。两者都是 fail-closed，`no_trade` 更诚实；
该优先级在 reason 中不隐藏，单测 `keeps no_trade instead of reject when replication evidence is insufficient` 锁定。

## 五、少数派语义（`dissent`）

`TeamRunResult.dissent: Array<{ role, verdict, reason }>`，只在**编排角色与最终聚合 verdict 不一致**时写入：

| 角色               | 它「想要」的 verdict                                     | 什么时候记 dissent                                                                     |
| ------------------ | -------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `critic`           | 有 high finding → `reject`，否则不表态                   | 有 high finding 但最终 verdict ≠ `reject`（例如被可信复现反驳后 pass）                 |
| `factChecker`      | `verified` → `pass`，否则 `reject`                       | 最终 verdict 与之不同（如 verified 但团队 no_trade/reject；或未通过但团队判 no_trade） |
| `portfolioManager` | `include`→`pass` / `park`→`no_trade` / `reject`→`reject` | 最终 verdict 与之不同（如 include 但团队 reject）                                      |

性质：

- **只是审计证据，不是第二张票**：dissent 不改变最终 verdict；
- 人闸能看到它：`FinalGateRequest` 增加 `factCheck` / `portfolio` / `dissent`，人类仲裁时有少数派上下文；
- 人闸否决时，dissent 仍然保留在结果里（记录的是「团队聚合结论」与角色的分歧，人工否决记在 `gates`）；
- 结果落库：`team_runs.result` 是 jsonb，`dissent` / `factCheck` / `portfolio` 随结果原样持久化。

## 六、持久化与兼容

- `TeamRunResult` 新增三个字段：`factCheck: FactCheckResult | null`、`portfolio: PortfolioDecision | null`、`dissent: DissentEntry[]`。
  编排器在任何 run 上都会写全（未到达的阶段为 `null` / `[]`）。
- `packages/core` 的 `TeamRunResultSchema` 是落库契约的镜像，本轮同步增加这三个字段，**均为 optional**：
  四角色时代写入的旧行仍能 parse（并在追加人闸时原样保留），新行则完整带上少数派记录。
- `packages/core` 的 `TeamStageSchema` 保持 7 值不变（理由见第二节）。
- HTTP 形状不变：仍返回 `{ run: { ...summary, result } }`，只是 `result` 多了字段；`/api/v1/agent/team/runs` 路由未改。
  **已知缺口**：`apps/api/src/routes/agent/dto.ts` 的 OpenAPI 镜像 schema 还没有这三个字段（不在本轮写作用域），
  运行时响应已包含；后续补镜像即可让 OpenAPI 文档同步。

## 七、与 L1 参考图的对应关系

参考：`docs/design/quant-os.md` L1「多 Agent 研究团队」六角色、`docs/architecture.md` L1 行。

| L1 参考角色                 | 本仓库实现              | 状态                                                     |
| --------------------------- | ----------------------- | -------------------------------------------------------- |
| 市场研究（找机会）          | `proposer`              | 已实现                                                   |
| 策略开发（规则化）          | `implementer`           | 已实现                                                   |
| 反方审计（红队）            | `critic`                | 已实现                                                   |
| 事实证据（数字落到原文）    | `factChecker`           | **本轮新增**（证据核对；正式「引用链」待研究域数据接入） |
| 记忆复盘（情景/否定知识）   | —                       | 未实现（依赖 research 域 Graveyard / 历史 run 检索）     |
| 组合与风控（权重/一票否决） | `portfolioManager`      | **本轮新增**（决策 + 风险标记；真实组合数据待接）        |
| 多空强制辩论 + 人类仲裁     | 串行对抗 + 两道人闸     | 部分实现（多空辩论编排未做）                             |
| 少数意见入日志              | `TeamRunResult.dissent` | **本轮新增**，随 run 落库                                |

工程落点：`apps/api/src/agent/team/{types,roles,orchestrator,mock}.ts`，展示层为 `/team` 审批台（读取同一份 result）。

## 八、测试

全部使用 scripted `RoleRunner` / mock provider，不联网：

- `apps/api/src/agent/team/orchestrator.test.ts`：**26** 条（原 15 条保持绿 + 11 条新增）。覆盖全通过、factChecker 否、
  factChecker 自相矛盾（schema 拒绝）、PM reject、PM park、critic/ factChecker/ PM 三类 dissent、gate2 拦截、
  角色上下文隔离（factChecker 看不到 findings、PM 看不到 replication）、优先级。
- `apps/api/src/agent/team/runs.persistence.test.ts`：6 条保持绿，并新增断言：jsonb 往返后
  `factCheck.verified=false`、`portfolio.decision="park"`、`dissent=[factChecker]` 仍可读。
- `apps/api/src/agent/team/runs.test.ts`：12 条保持绿；mock 端到端 `roleCalls` 4→6，
  生产 runner 用例补上两个新角色的 system prompt 与输出。

验收命令：

```powershell
pnpm --filter @epoch/api typecheck
pnpm --filter @epoch/api test
pnpm typecheck
```

## 九、后续（按依赖顺序）

1. **组合数据接入**：把真实持仓/NAV/行业暴露作为 `existingPortfolio` 传给 `portfolioManager`，
   并复用 `packages/quant/src/risk.ts` 的硬约束对 `include` + `weight` 二次校验（Agent 只提议，硬约束不放开）。
2. **事实核查接证据链**：把 `experiment_registry`（configHash/dataAsOf/seed）与 PIT 快照摘要放进 `factChecker` 输入，
   让 `verified=true` 必须对应到可复现三元组，而不是只看文字。
3. **记忆复盘角色**：项目前没有第六个「memory」角色；需要 research 域（hypothesis/experiment/trial/graveyard）读取接口，
   否则只会退化成又一段 prompt。落地时同样是「读结构化摘要 → 输出结论」，而不是塞历史 transcript。
4. **多空强制辩论**：当前是 critic 单向审计；若要真辩论，需要给 critic 一个可反驳的对手（proposer/implementer 回应），
   并记录每轮论点，不能只靠多跑几个 prompt。
5. **OpenAPI 镜像**：补 `routes/agent/dto.ts` 的 `factCheck` / `portfolio` / `dissent` 字段，网页端即可展示少数派意见。
