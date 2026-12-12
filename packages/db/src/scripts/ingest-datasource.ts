import {
  type Candle,
  type EastmoneyUniverse,
  type EastmoneyUniverseEntry,
  type EastmoneyUniverseRow,
  mapEastmoneyUniverseRows,
} from "@epoch/core";
import {
  createDatasourceClient,
  type DatasourceClient,
  type EndpointRun,
  type ExecutionAttempt,
  registerBuiltinEndpoints,
} from "@epoch/datasource";
import { sleep, toIsoDateKey } from "../sqlite/time";

/**
 * `@epoch/datasource` adapter for the ingest scripts.
 *
 * The ingestion CLIs used to talk to the Eastmoney provider directly, so a
 * vendor WAF ban made every ingest fail. This module funnels the *same* work
 * through the datasource interface layer, which owns the source registry, the
 * parameter schemas and the fallback chain:
 *
 *   cn.equity.daily (东财) ──fallback──▶ cn.equity.daily_tx (腾讯 qfq)
 *                                        └──fallback──▶ cn.equity.kline_sina (新浪, 不复权)
 *
 * Two properties of the interface layer shape the code below, and both are
 * covered by the review document:
 *
 * 1. **The window is not part of the primary's contract.** `cn.equity.daily`
 *    only accepts `{ symbol, limit, adjust }` — it always asks the vendor for
 *    the *tail* `limit` bars ending today. `from`/`to` are dropped when the
 *    client normalises params against the primary, so a fallback never sees
 *    them either. A historical `[from, to]` window therefore needs an explicit
 *    bounded request to the fallback (`cn.equity.daily_tx`, which *does* accept
 *    `from`/`to`). The adapter asks the chain first, verifies that the served
 *    payload actually covers the slice, and only then falls back to a
 *    window-preserving request — logging both steps.
 *
 * 2. **The chain may end on an unadjusted source.** `cn.equity.kline_sina` is
 *    raw (不复权); mixing it with qfq bars would corrupt the series. The
 *    adapter reports `adjustment` and the callers refuse it unless explicitly
 *    allowed (`allowUnadjusted`).
 *
 * Prices are rounded to 2 decimals on the way in. A-share quotes are cents;
 * Tencent prints 3 decimals for qfq bars, which is an adjustment artefact, and
 * 2 decimals is exactly what the Eastmoney feed (and therefore the existing
 * rows in `candles`) carry. Without this normalisation a re-ingest of the same
 * range would report every bar as "updated" because of a 0.001 difference.
 */

/**
 * Primary daily endpoint; the one `ingest` asks the interface layer for.
 *
 * Overridable so an operator can point ingest at a single vendor without
 * changing code (e.g. `INGEST_DAILY_ENDPOINT=cn.equity.daily_fuyao`). Defaults
 * preserve the historical behaviour: the Eastmoney chain first, then Tencent.
 */
export const DAILY_ENDPOINT = process.env.INGEST_DAILY_ENDPOINT?.trim() || "cn.equity.daily";

/** Window-capable fallback (Tencent qfq); accepts `from`/`to` itself. */
export const DAILY_WINDOW_ENDPOINT =
  process.env.INGEST_DAILY_WINDOW_ENDPOINT?.trim() || "cn.equity.daily_tx";
/** Last-resort fallback (Sina, raw prices): no window, no adjustment. */
export const DAILY_RAW_ENDPOINT = "cn.equity.kline_sina";
/** Universe endpoint; falls back to the Sina quote table. */
export const UNIVERSE_ENDPOINT = "cn.equity.universe";

/**
 * Calendar days per window slice. 800 days is ~571 trading days, i.e. under the
 * 640-bar vendor cap of both window-capable feeds, so one request always covers
 * a slice. Two slices cover ~4.4 years.
 */
const MAX_CHUNK_DAYS = 800;
/** `cn.equity.daily` caps `limit` at 500. */
const PRIMARY_MAX_LIMIT = 500;
/** `cn.equity.daily_tx` / `cn.equity.kline_sina` cap their tail at 640. */
const WINDOW_MAX_LIMIT = 640;
/**
 * A payload "covers" a window when its first bar is at most this many days after
 * `from` and its last bar at most this many days before `to`: weekends, holidays
 * and suspensions all shift the true first/last trading day.
 */
