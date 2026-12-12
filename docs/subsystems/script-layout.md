# 脚本拆分：ingest-universe / pack 千行脚本模块化（task-67 / 第二十八轮）

> 日期：2026-12-05
> 写作用域：`packages/db/src/scripts/ingest-universe.ts`、`packages/db/src/scripts/universe/`（新增）、
> `packages/db/src/scripts/pack.ts`、`packages/db/src/scripts/pack/`（新增）、
> `packages/db/package.json`（未改：CLI 名与 script 不变）、`docs/subsystems/script-layout.md`
> 性质：**纯重构**。CLI 参数、输出行、退出码、产物字节必须逐字节不变；本文第五节是实跑证据。

## 一、要解决的问题

`ingest-universe.ts`（1,153 行）与 `pack.ts`（1,249 行）各自把「用法文本 + 参数解析 + 取数/读库 +
编码 + 写盘 + 日志」揉在一个文件里。团队并行改同一文件时冲突面很大（参数说明、日志行、
业务逻辑任意一处改动都会碰到同一个文件），也无法对其中一层做离线测试。

目标：按职责拆成「入口 + 若干模块」，入口只做 argv → run 的接线；**行为逐字节不变**。

## 二、拆分结果

| 文件                                 | 行数 | 职责                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/ingest-universe.ts`（入口） | 72   | `loadRootEnv()` → `parseCli()` → `runUniverseIngest()`；解析失败打印 `[universe] …` + USAGE 并 `exitCode=1`；顶层 catch 打印 `failed:` / block 策略 / `cause:`                                                                                                         |
| `scripts/universe/args.ts`           | 231  | `USAGE` 文本、`UniverseIngestOptions`、`parseCli()`（parseArgs / 范围校验 / 默认值）、`parseIntArg` / `parseDateArg` / `utcToday`、`formatDate`                                                                                                                        |
| `scripts/universe/runner.ts`         | 702  | `runUniverseIngest()`：开库 → 清单获取（缓存 → datasource → 旧版 provider）→ 选标的 → 逐标的取数（重试、429/403/501 停机、连续失败熔断、`--resume`）→ 2.5k 行批量 upsert → 统计落盘；`loadUniverseFromCache` / `saveUniverseToCache`、`minusTradingDays`               |
| `scripts/universe/summary.ts`        | 189  | `UniverseFailure` / `UniverseIngestSummary` 类型、`logProgress` / `printSummary` 日志行、`formatSources` / `formatBytes`、库计数与文件大小、`defaultOutPath`、`describeError`                                                                                          |
| `scripts/pack.ts`（入口）            | 145  | 文件头说明、`@epoch/db/scripts/pack` 子路径的公开再导出、`main()`（三种模式分派）、`isDirectInvocation()` 入口判定                                                                                                                                                     |
| `scripts/pack/args.ts`               | 270  | `USAGE`、`CliOptions`、`parseCli()`、`normalizeSymbols` / `normalizeMarket` / `normalizeLimit`、`requireDateArg`、`resolveOutDir`、`describeError`                                                                                                                     |
| `scripts/pack/write.ts`              | 413  | 共享核心：`PackMetadata` / `PackBuildSummary` / `StoredBar` 类型、SQLite 读取（`readBars` / `countMarketInstruments` / `listMarketSymbols` / `listCoveredSymbols`）、`toPrice` / `toLots`、packId 生成、`encodeAndWritePack`（v1 编码 → 自检 → 原子写）、`writeAtomic` |
| `scripts/pack/build.ts`              | 310  | `buildPack()`（`--symbol`）与 `buildUniversePacks()`（`--universe`，每标的一个包 + 清单）                                                                                                                                                                              |
| `scripts/pack/daily.ts`              | 198  | `buildDailyPack()`（`--kind daily`，v2 `EPOCHD` 日快照）                                                                                                                                                                                                               |

依赖方向（无环）：入口 → `args` / `runner`(→`args`,`summary`) / `build`(→`args`,`write`) /
`daily`(→`args`,`write`，仅类型依赖 `build`) / `write`。

**公开面不变**：`packages/db/package.json` 的 `"./scripts/pack": "./src/scripts/pack.ts"` 与
`ingest:universe` / `packs:build` 两个 script 均未改动。`pack.ts` 入口继续导出
`buildPack` / `buildUniversePacks` / `buildDailyPack` 及 `PackMetadata`、`PackBuildSummary`、
`BuildPackOptions`、`BuildUniverseOptions`、`UniverseBuildSummary`、`UniversePackEntry`、
`SkippedSymbol`、`BuildDailyPackOptions`、`DailyPackSummary`，因此
`apps/api/src/packs.test.ts` 的 `import … from "@epoch/db/scripts/pack"` 不需要改动。

子模块均无导入副作用；`pack.ts` 的 `isDirectInvocation()` 判定仍在入口文件，行为与拆分前一致。

## 三、如何新增参数

以给 `ingest:universe` 增加 `--foo <n>` 为例（`packs:build` 同理，文件名换成 `pack/`）：

1. **`universe/args.ts`**：在 `parseArgs` 的 `options` 里登记（`foo: { type: "string" }`）；
   用 `parseIntArg("foo", values.foo, { min, max })` 或 `parseDateArg` 做校验（错误信息格式自动与
   现有参数一致：`--foo must be an integer between a and b, got "x".`）；把结果写进
   `UniverseIngestOptions` 并在 `USAGE` 的 Options 段补一行说明。**默认值只在这里出现。**
2. **`universe/runner.ts`**：只读 `options.foo`，不要直接碰 `process.argv` / `values`。
3. **`universe/summary.ts`**：若该参数需要进统计，加到 `UniverseIngestSummary`，并在
   `runner.ts` 构造 summary 处与 `printSummary` 的对应日志行同步补字段。
4. 入口 `ingest-universe.ts` 不需要改。

`packs:build` 新增模式时：在 `pack/args.ts` 的 `CliOptions` 联合类型加一个分支并在 `parseCli`
返回它；在 `pack/` 下新增模式模块（像 `daily.ts` 那样只依赖 `args` 与 `write`）；在入口
`main()` 分派；若要对外暴露构建函数，在入口补一行再导出。

日志前缀约定不变：两个脚本所有输出行分别以 `[universe] ` / `[packs] ` 开头，参数非法时把错误
信息与完整 `USAGE` 打到 **stderr** 并返回退出码 1。

## 四、约束与边界

- 不改 CLI 名、不改 `package.json`；不碰 `apps/api/src/services`、`repositories/candles.ts`。
- dev API 占用主库：验证只跑 `--dry-run` / `packs:build`（只读 SELECT）。dry-run 额外设置
  `RUN_MIGRATIONS=false`，拆分前后两次运行使用相同环境。
- 现有测试（`snapshot-cli.test.ts`、`ingest-datasource.test.ts`）不引用这两个脚本的内部函数，
  无需改 import 路径。
- 搬运时**字面量按原文字节提取**（USAGE 文本由拆分前的实际输出回填），避免手抄导致空格 /
  标点漂移；并用 TypeScript AST 对 `pack.ts` 拆分前后做字符串 / 模板字面量多重集比对。

## 五、行为不变证据

拆分前先跑基线并保存到 `%TEMP%\epoch-split-r28\before\`，拆分后再跑一遍写到 `after\`，逐字节对比。
两份 `--help` 的 stdout/stderr 用 `fc /b` 与 sha256 对比；dry-run 两次基线（A、B）用来界定
**天然非确定性字段**（`elapsed=`、`duration:`、`$TEMP` 摘要文件名时间戳、`durationMs`），对比时只
归一化这几项。

### 5.1 `--help`

| 命令                        | stdout sha256（前 16 位）       | stderr sha256（前 16 位）       | 退出码 |
| --------------------------- | ------------------------------- | ------------------------------- | ------ |
| `ingest:universe -- --help` | `D4C139739DA5F8FA…`（前后相同） | `24505448D370E886…`（前后相同） | 0 / 0  |
| `packs:build -- --help`     | `0BC717EE440BBA09…`（前后相同） | `2259D9330CB44573…`（前后相同） | 0 / 0  |

### 5.2 `packs:build --symbol 600519.SH --from 2024-01-01 --to 2024-12-31`

| 产物                                           | 拆分前                                                                             | 拆分后                   |
| ---------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------ |
| `600519.SH-1d-2024-01-01_2024-12-31.epochpack` | 4,565 B，sha256 `633deb4f6160e68ee7ed7cf42be65199bd25335ff1c566a4b89bf430aef3cef2` | **同值**（文件哈希一致） |
| `.json` sidecar                                | 28 行；除 `generatedAt`（设计上的构建时间戳）外与拆分后逐行相同                    | 同左                     |
| stdout（6 行 `[packs] …`）                     | 除 `generatedAt` / `durationMs` / `--out` 临时目录名外逐行相同                     | 同左                     |
| 退出码                                         | 0                                                                                  | 0                        |

第二个样本 `000001.SZ` 2024：`.epochpack` sha256 `9f82c1a4b7f6b29aa1f092cd77d0cadc4cddd2939dfc21d92366f2813ec4689d`（3,166 B）拆分前后一致。

关于 M10 记录的 `7a36b897…`（4,677 B）：**拆分前**在当前库上重建同一范围得到的就是
`633deb4f…`（4,565 B，同样 242 根 / 2024-01-02..2024-12-31），说明 M10（2026-12-03）之后库内
600519.SH 的 2024 年 bars 已被重新灌入（数值/复权来源变化导致 zstd 压缩体积不同），该哈希已不能
作为当前库的对照；本轮以「拆分前后相等」为准。

错误路径（退出码 1、stderr = `[packs] <错误>` + 完整 USAGE）：`--from` 晚于 `--to`、`--codec foo`、
`--kind daily` 同时给 `--from`，拆分前后输出逐行相同（仅 pnpm 回显的 `--out` 临时目录名不同）。

### 5.3 `ingest:universe -- --limit 3 --dry-run`

| 项                     | 拆分前基线 A / 基线 B                            | 拆分后                                                                       |
| ---------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------- |
| stdout                 | 22 行                                            | 22 行，归一化 `elapsed=` / `duration:` / `out:` 时间戳后与 A、B **完全相同** |
| stderr                 | 仅 pnpm 回显命令行                               | 相同                                                                         |
| `$TEMP` 摘要 JSON      | 归一化 `durationMs` / `outPath` 后 A == B        | 与 A **完全相同**                                                            |
| 退出码                 | 0                                                | 0                                                                            |
| 库计数（dry-run 只读） | candles 381,525 → 381,525，instruments 318 → 318 | 相同                                                                         |

关键行（前后一致）：`universe via cn.equity.universe_sina (degraded=true …)`、
`vendor total=400 kept=396 pages=4 truncated=true`、`355 .BJ symbol(s) excluded`、
`progress 3/3 ok=3 … inserted=2380 updated=0 unchanged=1191 fetched=3571`、
`dailySources=cn.equity.daily_tx=3`、`batches=0 (dry-run, nothing written)`。

### 5.4 静态检查与测试

- `pnpm --filter @epoch/db typecheck`：通过；`pnpm --filter @epoch/api typecheck`：通过（消费
  `@epoch/db/scripts/pack` 再导出的一侧）。
- `pnpm --filter @epoch/db test`：14 个文件 / 135 个用例全部通过；
  `pnpm --filter @epoch/api exec vitest run src/packs.test.ts`：15 / 15 通过（真实 `buildPack` /
  `buildDailyPack` → 清单 → 下载 → sha256 链路）。
- `biome check` 对 9 个拆分文件：无诊断。
- AST 字面量多重集比对：原 `pack.ts` vs 拆分后 5 个文件，字符串 / 模板字面量 **0 处差异**。
- 拆分后额外冒烟：`--universe cn --limit 3`（3 个包 + `universe-cn-1d-….manifest.json`）与
  `--kind daily --date 2024-12-31 --limit 5`（`daily-cn-2024-12-31.epochpack`，433 B）均正常退出。
