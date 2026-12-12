import {
  createDatasourceClient,
  DatasourceError,
  registerBuiltinEndpoints,
} from "@epoch/datasource";
import {
  type Db,
  getFeaturedWatchlist,
  getUserWatchlists,
  listIndustryMarketRows,
  listInstruments,
} from "@epoch/db";
import {
  parseScreenerUniverse,
  SCREENER_FIELDS,
  type ScreenerData,
  type ScreenerField,
  type ScreenerFilter,
  type ScreenerQuery,
  type ScreenerResponse,
  type ScreenerRow,
  type ScreenerSort,
} from "../contracts";

/**
 * Stock screener engine (`POST /api/v1/screener/query`).
 *
 * Two data paths, one filter engine:
 *
 * 1. **live** — the interface-layer capability `quote.all.cn` (Biying
 *    `hsrl/real/all`) answers the whole A-share market in one request. A row
 *    carries price/change/turnover/volume plus the screening metrics
 *    (`turnoverRate`, `pe`, `pb`, `marketCap`, `floatMarketCap`,
 *    `volumeRatio`, `amplitude`, `pct60`, `pctYtd`). Name/industry/board are
 *    **not** in the vendor payload: they come from our own store
 *    (`instruments` + `instrument_industries`), so a snapshot row we do not
 *    track simply has no name/industry. The engine never invents one.
 * 2. **stored** — a fallback when the snapshot is unavailable (no licence,
 *    upstream failure, empty payload). It reads the newest stored daily closes:
 *    price, changePercent, volume, name, industry and board are available;
 *    every vendor-only metric is honestly reported as unavailable through
 *    `fieldsAvailable` instead of being filled with 0.
 *
 * Semantics (the part that matters for correctness):
 *
 * - **a missing field does not participate in a condition** — a row whose `pe`
 *   was not printed is excluded by `pe < 20`, never treated as 0 or as a match;
 *   the same rule applies to `in`/`eq`/`contains` on a missing text cell;
 * - `matched` counts rows satisfying **every** filter over the whole universe;
 *   `total` is the universe size before filtering; `limit` only truncates the
 *   returned `rows`;
 * - `asOf` is the freshest data instant (vendor print clock for live, newest
 *   stored bar date for stored), never the request clock;
 * - sorting puts rows with a missing sort value last in both directions, then
 *   falls back to `symbol` ascending so the output is deterministic.
 *
 * `universe`:
 * - `cn` — the whole market as the live snapshot prints it (≈5,930 rows);
 * - `industry:<name>` — local instruments classified into that industry;
 * - `watchlist` — the signed-in user's watchlists, or the featured list for
 *   anonymous callers.
 */

/** Interface-layer capability that answers the whole A-share market in one call. */
export const SCREENER_SNAPSHOT_CAPABILITY = "quote.all.cn";
/** Per-request deadline: a slow vendor falls back instead of hanging the screen. */
export const SCREENER_SNAPSHOT_TIMEOUT_MS = 15_000;

/** The slice of `DatasourceClient` this module needs (fake clients satisfy it). */
export interface ScreenerDatasourceClient {
  run(
    id: string,
    params?: Record<string, unknown>,
    options?: { cache?: boolean; timeoutMs?: number },
  ): Promise<{ data: unknown }>;
}

let defaultClient: ScreenerDatasourceClient | null = null;

/**
 * Process-wide interface-layer client.
 *
 * `registerBuiltinEndpoints()` is idempotent (it only adds missing ids), so this
 * lazy fallback is safe next to the routes that register the same catalog at
 * import time.
 */
export function resolveScreenerDatasourceClient(): ScreenerDatasourceClient {
  if (defaultClient === null) {
    registerBuiltinEndpoints();
    defaultClient = createDatasourceClient();
  }
  return defaultClient;
}