const WINDOW_SLACK_DAYS = 10;
/** Pause between universe pages; Sina tolerates tighter but this is polite. */
const DEFAULT_PAGE_SLEEP_MS = 150;

/** One normalised bar as the interface layer returns it. */
export interface DatasourceBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * Result of one daily-bar fetch through the interface layer.
 *
 * `usedId`/`degraded`/`attempts` are the interface layer's own labels and are
 * logged verbatim; `usedIds` keeps every source that served a slice.
 */
export interface DatasourceDailyFetch {
  /** Canonical `.SH/.SZ/.BJ` symbol (resolved from the input). */
  symbol: string;
  /** Window bars, ascending by date, de-duplicated, prices rounded to 2dp. */
  bars: Candle[];
  /** Endpoint that served the last (usually only) slice. */
  usedId: string;
  /** Every endpoint that served at least one slice, in first-use order. */
  usedIds: string[];
  /** True when a fallback served any slice. */
  degraded: boolean;
  /** `qfq` for the Tencent/Eastmoney feeds, `none` for the Sina spare tyre. */
  adjustment: "qfq" | "none";
  /** `client.run()` invocations (a chain call is one run, not one per source). */
  runs: number;
  /** Runs answered from the interface layer's TTL cache (no upstream call). */
  cacheHits: number;
  /** Bars the vendor returned before window filtering. */
  vendorBars: number;
  /** Bars returned but dropped (outside the window, duplicates, invalid). */
  dropped: number;
  /** Slices whose payload did not cover the requested window. */
  incompleteSlices: number;
  /** Failed attempts recorded by the fallback chain, in execution order. */
  attempts: ExecutionAttempt[];
  /** Human-readable degradation notices (interface layer + adapter escalations). */
  notices: string[];
  /** Slices planned / slices that returned no bar at all. */
  slices: number;
  emptySlices: number;
}

export interface DatasourceFetchOptions {
  /** Injected client (tests); defaults to the process-wide registry client. */
  client?: DatasourceClient;
  /** Per-request abort deadline; only used when this module builds the client. */
  timeoutMs?: number;
  /** Called for every notable step (degradation, window escalation, …). */
  log?: (line: string) => void;
}

/** One universe page as the interface layer returns it. */
export interface DatasourceUniverseResult {
  /** Shape-compatible with the provider's `listUniverse()` result. */
  universe: EastmoneyUniverse;
  usedId: string;
  usedIds: string[];
  degraded: boolean;
  /** True when the served source publishes total market cap (东财 only). */
  hasMarketCap: boolean;
  attempts: ExecutionAttempt[];
  notices: string[];
}

export interface DatasourceUniverseOptions extends DatasourceFetchOptions {
  /** Rows requested per page (vendor caps a page at 100). */
  pageSize?: number;
  /** Page budget; defaults to 60, enough for the ~5400-row A-share market. */
  maxPages?: number;
  /** Pause between pages in ms (default 150). */
  sleepMs?: number;
  /** Keep ST / *ST rows (marked `st: true`) instead of dropping them. */
  includeSt?: boolean;
  /**
   * Stop paging once at least this many rows survive filtering (plus slack).
   * Used by `ingest:universe --limit N` so a limited run does not walk every
   * page when the source has no market cap to sort by.
   */
  targetSymbolCount?: number;
  /**
   * Extra predicate applied when counting rows towards `targetSymbolCount`
   * (e.g. only `.SH`/`.SZ`, since the daily endpoints cannot serve 北交所).
   * It does not remove rows from the returned universe.
   */
  targetSymbolFilter?: (symbol: string) => boolean;
  /** Called after every page (progress logging / tests). */
  onPage?: (page: { page: number; rows: number; collected: number; kept: number }) => void;
}

interface SliceBars {
  bars: Candle[];
  total: number;
  source: string;
}

// ---------------------------------------------------------------------------
// Client plumbing
// ---------------------------------------------------------------------------

let sharedClient: DatasourceClient | null = null;

/**
 * Client used by the CLI default path. `registerBuiltinEndpoints()` is
 * idempotent and must run before the first request in a fresh process;
 * an injected client (tests) is used as-is so it can carry a fixture registry.
 */
function resolveClient(options: DatasourceFetchOptions): DatasourceClient {
  if (options.client) return options.client;
  registerBuiltinEndpoints();
  if (options.timeoutMs === undefined) {
    sharedClient ??= createDatasourceClient();
    return sharedClient;
  }
  return createDatasourceClient({ timeoutMs: options.timeoutMs });
}

