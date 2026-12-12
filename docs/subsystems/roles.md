# 角色权限分级（P4）

> 架构收尾清单第 4 项：让「Agent 提议、人类审批、执行分离」真正落到**用户角色**上，而不是只落在 agent prompt 或前端按钮上。
>
> 相关代码：`packages/db/src/schema/auth.ts`、`packages/db/drizzle/0008_closed_peter_parker.sql`、
> `packages/auth/src/index.ts`、`apps/api/src/middleware/session.ts`、`apps/api/src/middleware/roles.ts`、
> `apps/api/src/routes/{research,strategy,paper}.ts`、`apps/api/src/routes/agent/team.ts`、
> 测试：`packages/db/src/__tests__/auth-role.test.ts`、`apps/api/src/routes/roles.test.ts`。

## 1. 问题：人闸是「任意登录者」

改动前，平台已经有登录、人闸（team gate / hypothesis status / strategy lifecycle）和审计，但**没有角色**：

- `POST /api/v1/agent/team/runs/{id}/gate` 只要求「已登录」——同一个 researcher 可以自己发起、
  自己审批；
- 策略 lifecycle（`/transition`、`/bury`）同样只要求会话；注册一个策略和发布/埋葬一个策略的权限一样；
- paper 账本与研究工作记录对任何登录用户开放写入；
- 「executor」只存在于架构文档里，代码中没有任何 tier。

结果是「Agent 提议、人类审批、执行分离」里**审批**这一环无法证明：审计能记下是谁点的，但不能
说明这个人是否有资格点。

P4 把角色做成数据库里的一等列，并在**写路径**上强制执行。

## 2. 角色模型：四级、单向包含

| 角色         | 等级 | 定位                           | 能做                                                        |
| ------------ | ---- | ------------------------------ | ----------------------------------------------------------- |
| `viewer`     | 0    | 只读观察者（演示页、外部评审） | 读所有公开证据面；不能写任何东西                            |
| `researcher` | 1    | 研究者（默认角色）             | 提议/登记假设、实验、验证、证据、paper 账本；不能审批/埋葬  |
| `approver`   | 2    | 审批人（人闸的「人」）         | 审批 team gate、推进/埋葬策略，以及 researcher 的全部能力   |
| `executor`   | 3    | 执行人（未来执行通道）         | 目前与 approver 等价；预留「真正下单/执行」通道，本轮未启用 |

等级是**单向包含**：`viewer < researcher < approver < executor`，高等级隐含低等级能力。
守卫永远问「至少需要哪一级」（`enforceRole(c, "approver")`），不会逐个 endpoint 枚举禁止项。

> 为什么 researcher 不能审批自己的提议：分工的意义在于**同一个人的判断不能同时是提议和批准**。
> 本轮不做「不能审批自己发起的 run」的 owner 维度校验（那是下一步的组织模型），角色先把
> 「谁有资格审批」钉死。

## 3. 数据模型：`users.role`

`packages/db/src/schema/auth.ts`：

```ts
export const USER_ROLES = ["viewer", "researcher", "approver", "executor"] as const;
export const DEFAULT_USER_ROLE = "researcher";
```

| 列     | 类型 | 约束                                                               |
| ------ | ---- | ------------------------------------------------------------------ |
| `role` | text | `NOT NULL DEFAULT 'researcher'` + `CHECK (role in (…USER_ROLES…))` |

- 单一事实来源是 `USER_ROLES`：`CHECK` 由它生成，`@epoch/auth` 与 API 守卫引用同一个常量，
  三者不会漂移；数据库层面拒绝 `'admin'` 这类未定义角色（测试直接插 `admin` 验证 CHECK）。
- 默认 `researcher` 是刻意的：它**能工作但不能审批**。新注册用户不会因为默认值意外获得审批权。
- **迁移 `0008_closed_peter_parker.sql`**：`ALTER TABLE users ADD role text DEFAULT 'researcher'
  NOT NULL CONSTRAINT users_role_check CHECK(...)`。SQLite 的 `ADD COLUMN` 会为既有行补上默认值，
  所以**没有单独的数据回填步骤**，旧账号迁移后一律是 `researcher`。
  > 实现注记：`drizzle-kit generate` 因新增 CHECK 选择了「重建表」策略，生成的重建语句会从一个
  > 尚不存在 `role` 列的旧表 `SELECT role`，在真实升级路径上必然失败。已按工具语义把它收敛为
  > 等价的单条 `ALTER TABLE … ADD COLUMN`（schema、drizzle snapshot、journal 不变，后续 generate
  > 仍以 snapshot 为准）。这是`db:generate` 产物的一次必要修正，不是手写 schema。

