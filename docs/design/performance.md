# 性能设计：热点消除、派生读模型与基准

> 依据：[`bench.mjs`](../../scripts/bench.mjs) · [`bench-read-model.mjs`](../../scripts/bench-read-model.mjs) · [`cache.ts`](../../apps/api/src/lib/cache.ts)

先分离上游网络、数据库、服务组合和页面绘制的耗时，再在相同样本与缓存条件下比较。仓储负责 SQL，服务层组合结果，前端不另写一套计算口径。

## 二、派生读模型 `instrument_daily_read_model`

**问题**：`getSummaries` 是全站最热的读路径（首页、`/instruments` 列表、个股详情、
选股器）。它需要「每只标的最新两根日线 + 最近 30 根收盘」，原实现对 620 万根
`candles` 做窗口函数，即使改成主键相关子查询仍要 ~160ms，且缓存一过期就重付。

**方案**：把「最新两根 + 30 根收盘」在**写入时**物化：

- 表：`instrument_daily_read_model(instrument_id PK, latest_* , prev_close,
  sparkline, updated_at)`，`sparkline` 只存**收盘价数组**（不是 bar 对象，
  省 5 倍字节）；
- 维护：`writeBars`（唯一日线写入入口）提交后增量刷新受影响的标的；
- 重建：`pnpm db:read-model:rebuild`（一次全量，5,257 只 / 0.6s）；
- **正确性**：读取前做新鲜度检查（`MAX(candles.ts)` vs `MAX(latest_ts)`），
  不一致自动回退原始查询——绕过写入入口的导入只会变慢，不会读错；
- 映射：读取时直接构造 `InstrumentSummary`，不再为 5.2k×30 根 bar 分配中间对象。

实测（真实库，5,236 只 / 620 万根）：

| 实现                     | p50       |
| ------------------------ | --------- |
| 窗口函数扫全表（原始）   | 3,596.7ms |
| 主键相关子查询（上一轮） | 152.3ms   |
| **派生读模型（当前）**   | **7.3ms** |

## 三、缓存策略：谁能被缓存、缓存多久

| 数据     | TTL          | 策略                                            | 理由                                        |
| -------- | ------------ | ----------------------------------------------- | ------------------------------------------- |
| 标的摘要 | 60s          | 启动预热 + 交易时段每 20s 检查                  | DB 派生，只随日线入库变化                   |
| 市场地图 | 30s          | **SWR**：冷请求先给库内快照，后台建实时块       | 实时块要一次厂商快照 0.8–2s                 |
| 概览指数 | 10s          | SWR（临近过期才刷新）                           | 每个指数一次厂商请求，主机串行              |
| 个股档案 | 10s          | 整块缓存                                        | 4 个 block 里 3 个是厂商调用，冷 185ms      |
| 路由首帧 | 进程生命周期 | 交易时段启动时内部 `app.request()` 预热热点路由 | 首个 HTTP 请求要付模块/schema 初始化（~2s） |

**缓存不隐藏错误**：每个块都带 `status`/`asOf`/`source`，降级时如实标注
（`cached`、`stored`），不把旧数据说成实时。

## 四、传输与前端计算

- **gzip**（`hono/compress`）：JSON 是主要负载，实测 `/instruments?limit=200`
  93KB → **10.7KB**，`/indicators` 190KB → ~20KB。小于阈值的响应不压（头开销不划算）。
- **把纯计算移到客户端**：SMA 20/50/200 是 candles 的纯函数，个股页本来就持有
  candles，于是改为 `@epoch/core` 的 `smaOverlays()` 本地计算——**少一个请求、
  少 190KB**，且与 API 共用同一实现（口径不会分叉）。
- **请求数**：个股页从 8 个 API 调用降到 7 个（auth + candles + instrument +
  map + depth + intraday + profile）。

## 五、基准工具（提交进仓库，不靠记忆）

```text
node scripts/bench.mjs              # API 端点 + 关键 SQL（p50/p95）
node scripts/bench-cold.mjs         # 进程刚启动、缓存为空时的第一波
node scripts/bench-read-model.mjs   # 读模型 vs 原始查询
pnpm db:read-model:rebuild          # 重建派生表
```

基准写进仓库的好处：任何一次「优化」都要先跑出前后数字；回归时也能立刻发现
查询计划退化（例如有人把相关子查询改回窗口函数，`bench.mjs` 会从 160ms 跳到 3.6s）。

## 六、明确没做/不做的优化

- **首页合并成单个 BFF 接口**：能减少 6–8 次往返，但会把「服务组合」变成
  「聚合端点」，和现有 route/service 分层冲突；当前首页 13 个请求在本地 <15ms，
  等有真实网络环境再评估。
- **索引轰炸**：只加被查询计划证明需要的索引（读模型的 `latest_ts`）。
- **把厂商调用搬进请求路径的缓存预热循环**：预算是有限的（主机构建了日预算与
  最小间隔），预热只刷「库内可算」的东西，厂商块交给 SWR。
