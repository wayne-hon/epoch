import { createDatasourceClient, registerBuiltinEndpoints } from "@epoch/datasource";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { upsertInstrument } from "../repositories/instruments";
import { sleep } from "../sqlite/time";

/**
 * 多资产标的入库：A股基金（公募全量）+ 期货合约。
 *
 * ```text
 * pnpm --filter @epoch/db ingest:multi-asset
 * ```
 *
 * 只做**标的目录**，不做行情/净值：基金 → `*.OF`（exchange=OF, assetClass=fund），
 * 期货 → `*.CNF`（exchange=CNF, assetClass=futures，交易所细分待后续批次）。
 * 数据来自已注册的 datasource 端点，经统一治理层（host policy）发请求。
 */

async function main(): Promise<void> {
  loadRootEnv();
  registerBuiltinEndpoints();
  const handle = await createDatabase({
    url: process.env.EPOCH_DATABASE_URL ?? "sqlite://.data/epoch.sqlite",
  });
  const client = createDatasourceClient();

  try {
    const fundRun = await client.run("fund.universe.cn", {});
    const funds = (fundRun.data as { funds?: Array<{ code: string; name: string; type: string }> })
      .funds;
    if (!Array.isArray(funds)) throw new Error("fund.universe.cn returned no funds array");
    let inserted = 0;
    for (const fund of funds) {
      await upsertInstrument(handle.db, {
        symbol: `${fund.code}.OF`,
        name: fund.name,
        market: "cn",
        exchange: "OF",
        board: fund.type.length > 0 ? fund.type : null,
        currency: "CNY",
        assetClass: "fund",
        country: "CN",
        lotSize: 1,
        description: "公募基金（东财代码表）",
      });
      inserted += 1;
      if (inserted % 2_000 === 0) console.log(`[funds] ${inserted}/${funds.length}`);
    }
    console.log(`[funds] ingested ${inserted} funds from ${fundRun.usedId}`);

    let contracts = 0;
    const seen = new Set<string>();
    for (let page = 1; page <= 4; page += 1) {
      const run = await client.run("futures.universe.cn", { page, pageSize: 100 });
      const rows = (run.data as { contracts?: Array<{ code: string; name: string }> }).contracts;
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const contract of rows) {
        const symbol = `${contract.code.toUpperCase()}.CNF`;
        if (seen.has(symbol)) continue;
        seen.add(symbol);
        const continuous = contract.name.includes("主连");
        await upsertInstrument(handle.db, {
          symbol,
          name: contract.name,
          market: "cn",
          exchange: "CNF",
          board: continuous ? "continuous" : "contract",
          currency: "CNY",
          assetClass: "futures",
          country: "CN",
          lotSize: 1,
          description: "国内期货合约（东财 m:113）",
        });
        contracts += 1;
      }
      if (rows.length < 100) break;
      await sleep(1_300);
    }
    console.log(`[futures] ingested ${contracts} contracts`);
  } finally {
    await handle.close();
  }
}

await main();