### 如何授予角色

没有 HTTP endpoint 可以改角色（`user.additionalFields.role.input = false`，Better Auth 的
sign-up / update-user 无法设置它），这是故意的：**角色是运营动作，不是自助资料**。

```sql
-- 授予审批权（生产库直接执行，或走后台/运维脚本）
UPDATE users SET role = 'approver', updated_at = (cast((julianday('now') - 2440587.5)*86400000 as integer))
WHERE email = 'alice@example.com';

-- 收回写权限
UPDATE users SET role = 'viewer' WHERE email = 'bob@example.com';

-- 审计：谁在什么时候动过角色（建议同时写一条操作日志）
SELECT id, name, email, role FROM users ORDER BY email;
```

`@epoch/auth` 的 `createAuth` 里声明了 `user.additionalFields.role`（`required: false`,
`input: false`, 默认 `researcher`）：Better Auth 只会返回声明过的字段，这一步让 `getSession()`
的 user 带上 `role`；`apps/api/src/middleware/session.ts` 再用 `toSessionUser()` 把它收敛成
`SessionUser`（`role: UserRole`）。**角色在每次请求解析 session 时从数据库读取**（Better Auth
未启用 cookie cache），改库后下一次请求即生效，无需重启。

## 4. 守卫：`enforceRole` / `requireRole`

`apps/api/src/middleware/roles.ts` 是唯一实现：

```ts
await enforceRole(c, "researcher", { entity: "research" }); // 手写守卫（handler 内）
app.use(
  "/api/v1/research/strategies/:id/transition",
  requireRole("approver", { entity: "strategy" }),
);
```

四条规则：

1. **`auth: null` 的 boot 全部放行。** 测试 harness、本地 demo、嵌入式壳可以不带 auth provider
   启动；此时 role 检查是 no-op，保证既有 386 条 API 测试与公开演示页不变。**生产必须启用 auth**：
   `apps/api/src/index.ts` 无条件 `createAuth(...)`，只有测试/嵌入场景才会传 `auth: null`。
2. **没登录是 401，不是 403。** 配了 provider 但无 session → `UNAUTHORIZED`（沿用既有契约）；
   已登录但等级不够才是 `FORBIDDEN_ROLE`。
3. **缺失/未知角色按 `viewer` 失败关闭。** 一个手工改坏或旧数据里的 `role` 不会因为「不是已知角色」
   而放行；`viewer` 是能写操作永远拿不到的等级。
4. **每次拒绝都写 `auth.role_denied` 审计**（见第 7 节），然后抛 403。

403 响应（沿用 `ApiErrorSchema` 信封）：

```json
{
  "error": {
    "code": "FORBIDDEN_ROLE",
    "message": "This operation requires the \"approver\" role or higher; the current user has the \"researcher\" role.",
    "requestId": "…",
    "details": { "required": "approver", "actual": "researcher" }
  }
}
```

### 守卫顺序：401 → 403 → 423

paper 写路径同时受 P2 的 KILL SWITCH 约束。顺序是刻意的：

1. `401 UNAUTHORIZED`：没登录；
2. `403 FORBIDDEN_ROLE`：登录了但不够级（`viewer`）；
3. `423 KILL_SWITCH_ACTIVE`：有资格写，但平台被冻结。

**先授权、后运行状态**：一是语义正确（"你不能做这件事"和"平台现在冻结"是两件事），二是避免向
无权限的调用者泄露平台当前是否被冻结。测试 `roles.test.ts` 固定了这一顺序：冻结后 `viewer` 仍是
403，`researcher` 才是 423。

## 5. 角色矩阵（资源 × 角色）

