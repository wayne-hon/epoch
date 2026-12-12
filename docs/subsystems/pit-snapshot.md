# PIT / as-of 快照基础（第 24 轮）

本文记录本轮落地的「数据 PIT（point-in-time，时点正确性）」基础设施：数据带摄入时间、
快照登记表、按 as-of 取数，以及把验证里的 `dataQuality.pointInTime` 从此前只能声明
（`DATA_PROVIDER` 配置）变成可以测量的结果。核心结论先说：

> **没有快照、或窗口内存在事后摄入的行，就没有 PIT。** 两者必须同时成立，
> 才允许把一次验证的样本外结论当作可上线证据（GATE 01 的「数据 PIT」检查）。

## 一、语义：快照是什么

`data_snapshots` 的每一行是**某交易日收盘后冻结的「universe 覆盖证明」**：

| 字段                        | 含义                                                              |
| --------------------------- | ----------------------------------------------------------------- |
| `as_of`                     | 交易日 `YYYY-MM-DD`（UTC 日；当日边界取 `23:59:59.999Z`，包含式） |
| `universe_hash`             | 该 universe 的符号列表（排序、去重、大写）的 sha256，即内容地址   |
| `symbols` / `symbols_count` | 冻结的标的列表与数量                                              |
| `bar_count`                 | 这些标的在 `as_of` 当日及之前实际持有的日线根数（覆盖证据）       |
| `note` / `created_at`       | 来源说明与登记时刻                                                |

`(as_of, universe_hash)` 唯一：同一交易日、同一 universe 重复登记是幂等的
（返回原行，`created: false`，HTTP 200），不会给同一天同一 universe 造出第二份「发现」。
`universeHash = sha256(排序后的 symbol 列表，按行拼接)`——换行拼接而不是 JSON，
是为了让任何语言/任何调用方都能独立复算出同一个哈希。

快照证明的是两件事：

1. 这一天收盘时，本库认为自己的股票池**覆盖了哪些标的**（覆盖范围可审计）；
2. 对这些标的当时**持有多少历史**（`bar_count`，可以之后核对）。

它不证明上游供应商没有追溯重算。这一点由 `DATA_PROVIDER` 的能力声明继续负责，
两条信息在验证报告里都会出现。

## 二、第二个时间戳：`candles.ingested_at`

PIT 问题的另一半是**到达时间**：一根 K 线的 `ts`（它描述哪一天）不等于
`ingested_at`（本库什么时候知道它）。本轮给 `candles` 增加：

- `ingested_at`：`integer({ mode: "timestamp_ms" })`，`notNull`，数据库级默认 `now`
  （与其它表的 `created_at` 相同的 `julianday` 表达式）。写库路径不需要感知这一列；
- 写入路径 `insertCandles` / `writeBars` 都走默认值。`writeBars` 的
  `ON CONFLICT DO UPDATE` 额外把 `ingested_at` 刷新为 `excluded.ingested_at`：
  **重新摄入（数据被修订）意味着到达时钟重启**，修订后的值不能被当成「当时就知道」；
- 迁移 `0002_flimsy_warstar.sql` 把历史行统一戳成**迁移执行时刻**。

### 迁移为什么不是一条 ALTER

drizzle-kit 生成的是：

```sql
ALTER TABLE candles ADD ingested_at integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL;
```

SQLite 会直接拒绝（`Cannot add a column with non-constant default`）：`ALTER TABLE ADD
COLUMN` 只允许常量默认值。因此生成的迁移被**手工改成 12 步重建**：建 `__new_candles`
（保留 `WITHOUT ROWID`、复合主键、外键与 interval CHECK）→ `INSERT … SELECT`（新列取迁移
时刻）→ `DROP` 旧表 → `RENAME` → 重建 `candles_interval_ts_idx`。整段处于迁移器的单个
`BEGIN IMMEDIATE` 事务中，失败则旧表原样保留。实测本机 381,525 行重建耗时约 0.5s，
`PRAGMA quick_check` / `foreign_key_check` 均通过。

### 历史行无法回填 PIT（为什么必须接受「不可证明」）

历史行没有到达时间。把 `ingested_at` 设成 `ts`（假装当时就入库）会制造一个**无法被审计
推翻的谎言**；设成迁移时刻则诚实地表达「本库最迟此刻才知道这一行」。于是：

- 对 `as_of` 早于迁移时刻的日期做 as-of 取数，会**排除全部历史行**，验证直接
  `422 Need at least 260 daily bars as of <date>, got 0`；
