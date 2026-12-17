# 内置库与数据分发设计

> 依据：[`local-db`](../../packages/local-db/src) · [`data-packs`](../../packages/core/src/data-packs) · [`pack`](../../packages/db/src/scripts/pack)

## 结论 / 契约

**引擎内置、数据分离**：安装包只带 SQLite 引擎 + schema + 小体积参考数据（标的元数据、交易日历、指数成分）；历史行情不随安装包分发，按需以 `.epochpack` 文件下载、校验、写入端侧 SQLite 的热窗口。冷数据留在 pack 文件里，按标的区间按需解压。

| 层         | 内容                                                                   | 位置/格式                                  |
| ---------- | ---------------------------------------------------------------------- | ------------------------------------------ |
| 引擎       | SQLite（Node `node:sqlite` / 桌面 `rusqlite` / 移动 Capacitor SQLite） | 安装包内置                                 |
| schema     | 端侧三张表 `instruments`、`candles`、`local_packs`，由服务端基线生成   | `packages/local-db/src/schema.sql`         |
| 参考数据   | 标的元数据、交易日历、指数成分                                         | JSON，安装包内置（预算见第五节）           |
| 历史行情   | 日线 OHLCV，按标的/全市场/按日增量                                     | `.epochpack`（列式 + zstd/gzip，按需下载） |
| 热窗口缓存 | 近端历史 + 用户自选，按年龄与容量淘汰                                  | 端侧 SQLite（`pruneHotWindow`）            |

契约：

- 端侧 SQLite 只是**可丢弃的缓存**：删掉它不丢数据，重装 pack 即可恢复；它不承担冷历史存储。
- 数据包不可变、内容寻址：同一份输入两次编码得到**字节相同**的输出，SHA-256 即内容地址（缓存与完整性校验的依据）。
- 安装是信任边界：未通过 SHA-256 校验的包**默认拒收**（fail-closed）；校验/解析失败时数据库保持逐字节不变。
- 端侧不打开服务端 `.data/epoch.sqlite`；两者是独立文件，单写者约束各自遵守。

## 规则与不变量

### `.epochpack` 包格式

两种容器按文件 magic 分派：

| 容器 | magic    | 布局                         | 用途                           |
| ---- | -------- | ---------------------------- | ------------------------------ |
| v1   | `EPOCHP` | 按标的分块（symbol-chunked） | 历史包、全市场包；逐块解码     |
| v2   | `EPOCHD` | 按日（day-major）            | 每日快照包；整日一次解码后写入 |

v1 布局（小端）：

```text
preamble (16B): magic "EPOCHP" | version u8 | codec u8 | headerLength u32 | headerCrc32 u32
header (JSON, UTF-8): version/codec/rowCount/columns/symbols/chunk table/asOf/createdAt
chunk per symbol: 16B prefix (chunkVersion/columnCount/rowCount/firstRow/symbolId)
                  + column table (12B/列：columnId/codec/rawLength/storedLength)
                  + payload per column
```

列编码（v1）：`ts` int32（1970-01-01 UTC 起的天数），OHLC int32 定点（scale 100/1000/10000，1 单位 = 1/scale 报价货币），`volume` uint32（手）。**24B/根**，远小于 JSON；单价用整数定点而非 float，保证校验和与跨端可复现。

- 压缩：`none` / `zstd`（默认，level 1–22）/ `gzip`（level 0–9），**每列每块独立成帧**——读一个标的只解压它自己的 chunk，安装全市场包时内存有界。
- `asOf` 记录包的时点标记，`createdAt` 可为空以保持构建可复现；缺 `asOf` 的包不能作为 PIT 依据。
- pack 不是数据库：不提供过滤/join/聚合，只保证“给我某标的某区间的那几列，快且不碰别的数据”。过滤与聚合在 SQLite 或应用层完成。

### 安装、校验与 prune 语义

