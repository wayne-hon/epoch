/**
 * Pure view model for the grouped watchlist page.
 *
 * The important constraint here is data honesty: the wire contracts this page
 * consumes are read-only lists (`/api/v1/watchlists` returns names plus symbol
 * codes, `/api/v1/quotes` returns prices without turnover), so grouping is an
 * explicitly local overlay, the trend column is a stored daily window rather
 * than a fabricated intraday tape, and every derived value has a named rule.
 *
 * Nothing in this module touches the DOM, React Query or storage: the page
 * composes these functions and the tests pin their arithmetic.
 */

/** One watchlist row as returned by `GET /api/v1/watchlists`. */
export interface ApiWatchlist {
  id: string;
  name: string;
  market: string;
  isFeatured: boolean;
  symbols: string[];
}

/** Where a group comes from: the API list or the local overlay. */
export type WatchlistGroupSource = "api" | "local";

/** A group after the local overlay has been applied. */
export interface WatchlistGroup {
  id: string;
  name: string;
  symbols: string[];
  source: WatchlistGroupSource;
  isFeatured: boolean;
}

/**
 * Local overlay persisted to `localStorage`.
 *
 * The API has no group rename/delete endpoints and one signed-out visitor only
 * sees the featured list, so every structural edit (create, rename, delete,
 * move) is kept here and merged over the server list. Moves are recorded by
 * symbol so a symbol that the server later reorders still lands where the user
 * put it; an empty target means "removed from every group".
 */
export interface LocalWatchlistGroup {
  id: string;
  name: string;
}

export interface LocalWatchlistState {
  readonly version: 1;
  readonly created: readonly LocalWatchlistGroup[];
  readonly renames: Readonly<Record<string, string>>;
  readonly deleted: readonly string[];
  readonly moves: Readonly<Record<string, string>>;
}

/** `localStorage` key of the overlay. */
export const WATCHLIST_STORAGE_KEY = "epoch.watchlist.groups.v1";

/** Prefix that keeps locally created ids from colliding with API uuids. */
export const LOCAL_GROUP_PREFIX = "local-";

export const EMPTY_WATCHLIST_STATE: LocalWatchlistState = {
  version: 1,
  created: [],
  renames: {},
  deleted: [],
  moves: {},
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trims(value: string): string {
  return value.trim();
}

/**
 * Defensive read of the persisted overlay: a corrupted or older payload yields
 * the empty state instead of crashing the page, and unknown ids are dropped.
 */
export function parseLocalWatchlistState(raw: string | null): LocalWatchlistState {
  if (!raw) return EMPTY_WATCHLIST_STATE;
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return EMPTY_WATCHLIST_STATE;
  }
  if (!isRecord(payload) || payload.version !== 1) return EMPTY_WATCHLIST_STATE;

  const created: LocalWatchlistGroup[] = [];
  if (Array.isArray(payload.created)) {
    for (const entry of payload.created) {
      if (!isRecord(entry)) continue;
      const id = typeof entry.id === "string" ? entry.id : null;
      const name = typeof entry.name === "string" ? trims(entry.name) : null;
      if (id && name) created.push({ id, name });
    }
  }

  const renames: Record<string, string> = {};
  if (isRecord(payload.renames)) {
    for (const [id, name] of Object.entries(payload.renames)) {
      if (typeof name !== "string") continue;
      const trimmed = trims(name);
      if (trimmed) renames[id] = trimmed;
    }
  }

  const deleted: string[] = [];
  if (Array.isArray(payload.deleted)) {
    for (const id of payload.deleted) if (typeof id === "string") deleted.push(id);
  }

  const moves: Record<string, string> = {};
  if (isRecord(payload.moves)) {
    for (const [symbol, target] of Object.entries(payload.moves)) {
      if (typeof target === "string") moves[symbol] = target;
    }
  }

  return { version: 1, created, renames, deleted, moves };
}

/**
 * Merges the server list with the local overlay.
 *
 * Order: API groups in server order, then locally created groups. A rename wins
 * over the server name; a deleted group is skipped; a moved symbol is removed
 * from every group and appended once to its target (or to nothing when the
 * target is missing/empty). A symbol can legitimately appear in two server
 * groups, so the merge never dedupes *across* groups — only inside the target.
 */
