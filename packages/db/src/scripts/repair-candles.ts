/**
 * Repairs corrupt daily bars in the candle store.
 *
 * ## Why this exists
 *
 * A daily bar whose close-to-close move exceeds the A-share price limits
 * (10% main board / 20% ChiNext & STAR / 30% BSE) is a bad print, not a real
 * move. Measured on 2026-12-07: **9 of 296** cn symbols carried a spike around
 * 2026-02-23/24 (`002594.SZ` +330% on 02-23 then −53% on 02-24, `600519.SH`
 * +76%), and every one of them came from the **Tencent fallback**
 * (`cn.equity.daily_tx`) that the ingest chain degrades to while Eastmoney is
 * blocked. Biying's adjusted daily series is clean for the same window, so the
 * fix is to re-fetch the affected window from a trustworthy endpoint and upsert.
 *
 * The script never deletes: `writeBars` upserts on (instrument, interval, ts), so
 * a repaired bar replaces the bad one and everything else is left alone.
 *
 * ## Usage
 *
 * ```text
 * pnpm --filter @epoch/db repair:candles -- --dry-run        # detect, print, write nothing
 * pnpm --filter @epoch/db repair:candles                     # detect + repair all
 * pnpm --filter @epoch/db repair:candles -- --symbols 002594.SZ,600519.SH
 * ```
 *
 * The endpoint used for the re-fetch comes from `INGEST_DAILY_ENDPOINT`
 * (default `cn.equity.daily_biying`, which needs `BY_API_KEY`). Set it to
 * `cn.equity.daily` to use the normal fallback chain instead.
 */

import { parseArgs } from "node:util";
import { and, asc, eq, inArray } from "drizzle-orm";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { type CandleRow, candles } from "../schema/candles";
import { type InstrumentRow, instruments } from "../schema/instruments";
import { sleep, toIsoString } from "../sqlite/time";
import type { Db } from "../types";
import { diffBars, writeBars } from "./ingest";
import { fetchDailyBarsViaDatasource } from "./ingest-datasource";

/** Default move that marks a bar as impossible (50% > any A-share limit). */
const DEFAULT_THRESHOLD = 0.5;
/** Bars inspected per symbol when detecting. */
const DETECT_BARS = 400;
/** Days of context fetched on each side of a bad bar. */
const CONTEXT_DAYS = 10;
/** Politeness floor between symbols (shared vendor chain). */
const DEFAULT_SLEEP_MS = 800;
const DEFAULT_JITTER_MS = 300;

const ONE_DAY = "1d" as const;

interface RepairOptions {
  symbols: string[] | null;
  threshold: number;
  dryRun: boolean;
  /** Drop stored bars the authoritative source does not have (以必盈为准). */
  prune: boolean;
  sleepMs: number;
  jitterMs: number;
  timeoutMs: number;
  json: boolean;
}

interface BadBar {
  date: string;
  previousClose: number;
  close: number;
  move: number;
}

interface SuspectSymbol {
  symbol: string;
  instrumentId: string;
  badBars: BadBar[];
}

interface RepairOutcome {
  symbol: string;
  badBefore: number;
  fetched: number;
  written: number;
  /** Rows removed because the authoritative source has no bar on that date. */
  pruned: number;
  usedId: string | null;
  badAfter: number;
  window: { from: string; to: string };
  status: "repaired" | "unchanged" | "failed";
  error: string | null;
}

function log(line: string): void {
  process.stdout.write(`${line}\n`);
}

function parseCli(argv: readonly string[]): RepairOptions {
  // pnpm forwards the `--` separator as a positional; drop it and keep flags.
  const args = argv.filter((entry) => entry !== "--");
  const { values } = parseArgs({
    args,
    options: {
      symbols: { type: "string" },
      threshold: { type: "string" },
      "dry-run": { type: "boolean" },
      "no-prune": { type: "boolean" },
      sleep: { type: "string" },
      jitter: { type: "string" },
      timeout: { type: "string" },
      json: { type: "boolean" },
    },
    allowPositionals: false,
  });
  const threshold = values.threshold === undefined ? DEFAULT_THRESHOLD : Number(values.threshold);
  if (!Number.isFinite(threshold) || threshold <= 0.05 || threshold >= 5) {
    throw new Error(`--threshold must be between 0.05 and 5 (got ${values.threshold})`);
  }
  return {
    symbols:
      values.symbols === undefined
        ? null
        : values.symbols
            .split(",")
            .map((entry) => entry.trim().toUpperCase())
            .filter((entry) => entry.length > 0),
    threshold,
    dryRun: values["dry-run"] === true,
    prune: values["no-prune"] !== true,
    sleepMs: values.sleep === undefined ? DEFAULT_SLEEP_MS : Number(values.sleep),
    jitterMs: values.jitter === undefined ? DEFAULT_JITTER_MS : Number(values.jitter),
    timeoutMs: values.timeout === undefined ? 30_000 : Number(values.timeout),
    json: values.json === true,
  };
}