`installPack(db, filePath, options)` 的固定顺序（`packages/local-db/src/install.ts`）：

1. 读取 pack 文件与同名 `<name>.json` sidecar（缺失则视为无清单）；
2. 对字节计算 SHA-256，与 `expectedSha256` 或 sidecar 比对：不一致抛 `ERR_PACK_SHA_MISMATCH`，没有可信 hash 且未显式 `allowUnverified` 抛 `ERR_PACK_UNVERIFIED`——**任何一步失败都不写库**；
3. 按 magic 解析并校验容器头（`decodePack` / `decodeDailyPack`），损坏的包抛 `PackFormatError`；
4. sidecar 与头部交叉校验 `rowCount` / `symbols` / `bytes` / `asOf` / `formatVersion`，不一致抛 `ERR_PACK_SIDECAR`（截断下载会被 `bytes` 抓到）；
5. 幂等：该 SHA-256 已记录在 `local_packs` 时直接返回 `{ skipped: true, rows: 0 }`（`force: true` 强制重装）；
6. 一个 `BEGIN IMMEDIATE` 事务内：补 `instruments`（`ON CONFLICT(symbol) DO NOTHING`，不覆盖已有元数据）→ prepared statement upsert `candles` → 记录 `local_packs` → commit；任一步失败整体回滚。

单位换算在安装时做且只做一次：pack 的 volume 是**手**，`candles.volume` 是**股**（×100）；pack 的 `ts` 是 epoch-day，`candles.ts` 是 epoch-ms。

`pruneHotWindow(db, { maxAgeDays, maxBytes })` 的两条规则按序执行：

1. **年龄**：删除 `ts < now − maxAgeDays × 86_400_000` 的所有周期数据；
2. **容量**：在活数据尺寸（`(page_count − freelist_count) × page_size`）超过 `maxBytes` 时，按“最新一根最旧”的顺序**整标的**淘汰（`max(ts)` 升序），绝不留半个标的历史；最新标的永不淘汰，若它单独超预算则返回 `overBudget: true` 而不是删掉用户唯一能看的数据。

prune 同时会丢弃因淘汰而失效的 `local_packs` 记录（否则下次安装会误判为“已安装”而跳过），并报告 `expiredRows` / `evictedRows` / `evictedSymbols` / `droppedPacks` / `freedPages` / 前后 `usedBytes`。删除只把页还给 freelist，文件不会自动缩小；`VACUUM` 由调用方按需决定（需要约等于库大小的额外磁盘）。

端侧 schema 不手写：`schema.sql` 从服务端 drizzle 基线生成，测试重新生成并比对 `PRAGMA table_info`，漂移即失败。

### 端侧桥接契约

Node 实现（`@epoch/local-db`）是参考语义；Tauri/Capacitor 按同一份 SQL 与同样的校验/事务顺序移植：