| 资源 / 操作                                                    | viewer | researcher | approver | executor |
| -------------------------------------------------------------- | :----: | :--------: | :------: | :------: |
| 读：市场、研究记录、策略状态、paper 证据、团队 run、审计       |   ✅   |     ✅     |    ✅    |    ✅    |
| 写：研究假设 / 实验 / 验证 / gate 证据、快照、registry 登记    |   ❌   |     ✅     |    ✅    |    ✅    |
| 写：策略 lifecycle（`/transition`、`/bury`）                   |   ❌   |     ❌     |    ✅    |    ✅    |
| 发起：`POST /agent/team/runs`（消耗模型预算、产生证据）        |   ❌   |     ✅     |    ✅    |    ✅    |
| 审批：`POST /agent/team/runs/{id}/gate`（人闸）                |   ❌   |     ❌     |    ✅    |    ✅    |
| 写：paper 账本（开户、NAV、fills、derive、apply-gate）         |   ❌   |     ✅     |    ✅    |    ✅    |
| 执行：真实下单 / 执行通道                                      |   —    |     —      |    —     |    —     |
| 风控：`/risk/kill`、`/risk/reset`（本轮仅要求登录，见第 9 节） |   ❌   |     ✅     |    ✅    |    ✅    |

「读」在配了 auth 的部署里保持公开的是**证据面**（研究记录、策略生命周期、paper 证据、团队 run 的
公开列表/详情、审计在配置 auth 时需要登录）——这是既有设计（"evidence, not secrets"），P4 没有收紧
读权限，只收紧写权限；`viewer` 因此可以完整阅读，不能改动。

### 端点 → 最低角色（实现映射）

| 端点                                                                                                        | 守卫位置                                     | 最低角色     |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------ |
| `POST /api/v1/research/hypotheses`、`…/hypotheses/{id}/status`                                              | `routes/research.ts` 的 `/research/*` 中间件 | `researcher` |
| `POST /api/v1/research/experiments`、`…/{id}/validate`、`…/{id}/gates`                                      | 同上                                         | `researcher` |
| `POST /api/v1/research/snapshots`、`POST /api/v1/research/registry`                                         | 同上（registry 在 `/research/*` 下）         | `researcher` |
| `POST /api/v1/research/validate`                                                                            | 无（见下）                                   | 公开         |
| `POST /api/v1/research/strategies/{id}/transition`、`…/bury`                                                | `routes/strategy.ts` 的路径中间件            | `approver`   |
| `POST /api/v1/agent/team/runs`                                                                              | `routes/agent/team.ts` handler 内            | `researcher` |
| `POST /api/v1/agent/team/runs/{id}/gate`                                                                    | `routes/agent/team.ts` handler 内            | `approver`   |
| `POST /api/v1/paper/accounts`、`…/{id}/nav`、`…/{id}/fills`、`…/{id}/derive-portfolio`、`…/{id}/apply-gate` | `routes/paper.ts` 的 `/paper/*` 中间件       | `researcher` |

两个刻意的例外/顺序细节：

- **`POST /research/validate` 保持公开**：它是无持久化的纯计算端点（限流保护不变），公开演示页依赖它。
  它不产生证据，所以不属于「研究写操作」；所有会落库的研究写端点都要求 `researcher+`。
- **策略写路径从 `/research/*` 的 researcher 守卫中豁免**，由 strategy 模块以 `approver` 单独守卫；
  否则 researcher 尝试 transition 会收到「需要 researcher」（错误信息不准确），而不是「需要 approver」。

## 6. 与 Agent 的关系

- **Agent 不是用户，没有会话、没有角色。** Agent 的权限边界是它被绑定在哪个**发起人**的 run 上：
  `POST /agent/team/runs` 由某个 `researcher+` 用户发起，`team_runs.user_id` 记录发起人，run 的
  读取/审批都按这个 owner 过滤（P3 的 team 持久化）。
- **Agent 不能代替人类审批。** `POST …/gate` 是 HTTP 上唯一的人闸写入口，要求 approver+ 的**人类
  会话**；agent 工具（`apps/api/src/agent/tools.ts`）里没有 gate 写入工具，也没有调用 gate 的路径。
  即使未来给 agent 加工具，它也只能拿到发起人的权限上下文，而发起人是 researcher 时无法审批。