- 这正是我们想要的语义：**历史数据无法证明 as-of**，它只能作为「最新历史」参与
  （不带 `asOf` 的）验证。谁需要真实 as-of，必须从带到达时间的源头重新积累。

本机实测（2026-12-04 迁移，最大日线日期 2026-12-03）：

```
POST /api/v1/research/validate  {symbol:600519.SH, asOf:"2026-12-03"}
HTTP 422 {"code":"UNPROCESSABLE_ENTITY","message":"Need at least 260 daily bars as of 2026-12-03, got 0"}
```

## 三、as-of 取数与 PIT 判定

仓储层（`packages/db/src/repositories/candles.ts`）：

- `resolveAsOfBoundary(asOf)`：`YYYY-MM-DD` → 该 UTC 日 `23:59:59.999Z`，同时拒绝非法
  格式与不存在的日历日；
- `getCandles(db, { …query, asOf })`：`ts <= boundary` **且** `ingested_at <= boundary`；
  不传 `asOf` 时行为与之前逐字节一致（同一函数、同一排序、同一 limit）；
- `countLateIngestedCandles(db, { instrumentId, interval, asOf })`：窗口内
  `ingested_at > boundary` 的行数——「事后摄入」的证据。

验证服务（`apps/api/src/services/validation.ts`）：

```
dataQuality.pointInTime = (存在 as_of 当日的快照) && (窗口内事后摄入行数 == 0)
dataQuality.asOf        = 当日边界（ISO instant，便于审计到底用了哪一刀）
report.snapshot         = { asOf, universeHash, barCount }   // 仅在真的用到快照时返回
```

判定为 false 时写入具体告警，而不是只给一个布尔值：

- `无 <asOf> 的 as-of 快照：无法证明当日 universe 覆盖，按非 PIT 处理（fail-closed）。`
- `窗口内有 N 根日线在 <asOf> 收盘后才摄入（ts 在窗口内但 ingestedAt 更晚）…按非 PIT 处理。`
- 快照存在但未覆盖被验证标的时，额外告警（快照的 universe 与本次标的不匹配）。
- `DATA_PROVIDER` 本身声明非 PIT 时，额外告警（快照只证明本库的到达时间与覆盖，
  不改变上游前复权重算风险）。

GATE 01 的「数据 PIT」检查**沿用 `@epoch/quant` 现有逻辑**：`pointInTime=false` 必失败，
本轮没有改引擎。也就是说，`asOf` 模式只是把此前只能「配置声明」的 PIT 变成了
「有证据才为真」的测量，闸门的严格程度不变。

API：

```
POST /api/v1/research/snapshots            // 登录；body { asOf, symbols?, note? }
  → 201 { snapshot, created: true }  /  200 { snapshot, created: false }（幂等）
     400 非法 body；404 显式 symbols 中有本地不存在的标的；422 universe 为空
GET  /api/v1/research/snapshots?asOf=&limit=   // 公开读
POST /api/v1/research/validate { …, asOf? }    // asOf 仅支持 dataSource:"db"
```

`symbols` 省略时默认取库内全部 `cn` equity 标的；登记成功会写一条
`data.snapshot.create` 审计（含 `created`，重复登记也留痕——每次冻结动作本身是事件）。

## 四、本机真实库实测（2026-12-04）

环境：dev API `http://127.0.0.1:4000`，`.data/epoch.sqlite`（381,525 根 K 线；cn equity
289 只；迁移后全部历史行 `ingested_at = 2026-12-04T04:27Z`）。

| #   | 请求                                                                    | 结果                                                                                                                                                                                                       |
| --- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 未登录 `POST /research/snapshots`                                       | **401** `UNAUTHORIZED`                                                                                                                                                                                     |
| 2   | 登录后 `POST /research/snapshots {asOf:"2026-12-04"}`（默认 cn equity） | **201**，`symbolsCount=289`，`barCount=331894`，`universeHash=ac037cca…72aa26`                                                                                                                             |
| 3   | 同上再发一次                                                            | **200**，`created:false`，同一 `id`                                                                                                                                                                        |
| 4   | `POST /research/snapshots {asOf:"2026-12-03"}`                          | **201**（同一 universe，不同日；`barCount` 同为 331894，因最大日线就是 12-03）                                                                                                                             |
| 5   | `validate`（**不带** asOf）                                             | 200，`pointInTime=true`、`source=synthetic`、`asOf=null`、无 `snapshot` 字段——旧行为不变；GATE01 因其它阈值未达标 failed，但「数据 PIT」检查通过                                                           |
| 6   | `validate {asOf:"2026-12-04"}`（**有**快照）                            | 200，`pointInTime=true`、`asOf=2026-12-04T23:59:59.999Z`、`window=2022-01-04..2026-12-03`、1192 根；`snapshot={asOf:"2026-12-04", universeHash:"ac037cca…", barCount:331894}`；「数据 PIT」检查 **passed** |
| 7   | `validate {asOf:"2026-12-05"}`（**无**快照，但行都已到达）              | 200，`pointInTime=false`、`degraded=true`；告警「无 2026-12-05 的 as-of 快照…」；GATE01 **failed**，`数据 PIT` 检查 failed                                                                                 |
| 8   | `validate {asOf:"2026-12-03"}`（有快照，但行是 12-04 才摄入）           | **422**，as-of 取数为 0 根——历史行无法证明 PIT                                                                                                                                                             |