// ---------------------------------------------------------------------------
// Daily bars
// ---------------------------------------------------------------------------

/**
 * Fetch daily bars for `[from, to]` through the datasource interface layer.
 *
 * The window is split into slices of `MAX_CHUNK_DAYS` so one bounded request can
 * always cover a slice (the vendors cap a response at 640 bars). Per slice:
 *
 * 1. ask `cn.equity.daily` (the chain) with the slice window and an estimated
 *    `limit`;
 * 2. if the served payload covers the slice, use it as-is (no extra request);
 * 3. otherwise re-run the window-capable fallback explicitly with `from`/`to`,
 *    then the raw spare tyre, and adopt whichever answers.
 *
 * Throws when no slice yields a bar, or when the sources disagree on the price
 * adjustment (qfq vs raw must never be spliced into one series).
 */
export async function fetchDailyBarsViaDatasource(
  symbol: string,
  from: Date,
  to: Date,
  options: DatasourceFetchOptions = {},
): Promise<DatasourceDailyFetch> {
  const log = options.log ?? (() => {});
  const canonical = canonicalSymbol(symbol);
  // 北交所：必盈日线走 `/bj/history`（已接入），但免费降级源（腾讯/新浪）只服务
  // `.SH`/`.SZ`。只有在当前端点不支持 BSE 时才提前失败，避免把无效参数丢给上游。
  const bseCapable =
    DAILY_ENDPOINT === "cn.equity.daily_biying" || DAILY_ENDPOINT.startsWith("cn.equity.daily_bj");
  if (canonical.endsWith(".BJ") && !bseCapable) {
    throw new Error(
      `The datasource daily interfaces do not serve 北交所 (${canonical}); cn.equity.daily_tx/cn.equity.kline_sina only accept .SH/.SZ. Use --source eastmoney for Beijing stocks.`,
    );
  }
  const client = resolveClient(options);
  const windows = planWindows(from, to);

  const byDate = new Map<string, Candle>();
  const usedIds: string[] = [];
  const attempts: ExecutionAttempt[] = [];
  const notices: string[] = [];
  const adjustments = new Set<"qfq" | "none">();
  let runs = 0;
  let cacheHits = 0;
  let vendorBars = 0;
  let dropped = 0;
  let emptySlices = 0;
  let incompleteSlices = 0;
  let lastUsedId: string | null = null;
  let windowMode = false;

  const noteUsed = (id: string): void => {
    if (!usedIds.includes(id)) usedIds.push(id);
    lastUsedId = id;
  };
  const noteRun = (run: EndpointRun): void => {
    noteUsed(run.usedId);
    for (const attempt of run.attempts) attempts.push(attempt);
    if (run.notice && !notices.includes(run.notice)) notices.push(run.notice);
    runs += 1;
    if (run.cached) cacheHits += 1;
  };
  const sourceAdjustment = (id: string): "qfq" | "none" =>
    id === DAILY_RAW_ENDPOINT ? "none" : "qfq";

  for (const window of windows) {
    const windowFrom = formatDate(window.from);
    const windowTo = formatDate(window.to);
    let slice: SliceBars | null = null;

    if (!windowMode) {
      const limit = estimateLimit(window.from, window.to, PRIMARY_MAX_LIMIT);
      const run = await client.run(DAILY_ENDPOINT, {
        symbol: canonical,
        from: windowFrom,
        to: windowTo,
        limit,
      });
      noteRun(run);
      const mapped = mapBars(run.data);
      const filtered = filterWindow(mapped.bars, window.from, window.to);
      vendorBars += mapped.bars.length;
      dropped += mapped.bars.length - filtered.length;
      log(
        `[ingest] datasource ${DAILY_ENDPOINT} ${windowFrom}..${windowTo}: usedId=${run.usedId} degraded=${run.degraded} tier=${run.tier} bars=${filtered.length}/${mapped.bars.length}`,
      );
      if (filtered.length > 0) {
        slice = { bars: filtered, total: mapped.bars.length, source: run.usedId };
      }
    }

    if (slice === null || !coversWindow(slice.bars, window.from, window.to)) {
      // The chain serves a *tail* window, so a historical slice cannot be asked
      // for through the primary. Re-run the window-capable fallback explicitly —
      // still through the interface layer, never a direct vendor call.
      const reason = windowMode
        ? "window-mode"
        : `tail payload covered only ${describeCoverage(slice?.bars ?? [])}`;
      log(
        `[ingest] datasource window ${windowFrom}..${windowTo} not covered (${reason}); asking ${DAILY_WINDOW_ENDPOINT} with an explicit window`,
      );
      const rescued = await fetchWindow(client, canonical, window, options);
      runs += rescued.runs;
      cacheHits += rescued.cacheHits;
      for (const attempt of rescued.attempts) attempts.push(attempt);
      for (const notice of rescued.notices) {
        if (!notices.includes(notice)) notices.push(notice);
      }
      if (rescued.bars.length > 0) {
        vendorBars += rescued.total;
        dropped += rescued.total - rescued.bars.length;
        windowMode = true;
        slice = { bars: rescued.bars, total: rescued.total, source: rescued.source };
        noteUsed(rescued.source);
        log(
          `[ingest] datasource ${rescued.source} ${windowFrom}..${windowTo}: bars=${rescued.bars.length}/${rescued.total} (window-preserving)`,
        );
      }
    }

    if (slice === null || slice.bars.length === 0) {
      emptySlices += 1;
      log(`[ingest] datasource ${windowFrom}..${windowTo}: no bars from any source`);
      continue;
    }
    if (!coversWindow(slice.bars, window.from, window.to)) {
      incompleteSlices += 1;
      log(
        `[ingest] datasource ${windowFrom}..${windowTo}: WARNING incomplete window, covered ${describeCoverage(slice.bars)}`,
      );
    }

    adjustments.add(sourceAdjustment(slice.source));
    for (const bar of slice.bars) byDate.set(bar.time.slice(0, 10), bar);
  }

  if (adjustments.size > 1) {
    throw new Error(
      `Daily bars for ${canonical} came from sources with different price adjustments (${[
        ...adjustments,
      ].join(" + ")}); refusing to splice adjusted and raw prices.`,
    );
  }

  const bars = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, bar]) => bar);
  if (bars.length === 0) {
    throw new Error(
      `The datasource interface layer returned no daily bars for ${canonical} between ${formatDate(from)} and ${formatDate(to)}; nothing to ingest.`,
    );
  }

  return {
    symbol: canonical,
    bars,
    usedId: lastUsedId ?? DAILY_ENDPOINT,
    usedIds,
    degraded: usedIds.some((id) => id !== DAILY_ENDPOINT),
    adjustment: adjustments.has("none") ? "none" : "qfq",
    runs,
    cacheHits,
    vendorBars,
    dropped: Math.max(0, dropped),
    incompleteSlices,
    attempts,
    notices,
    slices: windows.length,
    emptySlices,
  };
}