/** Test seam. `null` restores the lazy process-wide client. */
export function configureScreenerDatasourceClient(client: ScreenerDatasourceClient | null): void {
  defaultClient = client;
}

/** Diagnostic code for a degraded snapshot; never leaks a URL or the licence. */
function datasourceErrorCode(error: unknown): string {
  if (error instanceof DatasourceError) return error.code;
  return "UPSTREAM_ERROR";
}

/** Local identity/classification of one cn instrument. */
interface LocalInstrument {
  symbol: string;
  name: string;
  assetClass: string;
  industry?: string;
  board?: string;
}

/**
 * Local store read: identity, industry and board plus the newest stored daily
 * close pair. The rows are also the fallback universe when the snapshot fails.
 */
interface LocalSnapshot {
  bySymbol: Map<string, LocalInstrument>;
  /** Stored daily close pair per symbol (fallback metrics). */
  stored: ScreenerRow[];
  /** Newest stored bar instant (epoch ms); `0` when no bar exists. */
  newestTs: number;
}

async function readLocalSnapshot(db: Db): Promise<LocalSnapshot> {
  const [industryRows, instruments] = await Promise.all([
    listIndustryMarketRows(db, "cn"),
    listInstruments(db),
  ]);
  const boardBySymbol = new Map<string, string>();
  for (const instrument of instruments) {
    if (instrument.market !== "cn") continue;
    if (instrument.board !== null && instrument.board.trim().length > 0) {
      boardBySymbol.set(instrument.symbol, instrument.board.trim());
    }
  }

  const bySymbol = new Map<string, LocalInstrument>();
  const stored: ScreenerRow[] = [];
  let newestTs = 0;
  for (const row of industryRows) {
    const industry =
      row.industry !== null && row.industry.trim().length > 0 ? row.industry.trim() : undefined;
    const board = boardBySymbol.get(row.symbol);
    bySymbol.set(row.symbol, {
      symbol: row.symbol,
      name: row.name,
      assetClass: row.assetClass,
      ...(industry === undefined ? {} : { industry }),
      ...(board === undefined ? {} : { board }),
    });

    const price =
      row.close !== null && Number.isFinite(row.close) && row.close > 0 ? row.close : undefined;
    const prevClose =
      row.prevClose !== null && Number.isFinite(row.prevClose) && row.prevClose > 0
        ? row.prevClose
        : undefined;
    const changePercent =
      price !== undefined && prevClose !== undefined ? round6(price / prevClose - 1) : undefined;
    const volume =
      row.volume !== null && Number.isFinite(row.volume) && row.volume >= 0
        ? row.volume
        : undefined;
    if (row.ts !== null && Number.isFinite(row.ts) && row.ts > newestTs) newestTs = row.ts;

    stored.push({
      symbol: row.symbol,
      name: row.name,
      ...(industry === undefined ? {} : { industry }),
      ...(board === undefined ? {} : { board }),
      ...(price === undefined ? {} : { price }),
      ...(changePercent === undefined ? {} : { changePercent }),
      ...(volume === undefined ? {} : { volume }),
    });
  }

  return { bySymbol, stored, newestTs };
}

/** Round ratios to six decimals so the wire value is stable and readable. */
function round6(value: number): number {
  return Number(value.toFixed(6));
}

/** Optional finite number from an untrusted payload cell. */
function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Optional non-negative finite number from an untrusted payload cell. */
function optionalNonNegative(value: unknown): number | undefined {
  const parsed = optionalNumber(value);
  return parsed === undefined || parsed < 0 ? undefined : parsed;
}

/** One validated live snapshot row. */
interface LiveQuote {
  symbol: string;
  price: number;
  changePercent: number;
  amount?: number;
  volume?: number;
  marketCap?: number;
  floatMarketCap?: number;
  turnoverRate?: number;
  amplitude?: number;
  pe?: number;
  pb?: number;
  volumeRatio?: number;
  pct60?: number;
  pctYtd?: number;
  time?: string;
}