export function resolveWatchlistGroups(
  apiGroups: readonly ApiWatchlist[],
  local: LocalWatchlistState,
): WatchlistGroup[] {
  const deleted = new Set(local.deleted);
  const groups: WatchlistGroup[] = [];

  for (const group of apiGroups) {
    if (deleted.has(group.id)) continue;
    const renamed = local.renames[group.id];
    groups.push({
      id: group.id,
      name: renamed && trims(renamed) ? trims(renamed) : group.name,
      symbols: [...group.symbols],
      source: "api",
      isFeatured: group.isFeatured,
    });
  }

  for (const group of local.created) {
    if (deleted.has(group.id)) continue;
    groups.push({
      id: group.id,
      name: group.name,
      symbols: [],
      source: "local",
      isFeatured: false,
    });
  }

  const byId = new Map(groups.map((group) => [group.id, group]));
  for (const [symbol, targetId] of Object.entries(local.moves)) {
    for (const group of groups) group.symbols = group.symbols.filter((entry) => entry !== symbol);
    const target = byId.get(targetId);
    if (target && !target.symbols.includes(symbol)) target.symbols.push(symbol);
  }

  return groups;
}

/** Adds a locally created, empty group. New groups use the `local-` prefix. */
export function createLocalGroup(
  state: LocalWatchlistState,
  name: string,
  id = `${LOCAL_GROUP_PREFIX}${Date.now().toString(36)}`,
): LocalWatchlistState {
  const trimmed = trims(name);
  if (!trimmed) return state;
  return { ...state, created: [...state.created, { id, name: trimmed }] };
}

/**
 * Renames a group. Locally created groups are edited in place; a server group
 * gets a rename override so the next server read does not lose the edit.
 */
export function renameWatchlistGroup(
  state: LocalWatchlistState,
  id: string,
  name: string,
): LocalWatchlistState {
  const trimmed = trims(name);
  if (!trimmed) return state;
  if (state.created.some((group) => group.id === id)) {
    return {
      ...state,
      created: state.created.map((group) =>
        group.id === id ? { ...group, name: trimmed } : group,
      ),
    };
  }
  return { ...state, renames: { ...state.renames, [id]: trimmed } };
}

/**
 * Deletes a group. A locally created group is dropped outright; a server group
 * can only be hidden (the read-only API offers no DELETE), which is recorded so
 * the next server read stays hidden.
 */
export function deleteWatchlistGroup(state: LocalWatchlistState, id: string): LocalWatchlistState {
  const created = state.created.filter((group) => group.id !== id);
  const renames = { ...state.renames };
  delete renames[id];
  const moves: Record<string, string> = {};
  for (const [symbol, target] of Object.entries(state.moves)) {
    if (target !== id) moves[symbol] = target;
  }
  const deleted = created.length === state.created.length ? [...state.deleted, id] : state.deleted;
  return { ...state, created, renames, deleted, moves };
}

/** Records a move; `null` removes the symbol from every group. */
export function moveWatchlistSymbol(
  state: LocalWatchlistState,
  symbol: string,
  targetGroupId: string | null,
): LocalWatchlistState {
  return { ...state, moves: { ...state.moves, [symbol]: targetGroupId ?? "" } };
}

/** Clears every local edit, returning the server list to its original shape. */
export function resetWatchlistState(): LocalWatchlistState {
  return EMPTY_WATCHLIST_STATE;
}

/** One symbol row with everything the table needs, nulls where data is absent. */
export interface WatchlistSymbolRow {
  symbol: string;
  name: string;
  price: number | null;
  change: number | null;
  changePercent: number | null;
  amount: number | null;
  volume: number | null;
  /**
   * Turnover ratio derived as `volume / sharesOutstanding` (both from verified
   * sources); `null` when either side is missing — the page shows 暂无 instead
   * of inventing a number.
   */
  turnoverRate: number | null;
  /** Stored daily closes; an empty array means "do not draw a sparkline". */
  trend: readonly number[];
  /** True when price/change came from the cached treemap, not the live quote. */
  cached: boolean;
  currency: string;
}

