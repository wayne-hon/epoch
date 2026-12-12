import { eq } from "drizzle-orm";
import {
  countIndustryCoverage,
  type IndustryCoverage,
  upsertInstrumentIndustries,
} from "../../repositories/industries";
import type { NewInstrumentIndustryRow } from "../../schema/industries";
import { instruments } from "../../schema/instruments";
import { sleep } from "../../sqlite/time";
import type { Db } from "../../types";
import type { IndustrySyncOptions } from "./args";

/**
 * The `db:sync-industries` run itself: read the 申万 industry tree, fetch each
 * 一级行业's constituents serially, map the vendor codes to local instruments and
 * upsert `instrument_industries`.
 *
 * Interface-layer capabilities used (currently served by Biying):
 * `equity.industry.cn` (`cn.sector.tree_biying`) and
 * `equity.industry.members.cn` (`cn.sector.members_biying`).
 *
 * Invariants:
 * - only symbols already present in `instruments` are written (the vendor
 *   publishes the whole market; the store may track a subset);
 * - every write is an idempotent upsert keyed by `symbol`, so a rerun converges;
 * - a single failing industry is recorded and the loop continues — one bad
 *   industry must not waste the other thirty requests;
 * - coverage is re-read from storage after the run, never derived from the
 *   fetched payload.
 */

/** Interface-layer endpoint ids (the sync calls concrete endpoints, not a chain). */
export const INDUSTRY_TREE_ENDPOINT_ID = "cn.sector.tree_biying";
export const INDUSTRY_MEMBERS_ENDPOINT_ID = "cn.sector.members_biying";

/** `instrument_industries.source` written by this script. */
export const INDUSTRY_SYNC_SOURCE = "biying:hszg";

/** Per-request deadline; the tree is ~223 KB and the largest industry a few KB. */
export const INDUSTRY_REQUEST_TIMEOUT_MS = 30_000;

/* ------------------------------------------------------------------ */
/* Payload validation (defensive at the boundary)                      */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** One industry reference read from the tree payload. */
export interface IndustryRef {
  code: string;
  name: string;
}

/** One constituent read from an industry-members payload. */
export interface IndustryMemberRef {
  symbol: string;
  name: string;
}

/**
 * Read the 申万一级行业 out of a `cn.sector.tree_biying` payload.
 *
 * The datasource layer already validates the shape and derives the root rule; the
 * script re-checks its own boundary so a fake/injected client (tests, a future
 * source) cannot hand it an empty list and silently produce a zero-coverage run.
 */
export function readTreeIndustries(data: unknown): IndustryRef[] {
  const record = asRecord(data);
  const industries = record?.industries;
  if (!Array.isArray(industries)) {
    throw new Error("industry tree payload carries no industries array");
  }
  const parsed: IndustryRef[] = [];
  for (const item of industries) {
    const cell = asRecord(item);
    const code = typeof cell?.code === "string" ? cell.code.trim() : "";
    const name = typeof cell?.name === "string" ? cell.name.trim() : "";
    if (code.length > 0 && name.length > 0) parsed.push({ code, name });
  }
  if (parsed.length === 0) {
    throw new Error("industry tree payload carried no usable industry");
  }
  return parsed;
}