/**
 * Narrows the `quote.all.cn` payload without trusting its shape.
 *
 * Every metric beyond `symbol`/`price`/`changePercent` is optional: the
 * endpoint omits a cell the vendor did not print, and this reader keeps that
 * distinction (it never coerces a missing value to 0).
 */
export function readLiveQuotes(data: unknown): LiveQuote[] {
  const record = data as { quotes?: unknown } | null;
  const quotes = Array.isArray(record?.quotes) ? record.quotes : [];
  const rows: LiveQuote[] = [];
  for (const raw of quotes) {
    if (typeof raw !== "object" || raw === null) continue;
    const row = raw as Record<string, unknown>;
    const symbol = typeof row.symbol === "string" && row.symbol.length > 0 ? row.symbol : undefined;
    const price = optionalNumber(row.price);
    const changePercent = optionalNumber(row.changePercent);
    if (symbol === undefined || price === undefined || price <= 0) continue;
    if (changePercent === undefined) continue;
    const time = typeof row.time === "string" ? row.time : undefined;
    const amount = optionalNonNegative(row.amount);
    const volume = optionalNonNegative(row.volume);
    const marketCap = optionalNonNegative(row.marketCap);
    const floatMarketCap = optionalNonNegative(row.floatMarketCap);
    const turnoverRate = optionalNonNegative(row.turnoverRate);
    const amplitude = optionalNonNegative(row.amplitude);
    const pe = optionalNumber(row.pe);
    const pb = optionalNumber(row.pb);
    const volumeRatio = optionalNonNegative(row.volumeRatio);
    const pct60 = optionalNumber(row.pct60);
    const pctYtd = optionalNumber(row.pctYtd);
    rows.push({
      symbol,
      price,
      changePercent,
      ...(time === undefined ? {} : { time }),
      ...(amount === undefined ? {} : { amount }),
      ...(volume === undefined ? {} : { volume }),
      ...(marketCap === undefined ? {} : { marketCap }),
      ...(floatMarketCap === undefined ? {} : { floatMarketCap }),
      ...(turnoverRate === undefined ? {} : { turnoverRate }),
      ...(amplitude === undefined ? {} : { amplitude }),
      ...(pe === undefined ? {} : { pe }),
      ...(pb === undefined ? {} : { pb }),
      ...(volumeRatio === undefined ? {} : { volumeRatio }),
      ...(pct60 === undefined ? {} : { pct60 }),
      ...(pctYtd === undefined ? {} : { pctYtd }),
    });
  }
  return rows;
}

/** Live snapshot rows + the freshest print clock it carried. */
interface LiveSnapshot {
  rows: ScreenerRow[];
  asOf?: string;
  /** Snapshot rows that the local store could not name/classify. */
  untracked: number;
}

/** Merge a live quote over the locally-known identity of a symbol. */
function liveRowOf(quote: LiveQuote, local: LocalInstrument | undefined): ScreenerRow {
  const { time: _time, ...quoteFields } = quote;
  return {
    ...quoteFields,
    ...(local === undefined ? {} : { name: local.name }),
    ...(local?.industry === undefined ? {} : { industry: local.industry }),
    ...(local?.board === undefined ? {} : { board: local.board }),
  };
}

/** Read the whole-market snapshot through the interface layer. */
async function readLiveSnapshot(
  client: ScreenerDatasourceClient,
  local: LocalSnapshot,
): Promise<LiveSnapshot> {
  const run = await client.run(
    SCREENER_SNAPSHOT_CAPABILITY,
    {},
    { timeoutMs: SCREENER_SNAPSHOT_TIMEOUT_MS },
  );
  const quotes = readLiveQuotes(run.data);
  const rows: ScreenerRow[] = [];
  let asOf: string | undefined;
  let untracked = 0;
  for (const quote of quotes) {
    const localEntry = local.bySymbol.get(quote.symbol);
    if (localEntry === undefined) untracked += 1;
    if (quote.time !== undefined && (asOf === undefined || quote.time > asOf)) asOf = quote.time;
    rows.push(liveRowOf(quote, localEntry));
  }
  return { rows, untracked, ...(asOf === undefined ? {} : { asOf }) };
}

