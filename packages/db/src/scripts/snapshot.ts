/**
 * Registers the daily PIT coverage snapshot from the command line.
 *
 * `POST /api/v1/research/snapshots` already exposes registration over HTTP, but
 * cron, CI and an operator on a box with no signed-in session need the same
 * operation without an HTTP round-trip. This script calls the repositories
 * directly (`resolveUniverse` → `createSnapshot`) so it works with the API
 * stopped or running: it opens the *same* SQLite file, keeps the write inside
 * the repository's short `BEGIN IMMEDIATE` transaction and retries
 * `SQLITE_BUSY` instead of failing a daily job because the dev API held the
 * writer lock for a moment.
 *
 * Semantics are those of the repository, not a second implementation:
 *
 * - registration is idempotent per `(asOf, universeHash)` — a re-run reports
 *   `existing` and returns the original row;
 * - `symbols` omitted means the stored `cn` equity universe (the same default
 *   as the API route), so the default daily job freezes "everything this store
 *   covered" rather than a hand-maintained list;
 * - `asOf` omitted means the most recent CN trading day (weekends and exchange
 *   holidays skipped; if the calendar cannot resolve one, today wins);
 * - every registration appends a `data.snapshot.create` audit entry, so a CLI
 *   backfill is visible in the research ledger exactly like an HTTP one.
 *
 * Usage:
 *   pnpm db:snapshot -- --asOf 2026-12-04
 *   pnpm db:snapshot -- --symbols 600519.SH,000001.SZ --note "post-ingest check"
 *   pnpm db:snapshot -- --json          # machine-readable result for cron
 *
 * Exit code 0 on success (including an idempotent `existing`), 1 on failure.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getMarketDefinition, type MarketDefinition, marketTradingDays } from "@epoch/core";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { appendAudit } from "../repositories/audit";
import { resolveUniverse } from "../repositories/candles";
import { createSnapshot } from "../repositories/snapshot";
import { isBusyError, withBusyRetry as retryOnBusy } from "../sqlite/busy";

/**
 * Re-exported so the CLI's own tests (and any external caller) keep the same
 * predicate; the implementation is the shared one in `sqlite/busy.ts`.
 */
export { isBusyError };

/**
 * The snapshot day is a Beijing trading calendar day, independent of the
 * server's local time zone: a box in UTC must still freeze "today in Shanghai"
 * at 15:45 Shanghai, not the UTC day.
 */
const CN_TIMEZONE = "Asia/Shanghai";

/**
 * Calendar days inspected when resolving the default `asOf`.
 *
 * Fourteen days covers the longest A-share closure in practice (Spring Festival
 * plus a weekend) with room to spare; a longer walk would only matter if the
 * calendar table itself were wrong.
 */
const LOOKBACK_DAYS = 14;

/** Same retry budget as the ingest scripts: short, bounded, loud on exhaustion. */
const BUSY_ATTEMPTS = 4;
const BUSY_DELAY_MS = 250;