/** Ask the window-capable fallback (then the raw spare tyre) for one slice. */
async function fetchWindow(
  client: DatasourceClient,
  symbol: string,
  window: { from: Date; to: Date },
  options: DatasourceFetchOptions,
): Promise<{
  bars: Candle[];
  total: number;
  source: string;
  runs: number;
  cacheHits: number;
  attempts: ExecutionAttempt[];
  notices: string[];
}> {
  const log = options.log ?? (() => {});
  const from = formatDate(window.from);
  const to = formatDate(window.to);
  const limit = estimateLimit(window.from, window.to, WINDOW_MAX_LIMIT);
  const attempts: ExecutionAttempt[] = [];
  const notices: string[] = [];
  let runs = 0;
  let cacheHits = 0;

  const candidates: Array<{ id: string; params: Record<string, unknown> }> = [
    { id: DAILY_WINDOW_ENDPOINT, params: { symbol, from, to, limit } },
    // `cn.equity.kline_sina` has no from/to (and no adjustment); asking with
    // `limit` and filtering locally is the most it can honestly do.
    { id: DAILY_RAW_ENDPOINT, params: { symbol, limit } },
  ];

  for (const candidate of candidates) {
    try {
      const run = await client.run(candidate.id, candidate.params);
      runs += 1;
      if (run.cached) cacheHits += 1;
      for (const attempt of run.attempts) attempts.push(attempt);
      if (run.notice && !notices.includes(run.notice)) notices.push(run.notice);
      const mapped = mapBars(run.data);
      const filtered = filterWindow(mapped.bars, window.from, window.to);
      if (filtered.length === 0) {
        log(
          `[ingest] datasource ${candidate.id} ${from}..${to}: 0 bars in window (${mapped.bars.length} returned)`,
        );
        continue;
      }
      return {
        bars: filtered,
        total: mapped.bars.length,
        source: run.usedId,
        runs,
        cacheHits,
        attempts,
        notices,
      };
    } catch (error) {
      log(`[ingest] datasource ${candidate.id} ${from}..${to} failed: ${describeError(error)}`);
    }
  }

  return { bars: [], total: 0, source: DAILY_ENDPOINT, runs, cacheHits, attempts, notices };
}

