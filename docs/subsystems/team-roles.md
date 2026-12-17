# 研究团队：角色隔离与裁决

> 依据：[`team`](../../apps/api/src/agent/team) · [`team.ts`](../../packages/db/src/schema/team.ts)

[团队审查](agent-harness.md) `team_review` 和独立审查运行共用下文的审批流程，但会话工具不自动加载账户持仓。详见 [组合快照](portfolio-snapshot.md)。

## Leader 协作与审查的边界

[团队协作](../../apps/api/src/agent/team/collaboration.ts) `team_collaborate` 是独立的可选工具，不产生审批或交易许可。Leader 是当前会话；成员模式、职责和互评开关保存在该模式的工具配置中。新会话加载配置，按调用者的模式列表解析 2–4 个席位，缺失的模式不回退。成员可复用同一模式，但职责必须不同。

用户明确发送「团队协作：目标」后，Leader 用一次工具调用分配每个席位的任务。成员独立并行执行，仅开放模式许可的只读研究工具，不传父会话历史、记忆、文件或授权。至少两人提交成果且开启互评时，每人再收到其他成员的公开摘要，复核一轮。每轮每名成员至多四个模型回合，每回合最多三个工具调用。成员用量计入当前会话预算。失败成员明确标注，全部失败时工具报错，最终文本由主会话继续生成。

短线席位可按模式调用[环境对照、固定名单复盘、注意力配对、主动成交与只读接力回测](agent-harness.md#短线擒龙)，不进入主会话的预案账本或研究登记。分工时只派一席拉取同一批分钟线，付费开盘逐笔回放仅主会话可用。环境对照与回测共享原始日线，不能当成独立证据；组员不能创建实验、策略或把留出集用于调参。

用[编排测试](../../apps/api/src/agent/team/collaboration.test.ts)检查交付、隔离和失败分支，用[会话测试](../../apps/api/src/agent/team/runs.test.ts)检查配置归属和历史回放。对话与轨迹复用[成员进度](../../apps/web/src/components/agent/collaboration.tsx)。

## 一、角色总览

| 角色（`RoleName`） | 阶段           | 职责                         | 输入（隔离 JSON）                                                              | 输出（zod 校验）                                                       | 禁止                                           |
| ------------------ | -------------- | ---------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------------- |
| `proposer`         | 研究           | 提出一条可证伪假设           | `question`、可选 `hypothesisId`                                                | `HypothesisSpec`                                                       | 读行情、写代码、看下游产物                     |
| `implementer`      | 实现           | 把已批准假设写成策略规则     | `hypothesis`、`dataContract`                                                   | `StrategySpec`（`dataContractId` 必须回显冻结契约）                    | 看历史实现/结果、改假设或契约                  |
| `critic`           | 反方审计       | 只读审计，输出问题清单       | `hypothesis`、`dataContract`、`strategy`、`results`（外部执行结果，可为 null） | `Finding[]`（0..100 条）                                               | 修改任何东西、执行回测                         |
| `replicator`       | 独立复现       | 只按假设 + 冻结契约独立复现  | `hypothesis`、`dataContract`                                                   | `ReplicationResult`（含 `refutations`）                                | 看实现、看 findings、复用实现代码              |
| `factChecker`      | 证据核查（新） | 核对证据是否真的支持结论     | `hypothesis`、`dataContract`、`strategy`、`replication`                        | `{ verified, issues[], missingEvidence[] }`                            | 看 findings/研究问题、修改任何东西、猜测通过   |
| `portfolioManager` | 组合风控（新） | 决定进组合/搁置/否决         | `strategy`、`factCheck`、`existingPortfolio`（可为空）                         | `{ decision: include\|park\|reject, weight?, rationale, riskFlags[] }` | 看 findings/replication 细节、改策略、编造权重 |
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

- `decision` 三态：`include`（可进组合）/ `park`（继续研究，当前不交易）/ `reject`（放弃该候选）。
- `weight`（0..1，NAV 占比）**可省略**：没有组合/仓位证据时必须省略，不能编造。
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

独立团队运行可将结果以 JSON 写入 [团队表](../../packages/db/src/schema/team.ts)。会话工具返回的是审查摘要，不等于创建了同一份独立团队记录。反序列化旧数据和角色缺席场景时，分别检查 [传输契约](../../apps/api/src/routes/agent/dto.ts) 和 [持久化测试](../../apps/api/src/agent/team/runs.persistence.test.ts)。
