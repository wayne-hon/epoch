# tier 策略：人工 pin 与「只降不升」（task-36 / M15）

> 本轮主题：让 tier 覆盖可控。M14 遗留问题——探针报告建议 `cn.lhb.sse` certified，
> 但人工保守标了 probation；全量应用报告会抹掉人工降级。
> 结论：**人工 pin 优先于探针报告**，报告默认只允许「降级」，不允许悄悄升级。

## 一、三层优先级

| 优先级    | 来源                           | 入口                                       | 典型用途                                   |
| --------- | ------------------------------ | ------------------------------------------ | ------------------------------------------ |
| 1（最高） | 人工 pin（运维决策，进 git）   | `loadTierPins` + `applyTierPins`           | 明确不可用 / 必须保守 / 等待人工复核的接口 |
| 2         | 探针报告 overrides（自动建议） | `loadTierOverrides` + `applyTierOverrides` | 长期不可用自动降级、恢复后自动升级         |
| 3（最低） | 代码里的 `tier` 声明           | endpoint 定义                              | 新接口的初始等级                           |

`setEndpointTier`（手动）是显式写入，**不受 pin 阻挡**，可随时改；pin 只在
`applyTierOverrides` 应用报告时生效（见 §三.3）。

等级序（强 → 弱）：`certified` > `probation` > `blocked`（`tierRank` 2 / 1 / 0）。
「严格更低」用 `tierRelation(from, to) === "downgrade"` 判断，不是维护转换表。

## 二、API 变化（`@epoch/datasource`）

### 2.1 覆盖策略：`applyTierOverrides` 第三参数

```ts
applyTierOverrides(
  registry,
  overrides,
  { policy?: "all" | "downgrade-only" | "upgrade-only" },
): TierOverrideApplication
```

- 默认 `policy: "all"`：与 M14 行为完全一致（两个参数的旧调用不受影响）。
- `downgrade-only`：只在建议等级**严格更低**时应用；升级与同级建议进 `suppressed`。
  这是 API 启动的推荐策略——探针可以自动降级，但不能把人工保守降级改回去。
- `upgrade-only`：只在建议等级**严格更高**时应用；降级与同级进 `suppressed`。
- 未知/非法的 policy 值（如 env 拼错）回退为 `all`，不抛错；结果里的 `policy`
  字段回显实际生效值，便于日志核对（接线时建议显式传 `downgrade-only`）。

返回结构（新增 `policy` / `suppressed`，`skipped.reason` 新增 `"pinned"`）：

```ts
interface TierOverrideApplication {
  policy: "all" | "downgrade-only" | "upgrade-only";
  applied: Array<{ id: string; from: EndpointTier; to: EndpointTier }>;
  suppressed: Array<{
    id: string;
    from: EndpointTier;
    to: EndpointTier;
    reason: "would-upgrade" | "would-downgrade" | "same-tier";
  }>;
  skipped: Array<{
    id: string;
    reason: "unknown_endpoint" | "invalid_override" | "pinned";
  }>;
}
```

- `applied`：实际写入（含 `from === to` 的 no-op 重放，保持 M14 语义）。
- `suppressed`：条目合法、但策略不允许，**未写入**；`reason` 说明被压制的是哪种变更。
- `skipped`：未注册 id、非法条目、**被 pin 保护**的 id。

### 2.2 Pin 文件与函数

```ts
interface TierPin {
  id: string;
  tier: EndpointTier;
  reason?: string;    // 为什么 pin（事故/封禁/保守口径）
  pinnedAt?: string;  // ISO-8601；手写文件可省略，推荐用工具写入
}

loadTierPins(path, { readFile? }): Promise<TierPin[]>   // 缺文件/坏 JSON/无 pins → []
parseTierPins(value: unknown): TierPin[]                // 纯函数
applyTierPins(registry, pins): TierPinApplication
```