// ---------------------------------------------------------------------------
// Universe list
// ---------------------------------------------------------------------------

/**
 * List the A-share universe through the interface layer.
 *
 * `cn.equity.universe` is paginated by design (one request per page, vendor cap
 * 100 rows); the interface layer executes exactly one request per `run`, so the
 * page walk belongs here. The primary (东财 clist) is blocked on the current
 * egress IP, so the declared fallback `cn.equity.universe_sina` serves every
 * page; its payload has no `total` and no market cap, which the result reports.
 */
export async function listUniverseViaDatasource(
  options: DatasourceUniverseOptions = {},
): Promise<DatasourceUniverseResult> {
  const log = options.log ?? (() => {});
  const client = resolveClient(options);
  const pageSize = clampInt(options.pageSize ?? 100, 1, 100);
  const maxPages = clampInt(options.maxPages ?? 60, 1, 500);
  const sleepMs = options.sleepMs ?? DEFAULT_PAGE_SLEEP_MS;
  const target = options.targetSymbolCount ?? 0;

  const rows: EastmoneyUniverseRow[] = [];
  /** Vendor exchange prefix, kept because a bare 9xxxxx code is ambiguous. */
  const vendorSymbolByCode = new Map<string, string>();
  const usedIds: string[] = [];
  const attempts: ExecutionAttempt[] = [];
  const notices: string[] = [];
  let vendorTotal: number | null = null;
  let pagesFetched = 0;
  let truncated = false;
  let lastUsedId: string | null = null;

  const keptCount = (): number => {
    const kept = mapEastmoneyUniverseRows(rows, { includeSt: options.includeSt }).symbols;
    const filter = options.targetSymbolFilter;
    if (filter === undefined) return kept.length;
    // Use the vendor's exchange prefix: a bare 9xxxxx code infers `.SH` but may
    // really be Beijing (`.BJ`), which the caller's filter has to see.
    return kept.filter((entry) => filter(vendorSymbolByCode.get(entry.code) ?? entry.symbol))
      .length;
  };

  for (let page = 1; page <= maxPages; page += 1) {
    const run = await client.run(UNIVERSE_ENDPOINT, { page, pageSize });
    if (!usedIds.includes(run.usedId)) usedIds.push(run.usedId);
    lastUsedId = run.usedId;
    for (const attempt of run.attempts) attempts.push(attempt);
    if (run.notice && !notices.includes(run.notice)) notices.push(run.notice);

    const parsed = readUniversePayload(run.data);
    pagesFetched += 1;
    if (vendorTotal === null && parsed.total !== undefined) vendorTotal = parsed.total;

    if (parsed.symbols.length === 0) {
      log(`[ingest:universe] list page ${page}: empty (end of list)`);
      break;
    }

    for (const entry of parsed.symbols) {
      const code = entry.symbol.slice(0, 6);
      rows.push({ code, name: entry.name, price: entry.price, marketCap: entry.marketCap ?? null });
      vendorSymbolByCode.set(code, entry.symbol);
    }
    const kept = keptCount();
    log(
      `[ingest:universe] list page ${page}: +${parsed.symbols.length} rows (${rows.length} total, ${kept} kept)`,
    );
    options.onPage?.({ page, rows: parsed.symbols.length, collected: rows.length, kept });

    if (target > 0 && kept >= target + Math.max(20, Math.ceil(target * 0.2))) {
      truncated = true;
      log(
        `[ingest:universe] list stopped after ${kept} kept symbols (target ${target}); further pages skipped`,
      );
      break;
    }
    if (vendorTotal !== null && rows.length >= vendorTotal) break;
    if (page === maxPages) {
      truncated = true;
      break;
    }
    if (sleepMs > 0) await sleep(sleepMs);
  }

  const mapped = mapEastmoneyUniverseRows(rows, { includeSt: options.includeSt });
  // Repair codes whose exchange cannot be inferred from the prefix alone
  // (Beijing's 920xxx range shares the 9-prefix rule with Shanghai), using the
  // vendor's own exchange prefix when it sent one.
  const repaired: EastmoneyUniverseEntry[] = [];
  const seen = new Set<string>();
  for (const entry of mapped.symbols) {
    const vendor = vendorSymbolByCode.get(entry.code);
    const symbol =
      vendor !== undefined && /^\d{6}\.(SH|SZ|BJ)$/.test(vendor) ? vendor : entry.symbol;
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    repaired.push({ ...entry, symbol });
  }

  const hasMarketCap = repaired.some((entry) => entry.marketCap !== null);
  const universe: EastmoneyUniverse = {
    total: vendorTotal ?? rows.length,
    symbols: repaired,
    rowsFetched: rows.length,
    pagesFetched,
    truncated,
    filtered: mapped.filtered,
  };

  return {
    universe,
    usedId: lastUsedId ?? UNIVERSE_ENDPOINT,
    usedIds,
    degraded: usedIds.some((id) => id !== UNIVERSE_ENDPOINT),
    hasMarketCap,
    attempts,
    notices,
  };
}