/** Quote fields used by the table, mirrored from `QuoteSnapshot`. */
export interface RawQuote {
  price: number;
  prevClose?: number;
  change?: number;
  changePercent?: number;
  amount?: number;
  volume?: number;
}

/** Cached treemap tile used as the labelled fallback for a missing quote. */
export interface RawTile {
  price: number | null;
  changePercent: number;
}

/** Everything `buildWatchlistRows` reads, pre-indexed by symbol. */
export interface BuildRowsInput {
  symbols: readonly string[];
  quotes: ReadonlyMap<string, RawQuote>;
  names: ReadonlyMap<string, string>;
  tiles: ReadonlyMap<string, RawTile>;
  trends: ReadonlyMap<string, readonly number[]>;
  shares: ReadonlyMap<string, number | null>;
  currency?: string;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Builds the per-symbol rows.
 *
 * Priority per field: live batch quote → cached treemap tile → 暂无 (`null`).
 * A row assembled entirely from the cached tile is flagged `cached`, and the
 * page renders its date instead of pretending it is today's print.
 */
export function buildWatchlistRows(input: BuildRowsInput): WatchlistSymbolRow[] {
  const currency = input.currency ?? "CNY";
  const rows: WatchlistSymbolRow[] = [];

  for (const symbol of input.symbols) {
    const quote = input.quotes.get(symbol);
    const tile = input.tiles.get(symbol);
    const price = finiteOrNull(quote?.price) ?? tile?.price ?? null;
    const quoteChangePercent = finiteOrNull(quote?.changePercent);
    const changePercent = quoteChangePercent ?? tile?.changePercent ?? null;
    const prevClose = finiteOrNull(quote?.prevClose);
    const change =
      finiteOrNull(quote?.change) ??
      (prevClose !== null && price !== null ? price - prevClose : null);
    const volume = finiteOrNull(quote?.volume);
    const shares = input.shares.get(symbol) ?? null;
    const turnoverRate = deriveTurnoverRate(volume, shares);
    rows.push({
      symbol,
      name: input.names.get(symbol) ?? symbol,
      price,
      change,
      changePercent,
      amount: finiteOrNull(quote?.amount),
      volume,
      turnoverRate,
      trend: input.trends.get(symbol) ?? [],
      cached: quote === undefined && tile !== undefined,
      currency,
    });
  }

  return rows;
}

/**
 * Turnover ratio from traded shares over outstanding shares.
 *
 * Both inputs must be positive; a zero or missing side returns `null` so the
 * caller renders 暂无. The A-share convention uses free-float shares, while the
 * stored field is `sharesOutstanding`, so the page labels the column as a
 * derived approximation rather than an official exchange turnover rate.
 */
export function deriveTurnoverRate(
  volume: number | null | undefined,
  sharesOutstanding: number | null | undefined,
): number | null {
  if (typeof volume !== "number" || !Number.isFinite(volume)) return null;
  if (typeof sharesOutstanding !== "number" || !Number.isFinite(sharesOutstanding)) return null;
  if (volume < 0 || sharesOutstanding <= 0) return null;
  return volume / sharesOutstanding;
}

/** Aggregate of one group, computed only from rows that actually carry data. */
export interface GroupStats {
  /** Constituents in the group, including symbols without a quote. */
  count: number;
  /** Constituents with a usable change percentage (the average's denominator). */
  priced: number;
  /** Arithmetic mean of the available change percentages; null when none. */
  avgChangePercent: number | null;
  up: number;
  down: number;
  flat: number;
  /** Sum of the available turnover amounts in CNY; null when no row carries one. */
  totalAmount: number | null;
}

/**
 * Group statistics.
 *
 * `avgChangePercent` is the simple arithmetic mean of the change percentages
 * that exist (not market-cap weighted, not turnover weighted) because the table
 * rows are equally weighted constituents; symbols whose quote is missing are
 * excluded from the mean and from the up/down/flat split instead of counting as
 * a flat 0%. `totalAmount` sums only the rows the feed printed an amount for.
 */
export function groupStats(
  rows: readonly Pick<WatchlistSymbolRow, "changePercent" | "amount">[],
): GroupStats {
  let priced = 0;
  let changeSum = 0;
  let up = 0;
  let down = 0;
  let flat = 0;
  let amountSum = 0;
  let amountRows = 0;

  for (const row of rows) {
    const change = finiteOrNull(row.changePercent);
    if (change !== null) {
      priced += 1;
      changeSum += change;
      if (change > 0) up += 1;
      else if (change < 0) down += 1;
      else flat += 1;
    }
    const amount = finiteOrNull(row.amount);
    if (amount !== null) {
      amountSum += amount;
      amountRows += 1;
    }
  }

  return {
    count: rows.length,
    priced,
    avgChangePercent: priced === 0 ? null : changeSum / priced,
    up,
    down,
    flat,
    totalAmount: amountRows === 0 ? null : amountSum,
  };
}

/** Columns the instrument table can be sorted by. */
export type WatchlistSortKey = "symbol" | "price" | "change" | "amount" | "turnover";

export interface WatchlistSort {
  key: WatchlistSortKey;
  direction: "asc" | "desc";
}

/** Default order: the constituent order the server published. */
export const DEFAULT_WATCHLIST_SORT: WatchlistSort | null = null;

/** Numeric sort fields; `symbol` has no number to read. */
const SORT_FIELD: Readonly<Record<Exclude<WatchlistSortKey, "symbol">, keyof WatchlistSymbolRow>> =
  {
    price: "price",
    change: "changePercent",
    amount: "amount",
    turnover: "turnoverRate",
  };

/**
 * Click handler for a column header: the first click sorts descending for the
 * magnitude columns (largest move, largest turnover) and ascending for the
 * symbol column; clicking the active column flips the direction.
 */
export function nextWatchlistSort(
  current: WatchlistSort | null,
  key: WatchlistSortKey,
): WatchlistSort {
  if (current?.key === key) {
    return { key, direction: current.direction === "asc" ? "desc" : "asc" };
  }
  return { key, direction: key === "symbol" ? "asc" : "desc" };
}

function compareNullable(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/**
 * Sorts rows by one column. Missing values always sink to the bottom regardless
 * of the direction, and `symbol` breaks ties so the order is deterministic.
 */
export function sortWatchlistRows(
  rows: readonly WatchlistSymbolRow[],
  sort: WatchlistSort | null,
): WatchlistSymbolRow[] {
  const copy = [...rows];
  if (!sort) return copy;
  const sign = sort.direction === "asc" ? 1 : -1;

  copy.sort((left, right) => {
    if (sort.key !== "symbol") {
      const field = SORT_FIELD[sort.key];
      const a = finiteOrNull(left[field] as number | null);
      const b = finiteOrNull(right[field] as number | null);
      const ordered = compareNullable(a, b);
      if (ordered !== 0) {
        // Nulls stay last: compareNullable already returns 1 for a === null.
        if (a === null || b === null) return ordered;
        return ordered * sign;
      }
    }
    return left.symbol.localeCompare(right.symbol) * sign;
  });

  return copy;
}

/** A chart panel on the right-hand side; one per selected symbol. */
export type PanelPeriod = "1d" | "1w";

export interface ChartPanelRef {
  symbol: string;
  name: string;
  period: PanelPeriod;
}

/** At most four charts can be open at once. */
export const MAX_CHART_PANELS = 4;

/**
 * Opens a chart, or focuses the existing one. When four are already open the
 * oldest is evicted (FIFO), so a click always has a visible result.
 */
export function openChartPanel(
  panels: readonly ChartPanelRef[],
  next: ChartPanelRef,
  max = MAX_CHART_PANELS,
): ChartPanelRef[] {
  if (panels.some((panel) => panel.symbol === next.symbol)) return [...panels];
  const appended = [...panels, next];
  return appended.length > max ? appended.slice(appended.length - max) : appended;
}

/** Closes one chart and leaves the others untouched. */
export function closeChartPanel(panels: readonly ChartPanelRef[], symbol: string): ChartPanelRef[] {
  return panels.filter((panel) => panel.symbol !== symbol);
}

/** Switches the period of one panel only. */
export function setChartPanelPeriod(
  panels: readonly ChartPanelRef[],
  symbol: string,
  period: PanelPeriod,
): ChartPanelRef[] {
  return panels.map((panel) => (panel.symbol === symbol ? { ...panel, period } : panel));
}

/** Split direction of the chart area. */
export type PanelLayout = "rows" | "cols";

/** Toggles the split direction (up/down ↔ left/right). */
export function nextPanelLayout(layout: PanelLayout): PanelLayout {
  return layout === "rows" ? "cols" : "rows";
}

/**
 * CSS grid templates for the chart area.
 *
 * `rows` stacks panels vertically (up/down split) and `cols` places them side by
 * side (left/right split); both keep the panels constrained to the container so
 * the charts never grow the page.
 */
export function panelGridStyle(
  layout: PanelLayout,
  count: number,
): { gridTemplateColumns: string; gridTemplateRows: string } {
  const safeCount = Math.max(1, Math.min(count, MAX_CHART_PANELS));
  if (layout === "rows") {
    return {
      gridTemplateColumns: "minmax(0, 1fr)",
      gridTemplateRows: `repeat(${safeCount}, minmax(0, 1fr))`,
    };
  }
  return {
    gridTemplateColumns: `repeat(${safeCount}, minmax(0, 1fr))`,
    gridTemplateRows: "minmax(0, 1fr)",
  };
}

/** Unique symbols across groups, in display order. */
export function watchlistSymbols(groups: readonly WatchlistGroup[]): string[] {
  const seen = new Set<string>();
  const symbols: string[] = [];
  for (const group of groups) {
    for (const symbol of group.symbols) {
      if (seen.has(symbol)) continue;
      seen.add(symbol);
      symbols.push(symbol);
    }
  }
  return symbols;
}

/**
 * Splits symbols into request-sized chunks. `GET /api/v1/quotes` accepts at most
 * 20 codes, and the client batch helpers truncate silently at that cap, so the
 * page chunks explicitly instead of losing symbols.
 */
export function chunkSymbols(symbols: readonly string[], size: number): string[][] {
  if (size <= 0) return symbols.length === 0 ? [] : [[...symbols]];
  const chunks: string[][] = [];
  for (let index = 0; index < symbols.length; index += size) {
    chunks.push(symbols.slice(index, index + size));
  }
  return chunks;
}

/**
 * Normalises the vendor clock into `HH:MM:SS`.
 *
 * The batch quote route prints an ISO instant with the exchange offset while the
 * stored fallback prints a bare clock; both reduce to the same label so the
 * header never shows a timezone-dependent string.
 */
export function vendorClock(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /(\d{2}):(\d{2}):(\d{2})/.exec(value);
  if (match) return `${match[1]}:${match[2]}:${match[3]}`;
  const short = /(\d{2}):(\d{2})/.exec(value);
  return short ? `${short[1]}:${short[2]}` : null;
}

/** The freshest vendor clock across quotes, or null when none carries one. */
export function freshestVendorClock(quotes: readonly { time?: string }[]): string | null {
  const clocks = quotes
    .map((quote) => vendorClock(quote.time))
    .filter((clock): clock is string => clock !== null)
    .sort();
  return clocks.at(-1) ?? null;
}

/**
 * Sparkline tone in the A-share convention.
 *
 * The shared `Sparkline` component paints its `positive` branch with the
 * `text-up` token, which is green — the Western convention. A-share prices paint
 * rises red (`text-down`), so the caller passes `true` only for a *falling*
 * window. Kept here as a named rule instead of an inline comparison so the swap
 * is not lost when the row markup changes.
 */
export function sparklineToneFlag(points: readonly number[]): boolean {
  if (points.length < 2) return false;
  const first = points[0] as number;
  const last = points[points.length - 1] as number;
  return last < first;
}
