# 数据库设计：全端单一 SQLite

> 依据：[`client.ts`](../../packages/db/src/client.ts) · [`schema`](../../packages/db/src/schema) · [`drizzle`](../../packages/db/drizzle) · [`sqlite.test.ts`](../../packages/db/src/__tests__/sqlite.test.ts) · [数据源轨迹](../../packages/db/src/feed-trace.ts)

## 结论 / 契约

迁移 `0033_session_research` 增加定时任务及竞价订阅的会话外键。仅接回同属主、同模式且未归档的历史会话，否则暂停。`auction_flows.review` 存一日一份核验，`agent_compactions.archive` 只保存从当前上下文移出的消息，与替换操作同事务提交。删除会话时清空关联证据。升级前备份，升级后检查 `foreign_key_check` 及绑定数，运行 [自动化测试](../../apps/api/src/automations/service.test.ts)。

迁移 `0032_auction_focus`：`auction_subscriptions.focused` 默认关闭；`auction_flows.focus` 按账号与交易日保存研究名单、回答引用、冻结时刻及首份有效撮合。删除对应会话时触发器清空关联与内容并停止未完成流程。自动研究与用户预案账本独立，验证见[订阅测试](../../apps/api/src/automations/auction-flow.test.ts)。

迁移 `0030_feed_trace`：`feed_subscriptions` 保存系统级刷新绑定，`feed_deliveries` 以订阅和发布槽唯一认领；`feed_trace` 按分钟、端点、提供方、触发、批次、结果和 HTTP 状态归并，写入时按日清理超过 31 天的桶。不存 URL、请求参数或行情正文。运行服务前应先迁移，见[刷新与轨迹](../subsystems/agent-automations.md#数据日历与系统轨迹)。

**一个引擎（SQLite）、一份 schema、一套迁移。** 服务端、桌面、移动用不同驱动打开同构的 SQLite 数据库；服务端是唯一写主库的一方，端侧只写自己的本地热缓存库。

| 运行环境                     | 驱动                                                    | 约定                                                    |
| ---------------------------- | ------------------------------------------------------- | ------------------------------------------------------- |
| Node 服务端（API/脚本/测试） | `node:sqlite`（`DatabaseSync`）+ drizzle `sqlite-proxy` | 零原生依赖、无编译脚本；单进程单连接                    |
| 桌面（Tauri / Rust）         | `rusqlite`（bundled SQLite）                            | 与 Node 侧同一份生成的 DDL；通过 Tauri command 暴露查询 |
| 移动（Capacitor）            | `@capacitor-community/sqlite`                           | 原生插件；WebView 不直接持有数据库                      |
| 浏览器（纯 Web）             | 不直连                                                  | 仍通过 API 访问；服务端就是 SQLite                      |

对上层暴露的契约：

- 仓储只看到 `Db`（drizzle sqlite-proxy 查询构建器）；驱动细节不出 `packages/db`。
- `createDatabase()` 返回 `{ db, driver, describe(), migrate(), ping(), close() }`；`describe()` 是可安全写日志的 `sqlite://<path>`。
- `DATABASE_URL` 只接受 SQLite 形式：`sqlite://<path>`、`sqlite:<path>`、`sqlite://:memory:`、`:memory:` 或裸文件路径。相对路径按仓库根（`pnpm-workspace.yaml` 所在目录）解析，保证 API 进程和 `pnpm db:*` 脚本打开同一个文件；未设置时默认 `<repo>/.data/epoch.sqlite`。
- `postgres://` / `pglite://` URL 直接抛错，不静默当作本地文件打开——宁可启动失败，也不要写进一个“看起来连上了”的错误存储。

**为什么是单库**：

1. **跨端一致**：一份 DDL 全端复用，桌面/移动读到的是同一套表、同一套类型、同一套单位；不存在两套 schema 各自漂移。
2. **迁移成本**：每加一张表、改一列只写一次迁移；多引擎并存意味着双份 schema、双份迁移、双份查询方言。
3. **事务边界**：SQLite 单写者 + WAL 多读一写，事务语义简单可预期；服务端与端侧各自持有独立的库文件，绝不并发写同一个文件。

## 规则与不变量

### schema 规范（`drizzle-orm/sqlite-core`）

Schema 的唯一来源是 `packages/db/src/schema/*.ts`。SQLite 没有独立的 uuid/enum/jsonb/timestamptz 类型，统一按下表落地：

| SQL 语义        | 统一写法                                               | 备注                                                  |
| --------------- | ------------------------------------------------------ | ----------------------------------------------------- |
| UUID 主键       | `text().primaryKey().$defaultFn(() => randomUUID())`   | `crypto.randomUUID()` 在应用层生成，不依赖数据库函数  |
| 枚举            | `text({ enum: [...] })` + `CHECK (col IN (...))`       | TS 侧保留 union；CHECK 约束在 schema 与迁移里同时存在 |
| JSON            | `text({ mode: "json" }).$type<T>()`                    | 读出来先 parse；写入前用 zod 校验                     |
| 时间点          | `integer({ mode: "timestamp_ms" })`                    | 存 UTC 毫秒；对外 ISO 字符串在仓储层转换              |
| 布尔            | `integer({ mode: "boolean" })`                         | —                                                     |
| 价格/金额       | `real`（价格，注明口径）或 `integer`（最小单位，如分） | 同一列不允许混用两种表示                              |
| 自增主键        | `integer().primaryKey({ autoIncrement: true })`        | —                                                     |
| 外键            | `.references(() => other.id, { onDelete: "cascade" })` | 连接必须 `PRAGMA foreign_keys = ON` 才生效            |
| 行锁            | `BEGIN IMMEDIATE`                                      | SQLite 写事务天然串行，不需要 `SELECT ... FOR UPDATE` |
| 聚合/窗口函数   | 应用层计算                                             | JSON 路径用 `json_extract`；不依赖数据库特有聚合      |
| 部分/表达式索引 | 支持，按查询形状使用                                   | 热表优先让主键即访问路径                              |

约定（不变量）：

1. **热表主键 = 访问路径。** `candles` 的主键是 `(instrument_id, interval, ts)`，声明 `WITHOUT ROWID`；单标的区间查询走主键顺序扫描，无额外排序。
2. **时间统一 UTC 毫秒整数**（`ts`），展示层再格式化。`candles.ingested_at` 是第二时间轴，记录“本库何时第一次看到这一行”——as-of 读取同时限制 `ts` 与 `ingested_at`，补录的历史行不能伪装成当时可见。
3. **价格列明确口径**：当前 `candles` 的 OHLC 用 `real`（元），同一列不混入整数分表示；成交量统一为**股**。
4. **JSON 列必须有 `$type<T>()`**，且读取路径做 zod 校验；不存无契约的 blob。
5. **枚举列必须有 CHECK**，应用层已校验的值才允许写入。

### 迁移规范

- 迁移文件只由 `pnpm --filter @epoch/db db:generate`（drizzle-kit，`dialect: "sqlite"` 写死在 `packages/db/drizzle.config.ts`）生成，提交在 `packages/db/drizzle/`；基线是 `0000_*`。`WITHOUT ROWID` 这类 drizzle-kit 不建模的子句在基线里手工追加，生成器比对 schema 快照，不会产生虚假漂移。
- 运行时由 `migrateSqlite()` 应用迁移：先 `CREATE TABLE IF NOT EXISTS "__drizzle_migrations"`（整数自增主键，绕开 proxy 迁移器的 `SERIAL` DDL），再把每批语句放进 **一个** `BEGIN IMMEDIATE` 事务执行。并发启动时，后到的进程要么等写锁，要么看到迁移已记录——不存在两个进程同时改 schema。
- drizzle journal/hash 是幂等依据；迁移文件一旦提交不再改写，修正用新迁移。
- 端侧 schema 不手写：`packages/local-db` 的 `schema.sql` 从服务端基线生成（`pnpm --filter @epoch/local-db build:schema`），并有测试重新生成并比对 `PRAGMA table_info`，漂移即失败。

### 连接与写路径规范

每条连接打开即设以下 PRAGMA（见 `packages/db/src/sqlite/driver.ts`）：

```sql
PRAGMA journal_mode = WAL;        -- 并发读 + 单写
PRAGMA synchronous = NORMAL;      -- WAL 下安全且快
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;       -- 写锁等待，避免 SQLITE_BUSY
PRAGMA cache_size = -64000;       -- 64MB 页缓存
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;     -- 256MB
PRAGMA wal_autocheckpoint = 1000;
```

写路径：

- 批量写用**单事务 + prepared statement**，每 5–10 万行提交一次；避免逐行 autocommit。
- `SQLITE_BUSY` 在语句级重试（10/25/50/100/200ms 退避），超过次数才上报；并发写不直接变成 500。
- 大批量导入后执行 `ANALYZE`；连接关闭前 `PRAGMA wal_checkpoint(TRUNCATE)`（best-effort），避免 WAL 段长期膨胀。
- 内存库（测试）忽略 WAL/mmap 这类文件级 PRAGMA，行为与文件库保持同一套 SQL。

### 访问层约定

- 仓储函数（`packages/db/src/repositories/*`）只接收 `Db`，不接收原生连接，也不拼未参数化 SQL。
- 需要原生连接的地方（迁移、bench、脚本）使用 `SqliteConnection.native`，且不得把连接泄漏到 API 层。
- 读写边界由调用方声明：一个业务操作一个事务；跨仓储的组合操作在服务层用同一事务包裹。
- 端侧（`@epoch/local-db`）**绝不打开**服务端 `.data/epoch.sqlite`：单写者约束下，两个进程同时写同一文件只会互相阻塞并放大损坏风险。
- 数据库健康检查用 `ping()`（`SELECT 1`），不依赖驱动私有 API。

## 历史表兼容

[兼容定义](../../packages/db/src/schema/legacy.ts) 仅维护已有历史表和索引的 DDL，不提供应用读写入口。不要因为移除页面而自动清空已有数据库；迁移生成时检查是否意外包含删除表的语句。

## 会话目录与删除边界

`agent_workspaces` 管理目录，`agent_sessions.workspace_id` 可空。工作区只做分组，文件仍归会话所有，删除目录不应级联删除会话。应用仅允许删除空目录。迁移验证应同时覆盖未分组会话、跨账号拒绝、分支继承及归档保护，见 [生命周期测试](../../apps/api/src/agent/team/runs.test.ts)。

迁移 [0029](../../packages/db/drizzle/0029_short_plan_events.sql) 增加 `short_plan_events`，以会话、交易日、阶段为主键。应用只追加计划、首次有效竞价和首次有效收盘观察，冲突不更新。原计划时间来自服务器，不能由模型或客户端回填。这是应用层约束，不是防管理员修改的存证服务。记录随会话永久删除，分支不复制表记录；聊天副本仍可能含历史文本。用[账本测试](../../apps/api/src/agent/short-plan.test.ts)验证并发、权限、时间与级联，用 `pnpm --filter @epoch/db test src/__tests__/sqlite.test.ts` 验证迁移与重放。

## 证据与验证

- 引擎与表结构的性能/体积依据：`node:sqlite` 在 75 万行（300 标的 × 2500 根）上的写入、点查、区间聚合、开库耗时与库文件体积，见 `pnpm bench:sqlite` 生成的本地报告 `docs/data/bench-embedded-db.json`。该报告同时给出 `WITHOUT ROWID`、WAL 调优与覆盖索引各变体的对比，本文只把结论固化为上面的规范。
- 不变量由测试守护：`pnpm --filter @epoch/db test` 在 `:memory:` SQLite 上跑仓储与迁移；启动隔离的开发环境后 `/health` 的 `database` 应为 ok。
- 灌数幂等由主键 upsert 保证：同一 `(instrument_id, interval, ts)` 重复写入是覆盖/忽略，不是追加。

## 边界与非目标

- **不是多副本数据库**：单写者。若未来出现多用户/多副本并发写瓶颈，需要重新做架构决策（libSQL server 模式或换引擎），不在当前设计内。
- **不提供 Postgres/PGlite 兼容层**：SQL 方言就是 SQLite；需要窗口函数、`stddev_samp`、JSON 路径查询等语义时在应用层实现。
- **不在数据库里做跨源聚合**：重计算抽到应用层（typed array）或列式数据包，SQLite 只负责缓存与区间查询。
- **不共享库文件**：服务端库与端侧缓存库是两个文件，禁止互相打开。
