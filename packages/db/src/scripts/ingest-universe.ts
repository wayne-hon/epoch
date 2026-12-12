import { loadRootEnv } from "../load-env";
import { blockSignalOf, describeBlock } from "./ingest";
import { parseCli, type UniverseIngestOptions, USAGE } from "./universe/args";
import { runNonCnUniverseIngest } from "./universe/non-cn";
import { runUniverseIngest } from "./universe/runner";
import { describeError } from "./universe/summary";

/**
 * Bulk-ingest **real** daily bars into `instruments` + `candles`.
 *
 * Usage (from the repo root):
 *
 *   pnpm --filter @epoch/db ingest:universe -- --limit 300 \
 *     --from 2022-01-01 --to 2025-12-31 --sleep 800
 *
 *   pnpm --filter @epoch/db ingest:universe -- --market us --from 2022-01-01
 *   pnpm --filter @epoch/db ingest:universe -- --market hk --from 2022-01-01
 *
 * `--market cn` (default) is the A-share path (`./universe/runner`): the
 * universe listing comes from `cn.equity.universe` (Sina fallback while
 * Eastmoney's clist is WAF-blocked), per-symbol daily bars from the
 * `cn.equity.daily` fallback chain.
 *
 * `--market us|hk` is the non-CN path (`./universe/non-cn`): the stored
 * instruments of that market are the universe, and their seeded **synthetic**
 * daily candles are replaced by `us.equity.daily_sina` / `hk.equity.daily_tx`.
 * Instrument rows are kept as-is and the run records `data.provenance.*` in
 * `system_flags` (the schema has no per-row source column). An unavailable
 * source is reported, never faked: synthetic rows are not deleted.
 *
 * Politeness (docs/operations/crawl-policy.md): requests are strictly serial and each
 * symbol is spaced by `--sleep` (default **800ms**, floor enforced) plus
 * `uniform[0, --jitter]` (default 300ms). `INGEST_STOP_ON_BLOCK=1` (default)
 * stops the whole run on the first 429/403/501 — retrying a WAF block is what
 * escalated the 2026-12-03 Eastmoney ban. Every run writes a JSON summary
 * (counts, failures, size delta) to `$TEMP` (or `--out`), never into the
 * repository.
 *
 * Layout (docs/subsystems/script-layout.md): this entry only wires argv → run;
 * `./universe/args` parses and validates flags, `./universe/runner` executes the
 * CN run, `./universe/non-cn` the US/HK run, `./universe/summary` owns the
 * statistics and log lines.
 */

async function main(): Promise<void> {
  loadRootEnv();

  let options: UniverseIngestOptions | null;
  try {
    options = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(`[universe] ${describeError(error)}`);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  if (!options) return;

  if (options.market === "cn") {
    await runUniverseIngest(options);
  } else {
    await runNonCnUniverseIngest(options);
  }
}

try {
  await main();
} catch (error) {
  console.error(`[universe] failed: ${describeError(error)}`);
  const block = blockSignalOf(error);
  if (block !== null) {
    // Listing/universe failures are not per-symbol; print the policy, not a
    // stack trace: stopping is the correct behaviour on a blocked upstream.
    console.error(`[universe] ${describeBlock(block)}`);
  }
  if (error instanceof Error && error.cause !== undefined) {
    console.error(`[universe] cause: ${describeError(error.cause)}`);
  }
  process.exitCode = 1;
}