// ---------------------------------------------------------------------------
// Payload mapping / window helpers (exported for tests and reuse)
// ---------------------------------------------------------------------------

/**
 * Normalise the endpoint payload into candles.
 *
 * The client already validates it against the endpoint's response schema; this
 * is the second line of defence for injected/fake clients and for vendors that
 * sneak a bad row past the parser.
 */
export function mapBars(data: unknown): { bars: Candle[] } {
  const record = asRecord(data);
  const raw = record?.bars;
  if (!Array.isArray(raw)) {
    throw new Error("datasource payload is missing the `bars` array");
  }
  const bars: Candle[] = [];
  for (const item of raw) {
    const bar = asRecord(item);
    if (!bar) continue;
    const date = bar.date;
    const open = bar.open;
    const high = bar.high;
    const low = bar.low;
    const close = bar.close;
    const volume = bar.volume;
    if (
      typeof date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !isFiniteNumber(open) ||
      !isFiniteNumber(high) ||
      !isFiniteNumber(low) ||
      !isFiniteNumber(close) ||
      !isFiniteNumber(volume)
    ) {
      continue;
    }
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0 || high < low || volume < 0) continue;
    bars.push({
      time: `${date}T00:00:00.000Z`,
      open: roundPrice(open),
      high: roundPrice(high),
      low: roundPrice(low),
      close: roundPrice(close),
      volume: Math.round(volume),
    });
  }
  bars.sort((left, right) => left.time.localeCompare(right.time));
  return { bars };
}

/**
 * Round a vendor price to the A-share quote precision (2 decimals).
 *
 * Tencent returns 3 decimals for qfq bars; Eastmoney returns 2 — and 2dp is
 * exactly `round(tencent value, 2)`, which keeps a re-ingest idempotent instead
 * of rewriting every bar over a 0.001 difference.
 */