`applyTierPins` 会写入 tier 并把 pin 记到 registry 上（`EndpointRegistry.pin`、
`clearPin`、`isPinned`、`pinOf`、`listPins`）；`registry.clear()` 同时清空 pins。

容错（与 `loadTierOverrides` 一致，坏文件不能阻止 API 启动）：

- `{ "pins": [...] }` 或裸数组都接受；条目也接受 `recommendedTier` 作为 `tier` 别名
  （方便从探针报告里复制）。
- 同一 id 重复 pin：**最后一条为准**（事故现场手改文件，最后一行就是当前决定）。
- 非法条目（缺 id、未知 tier、非对象）跳过；未注册 id 报 `unknown_endpoint`。
- `TierPinApplication = { applied: [{ id, from, to, reason?, pinnedAt? }], skipped }`.

### 2.3 pin 与覆盖的交互

- `applyTierPins` 先跑、`applyTierOverrides` 后跑。
- 之后 `applyTierOverrides` 遇到 pinned id 一律 `skipped: "pinned"`，**不改 tier**
  （报告建议相同等级也不写）。
- pin 不是锁：pin 之后 `setEndpointTier` 仍可改，pin 记录保留，继续拦截后续报告应用。
- 解除 pin：从文件删条目（下次启动生效）或运行时 `registry.clearPin(id)`。

### 2.4 其它工具函数

```ts
tierRank(tier): number              // blocked 0 / probation 1 / certified 2
tierRelation(from, to): "same" | "upgrade" | "downgrade"
resolveTierPolicy(raw, fallback = "all"): TierPolicy   // trim + 小写，未知值回退
TIER_POLICIES, TierPolicySchema, TierPinSchema, TierPins（文件结构类型）
```

## 三、pin 文件示例

`config/tier-pins.json`（仓库根目录；路径由 API 用 `DATASOURCE_TIER_PINS` 指定，
建议进 git，变更可评审）：

```json
{
  "pins": [
    {
      "id": "cn.lhb.sse",
      "tier": "probation",
      "reason": "人工保守：单次 p95 > 1.2s，且样本少；待连续 3 天稳定再升级",
      "pinnedAt": "2026-12-03T14:30:00.000Z"
    },
    {
      "id": "cn.equity.daily",
      "tier": "blocked",
      "reason": "东财 WAF 封禁未解除，报告仍可能偶发成功，禁止自动恢复",
      "pinnedAt": "2026-12-03T14:30:00.000Z"
    }
  ]
}
```

最小手写形式（`reason`/`pinnedAt` 可省）：

```json
{ "pins": [{ "id": "cn.lhb.sse", "tier": "probation" }] }
```

## 四、API 启动接线建议（lead 负责）

```ts
import {
  applyTierOverrides,
  applyTierPins,
  endpointRegistry,
  loadTierOverrides,
  loadTierPins,
  resolveTierPolicy,
} from "@epoch/datasource";

if (process.env.DATASOURCE_APPLY_TIERS === "1") {
  // 1) 人工决策先落地：pin 优先，且给随后应用报告时挡住这些 id。
  const pins = await loadTierPins(process.env.DATASOURCE_TIER_PINS ?? "config/tier-pins.json");
  const pinsResult = applyTierPins(endpointRegistry, pins);

  // 2) 再应用探针报告；默认只降不升，避免覆盖人工保守等级。
  const policy = resolveTierPolicy(process.env.DATASOURCE_TIER_POLICY, "downgrade-only");
  const overrides = await loadTierOverrides(
    process.env.DATASOURCE_PROBE_REPORT ?? "docs/data/probe-report.json",
  );
  const result = applyTierOverrides(endpointRegistry, overrides, { policy });

  logger.info(
    {
      pins: { applied: pinsResult.applied.length, skipped: pinsResult.skipped },
      policy: result.policy,
      applied: result.applied,
      suppressed: result.suppressed,
      skipped: result.skipped,
    },
    "datasource tier policy applied",
  );
}
```