/** Overlay live metrics on locally-based rows (industry / watchlist universes). */
function overlayLive(
  localRows: readonly ScreenerRow[],
  liveBySymbol: ReadonlyMap<string, LiveQuote>,
  local: LocalSnapshot,
): { rows: ScreenerRow[]; overlaid: number } {
  let overlaid = 0;
  const rows = localRows.map((row) => {
    const quote = liveBySymbol.get(row.symbol);
    if (quote === undefined) return row;
    overlaid += 1;
    const localEntry = local.bySymbol.get(row.symbol);
    const live = liveRowOf(quote, localEntry);
    // Live metrics win; stored identity/close stays for cells the quote omits.
    return { ...row, ...live };
  });
  return { rows, overlaid };
}

/** Resolve the watchlist universe to a symbol set (user lists, else featured). */
async function readWatchlistSymbols(
  db: Db,
  userId: string | null | undefined,
): Promise<{ symbols: Set<string>; scope: "user" | "featured" | "none" }> {
  const symbols = new Set<string>();
  if (userId !== null && userId !== undefined) {
    const lists = await getUserWatchlists(db, userId);
    for (const list of lists) for (const symbol of list.symbols) symbols.add(symbol);
    return { symbols, scope: symbols.size > 0 ? "user" : "none" };
  }
  const featured = await getFeaturedWatchlist(db, "cn");
  if (featured !== null) for (const symbol of featured.symbols) symbols.add(symbol);
  return { symbols, scope: "featured" };
}

/** True when the row satisfies the condition; a missing field never matches. */
export function matchesScreenerFilter(row: ScreenerRow, filter: ScreenerFilter): boolean {
  const raw: unknown = row[filter.field];
  if (raw === undefined) return false;

  switch (filter.op) {
    case "gt":
      return typeof raw === "number" && typeof filter.value === "number" && raw > filter.value;
    case "gte":
      return typeof raw === "number" && typeof filter.value === "number" && raw >= filter.value;
    case "lt":
      return typeof raw === "number" && typeof filter.value === "number" && raw < filter.value;
    case "lte":
      return typeof raw === "number" && typeof filter.value === "number" && raw <= filter.value;
    case "between":
      return (
        typeof raw === "number" &&
        typeof filter.value === "number" &&
        typeof filter.value2 === "number" &&
        raw >= filter.value &&
        raw <= filter.value2
      );
    case "eq":
      return raw === filter.value;
    case "in":
      return Array.isArray(filter.value) && (filter.value as unknown[]).includes(raw);
    case "contains":
      return (
        typeof raw === "string" &&
        typeof filter.value === "string" &&
        raw.toLowerCase().includes(filter.value.toLowerCase())
      );
  }
}

/** Stable comparator: missing sort values last, then `symbol` ascending. */
export function compareScreenerRows(
  left: ScreenerRow,
  right: ScreenerRow,
  sort: ScreenerSort,
): number {
  const leftValue: unknown = left[sort.field];
  const rightValue: unknown = right[sort.field];
  if (leftValue === undefined && rightValue === undefined) {
    return left.symbol.localeCompare(right.symbol);
  }
  if (leftValue === undefined) return 1;
  if (rightValue === undefined) return -1;
  const comparison =
    typeof leftValue === "number" && typeof rightValue === "number"
      ? leftValue - rightValue
      : String(leftValue).localeCompare(String(rightValue));
  if (comparison !== 0) return sort.dir === "asc" ? comparison : -comparison;
  return left.symbol.localeCompare(right.symbol);
}

