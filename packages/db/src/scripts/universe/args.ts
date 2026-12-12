import { parseArgs } from "node:util";
import { toIsoDateKey } from "../../sqlite/time";
import { type IngestSource, ingestJitterMs, MIN_INGEST_INTERVAL_MS, parseSource } from "../ingest";

/**
 * CLI surface of `ingest:universe`: usage text, flag parsing, validation and
 * defaults. Pure — no I/O — apart from printing `USAGE` on `--help`.
 */

export const USAGE = `Usage: pnpm --filter @epoch/db ingest:universe -- [options]

Bulk-ingest real daily bars into SQLite.
Default (--market cn): datasource interface layer (cn.equity.universe →
cn.equity.daily with fallback chain 东财 → 腾讯 → 新浪). Forward-adjusted (qfq)
bars; volume in shares.
--market us|hk: the universe is the instruments table rows of that market
(seeded demo names are kept); daily bars come from the non-CN endpoints
(us.equity.daily_sina / hk.equity.daily_tx) and REPLACE the synthetic candles
for those symbols. No listing endpoint is needed because the non-CN universe is
a fixed, curated set.

Options:
  --market <id>     Market to ingest: "cn" (default), "us" or "hk".
  --limit <n>       CN: take the top n symbols by market cap (0 = the whole
                    universe; default 200). When the serving source publishes no
                    market cap (Sina fallback), this is the first n symbols in
                    code order. US/HK: the first n stored instruments in symbol
                    order (0 = all).
  --from <date>     First bar date, YYYY-MM-DD (default: 2022-01-01).
  --to <date>       Last bar date, YYYY-MM-DD (default: today, UTC).
  --source <id>     "datasource" (default) or "eastmoney" (legacy direct
                    provider). Env: INGEST_SOURCE.
  --provider <id>   Alias of --source.
  --sleep <ms>      Pause between symbols in ms (default: 800; the floor is 800
                     and lower values are rejected — see docs/operations/crawl-policy.md).
  --jitter <ms>     Extra uniform[0, n] ms per symbol on top of --sleep
                     (default: 300; env INGEST_JITTER_MS).
  --timeout <ms>    Per-request HTTP timeout in ms (default: 30000).
  --page-size <n>   Universe page size requested from the vendor (default: 100;
                    the vendor caps one response at 100 rows).
  --max-pages <n>   Universe page budget (default: 60; ~5400 A-shares need 54).
  --allow-unadjusted
                    Accept raw (不复权) bars from the last-resort Sina source.
                    Off by default: mixing raw and qfq prices corrupts history.
  --prune-synthetic
                    With --market us|hk: when the real vendor series covers the
                    whole window, delete stored daily bars whose dates the vendor
                    does not return (a stored bar on a genuine non-trading day is
                    fake seed data, not missing real data). Off by default so a
                    transient vendor gap can never silently delete rows.
  --resume          Skip symbols whose newest stored bar is within 5 trading
                    days of --to (incremental top-up).
  --max-consecutive-failures <n>
                    Stop fetching after n consecutive failures so a vendor
                    rate-limit/outage does not waste the whole run
                    (default: 10; 0 disables the breaker). Rerun with --resume
                    to continue from where it stopped.
  --dry-run         Fetch + diff only; write neither instruments nor candles.
  --include-st      Keep ST/*ST names (marked in the universe) instead of
                    filtering them out.
  --universe-cache <path>
                    Reuse the universe list cached at <path> when it is fresher
                    than --universe-max-age-hours; otherwise fetch and cache it.
                    Avoids re-listing 54 pages on every resumed run.
  --universe-max-age-hours <n>
                    Max age of a cached universe in hours (default: 24).
  --refresh-universe
                    Ignore any cached universe and re-fetch from the vendor.
  --out <path>      Where to write the JSON summary (default: $TEMP).
  --help, -h        Show this help.

Examples:
  ingest:universe -- --limit 20 --from 2022-01-01 --to 2025-12-31 --dry-run
  ingest:universe -- --limit 200 --from 2022-01-01 --to 2025-12-31
  ingest:universe -- --limit 0 --resume --from 2022-01-01 --to 2025-12-31
`;
export type UniverseMarket = "cn" | "us" | "hk";

export interface UniverseIngestOptions {
  market: UniverseMarket;
  limit: number;
  from: Date;
  to: Date;
  sleepMs: number;
  /** Extra uniform[0, jitterMs] on top of `sleepMs` (politeness, §三.1). */
  jitterMs: number;
  timeoutMs: number;
  pageSize: number;
  maxPages: number;
  dryRun: boolean;
  resume: boolean;
  includeSt: boolean;
  universeCachePath: string | null;
  universeMaxAgeHours: number;
  refreshUniverse: boolean;
  maxConsecutiveFailures: number;
  outPath: string | null;
  /** `datasource` (interface layer, default) or `eastmoney` (legacy provider). */
  source: IngestSource;
  allowUnadjusted: boolean;
  /** US/HK only: delete stored bars on dates the (window-covering) vendor omits. */
  pruneSynthetic: boolean;
}