| 环境变量                  | 默认值（建议）                | 说明                                               |
| ------------------------- | ----------------------------- | -------------------------------------------------- |
| `DATASOURCE_APPLY_TIERS`  | 未设置（不应用）              | `1` 才应用 pin + 报告；隐式改运行期等级不可接受    |
| `DATASOURCE_TIER_PINS`    | `config/tier-pins.json`       | 人工 pin 文件；不存在 = 无 pin                     |
| `DATASOURCE_PROBE_REPORT` | `docs/data/probe-report.json` | 现有探针报告路径                                   |
| `DATASOURCE_TIER_POLICY`  | `downgrade-only`              | 报告应用策略；`all` 仅用于明确想跟随报告的调试场景 |

注意：`applyTierOverrides` 的**函数默认值**仍是 `all`（向后兼容），
`downgrade-only` 是**接线层**的推荐默认；两者刻意分开，避免库行为突变。

## 五、运维建议

1. **pin 只用于「明确不可用 / 必须保守」的接口**：上游 WAF 持续封禁、schema drift
   未修、口径待人工复核（如 SSE 龙虎榜单次延迟高）、合规要求。不要把 pin 当书签批量用：
   pin 过的接口报告永远无法自动改级，恢复时必须人工删条目。
2. **pin 文件进 git**：每次 pin/解 pin 是一个可评审 commit；`reason` 与 `pinnedAt`
   必填（手写可省，但请写 reason，事故复盘靠它）。
3. **报告默认 `downgrade-only`**：自动降级是安全方向；自动升级交给人工确认
   （改 pin / `setEndpointTier`）或临时切 `upgrade-only` 观察。
4. **看日志**：启动日志包含 `applied / suppressed / skipped` 明细；`skipped: "pinned"`
   说明 pin 正在保护某个接口（这是正常现象，不是错误）。
5. **blocked pin 会阻断执行**：`assertRunnable` 对 blocked 抛 `blocked_endpoint`；
   pin blocked 前确认 fallback 链已配好（见 `docs/subsystems/interface-fallback.md`）。
6. **解 pin 流程**：删文件条目 → 重启 → 确认报告按预期应用；临时恢复可直接
   `setEndpointTier`（pin 仍拦截报告，但执行层立即生效）。

## 六、测试与门禁

不联网测试（`packages/datasource/src/__tests__/`）：

- `tier-overrides.test.ts`：22 条（原 12 + 新增 10）
  - `all` 双向应用、`downgrade-only` 只降不升、`upgrade-only` 只升不降；
  - pinned id 在应用覆盖时 `skipped: "pinned"` 且 tier 不变；
  - pin 之后 `setTier` 仍可改，后续覆盖继续被拦；
  - 未知 policy 回退 `all`、`resolveTierPolicy`、等级序 `tierRank/tierRelation`。
- `tier-pins.test.ts`（新文件）：12 条
  - `pins` 文件/裸数组/`recommendedTier` 别名、坏条目跳过、重复 pin 后者胜；
  - 缺文件/坏 JSON/无 `pins` → `[]`（注入 `readFile`，不碰真实文件系统）；
  - `applyTierPins` 写 tier + 记录 pin、未知 id/非法条目跳过、幂等、`clearPin/clear`。

包内合计 **170 条全绿**（原 148 条全部保留通过），`pnpm --filter @epoch/datasource
typecheck` / `test` 通过。

## 七、兼容性与未做

- 兼容：`applyTierOverrides(registry, overrides)` 两参调用行为不变；
  `TierOverride` 结构不变；返回值只新增字段，`skipped.reason` 只新增 `"pinned"`。
- 未做（超出本任务）：pin 文件热加载、HTTP/CLI 改 pin 的接口、把 pin 状态暴露到
  目录响应与「只升不降」提示的措辞更新
  （该文件不在本任务写作用域，建议 lead 改为「只降不升 + 人工 pin」）。