第 6 行是本轮的核心正面证据：**快照 + 到达时间都在边界内，PIT 才为真**。
第 7 行只差一张快照就为假；第 8 行说明「事后补录数据 + 事后补登记快照」也救不了历史。

## 五、每日快照建议（运维口径）

1. **收盘后**（A 股 15:00 后，建议 15:30 再跑，留出数据落库时间）执行一次
   `POST /api/v1/research/snapshots {asOf:<今日>}`，默认全 cn equity；可加
   `note` 记录数据源/批次。快照应在当日数据入库之后、任何基于该日的研究之前。
2. **不要为过去的日子补登记快照**来「补齐历史」。补登记本身只记录一个 universe 与
   `bar_count`；`pointInTime` 仍会被 `ingested_at > boundary` 判为 false（第 8 行）。
   补登记唯一的意义是留档，不是获得 PIT。
3. 快照与 ingest 的顺序是证据链的一部分：`ingest` → 核对覆盖 → `POST snapshots`。
4. 同一天可以有多张快照（不同 universe，例如「全市场」与「策略池」）。验证会取该日
   **最新登记**的一张；需要精确绑定某 universe 时，调用方应自行用 `universeHash` 对账。
5. 快照是证据而非配置：已登记的记录不修改、不删除；需要修正就登记一张新的。

## 六、与 registry / `dataAsOf` 的关系

- `experiment_registry.dataAsOf` 是**某一次运行的输入记录**：这次运行最多看到了哪一天的
  数据（`report.window.to`），用于复现「同 config + 同 data + 同 seed ⇒ 同结果」；
- `data_snapshots` 是**数据层对某一天的覆盖证明**，与具体运行无关；
- 二者通过验证报告衔接：`report.dataQuality.asOf` / `report.snapshot` 说明这次运行用了
  哪一天的 as-of 边界和哪张快照，registry 的 `dataAsOf` 说明它实际看到了哪根 K 线。
  审计时两边一起看，才能回答「这次结论是站在哪一天的什么数据上得出的」。

## 七、未来工作

1. **真实 as-of 源**：接入本身带时点语义的上游（交易所/供应商的 as-of 查询、按发布日
   分区的历史快照），而不是在本地库上推断。
2. **双时间戳（bitemporal）**：`valid_time`（`ts`，市场时间）+ `transaction_time`
   （`ingested_at`，系统时间）已经具备；下一步是**逐标的的到达历史**（同一 `ts` 的多次
   修订版本各留一行，而不是覆盖），这样能回放「某天某时刻本库对某根 K 线的认知」。
3. **修订审计**：把 `writeBars` 的覆盖写改成「旧值 + 新值 + 到达时间」的变更日志，
   让前复权重算这类追溯修订可见、可解释。
4. **快照自动化**：收盘后由调度器自动登记，并校验 `bar_count` 与上一交易日相比没有
   异常缺口（覆盖骤降应告警，而不是静默冻结一个残缺 universe）。
5. **快照与 universe 变更**：指数成分/股票池调整需要「成分生效日」维度，
   当前快照只证明快照时刻的覆盖，不建模成分变更历史。

## 八、验证与验收

- `pnpm --filter @epoch/db test`：96 通过（原 80 条全绿 + 16 条新增）
- `pnpm --filter @epoch/api test`：178 通过（原 147 条全绿 + 31 条新增/并行成员新增）
- `pnpm --filter @epoch/db typecheck` / `pnpm --filter @epoch/api typecheck` / `pnpm typecheck`：通过
- 新增测试覆盖：快照幂等与哈希稳定、as-of 取数排除「ts 在窗口内但 ingestedAt 较晚」、
  验证无快照 ⇒ PIT false / GATE01 failed、有快照且到达时间在边界内 ⇒ PIT true、
  接口 201/200/400/404/401、`asOf` 与 `dataSource:"datasource"` 互斥。