/** Read one industry's constituents out of a `cn.sector.members_biying` payload. */
export function readIndustryMembers(data: unknown): IndustryMemberRef[] {
  const record = asRecord(data);
  const rows = record?.rows;
  if (!Array.isArray(rows)) {
    throw new Error("industry members payload carries no rows array");
  }
  const parsed: IndustryMemberRef[] = [];
  for (const item of rows) {
    const cell = asRecord(item);
    const symbol = typeof cell?.symbol === "string" ? cell.symbol.trim() : "";
    const name = typeof cell?.name === "string" ? cell.name.trim() : "";
    if (symbol.length > 0 && name.length > 0) parsed.push({ symbol, name });
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* Mapping (pure)                                                      */
/* ------------------------------------------------------------------ */

/**
 * Map one industry's constituents to `instrument_industries` rows.
 *
 * Only symbols present in the local instrument catalog are kept, and every row is
 * tagged with the requested industry's name/code plus this script's `source`.
 * `subIndustry` stays `null`: the members feed publishes no second classification
 * level, and inventing one would be worse than an honest gap.
 */
export function toIndustryRows(
  industry: IndustryRef,
  members: readonly IndustryMemberRef[],
  knownSymbols: ReadonlySet<string>,
  updatedAt: Date,
): NewInstrumentIndustryRow[] {
  const rows: NewInstrumentIndustryRow[] = [];
  for (const member of members) {
    if (!knownSymbols.has(member.symbol)) continue;
    rows.push({
      symbol: member.symbol,
      industry: industry.name,
      industryCode: industry.code,
      subIndustry: null,
      source: INDUSTRY_SYNC_SOURCE,
      updatedAt,
    });
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* The sync run                                                        */
/* ------------------------------------------------------------------ */

/** The slice of `DatasourceClient` this script needs (structural, fake-able). */
export interface IndustrySyncClient {
  run(
    id: string,
    params?: Record<string, unknown>,
    options?: { cache?: boolean; timeoutMs?: number },
  ): Promise<{ data: unknown }>;
}

export interface IndustrySyncDeps {
  db: Db;
  client: IndustrySyncClient;
  /** Progress sink; defaults to `console.log`. */
  log?: (line: string) => void;
  /** Injectable pause (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable clock for `updatedAt`. */
  now?: () => Date;
}

/** One industry that could not be synced; the run continues past it. */
export interface IndustrySyncFailure {
  industry: string;
  code: string;
  error: string;
}

/** Machine-readable outcome of one sync run. */
export interface IndustrySyncSummary {
  /** Industries the tree offered before `--limit`. */
  industriesAvailable: number;
  /** Industries this run attempted after `--limit`. */
  industriesRequested: number;
  industriesSucceeded: number;
  failures: IndustrySyncFailure[];
  /** Raw constituent rows returned by the vendor (all industries attempted). */
  membersFetched: number;
  /** Constituent rows whose symbol exists locally (sum over industries). */
  membersMatched: number;
  /** Distinct local symbols this run assigned an industry to. */
  symbolsTracked: number;
  /** Rows actually upserted (0 in `--dry-run`). */
  rowsWritten: number;
  /** Storage coverage after the run (unchanged in `--dry-run`). */
  coverage: IndustryCoverage;
  /** `coverage.covered / coverage.total`, 0 when the catalog is empty. */
  coverageRatio: number;
  dryRun: boolean;
  force: boolean;
  limit: number;
  durationMs: number;
}

/** Error text that never includes a request URL/licence. */
export function describeSyncError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run the sync against an already-open database and datasource client.
 *
 * Exported (rather than only reachable from the CLI entry) so tests drive the
 * whole run with an in-memory database and a fake client: mapping, idempotency,
 * partial failure and `--dry-run` are properties of this function.
 */
export async function syncIndustries(
  options: IndustrySyncOptions,
  deps: IndustrySyncDeps,
): Promise<IndustrySyncSummary> {
  const started = Date.now();
  const log = deps.log ?? ((line: string) => console.log(line));
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? (() => new Date());

  const localRows = await deps.db
    .select({ symbol: instruments.symbol })
    .from(instruments)
    .where(eq(instruments.market, "cn"));
  const knownSymbols = new Set(localRows.map((row) => row.symbol));
  log(
    `[industries] local cn instruments=${knownSymbols.size} limit=${options.limit} dryRun=${options.dryRun} force=${options.force}`,
  );

  const treeRun = await deps.client.run(
    INDUSTRY_TREE_ENDPOINT_ID,
    {},
    { cache: !options.force, timeoutMs: INDUSTRY_REQUEST_TIMEOUT_MS },
  );
  const available = readTreeIndustries(treeRun.data);
  const industries = options.limit > 0 ? available.slice(0, options.limit) : available;
  log(`[industries] tree: ${available.length} industry group(s); syncing ${industries.length}`);

  const failures: IndustrySyncFailure[] = [];
  const matchedSymbols = new Set<string>();
  let succeeded = 0;
  let membersFetched = 0;
  let membersMatched = 0;
  let rowsWritten = 0;

  for (const [index, industry] of industries.entries()) {
    // Pace between requests, not after the last one; a dry run pays the same
    // politeness cost as a write run so a rehearsal is representative.
    if (index > 0) await wait(options.intervalMs);
    const label = `${index + 1}/${industries.length} ${industry.code} ${industry.name}`;
    const industryStarted = Date.now();
    try {
      const run = await deps.client.run(
        INDUSTRY_MEMBERS_ENDPOINT_ID,
        { sectorCode: industry.code },
        { cache: !options.force, timeoutMs: INDUSTRY_REQUEST_TIMEOUT_MS },
      );
      const members = readIndustryMembers(run.data);
      const rows = toIndustryRows(industry, members, knownSymbols, now());
      membersFetched += members.length;
      membersMatched += rows.length;
      for (const row of rows) matchedSymbols.add(row.symbol);
      if (!options.dryRun) {
        await upsertInstrumentIndustries(deps.db, rows);
        rowsWritten += rows.length;
      }
      succeeded += 1;
      log(
        `[industries] ${label}: members=${members.length} local=${rows.length} rows${
          options.dryRun ? " (dry-run, not written)" : ""
        } ${Date.now() - industryStarted}ms`,
      );
    } catch (error) {
      const message = describeSyncError(error);
      failures.push({ industry: industry.name, code: industry.code, error: message });
      log(`[industries] ${label}: FAILED ${message}`);
    }
  }

  // Re-read coverage from storage: it is the honest "how many instruments the
  // market map can group" number, not a claim derived from the fetched payload.
  const coverage = await countIndustryCoverage(deps.db, "cn");

  return {
    industriesAvailable: available.length,
    industriesRequested: industries.length,
    industriesSucceeded: succeeded,
    failures,
    membersFetched,
    membersMatched,
    symbolsTracked: matchedSymbols.size,
    rowsWritten,
    coverage,
    coverageRatio: coverage.total === 0 ? 0 : coverage.covered / coverage.total,
    dryRun: options.dryRun,
    force: options.force,
    limit: options.limit,
    durationMs: Date.now() - started,
  };
}