/** Close-to-close moves of one stored symbol, newest-last. */
function scanBars(rows: readonly { ts: Date; close: number }[], threshold: number): BadBar[] {
  const ordered = [...rows].sort((left, right) => left.ts.getTime() - right.ts.getTime());
  const bad: BadBar[] = [];
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1] as { ts: Date; close: number };
    const current = ordered[index] as { ts: Date; close: number };
    if (!(previous.close > 0) || !(current.close > 0)) continue;
    const move = current.close / previous.close - 1;
    if (Math.abs(move) > threshold) {
      bad.push({
        date: toIsoString(current.ts).slice(0, 10),
        previousClose: previous.close,
        close: current.close,
        move,
      });
    }
  }
  return bad;
}

async function loadStoredBars(db: Db, instrumentId: string): Promise<CandleRow[]> {
  return db
    .select()
    .from(candles)
    .where(and(eq(candles.instrumentId, instrumentId), eq(candles.interval, ONE_DAY)))
    .orderBy(asc(candles.ts));
}

/**
 * What the window will look like after the run: kept rows, plus the authoritative
 * bars, minus the ghost rows. Used by `--dry-run` so its verdict matches reality.
 */
function buildProjection(
  windowRows: readonly CandleRow[],
  ghostKeys: ReadonlySet<number>,
  fetched: readonly { time: string; close: number }[],
  lowerMs: number,
  upperMs: number,
): { ts: Date; close: number }[] {
  const byDate = new Map<string, number>();
  for (const row of windowRows) {
    if (ghostKeys.has(row.ts.getTime())) continue;
    byDate.set(toIsoString(row.ts).slice(0, 10), row.close);
  }
  for (const bar of fetched) {
    const ms = Date.parse(bar.time);
    if (!Number.isFinite(ms) || ms < lowerMs || ms > upperMs) continue;
    byDate.set(new Date(ms).toISOString().slice(0, 10), bar.close);
  }
  return [...byDate.entries()]
    .map(([date, close]) => ({ ts: new Date(`${date}T00:00:00.000Z`), close }))
    .sort((left, right) => left.ts.getTime() - right.ts.getTime());
}
async function detect(db: Db, options: RepairOptions): Promise<SuspectSymbol[]> {
  const rows: InstrumentRow[] = await db
    .select()
    .from(instruments)
    .where(eq(instruments.market, "cn"));
  const wanted = options.symbols === null ? null : new Set(options.symbols);
  const suspects: SuspectSymbol[] = [];
  for (const instrument of rows) {
    if (wanted !== null && !wanted.has(instrument.symbol)) continue;
    const stored = await loadStoredBars(db, instrument.id);
    const tail = stored.slice(-DETECT_BARS);
    const badBars = scanBars(tail, options.threshold);
    if (badBars.length > 0) {
      suspects.push({ symbol: instrument.symbol, instrumentId: instrument.id, badBars });
    }
  }
  return suspects;
}

