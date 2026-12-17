# 角色权限与人工审批

> 依据：[`roles.ts`](../../apps/api/src/middleware/roles.ts) · [`auth.ts`](../../packages/db/src/schema/auth.ts) · [`roles.test.ts`](../../apps/api/src/routes/roles.test.ts)

## 2. 角色模型：四级、单向包含

| 角色         | 等级 | 定位                           | 能做                                                        |
| ------------ | ---- | ------------------------------ | ----------------------------------------------------------- |
| `viewer`     | 0    | 只读观察者（演示页、外部评审） | 读所有公开证据面；不具备研究记录写入权限                    |
| `researcher` | 1    | 研究者（默认角色）             | 提议/登记假设、实验、验证、证据；不能审批/埋葬              |
| `approver`   | 2    | 审批人（人闸的「人」）         | 审批 team gate、推进/埋葬策略，以及 researcher 的全部能力   |
| `executor`   | 3    | 执行人（未来执行通道）         | 目前与 approver 等价；预留「真正下单/执行」通道，当前未启用 |

等级是**单向包含**：`viewer < researcher < approver < executor`，高等级隐含低等级能力。
守卫永远问「至少需要哪一级」（`enforceRole(c, "approver")`），不会逐个 endpoint 枚举禁止项。

> 角色校验回答「是否有资格审批」，不代表已经校验提议人与审批人不能是同一账号。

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

## 5. 角色矩阵（资源 × 角色）

| 资源 / 操作                                                 | viewer | researcher | approver | executor |
| ----------------------------------------------------------- | :----: | :--------: | :------: | :------: |
| 读：市场、研究记录、策略状态、团队 run、审计                |   ✅   |     ✅     |    ✅    |    ✅    |
| 写：研究假设 / 实验 / 验证 / gate 证据、快照、registry 登记 |   ❌   |     ✅     |    ✅    |    ✅    |
| 写：策略 lifecycle（`/transition`、`/bury`）                |   ❌   |     ❌     |    ✅    |    ✅    |
| 发起：`POST /agent/team/runs`（消耗模型预算、产生证据）     |   ❌   |     ✅     |    ✅    |    ✅    |
| 审批：`POST /agent/team/runs/{id}/gate`（人闸）             |   ❌   |     ❌     |    ✅    |    ✅    |
| 执行：真实下单 / 执行通道                                   |   —    |     —      |    —     |    —     |

读取权限与资源归属分别判断。允许查看某类证据，不等于可读其他用户的会话。

### 端点 → 最低角色（实现映射）

| 端点                                                                   | 守卫位置                                     | 最低角色     |
| ---------------------------------------------------------------------- | -------------------------------------------- | ------------ |
| `POST /api/v1/research/hypotheses`、`…/hypotheses/{id}/status`         | `routes/research.ts` 的 `/research/*` 中间件 | `researcher` |
| `POST /api/v1/research/experiments`、`…/{id}/validate`、`…/{id}/gates` | 同上                                         | `researcher` |
| `POST /api/v1/research/snapshots`、`POST /api/v1/research/registry`    | 同上（registry 在 `/research/*` 下）         | `researcher` |
| `POST /api/v1/research/validate`                                       | 无（见下）                                   | 公开         |
| `POST /api/v1/research/strategies/{id}/transition`、`…/bury`           | `routes/strategy.ts` 的路径中间件            | `approver`   |
| `POST /api/v1/agent/team/runs`                                         | `routes/agent/team.ts` handler 内            | `researcher` |
| `POST /api/v1/agent/team/runs/{id}/gate`                               | `routes/agent/team.ts` handler 内            | `approver`   |

两个刻意的例外/顺序细节：

- **`POST /research/validate` 保持公开**：它是无持久化的纯计算端点（限流保护不变），公开演示页依赖它。
  它不产生证据，所以不属于「研究写操作」；所有会落库的研究写端点都要求 `researcher+`。
- **策略写路径从 `/research/*` 的 researcher 守卫中豁免**，由 strategy 模块以 `approver` 单独守卫；
  否则 researcher 尝试 transition 会收到「需要 researcher」（错误信息不准确），而不是「需要 approver」。

## 6. 与 Agent 的关系

- **Agent 不是用户，没有会话、没有角色。** Agent 的权限边界是它被绑定在哪个**发起人**的 run 上：
  `POST /agent/team/runs` 由某个 `researcher+` 用户发起，`team_runs.user_id` 记录发起人，run 的
  读取/审批都按这个 owner 过滤。
- **Agent 不能代替人类审批。** `POST …/gate` 是 HTTP 上唯一的人闸写入口，要求 approver+ 的**人类
  会话**；agent 工具（`apps/api/src/agent/tools.ts`）里没有 gate 写入工具，也没有调用 gate 的路径。
  即使未来给 agent 加工具，它也只能拿到发起人的权限上下文，而发起人是 researcher 时无法审批。
- **「执行」是角色不是 agent。** `executor` 等级存在，但当前没有执行通道；一旦实现，执行端点应要求
  `executor`，并且仍然复用本文件的 `enforceRole`（不在 agent 侧做判断）。

## 7. 审计

| action             | 何时写                                         | payload 关键字段                                                                     |
| ------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `auth.role_denied` | 每次角色不足导致的 403（在写任何业务数据之前） | `required`, `actual`, `declared`, `operation`（方法+路径或点号名）, `path`, `method` |

- `entity` 是被尝试的资源类别：`research` / `strategy` / `team_run` / `auth`；
- `actorId` 是发起请求的登录用户 id（不是 agent）；审计表无外键，用户删除不影响历史；
- 审计写入失败只 `logger.warn`，**不改变拒绝结果**（fail-closed，不能因为审计故障放行）；
- 查询示例：`GET /api/v1/audit?action=auth.role_denied`（配置 auth 时需登录）。

## 权限边界

- 角色是账号级属性，不是工作区成员权限。Agent 会话另按登录身份和会话归属校验。
- 有审批资格不代表提议人与审批人一定不同。不能将角色检查当作双人复核证明。
- `executor` 不代表已提供实盘通道。角色变更后用新请求验证权限与拒绝审计，不能只依据页面按钮判断。
