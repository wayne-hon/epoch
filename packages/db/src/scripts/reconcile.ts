/**
 * Cross-source reconciliation: database bars vs a fresh interface-layer fetch.
 *
 * Cheap insurance against the two silent failure modes we have already hit:
 * a vendor changing prices by a rounding rule, and the database holding bars
 * from a source that no longer matches what the platform would fetch today.
 *
 * Usage:
 *   pnpm --filter @epoch/db reconcile -- --symbols 600519.SH,000001.SZ --days 30
 *
 * Exit code is 1 when any symbol drifts beyond the tolerance, so cron can alert.
 */
import { parseArgs } from "node:util";
import { createDatasourceClient, registerBuiltinEndpoints } from "@epoch/datasource";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { getCandles } from "../repositories/candles";
import { findInstrumentBySymbol } from "../repositories/instruments";

const DEFAULT_SYMBOLS = ["600519.SH", "000001.SZ", "300750.SZ"];
const DEFAULT_TOLERANCE = 0.02;
const DEFAULT_DAYS = 30;

interface Comparison {
  symbol: string;
  dbBars: number;
  sourceBars: number;
  compared: number;
  mismatched: number;
  maxDiff: number;
  usedId: string | null;
  degraded: boolean;
  status: "match" | "drift" | "missing";
  sample?: { date: string; db: number; source: number };
}

function isoDaysAgo(days: number): string {
  const date = new Date(Date.now() - days * 86_400_000);
  return date.toISOString().slice(0, 10);
}

function toIsoDay(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "string") return value.slice(0, 10);
  return String(value);
}

async function main(): Promise<void> {
  loadRootEnv();
  // `pnpm run … -- --flag` forwards the separator; drop it so parseArgs still sees
  // the flags as options rather than as positional arguments.
  const argv = process.argv.slice(2).filter((argument) => argument !== "--");
  const { values } = parseArgs({
    args: argv,
    options: {
      symbols: { type: "string" },
      days: { type: "string", default: String(DEFAULT_DAYS) },
      from: { type: "string" },
      to: { type: "string" },
      tolerance: { type: "string", default: String(DEFAULT_TOLERANCE) },
      json: { type: "boolean", default: false },
    },
    strict: false,
  });

  const symbols = (values.symbols ?? DEFAULT_SYMBOLS.join(","))
    .toString()
    .split(",")
    .map((symbol: string) => symbol.trim())
    .filter((symbol: string) => symbol.length > 0);
  const days = Number(values.days ?? DEFAULT_DAYS);
  const tolerance = Number(values.tolerance ?? DEFAULT_TOLERANCE);
  if (!Number.isFinite(days) || days <= 0) throw new Error("--days must be a positive number");
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error("--tolerance must be a non-negative number");
  }

  registerBuiltinEndpoints();
  const client = createDatasourceClient();
  const handle = await createDatabase({ migrate: false });
  const from = typeof values.from === "string" ? values.from : isoDaysAgo(days);
  const to = typeof values.to === "string" ? values.to : new Date().toISOString().slice(0, 10);

  const results: Comparison[] = [];
  try {
    for (const symbol of symbols) {
      const instrument = await findInstrumentBySymbol(handle.db, symbol);
      if (!instrument) {
        results.push({
          symbol,
          dbBars: 0,
          sourceBars: 0,
          compared: 0,
          mismatched: 0,
          maxDiff: 0,
          usedId: null,
          degraded: false,
          status: "missing",
        });
        continue;
      }

      const dbBars = await getCandles(handle.db, {
        instrumentId: instrument.id,
        interval: "1d",
        from,
        to,
      });
      let run: Awaited<ReturnType<typeof client.run>> | null = null;
      try {
        run = await client.run("cn.equity.daily", { symbol, from, to, limit: 500, adjust: "qfq" });
      } catch (error) {
        results.push({
          symbol,
          dbBars: dbBars.length,
          sourceBars: 0,
          compared: 0,
          mismatched: 0,
          maxDiff: 0,
          usedId: null,
          degraded: false,
          status: "missing",
        });
        console.error(`[reconcile] ${symbol}: fetch failed (${(error as Error).message})`);
        continue;
      }

      const fetched = (run.data as { bars: Array<{ date: string; close: number }> }).bars;
      const dbByDay = new Map<string, number>(dbBars.map((bar) => [toIsoDay(bar.time), bar.close]));
      const sourceByDay = new Map<string, number>(fetched.map((bar) => [bar.date, bar.close]));
      const days_sorted = [...dbByDay.keys()].filter((day) => sourceByDay.has(day)).sort();

      let mismatched = 0;
      let maxDiff = 0;
      let sample: Comparison["sample"];
      for (const day of days_sorted) {
        const dbClose = dbByDay.get(day) ?? 0;
        const sourceClose = sourceByDay.get(day) ?? 0;
        const diff = Math.abs(dbClose - sourceClose);
        if (diff > maxDiff) maxDiff = diff;
        if (diff > tolerance) {
          mismatched += 1;
          if (!sample) sample = { date: day, db: dbClose, source: sourceClose };
        }
      }

      const comparison: Comparison = {
        symbol,
        dbBars: dbBars.length,
        sourceBars: fetched.length,
        compared: days_sorted.length,
        mismatched,
        maxDiff: Number(maxDiff.toFixed(4)),
        usedId: run.usedId,
        degraded: run.degraded,
        status: mismatched === 0 ? "match" : "drift",
        ...(sample ? { sample } : {}),
      };
      results.push(comparison);
      console.log(
        `[reconcile] ${symbol}: compared=${comparison.compared} mismatched=${mismatched} maxDiff=${comparison.maxDiff} source=${run.usedId}${run.degraded ? " (degraded)" : ""}`,
      );
    }
  } finally {
    await handle.close();
  }

  const summary = {
    checkedAt: new Date().toISOString(),
    window: { from, to },
    tolerance,
    symbols: results.length,
    matches: results.filter((item) => item.status === "match").length,
    drifts: results.filter((item) => item.status === "drift").length,
    missing: results.filter((item) => item.status === "missing").length,
  };

  if (values.json) {
    console.log(JSON.stringify({ summary, results }, null, 2));
  } else {
    console.log(`[reconcile] summary ${JSON.stringify(summary)}`);
  }

  if (summary.drifts > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(`[reconcile] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