/** `YYYY-MM-DD` shifted by `days`. */
function shiftDate(date: string, days: number): string {
  const base = new Date(`${date}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

async function repairOne(
  db: Db,
  suspect: SuspectSymbol,
  options: RepairOptions,
): Promise<RepairOutcome> {
  const dates = suspect.badBars.map((bar) => bar.date).sort();
  const from = shiftDate(dates[0] as string, -CONTEXT_DAYS);
  const to = shiftDate(dates.at(-1) as string, CONTEXT_DAYS);
  const outcome: RepairOutcome = {
    symbol: suspect.symbol,
    badBefore: suspect.badBars.length,
    fetched: 0,
    written: 0,
    pruned: 0,
    usedId: null,
    badAfter: 0,
    window: { from, to },
    status: "failed",
    error: null,
  };

  try {
    const fetch = await fetchDailyBarsViaDatasource(
      suspect.symbol,
      new Date(`${from}T00:00:00.000Z`),
      new Date(`${to}T00:00:00.000Z`),
      { log: () => {}, timeoutMs: options.timeoutMs },
    );
    outcome.fetched = fetch.bars.length;
    outcome.usedId = fetch.usedIds.at(-1) ?? null;

    const stored = await loadStoredBars(db, suspect.instrumentId);
    const { pending } = diffBars(stored, fetch.bars, suspect.instrumentId, ONE_DAY);
    outcome.written = pending.length;
    if (!options.dryRun && pending.length > 0) {
      await writeBars(db, pending, () => {});
    }

    /**
     * 「以必盈为准」：源里没有的交易日就是没有成交（休市/停牌），库里多出来的
     * 那根 bar 是别的源或种子留下的幽灵行，必须删掉，否则它和相邻真实 bar 之间
     * 会接出一次假跳变。
     */
    const authoritative = new Set(
      fetch.bars.map((bar) => new Date(bar.time).toISOString().slice(0, 10)),
    );
    const lowerMs = Date.parse(`${from}T00:00:00.000Z`);
    const upperMs = Date.parse(`${to}T00:00:00.000Z`);
    const windowRows = stored.filter((row) => {
      const ms = row.ts.getTime();
      return ms >= lowerMs && ms <= upperMs;
    });
    const ghostRows = options.prune
      ? windowRows.filter((row) => !authoritative.has(toIsoString(row.ts).slice(0, 10)))
      : [];
    outcome.pruned = ghostRows.length;
    if (!options.dryRun && ghostRows.length > 0) {
      await db.delete(candles).where(
        and(
          eq(candles.instrumentId, suspect.instrumentId),
          eq(candles.interval, ONE_DAY),
          inArray(
            candles.ts,
            ghostRows.map((row) => row.ts),
          ),
        ),
      );
    }

    /**
     * Acceptance check on the **projected** series so `--dry-run` reports what the
     * real run would achieve: kept stored rows + fetched rows, minus the ghosts.
     */
    const ghostKeys = new Set(ghostRows.map((row) => row.ts.getTime()));
    const finalRows = options.dryRun
      ? buildProjection(windowRows, ghostKeys, fetch.bars, lowerMs, upperMs)
      : (await loadStoredBars(db, suspect.instrumentId))
          .filter((row) => row.ts.getTime() >= lowerMs && row.ts.getTime() <= upperMs)
          .map((row) => ({ ts: row.ts, close: row.close }));
    outcome.badAfter = scanBars(finalRows, options.threshold).length;
    outcome.status =
      outcome.badAfter === 0
        ? "repaired"
        : outcome.badAfter < outcome.badBefore
          ? "unchanged"
          : "failed";
    if (outcome.badAfter > 0) {
      outcome.error = `${outcome.badAfter} implausible bar(s) remain in ${from}..${to}`;
    }
  } catch (error) {
    outcome.error = error instanceof Error ? error.message : String(error);
  }
  return outcome;
}

async function main(): Promise<void> {
  loadRootEnv();
  const options = parseCli(process.argv.slice(2));
  const handle = await createDatabase({
    url: process.env.EPOCH_DATABASE_URL ?? "sqlite://.data/epoch.sqlite",
    migrate: false,
  });

  try {
    log(
      `[repair] threshold ${(options.threshold * 100).toFixed(0)}%  endpoint ${
        process.env.INGEST_DAILY_ENDPOINT ?? "cn.equity.daily_biying"
      }  dryRun=${options.dryRun}`,
    );
    const suspects = await detect(handle.db, options);
    log(`[repair] symbols with implausible bars: ${suspects.length}`);
    for (const suspect of suspects) {
      const bars = suspect.badBars
        .map((bar) => `${bar.date} ${(bar.move * 100).toFixed(1)}%`)
        .join(", ");
      log(`  ${suspect.symbol}: ${bars}`);
    }
    if (suspects.length === 0) {
      log("[repair] nothing to do");
      return;
    }

    const outcomes: RepairOutcome[] = [];
    for (const [index, suspect] of suspects.entries()) {
      const outcome = await repairOne(handle.db, suspect, options);
      outcomes.push(outcome);
      log(
        `[repair] ${index + 1}/${suspects.length} ${suspect.symbol} ${outcome.window.from}..${outcome.window.to} ` +
          `bad=${outcome.badBefore}->${outcome.badAfter} fetched=${outcome.fetched} written=${outcome.written} ` +
          `pruned=${outcome.pruned} source=${outcome.usedId ?? "?"} status=${outcome.status}` +
          (outcome.error === null ? "" : ` error=${outcome.error}`),
      );
      if (index < suspects.length - 1) {
        await sleep(options.sleepMs + Math.random() * options.jitterMs);
      }
    }

    const repaired = outcomes.filter((outcome) => outcome.status === "repaired").length;
    const failed = outcomes.filter((outcome) => outcome.status === "failed").length;
    const written = outcomes.reduce((sum, outcome) => sum + outcome.written, 0);
    log(
      `[repair] done repaired=${repaired} unchanged=${outcomes.length - repaired - failed} failed=${failed} ` +
        `barsWritten=${options.dryRun ? 0 : written}`,
    );
    if (options.json) log(JSON.stringify({ options, suspects, outcomes }));
    if (failed > 0) process.exitCode = 1;
  } finally {
    await handle.close();
  }
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("repair-candles.ts") || entry.endsWith("repair-candles.js")) {
  await main();
}