- **「执行」是角色不是 agent。** `executor` 等级存在，但本轮没有执行通道；一旦实现，执行端点应要求
  `executor`，并且仍然复用本文件的 `enforceRole`（不在 agent 侧做判断）。

## 7. 审计

| action             | 何时写                                         | payload 关键字段                                                                     |
| ------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `auth.role_denied` | 每次角色不足导致的 403（在写任何业务数据之前） | `required`, `actual`, `declared`, `operation`（方法+路径或点号名）, `path`, `method` |

- `entity` 是被尝试的资源类别：`research` / `strategy` / `paper` / `team_run` / `auth`；
- `actorId` 是发起请求的登录用户 id（不是 agent）；审计表无外键，用户删除不影响历史；
- 审计写入失败只 `logger.warn`，**不改变拒绝结果**（fail-closed，不能因为审计故障放行）；
- 查询示例：`GET /api/v1/audit?action=auth.role_denied`（配置 auth 时需登录）。

## 8. 测试

- `packages/db/src/__tests__/auth-role.test.ts`（4 条）：省略 role 时默认 `researcher`；四级角色都能写入；
  直接插入 `admin` 被数据库 CHECK 拒绝（错误原因来自 SQLite）；role 可独立于身份列更新。
- `apps/api/src/routes/roles.test.ts`（26 条）：等级序关系；viewer 调研究写 → 403 `FORBIDDEN_ROLE`
  （`details.required` / `details.actual` 齐全）；researcher/approver/executor 能写研究；策略
  transition/bury 对 viewer/researcher → 403（required=approver），approver/executor → 201；gate 对
  viewer/researcher → 403、approver/executor → 200；团队 run 发起 viewer → 403、researcher → 通过角色
  守卫到达既有 `503 AGENT_DISABLED`；paper 写 viewer → 403、researcher+ → 201；未登录研究/策略/gate/paper
  写 → 401；`auth: null` 全部放行；`auth.role_denied` 审计（required/actual/actor/entity）；未知角色按
  viewer 失败关闭；拒绝后无副作用（假设数量不变、策略不存在）；**403 先于 423** 的冻结顺序测试；以及
  一条真实 Better Auth 端到端用例（sign-up + `getSession()` 返回 `role: "researcher"`，防止
  `additionalFields.role` 被删掉后所有用户静默退化为 viewer）。
- 既有基线保持全绿：db 160 → **164**；api 386 → **412**（既有测试里的 session stub 补了 `role`
  字段，team 测试的 stub 用户是 `approver` 以便继续走人闸路径）。

## 9. 边界与后续

- **风控动作仍只要求登录**：`POST /risk/kill`、`/risk/reset` 是本轮范围外的既有端点（P2），冻结/解冻
  关系到全平台写路径，建议下一轮把它们提升到 `approver+`（一行 `enforceRole`，但要同步改 P2 测试）。
- **agent 会话/消息/usage 仍未分级**：这些端点目前只要登录；`viewer` 仍可开 agent 会话。若希望
  `viewer` 完全只读，下一轮把 `/agent/*` 的写端点接到 `researcher+`。
- **executor 通道未启用**：等级已存在且可授予，但没有任何端点要求它；「执行」目前等价于
  researcher 的 paper 写。真正的执行通道（下单、实盘）落地时再加 `requireRole("executor")`。
- **组织 / 多租户**：当前 role 是**全局**的（一个用户一个角色，作用于整个平台）。多租户需要把角色
  下沉到 `(organization_id, user_id)` 的成员表，并让 `enforceRole` 接收资源所属组织；`users.role`
  可作为「最后登录的默认角色」或完全废弃。这是 roadmap 里「多租户（工作区、成员、角色）」的内容。
- **不能审批自己发起的 run**：owner 维度（四眼原则）留给组织模型；现在同一 approver 可以审批
  自己发起的 run——角色只保证「有审批资格」。
- **角色变更的传播**：无 cookie cache，改库后下一次请求生效；如果未来开启 Better Auth 的
  cookie cache，需要在改角色时主动使会话失效，否则角色变更会延迟到缓存过期。