const CN_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: CN_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** `YYYY-MM-DD` for the Beijing-calendar day that contains `instant`. */
export function shanghaiDateKey(instant: Date = new Date()): string {
  const parts = CN_DATE_FORMATTER.formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${read("year")}-${read("month")}-${read("day")}`;
}

/**
 * Most recent CN trading day at or before today (Beijing calendar).
 *
 * The exchange calendar lives in `@epoch/core` (`cnMarket.definition`): weekend
 * skipping is exact, and the published-holiday table is used when it covers the
 * date. When the calendar yields nothing for the lookback window (an
 * out-of-range table, or an injected definition), the honest answer is "today":
 * we would rather register a snapshot the operator expected than silently pick
 * an older day.
 */
export function resolveDefaultAsOf(
  instant: Date = new Date(),
  definition: MarketDefinition = getMarketDefinition("cn"),
): string {
  const today = shanghaiDateKey(instant);
  const end = new Date(`${today}T00:00:00.000Z`);
  const start = new Date(end.getTime() - LOOKBACK_DAYS * 86_400_000);
  const tradingDays = marketTradingDays(start, end, definition);
  const last = tradingDays[tradingDays.length - 1];
  return last ? last.toISOString().slice(0, 10) : today;
}

/**
 * Retries an operation when SQLite reports the database busy.
 *
 * The driver already retries inside a single statement, but `createSnapshot`
 * spans a transaction (`BEGIN IMMEDIATE` → SELECT → INSERT → COMMIT); a writer
 * that grabbed the lock between statements can still fail the transaction. The
 * job is daily and idempotent, so a few hundred milliseconds of backoff is a
 * better answer than a red cron mail. Shared implementation: `sqlite/busy.ts`.
 */
export async function withBusyRetry<T>(
  operation: () => Promise<T>,
  options: { attempts?: number; delayMs?: number } = {},
): Promise<T> {
  return retryOnBusy(operation, {
    attempts: options.attempts ?? BUSY_ATTEMPTS,
    delayMs: options.delayMs ?? BUSY_DELAY_MS,
  });
}

interface SnapshotCliResult {
  asOf: string;
  result: "created" | "existing";
  created: boolean;
  symbolsCount: number;
  barCount: number;
  hash: string;
  note: string | null;
  database: string;
  audit: "appended" | "failed";
  auditError?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  loadRootEnv();
  // `pnpm run … -- --flag` forwards the separator; drop it so parseArgs still
  // treats the flags as options (same convention as the other db scripts).
  const argv = process.argv.slice(2).filter((argument) => argument !== "--");
  const { values } = parseArgs({
    args: argv,
    options: {
      asOf: { type: "string" },
      symbols: { type: "string" },
      note: { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: false,
  });

  const requestedSymbols =
    typeof values.symbols === "string"
      ? values.symbols
          .split(",")
          .map((symbol) => symbol.trim())
          .filter((symbol) => symbol.length > 0)
      : undefined;
  const asOf =
    typeof values.asOf === "string" && values.asOf.trim().length > 0
      ? values.asOf.trim()
      : resolveDefaultAsOf(new Date());
  const note =
    typeof values.note === "string" && values.note.trim().length > 0
      ? values.note.trim()
      : "db:snapshot CLI";

  const handle = await createDatabase({ migrate: false });
  try {
    // Resolve first so unknown symbols fail with the offending list instead of
    // a repository error thrown halfway through the transaction.
    const { entries, unknown } = await resolveUniverse(handle.db, requestedSymbols);
    if (unknown.length > 0) {
      throw new Error(`Unknown instrument(s) for snapshot: ${unknown.join(", ")}`);
    }
    if (entries.length === 0) {
      throw new Error(
        "No cn equity instruments in the store; ingest instruments before freezing a snapshot",
      );
    }

    const { snapshot, created } = await withBusyRetry(() =>
      createSnapshot(handle.db, {
        asOf,
        symbols: entries.map((entry) => entry.symbol),
        note,
      }),
    );

    // The snapshot row is the evidence; the audit entry is the ledger trail.
    // A failed audit append must not fail the registration that already exists,
    // but it must be visible: the CLI reports it and cron can grep for it.
    let audit: "appended" | "failed" = "appended";
    let auditError: string | undefined;
    try {
      await withBusyRetry(() =>
        appendAudit(handle.db, {
          actorId: null,
          action: "data.snapshot.create",
          entity: "data_snapshots",
          entityId: snapshot.id,
          payload: {
            asOf: snapshot.asOf,
            universeHash: snapshot.universeHash,
            symbolsCount: snapshot.symbolsCount,
            barCount: snapshot.barCount,
            created,
            trigger: "cli",
          },
        }),
      );
    } catch (error) {
      audit = "failed";
      auditError = errorMessage(error);
    }

    const result: SnapshotCliResult = {
      asOf: snapshot.asOf,
      result: created ? "created" : "existing",
      created,
      symbolsCount: snapshot.symbolsCount,
      barCount: snapshot.barCount,
      hash: snapshot.universeHash,
      note: snapshot.note,
      database: handle.describe(),
      audit,
      ...(auditError === undefined ? {} : { auditError }),
    };

    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `[snapshot] asOf=${result.asOf} result=${result.result} symbolsCount=${result.symbolsCount} barCount=${result.barCount} hash=${result.hash}`,
      );
      console.log(`[snapshot] database=${result.database} audit=${result.audit}`);
      if (result.auditError) {
        console.warn(`[snapshot] warning: audit append failed: ${result.auditError}`);
      }
    }
  } finally {
    await handle.close();
  }
}

/** True when this module is the process entry point (tsx / node), not an import. */
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    await main();
  } catch (error) {
    console.error(`[snapshot] failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
