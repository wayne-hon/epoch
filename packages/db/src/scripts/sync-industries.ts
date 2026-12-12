import { createDatasourceClient, registerBuiltinEndpoints } from "@epoch/datasource";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { INDUSTRY_SYNC_USAGE, parseIndustrySyncArgs } from "./industries/args";
import { formatIndustrySyncSummary } from "./industries/summary";
import { describeSyncError, syncIndustries } from "./industries/sync";

/**
 * 全市场行业分类同步 CLI：`pnpm db:sync-industries`。
 *
 * 入口只做「env → argv → 开库 → 同步 → 打印/退出码」的接线；参数解析在
 * `./industries/args`，取数/映射/写库在 `./industries/sync`，日志格式在
 * `./industries/summary`（见 docs/subsystems/script-layout.md 的分层约定）。
 *
 * 数据流：接口层 `equity.industry.cn` 读行业树（当前必盈 `/hszg/list`）→ 逐个
 * 申万一级行业调用 `equity.industry.members.cn`（当前必盈 `/hszg/gg`，串行且
 * 行业间隔 ≥500ms，host 规则另有 500ms 串行限速）→ 只把本地 `instruments` 中
 * 已有的代码幂等 upsert 到 `instrument_industries`。
 *
 * 退出码：0 = 至少覆盖了一个本地标的（dry-run 按“将覆盖”计）；1 = 行业树失败、
 * 参数非法或没有任何本地标的命中。单个行业失败只打印并汇总，不中断。
 */

async function main(): Promise<void> {
  loadRootEnv();

  let options: ReturnType<typeof parseIndustrySyncArgs>;
  try {
    options = parseIndustrySyncArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[industries] ${describeSyncError(error)}`);
    console.error(INDUSTRY_SYNC_USAGE);
    process.exitCode = 1;
    return;
  }
  if (options === null) {
    console.log(INDUSTRY_SYNC_USAGE);
    return;
  }

  const handle = await createDatabase({ migrate: process.env.RUN_MIGRATIONS !== "false" });
  try {
    console.log(`[industries] database: ${handle.describe()}`);
    // The registry is a closed whitelist: register the built-in catalog before
    // the client resolves the two endpoint ids.
    registerBuiltinEndpoints();
    const client = createDatasourceClient();
    const summary = await syncIndustries(options, { db: handle.db, client });
    console.log(formatIndustrySyncSummary(summary));

    // A dry run is judged on what it *would* cover; a real run on what storage
    // now contains. Either way, zero coverage means the run achieved nothing.
    const effectiveCovered = summary.dryRun ? summary.symbolsTracked : summary.coverage.covered;
    if (effectiveCovered === 0) {
      console.error(
        `[industries] no local instrument could be assigned an industry; the sync achieved nothing (checked ${summary.industriesRequested} industry group(s))`,
      );
      process.exitCode = 1;
    } else if (summary.failures.length > 0) {
      console.warn(
        `[industries] finished with ${summary.failures.length} failed industry group(s); rerun with --force to retry them`,
      );
    }
  } finally {
    await handle.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(`[industries] failed: ${describeSyncError(error)}`);
  process.exitCode = 1;
}