/** Whitelisted fields that carry at least one value in the universe. */
function fieldsAvailableOf(rows: readonly ScreenerRow[]): ScreenerField[] {
  const available = SCREENER_FIELDS.filter((field) => rows.some((row) => row[field] !== undefined));
  // `symbol` is guaranteed in the contract; keep the list honest if rows is empty.
  return available;
}

/** Human-readable field list for a note. */
function fieldList(fields: readonly ScreenerField[]): string {
  return fields.length === 0 ? "none" : fields.join(", ");
}

/** Conditions whose field cannot be answered by the current source. */
function unavailableFilterFields(
  filters: readonly ScreenerFilter[],
  available: readonly ScreenerField[],
): ScreenerField[] {
  const set = new Set(available);
  return [...new Set(filters.map((filter) => filter.field).filter((field) => !set.has(field)))];
}

/** The format of a stored-fallback row is limited to what the store actually has. */
const STORED_FIELDS: readonly ScreenerField[] = [
  "symbol",
  "name",
  "industry",
  "board",
  "price",
  "changePercent",
  "volume",
];

export interface ScreenerOptions {
  /** Snapshot client; when omitted the process-wide interface-layer client is used. */
  client?: ScreenerDatasourceClient;
  /** Signed-in user id (selects the user's watchlists); anonymous for `null`. */
  userId?: string | null;
}

/**
 * Run one screen.
 *
 * The returned block is always a 200 body: an upstream failure degrades to the
 * stored fallback with a `note`, and only a store with no rows at all is
 * `unavailable`. The route/MCP tool never turn this into an HTTP error.
 */