export function roundPrice(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Split `[from, to]` into inclusive calendar-day slices of at most `maxDays`. */
export function planWindows(
  from: Date,
  to: Date,
  maxDays = MAX_CHUNK_DAYS,
): Array<{ from: Date; to: Date }> {
  const start = utcMidnight(from);
  const end = utcMidnight(to);
  if (start.getTime() > end.getTime()) {
    throw new Error(`planWindows: from (${formatDate(start)}) is after to (${formatDate(end)})`);
  }
  if (!Number.isInteger(maxDays) || maxDays < 1) {
    throw new Error(`planWindows: maxDays must be a positive integer, got ${maxDays}`);
  }
  const windows: Array<{ from: Date; to: Date }> = [];
  let cursor = start;
  while (cursor.getTime() <= end.getTime()) {
    const candidate = addDays(cursor, maxDays - 1);
    const sliceEnd = candidate.getTime() < end.getTime() ? candidate : end;
    windows.push({ from: cursor, to: sliceEnd });
    cursor = addDays(sliceEnd, 1);
  }
  return windows;
}

/**
 * Bars requested for one slice: ~5 trading days per 7 calendar days plus slack
 * for a vendor that answers a bounded window with one extra row. Capped by the
 * endpoint's own `limit` maximum.
 */
export function estimateLimit(from: Date, to: Date, cap: number): number {
  const days =
    Math.floor((utcMidnight(to).getTime() - utcMidnight(from).getTime()) / 86_400_000) + 1;
  const estimate = Math.ceil((Math.max(1, days) * 5) / 7) + 5;
  return Math.min(cap, Math.max(1, estimate));
}

/** Keep only bars inside `[from, to]`. */
export function filterWindow(bars: readonly Candle[], from: Date, to: Date): Candle[] {
  const min = utcMidnight(from).getTime();
  const max = utcMidnight(to).getTime();
  return bars.filter((bar) => {
    const ts = Date.parse(bar.time);
    return ts >= min && ts <= max;
  });
}

/**
 * True when the payload plausibly covers the whole window: it starts at (or
 * before) `from + slack` and ends at (or after) `to − slack`. A tail window that
 * merely overlaps the end of a historical request fails this check and triggers
 * the explicit window request.
 */
export function coversWindow(
  bars: readonly Candle[],
  from: Date,
  to: Date,
  slackDays = WINDOW_SLACK_DAYS,
): boolean {
  if (bars.length === 0) return false;
  const first = Date.parse(bars[0]!.time);
  const last = Date.parse(bars[bars.length - 1]!.time);
  return (
    first <= addDays(utcMidnight(from), slackDays).getTime() &&
    last >= addDays(utcMidnight(to), -slackDays).getTime()
  );
}

export const formatDate = toIsoDateKey;

function utcMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/** Human-readable coverage of a bar list, for logs. */
export function describeCoverage(bars: readonly Candle[]): string {
  if (bars.length === 0) return "0 bars";
  return `${bars[0]!.time.slice(0, 10)}..${bars[bars.length - 1]!.time.slice(0, 10)} (${bars.length} bars)`;
}

/**
 * Canonical `.SH/.SZ/.BJ` symbol, mirroring the Eastmoney secid prefix rules
 * (6/9/5 → SH, 0/3 → SZ, 4/8 → BJ). Bare codes are accepted so the CLI can keep
 * documenting `--symbol 600519`.
 */
export function canonicalSymbol(input: string): string {
  const value = input.trim().toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(value)) return value;
  const match = /^(\d{6})$/.exec(value);
  if (!match) {
    throw new Error(
      `Cannot canonicalise "${input}"; expected an A-share code like "600519.SH", "000001.SZ", "830799.BJ" or a bare 6-digit code.`,
    );
  }
  const code = match[1]!;
  const first = code[0]!;
  const suffix =
    first === "6" || first === "9" || first === "5"
      ? "SH"
      : first === "0" || first === "3"
        ? "SZ"
        : first === "4" || first === "8"
          ? "BJ"
          : null;
  if (suffix === null) {
    throw new Error(
      `Cannot infer the exchange for A-share code "${code}"; pass an explicit suffix.`,
    );
  }
  return `${code}.${suffix}`;
}

interface UniversePayload {
  total?: number;
  symbols: Array<{
    symbol: string;
    name: string;
    price: number | null;
    marketCap?: number | null;
  }>;
}

/** Validate a universe payload (`cn.equity.universe` / `_sina` normalised shape). */
function readUniversePayload(data: unknown): UniversePayload {
  const record = asRecord(data);
  if (!record) throw new Error("datasource universe payload is not an object");
  const raw = record.symbols;
  if (!Array.isArray(raw)) throw new Error("datasource universe payload is missing `symbols`");

  const symbols: UniversePayload["symbols"] = [];
  for (const item of raw) {
    const row = asRecord(item);
    if (!row) continue;
    const symbol = typeof row.symbol === "string" ? row.symbol.trim() : "";
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!/^\d{6}\.(SH|SZ|BJ)$/.test(symbol) || name === "") continue;
    symbols.push({
      symbol,
      name,
      price: isFiniteNumber(row.price) ? row.price : null,
      marketCap: isFiniteNumber(row.marketCap) ? row.marketCap : null,
    });
  }

  return {
    ...(isFiniteNumber(record.total) ? { total: Math.trunc(record.total) } : {}),
    symbols,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