| 项       | Node（`node:sqlite`）                                                                  | Tauri（rusqlite）          | Capacitor SQLite                                        |
| -------- | -------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------- |
| API 形态 | 同步 `DatabaseSync`                                                                    | 同步 Rust command          | 异步 `execute`/`query`                                  |
| SHA-256  | `node:crypto`                                                                          | Rust `sha2` 或 JS 层先校验 | 原生摘要或 JS 层先校验                                  |
| 压缩     | `node:zlib`（zstd/gzip）                                                               | 同左（Rust 侧 zstd/gzip）  | 无 `node:zlib`：用 `zstd-wasm` 或 gzip/none（头部声明） |
| 事务     | `BEGIN IMMEDIATE … COMMIT/ROLLBACK`                                                    | 同一 SQL                   | `beginTransaction`/`commitTransaction`                  |
| PRAGMA   | WAL、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`、`temp_store=MEMORY` | 同左                       | 同左                                                    |
| schema   | 生成的 `schema.sql` + `PRAGMA user_version`                                            | 同左                       | 同左                                                    |

桥接硬约束：

- 同一端只允许一个写者；`busy_timeout=5000` 只用于吸收短暂争用，不用来支持并发写。
- WAL 的 `-wal`、`-shm` 文件必须与主库一起移动/备份；`:memory:` 库不启用 WAL。
- 端侧统计面固定为 `dbStats()`：`bytes`（含 freelist）、`usedBytes`、`freeBytes`、`pageSize`、`pages`、`rows`、`symbols`、`oldestTs`/`newestTs`、`packs`、`packBytes`。关闭/上报容量前先 checkpoint，否则 WAL 中的未合并帧会让数字偏小。

### 容量预算（约束上限）

以下数字是**预算上限**，不是某次测量结果；pack 的实际体积/编码耗时以 `pnpm bench:sqlite` 生成的本地报告 `docs/data/bench-embedded-db.json` 为准。

| 项                   | 预算上限                                    | 约束方式                                            |
| -------------------- | ------------------------------------------- | --------------------------------------------------- |
| 安装包（不含数据包） | EXE 壳 10–20MB（系统 WebView2），APK 同量级 | 高体积组件不默认内置（如 DuckDB）                   |
| 内置参考数据         | 硬上限 2MB（目标 ≤1MB）                     | 元数据/日历/成分随版本更新，不塞历史行情            |
| 端侧 SQLite 热窗口   | 调用方传入，约定上限 200MB                  | `pruneHotWindow` 整标的淘汰 + `overBudget` 报告     |
| 单次安装内存         | 与单标的 chunk 成正比，不随全市场包体积增长 | v1 按 symbol chunk 逐块解码                         |
| 数据包体积与编码耗时 | 无硬上限                                    | 以 bench 报告为准；超预算先降级压缩级别或拆分标的包 |

VACUUM 额外磁盘、WAL 段大小、pack 解压峰值都属于调用方需要预留的空间，不包含在上述预算内。

### 失败处理

| 场景                            | 行为                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 下载被截断 / hash 不符          | `ERR_PACK_SHA_MISMATCH` 或头部长度错误；不写库；应删除本地文件重下                                                                                        |
| 无清单 hash 的本地包            | `ERR_PACK_UNVERIFIED`；只有本地构建显式 `allowUnverified: true` 才接受                                                                                    |
| sidecar 与头部字段不一致        | `ERR_PACK_SIDECAR`；视为清单过期/下载损坏，不写库                                                                                                         |
| pack 结构非法                   | `PackFormatError`（`ERR_PACK_BAD_MAGIC` / `ERR_PACK_TRUNCATED` / `ERR_PACK_CHECKSUM` / `ERR_PACK_DECOMPRESS` 等）；调用方据 code 区分“重传”与“包本身错误” |
| 事务中途失败（磁盘满/约束违反） | 整体回滚，缓存保持安装前状态                                                                                                                              |
| prune 后仍超预算（单标的即超）  | `overBudget: true`，不删除最后可见标的；上层提示用户或提高预算                                                                                            |
| 缓存被外部破坏                  | 关闭连接、删除本地缓存库、重新安装 pack；冷数据不依赖该文件                                                                                               |

## 边界与非目标

- **不内置 DuckDB**：移动端无原生支持，桌面内置会让安装包增加数十 MB；需要列式重分析时作为可选组件另行评估。
- **pack v1/v2 只做日线**：`ts` 以天为单位；分钟线/逐笔不进 pack，研究用途按需从服务端查询或另立格式。
- **不做二进制差分补丁**：增量以“每日包/单标的包”为分发单位，靠内容寻址与幂等安装去重，不维护 patch 链。
- **不在端侧做跨标的全量分析**：端侧只做点查、区间查询与轻量聚合；重计算回服务端或列式扫描。
- **不把 pack 当数据库**：不支持 SQL、索引和事务；任何“查询”都是应用层在解码后的列数组上完成。
