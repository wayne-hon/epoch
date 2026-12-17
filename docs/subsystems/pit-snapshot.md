# 时点数据与 as-of 快照

> 依据：[`snapshot.ts`](../../packages/db/src/repositories/snapshot.ts) · [`candles.ts`](../../packages/db/src/repositories/candles.ts) · [`validation-asof.test.ts`](../../apps/api/src/services/validation-asof.test.ts)

登记、补建和排障见 [每日快照](../operations/daily-snapshot-ops.md)。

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
`ingested_at`（本库什么时候知道它）。`candles` 对应字段：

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
`asOf` 模式只是把此前只能「配置声明」的 PIT 变成了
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

## 六、与 registry / `dataAsOf` 的关系

- `experiment_registry.dataAsOf` 是**某一次运行的输入记录**：这次运行最多看到了哪一天的
  数据（`report.window.to`），用于复现「同 config + 同 data + 同 seed ⇒ 同结果」；
- `data_snapshots` 是**数据层对某一天的覆盖证明**，与具体运行无关；
- 二者通过验证报告衔接：`report.dataQuality.asOf` / `report.snapshot` 说明这次运行用了
  哪一天的 as-of 边界和哪张快照，registry 的 `dataAsOf` 说明它实际看到了哪根 K 线。
  审计时两边一起看，才能回答「这次结论是站在哪一天的什么数据上得出的」。