export function parseCli(argv: readonly string[]): UniverseIngestOptions | null {
  const args = [...argv];
  // `pnpm --filter @epoch/db ingest:universe -- --limit 20` forwards the `--`.
  if (args[0] === "--") args.shift();

  const { values } = parseArgs({
    args,
    options: {
      market: { type: "string", default: "cn" },
      limit: { type: "string", default: "200" },
      from: { type: "string", default: "2022-01-01" },
      to: { type: "string" },
      source: { type: "string" },
      provider: { type: "string" },
      "allow-unadjusted": { type: "boolean", default: false },
      "prune-synthetic": { type: "boolean", default: false },
      sleep: { type: "string", default: String(MIN_INGEST_INTERVAL_MS) },
      jitter: { type: "string" },
      timeout: { type: "string", default: "30000" },
      "page-size": { type: "string" },
      "max-pages": { type: "string" },
      resume: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "include-st": { type: "boolean", default: false },
      "universe-cache": { type: "string" },
      "universe-max-age-hours": { type: "string", default: "24" },
      "refresh-universe": { type: "boolean", default: false },
      "max-consecutive-failures": { type: "string", default: "10" },
      out: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(USAGE);
    return null;
  }

  const market = (values.market ?? "cn").trim().toLowerCase();
  if (market !== "cn" && market !== "us" && market !== "hk") {
    throw new Error(`--market must be "cn", "us" or "hk", got "${market}".`);
  }
  if (market !== "cn" && (values.source !== undefined || values.provider !== undefined)) {
    throw new Error(
      `--source/--provider only apply to --market cn; --market ${market} always uses the non-CN datasource endpoints.`,
    );
  }

  const limit = parseIntArg("limit", values.limit, { min: 0 });
  const from = parseDateArg("from", values.from);
  const to = values.to === undefined ? utcToday() : parseDateArg("to", values.to);
  if (from.getTime() > to.getTime()) {
    throw new Error(`--from (${formatDate(from)}) must not be after --to (${formatDate(to)}).`);
  }
  // The floor is part of the spec: `--sleep 100` is exactly the cadence that got
  // the egress IP banned on 2026-12-03, so it is rejected instead of honoured.
  const sleepMs = parseIntArg("sleep", values.sleep, {
    min: MIN_INGEST_INTERVAL_MS,
    max: 60_000,
  });
  const jitterMs =
    values.jitter === undefined
      ? ingestJitterMs()
      : parseIntArg("jitter", values.jitter, { min: 0, max: 5_000 });
  const timeoutMs = parseIntArg("timeout", values.timeout, { min: 1_000, max: 300_000 });
  const pageSize =
    values["page-size"] === undefined
      ? 100
      : parseIntArg("page-size", values["page-size"], { min: 1 });
  const maxPages =
    values["max-pages"] === undefined
      ? 60
      : parseIntArg("max-pages", values["max-pages"], { min: 1 });

  return {
    market,
    limit,
    from,
    to,
    sleepMs,
    jitterMs,
    timeoutMs,
    pageSize,
    maxPages,
    dryRun: values["dry-run"] === true,
    resume: values.resume === true,
    includeSt: values["include-st"] === true,
    source: parseSource(values.source ?? values.provider, values["allow-unadjusted"] === true),
    allowUnadjusted: values["allow-unadjusted"] === true,
    pruneSynthetic: values["prune-synthetic"] === true,
    universeCachePath: values["universe-cache"]?.trim() || null,
    universeMaxAgeHours: parseIntArg("universe-max-age-hours", values["universe-max-age-hours"], {
      min: 1,
      max: 24 * 30,
    }),
    refreshUniverse: values["refresh-universe"] === true,
    maxConsecutiveFailures: parseIntArg(
      "max-consecutive-failures",
      values["max-consecutive-failures"],
      { min: 0, max: 1000 },
    ),
    outPath: values.out?.trim() || null,
  };
}

function parseIntArg(
  name: string,
  raw: string | undefined,
  bounds: { min: number; max?: number },
): number {
  if (raw === undefined || raw.trim() === "") throw new Error(`--${name} is required.`);
  const value = Number(raw);
  if (
    !Number.isInteger(value) ||
    value < bounds.min ||
    (bounds.max !== undefined && value > bounds.max)
  ) {
    const range =
      bounds.max === undefined ? `>= ${bounds.min}` : `between ${bounds.min} and ${bounds.max}`;
    throw new Error(`--${name} must be an integer ${range}, got "${raw}".`);
  }
  return value;
}

function parseDateArg(name: string, value: string | undefined): Date {
  if (!value) throw new Error(`--${name} must be YYYY-MM-DD.`);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) throw new Error(`--${name} must be YYYY-MM-DD, got "${value}".`);

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`--${name} is not a real calendar date: "${value}".`);
  }
  return date;
}

function utcToday(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export const formatDate = toIsoDateKey;