export async function queryScreener(
  db: Db,
  request: ScreenerQuery,
  options: ScreenerOptions = {},
): Promise<ScreenerResponse> {
  const universe = parseScreenerUniverse(request.universe);
  const local = await readLocalSnapshot(db);

  let rows: ScreenerRow[];
  let source: ScreenerData["source"];
  let asOf: string | undefined;
  let note: string | undefined;

  const client = options.client ?? resolveScreenerDatasourceClient();
  let live: LiveSnapshot | undefined;
  let liveError: string | undefined;
  try {
    live = await readLiveSnapshot(client, local);
    if (live.rows.length === 0) {
      live = undefined;
      liveError = "EMPTY_SNAPSHOT";
    }
  } catch (error) {
    live = undefined;
    liveError = datasourceErrorCode(error);
  }

  if (live !== undefined) {
    source = "live";
    asOf = live.asOf;
    if (universe.kind === "cn") {
      rows = live.rows;
      if (live.untracked > 0) {
        note = `${live.untracked} row(s) are not in the local instrument store, so they carry no name/industry/board.`;
      }
    } else if (universe.kind === "industry") {
      const localRows = local.stored.filter((row) => row.industry === universe.industry);
      const overlaid = overlayLive(localRows, new Map(readLiveQuotesFromRows(live.rows)), local);
      rows = overlaid.rows;
      const stale = rows.length - overlaid.overlaid;
      if (stale > 0) {
        note = `${stale} of ${rows.length} row(s) have no live print and use their stored daily close.`;
      }
    } else {
      const watchlist = await readWatchlistSymbols(db, options.userId);
      const localRows = local.stored.filter((row) => watchlist.symbols.has(row.symbol));
      const overlaid = overlayLive(localRows, new Map(readLiveQuotesFromRows(live.rows)), local);
      rows = overlaid.rows;
      const stale = rows.length - overlaid.overlaid;
      const missing = watchlist.symbols.size - rows.length;
      if (watchlist.symbols.size === 0) {
        note = `The ${watchlist.scope === "featured" ? "featured" : "user"} watchlist is empty.`;
      } else if (missing > 0) {
        note = `${missing} watchlist symbol(s) are not tracked locally and were dropped.`;
      }
      if (stale > 0) {
        const staleNote = `${stale} of ${rows.length} row(s) have no live print and use their stored daily close.`;
        note = note === undefined ? staleNote : `${note} ${staleNote}`;
      }
    }
  } else {
    source = "stored";
    let scoped: ScreenerRow[];
    if (universe.kind === "industry") {
      scoped = local.stored.filter((row) => row.industry === universe.industry);
    } else if (universe.kind === "watchlist") {
      const watchlist = await readWatchlistSymbols(db, options.userId);
      scoped = local.stored.filter((row) => watchlist.symbols.has(row.symbol));
    } else {
      scoped = local.stored.filter(
        (row) => local.bySymbol.get(row.symbol)?.assetClass === "equity",
      );
    }
    rows = scoped;
    asOf = local.newestTs > 0 ? new Date(local.newestTs).toISOString().slice(0, 10) : undefined;
    note = `Live whole-market snapshot unavailable (${liveError ?? "UNKNOWN"}); serving stored daily closes. Available fields: ${fieldList(STORED_FIELDS)}.`;
  }

  if (rows.length === 0) {
    return {
      status: "unavailable",
      note:
        source === "stored"
          ? `${note ?? "No live snapshot."} No stored cn instrument carries a daily close either, so the screen has no universe. Run an ingest (pnpm db:ingest:universe) first.`
          : `${note ?? ""} The selected universe is empty.`.trim(),
    };
  }

  const available = fieldsAvailableOf(rows);
  const filters = request.filters;
  const filtered = rows.filter((row) =>
    filters.every((filter) => matchesScreenerFilter(row, filter)),
  );

  const sort = request.sort;
  const sorted =
    sort === undefined
      ? [...filtered].sort((left, right) => left.symbol.localeCompare(right.symbol))
      : [...filtered].sort((left, right) => compareScreenerRows(left, right, sort));
  const limited = sorted.slice(0, request.limit);

  const notes: string[] = [];
  if (note !== undefined) notes.push(note);
  const missingFields = unavailableFilterFields(filters, available);
  if (missingFields.length > 0) {
    notes.push(
      `Conditions on ${fieldList(missingFields)} cannot match: the source does not print those fields.`,
    );
  }
  if (filtered.length > request.limit) {
    notes.push(`${filtered.length} row(s) matched; only the first ${request.limit} are returned.`);
  }

  const data: ScreenerData = {
    rows: limited,
    total: rows.length,
    matched: filtered.length,
    universe: request.universe,
    asOf: asOf ?? "unknown",
    source,
    fieldsAvailable: available,
  };
  return {
    status: "ok",
    data,
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  };
}

/** Re-index live rows by symbol for the industry/watchlist overlay path. */
function readLiveQuotesFromRows(rows: readonly ScreenerRow[]): Array<[string, LiveQuote]> {
  return rows.map((row) => [
    row.symbol,
    {
      symbol: row.symbol,
      price: row.price ?? 0,
      changePercent: row.changePercent ?? 0,
      ...(row.amount === undefined ? {} : { amount: row.amount }),
      ...(row.volume === undefined ? {} : { volume: row.volume }),
      ...(row.marketCap === undefined ? {} : { marketCap: row.marketCap }),
      ...(row.floatMarketCap === undefined ? {} : { floatMarketCap: row.floatMarketCap }),
      ...(row.turnoverRate === undefined ? {} : { turnoverRate: row.turnoverRate }),
      ...(row.amplitude === undefined ? {} : { amplitude: row.amplitude }),
      ...(row.pe === undefined ? {} : { pe: row.pe }),
      ...(row.pb === undefined ? {} : { pb: row.pb }),
      ...(row.volumeRatio === undefined ? {} : { volumeRatio: row.volumeRatio }),
      ...(row.pct60 === undefined ? {} : { pct60: row.pct60 }),
      ...(row.pctYtd === undefined ? {} : { pctYtd: row.pctYtd }),
    },
  ]);
}
