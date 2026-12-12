import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { candles } from "../../schema/candles";
import { instruments } from "../../schema/instruments";
import type { Db } from "../../types";
import type { IngestSource } from "../ingest";

/**
 * Run statistics of `ingest:universe`: the summary shape (printed and written
 * as JSON), progress/done log lines, and the before/after database counters.
 */

export interface UniverseFailure {
  symbol: string;
  name: string;
  error: string;
}

/** Machine-readable run summary; the same object is printed and written to JSON. */
export interface UniverseIngestSummary {
  market: string;
  limit: number;
  from: string;
  to: string;
  dryRun: boolean;
  resume: boolean;
  sleepMs: number;
  /** Extra uniform[0, jitterMs] ms added to every symbol pause. */
  jitterMs: number;
  source: IngestSource;
  universeTotal: number;
  universeKept: number;
  universeTruncated: boolean;
  universePages: number;
  universeSource: "live" | "cache";
  universeUsedId: string | null;
  universeDegraded: boolean;
  universeCachePath: string | null;
  universeFiltered: {
    bShare: number;
    delisted: number;
    noPrice: number;
    st: number;
    unmapped: number;
    duplicate: number;
  };
  selected: number;
  /** Symbols excluded because the datasource daily path cannot serve them (.BJ). */
  skippedUnsupportedExchange: number;
  succeeded: number;
  failed: UniverseFailure[];
  skippedResume: number;
  skippedNoBars: UniverseFailure[];
  /** True when the consecutive-failure breaker stopped the run early. */
  aborted: boolean;
  /** Why the run stopped early; `null` on a complete run. */
  abortedReason: "blocked" | "consecutive-failures" | null;
  /** Symbol whose 429/403/501 stopped the run (politeness stop, §三.2). */
  blockedSymbol: string | null;
  /** Symbols never attempted because the breaker opened (0 on a full run). */
  remainingSymbols: number;
  instrumentsCreated: number;
  barsFetched: number;
  barsDropped: number;
  barsInserted: number;
  barsUpdated: number;
  barsUnchanged: number;
  batches: number;
  /** How many symbols each daily endpoint served (datasource path only). */
  dailySources: Record<string, number>;
  durationMs: number;
  dbBarsBefore: number;
  dbBarsAfter: number;
  dbInstrumentsBefore: number;
  dbInstrumentsAfter: number;
  dbBytesBefore: number;
  dbBytesAfter: number;
  outPath: string | null;
}

export function sqlitePathFromDescribe(describe: string): string | null {
  const match = /^sqlite:\/\/(.+)$/.exec(describe);
  if (!match || match[1] === ":memory:") return null;
  return match[1]!;
}

/** SQLite file size including the WAL/SHM siblings (what the run actually grew). */
export function fileBytes(path: string | null): number {
  if (path === null) return 0;
  let total = 0;
  for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      total += statSync(candidate).size;
    } catch {
      // Missing sidecar (or file) counts as zero bytes.
    }
  }
  return total;
}

export async function countBars(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(candles);
  return Number(row?.count ?? 0);
}

export async function countInstruments(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(instruments);
  return Number(row?.count ?? 0);
}

export function defaultOutPath(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(tmpdir(), `epoch-ingest-universe-${stamp}.json`);
}

export function logProgress(
  processed: number,
  total: number,
  started: number,
  state: { inserted: number; updated: number; unchanged: number; fetched: number },
  succeeded: number,
  failures: readonly UniverseFailure[],
  skippedResume: number,
  skippedNoBars: readonly UniverseFailure[],
): void {
  const elapsedSeconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `[universe] progress ${processed}/${total} ok=${succeeded} failed=${failures.length} resume-skip=${skippedResume} empty-skip=${skippedNoBars.length} inserted=${state.inserted} updated=${state.updated} unchanged=${state.unchanged} fetched=${state.fetched} elapsed=${elapsedSeconds}s`,
  );
}

export function printSummary(summary: UniverseIngestSummary): void {
  console.log(
    `[universe] done: ${summary.succeeded}/${summary.selected} succeeded, ${summary.failed.length} failed, ${summary.skippedResume} resumed, ${summary.skippedNoBars.length} without bars`,
  );
  console.log(
    `[universe] source=${summary.source} universeUsedId=${summary.universeUsedId ?? "(cache)"} universeDegraded=${summary.universeDegraded} skippedBJ=${summary.skippedUnsupportedExchange} dailySources=${formatSources(summary.dailySources)}`,
  );
  if (summary.aborted) {
    const reason =
      summary.abortedReason === "blocked"
        ? `upstream blocked at ${summary.blockedSymbol ?? "an unknown symbol"} (stop-on-block, ../docs/operations/crawl-policy.md §五)`
        : "consecutive fetch failures (vendor outage/rate limit)";
    console.warn(
      `[universe] run aborted early — ${reason}: ${summary.remainingSymbols} symbol(s) not attempted; rerun with --resume to continue`,
    );
  }
  console.log(
    `[universe] bars: fetched=${summary.barsFetched} dropped=${summary.barsDropped} inserted=${summary.barsInserted} updated=${summary.barsUpdated} unchanged=${summary.barsUnchanged} batches=${summary.batches}${summary.dryRun ? " (dry-run, nothing written)" : ""}`,
  );
  console.log(
    `[universe] db: candles ${summary.dbBarsBefore} → ${summary.dbBarsAfter}, instruments ${summary.dbInstrumentsBefore} → ${summary.dbInstrumentsAfter} (+${summary.instrumentsCreated})`,
  );
  console.log(
    `[universe] size: ${formatBytes(summary.dbBytesBefore)} → ${formatBytes(summary.dbBytesAfter)} (+${formatBytes(summary.dbBytesAfter - summary.dbBytesBefore)})`,
  );
  console.log(`[universe] duration: ${(summary.durationMs / 1000).toFixed(1)}s`);
  if (summary.failed.length > 0) {
    console.error("[universe] failed symbols:");
    for (const failure of summary.failed) {
      console.error(`[universe]   ${failure.symbol} ${failure.name}: ${failure.error}`);
    }
  }
  console.log(`[universe] out: ${summary.outPath}`);
  console.log(`[universe] summary ${JSON.stringify(summary)}`);
}

/** `{ "cn.equity.daily_tx": 298, "cn.equity.daily": 2 }` → readable log text. */
function formatSources(sources: Record<string, number>): string {
  const entries = Object.entries(sources).sort(([, a], [, b]) => b - a);
  return entries.length === 0
    ? "(legacy provider)"
    : entries.map(([id, n]) => `${id}=${n}`).join(", ");
}

export function formatBytes(bytes: number): string {
  const sign = bytes < 0 ? "-" : "";
  const value = Math.abs(bytes);
  if (value >= 1024 * 1024) return `${sign}${(value / (1024 * 1024)).toFixed(2)}MB`;
  if (value >= 1024) return `${sign}${(value / 1024).toFixed(1)}KB`;
  return `${sign}${value}B`;
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
