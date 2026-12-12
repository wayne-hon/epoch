import {
  countLateIngestedCandlesBySymbols,
  type DataSnapshot,
  type Db,
  getAsOfClosePrices,
  getPaperAccount,
  getSnapshotByAsOf,
  listPaperFills,
  type PaperFill,
  type PortfolioPositionWrite,
  type PortfolioSnapshot,
  resolveAsOfBoundary,
  schema,
  upsertPortfolioSnapshot,
} from "@epoch/db";
import { and, desc, eq, inArray, lte } from "drizzle-orm";
import { badRequest, notFound } from "../lib/errors";
import type { Locale } from "../lib/i18n";
import { t } from "../lib/messages";

/**
 * Paper book → portfolio snapshot derivation.
 *
 * `paper_fills` is an append-only execution ledger; `portfolio_snapshots` is the
 * book the `portfolioManager` role reasons about. This module is the bridge:
 * replay the fills in time order, mark the resulting holdings at the newest
 * close at or before `asOf`, and write one snapshot per book per day.
 *
 * Three rules keep the result honest:
 *
 * 1. **No shorting.** A sell larger than the current holding is skipped and
 *    reported as an error, because silently inventing the missing shares would
 *    turn a bad ledger into a plausible-looking book.
 * 2. **No invented prices.** A symbol with no stored close keeps `shares` but
 *    gets no `marketValue` and no `weight`; the snapshot's NAV adds only the
 *    market value it actually knows and a warning says so.
 * 3. **Cash is the ledger.** `cash` starts at the account's initial capital and
 *    moves by each fill's notional plus its fee (fees are deducted from cash on
 *    both sides). Holdings are valued mark-to-market, never at cost.
 *
 * Pricing comes in two modes (`options.pricing`):
 *
 * - `"asof"` (default) — point-in-time. Marks are the newest close that had
 *   *arrived* by the as-of cut-off (`ts` and `ingested_at` both at or before the
 *   end of that UTC day, the same boundary every as-of read in
 *   `packages/db/src/repositories/candles.ts` uses), and the response carries
 *   the evidence: whether a `data_snapshot` was frozen for that day and how many
 *   bars in the window were ingested late. Without a snapshot, or with any late
 *   bar, the snapshot is flagged **non-PIT** in its warnings instead of quietly
 *   looking point-in-time.
 * - `"latest"` — the bookkeeping mark: the newest bar at or before `asOf`
 *   regardless of when it was ingested. Kept for comparison; it never claims
 *   point-in-time status.
 *
 * In both modes the derivation itself is an *accounting* replay, not a
 * reconstruction of what was knowable (see `docs/subsystems/portfolio-derivation.md`).
 */

/* -------------------------------------------------------------------------- */
/* Pure derivation                                                             */
/* -------------------------------------------------------------------------- */

/** One executed fill, reduced to what the derivation needs. */
export interface DerivationFill {
  /** Trading day the fill belongs to, `YYYY-MM-DD`. */
  date: string;
  /** Instrument symbol; normalized (trimmed, upper-cased) by the derivation. */
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  price: number;
  /** Executed notional; defaults to `qty × price`. */
  notional?: number;
  /** Commission + slippage; deducted from cash on either side. Defaults to 0. */
  fee?: number;
  /** Write instant, used only to order fills that share a `date`. */
  createdAt?: string;
}

export interface DerivePositionsInput {
  fills: readonly DerivationFill[];
  /** Mark price per symbol; a symbol missing here has no known value. */
  prices: ReadonlyMap<string, number>;
  /** Starting cash of the simulated book. */
  initialCapital: number;
}

/** A holding after replaying the fills. */
export interface DerivedPosition {
  symbol: string;
  shares: number;
  /** Mark-to-market at the supplied price; null when no price was known. */
  marketValue: number | null;
  /** `marketValue / nav`; null when the weight is not computable. */
  weight: number | null;
}

export interface DerivationWarning {
  /**
   * `oversell` / `negative_cash` / `missing_price` / `invalid_fill` come from
   * the fill replay; `no_snapshot` / `uncovered_symbol` / `late_ingested` come
   * from the as-of pricing evidence and only appear in
   * {@link DeriveAndSavePortfolioResult.warnings}, never in `derived.warnings`.
   */
  code:
    | "oversell"
    | "negative_cash"
    | "missing_price"
    | "invalid_fill"
    | "no_snapshot"
    | "uncovered_symbol"
    | "late_ingested";
  /** `error` = the fill was skipped; `warning` = the mark is incomplete. */
  severity: "error" | "warning";
  message: string;
  symbol?: string;
  date?: string;
}

export interface DerivedPositions {
  positions: DerivedPosition[];
  cash: number;
  /** Cash plus every *known* market value; incomplete when a price is missing. */
  nav: number;
  warnings: DerivationWarning[];
}

/** Share quantities below this are treated as fully closed (float residue). */
const SHARE_EPSILON = 1e-9;

/** Applies the same symbol normalization the snapshot writer uses. */
function normalizeSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Replays fills into positions and cash — a pure function, so it can be tested
 * (and re-run) without a database.
 *
 * Fills are sorted by `(date, createdAt, input order)` before replay so a caller
 * that hands over an unordered page still gets the ledger order. Only open
 * holdings are returned (a fully sold name is gone, not a zero row); positions
 * are listed by symbol so the result is deterministic.
 */
export function derivePositions(input: DerivePositionsInput): DerivedPositions {
  if (!isPositiveFinite(input.initialCapital)) {
    throw new Error("initialCapital must be a positive finite number");
  }

  const warnings: DerivationWarning[] = [];

  // Copying the price map normalizes symbols and drops unusable marks (<= 0),
  // so a bogus price degrades to "unknown" instead of corrupting the NAV.
  const prices = new Map<string, number>();
  for (const [rawSymbol, price] of input.prices) {
    const symbol = normalizeSymbol(rawSymbol);
    if (symbol.length === 0 || !isPositiveFinite(price)) continue;
    prices.set(symbol, price);
  }

  const ordered = input.fills
    .map((fill, index) => ({ fill, index }))
    .sort((a, b) => {
      const byDate = a.fill.date.localeCompare(b.fill.date);
      if (byDate !== 0) return byDate;
      const byCreated = (a.fill.createdAt ?? "").localeCompare(b.fill.createdAt ?? "");
      if (byCreated !== 0) return byCreated;
      return a.index - b.index;
    });

  const holdings = new Map<string, number>();
  let cash = input.initialCapital;

  for (const { fill } of ordered) {
    const symbol = normalizeSymbol(fill.symbol);
    const fee = fill.fee ?? 0;
    const notional = fill.notional ?? fill.qty * fill.price;
    const usable =
      symbol.length > 0 &&
      isPositiveFinite(fill.qty) &&
      isPositiveFinite(fill.price) &&
      Number.isFinite(fee) &&
      fee >= 0 &&
      isPositiveFinite(notional);

    if (!usable) {
      warnings.push({
        code: "invalid_fill",
        severity: "error",
        message: `Skipped an invalid ${fill.side} fill for "${fill.symbol}" on ${fill.date}`,
        ...(symbol.length > 0 ? { symbol } : {}),
        date: fill.date,
      });
      continue;
    }

    const held = holdings.get(symbol) ?? 0;

    if (fill.side === "sell") {
      if (fill.qty > held + SHARE_EPSILON) {
        warnings.push({
          code: "oversell",
          severity: "error",
          message: `Skipped sell of ${fill.qty} ${symbol} on ${fill.date}: only ${held} shares were held (shorting is not supported)`,
          symbol,
          date: fill.date,
        });
        continue;
      }
      const remaining = held - fill.qty;
      if (remaining <= SHARE_EPSILON) holdings.delete(symbol);
      else holdings.set(symbol, remaining);
      cash += notional - fee;
    } else {
      holdings.set(symbol, held + fill.qty);
      cash -= notional + fee;
    }

    if (cash < 0) {
      warnings.push({
        code: "negative_cash",
        severity: "warning",
        message: `Cash went negative (${cash.toFixed(2)}) after ${fill.side} of ${fill.symbol} on ${fill.date}`,
        symbol,
        date: fill.date,
      });
    }
  }

  const symbols = [...holdings.keys()].sort();
  const priced = symbols.every((symbol) => prices.has(symbol));

  let nav = cash;
  for (const symbol of symbols) {
    const price = prices.get(symbol);
    if (price === undefined) continue;
    nav += (holdings.get(symbol) ?? 0) * price;
  }

  const positions: DerivedPosition[] = symbols.map((symbol) => {
    const shares = holdings.get(symbol) ?? 0;
    const price = prices.get(symbol);
    if (price === undefined) {
      warnings.push({
        code: "missing_price",
        severity: "warning",
        message: `No price for ${symbol}: market value and weight are left unknown`,
        symbol,
      });
      return { symbol, shares, marketValue: null, weight: null };
    }
    const marketValue = shares * price;
    // Weights are only meaningful when every holding is priced *and* NAV is
    // positive; a partial mark would make them add up to something false.
    const weight = priced && nav > 0 ? Math.min(1, marketValue / nav) : null;
    return { symbol, shares, marketValue, weight };
  });

  return { positions, cash, nav, warnings };
}

/* -------------------------------------------------------------------------- */
/* Prices from the store                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Newest daily close at or before `asOf` for each symbol — the `"latest"` mark.
 *
 * One query for the whole basket: rows come back newest first, so the first row
 * per symbol is the mark. Bars are filtered by `ts` only: this is bookkeeping
 * over already-recorded fills, so an ingest that arrived later still describes
 * the close it is dated for. It is therefore *not* point-in-time; the as-of
 * read is {@link loadAsOfClosePrices}.
 */
export async function loadLatestClosePrices(
  db: Db,
  symbols: readonly string[],
  asOf: string,
): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  const wanted = [
    ...new Set(
      symbols.map((symbol) => normalizeSymbol(symbol)).filter((symbol) => symbol.length > 0),
    ),
  ];
  if (wanted.length === 0) return prices;

  const boundary = resolveAsOfBoundary(asOf);
  const rows = await db
    .select({
      symbol: schema.instruments.symbol,
      close: schema.candles.close,
    })
    .from(schema.candles)
    .innerJoin(schema.instruments, eq(schema.candles.instrumentId, schema.instruments.id))
    .where(
      and(
        eq(schema.candles.interval, "1d"),
        inArray(schema.instruments.symbol, wanted),
        lte(schema.candles.ts, boundary),
      ),
    )
    .orderBy(desc(schema.candles.ts));

  for (const row of rows) {
    if (prices.has(row.symbol)) continue;
    if (isPositiveFinite(row.close)) prices.set(row.symbol, row.close);
  }
  return prices;
}

/* -------------------------------------------------------------------------- */
/* Point-in-time pricing                                                        */
/* -------------------------------------------------------------------------- */

/** Marks plus the evidence that says whether they are point-in-time. */
export interface AsOfClosePrices {
  /** Mark per symbol: the newest close that had *arrived* by the cut-off. */
  prices: Map<string, number>;
  /** The `data_snapshot` frozen for `asOf`, or null when the day was never frozen. */
  snapshot: DataSnapshot | null;
  /** Daily bars of the basket inside the window that the store ingested after the cut-off. */
  lateIngested: number;
}

/**
 * Point-in-time evidence attached to an as-of derivation (`pricing: "asof"`).
 *
 * Mirrors the rule validation uses for `dataQuality.pointInTime`: a snapshot
 * for the day **and** no late-ingested bar in the window. Either one missing
 * means the book cannot claim to be point-in-time, and the service says so in
 * its warnings rather than leaving the reader to infer it.
 */
export interface PortfolioPit {
  /** Trading day the evidence is for (`YYYY-MM-DD`). */
  asOf: string;
  /** Whether a `data_snapshot` was registered for `asOf`. */
  snapshot: boolean;
  /** Bars inside the window ingested after the cut-off; 0 is the clean case. */
  lateIngested: number;
}

/** The PIT verdict: snapshot present and nothing arrived late. */
export function isPointInTime(pit: PortfolioPit): boolean {
  return pit.snapshot && pit.lateIngested === 0;
}

/**
 * Newest daily close per symbol *that was observable at the as-of cut-off*.
 *
 * Everything that defines the boundary lives in `packages/db` and is reused
 * as-is: `getAsOfClosePrices` keeps rows with `ts` and `ingested_at` both at or
 * before the end of the as-of day (the `getCandles({ asOf })` rule), and
 * `countLateIngestedCandlesBySymbols` counts the rows in the window that
 * arrived later — the ones the price read had to skip. The day's
 * `data_snapshot`, when registered, is returned alongside so the caller can
 * judge coverage instead of trusting the marks blindly.
 */
export async function loadAsOfClosePrices(
  db: Db,
  input: { symbols: readonly string[]; asOf: string },
): Promise<AsOfClosePrices> {
  const [rows, lateIngested, snapshot] = await Promise.all([
    getAsOfClosePrices(db, input),
    countLateIngestedCandlesBySymbols(db, input),
    getSnapshotByAsOf(db, input.asOf),
  ]);
  const prices = new Map<string, number>();
  for (const row of rows) prices.set(row.symbol, row.close);
  return { prices, snapshot, lateIngested };
}

/**
 * The pricing-evidence warnings of an as-of run. "Non-PIT" is spelled out
 * whenever the verdict is negative, in the same words validation uses, so a
 * reader of `warnings` never has to guess from a bare count.
 */
function pricingWarnings(
  asOf: string,
  pricing: AsOfClosePrices,
  symbols: readonly string[],
  locale: Locale,
): DerivationWarning[] {
  const warnings: DerivationWarning[] = [];
  if (!pricing.snapshot) {
    warnings.push({
      code: "no_snapshot",
      severity: "warning",
      date: asOf,
      message: t(locale, "portfolioDerive.noSnapshot", { asOf }),
    });
  } else {
    const covered = new Set(pricing.snapshot.symbols);
    const uncovered = symbols.filter((symbol) => !covered.has(symbol));
    if (uncovered.length > 0) {
      warnings.push({
        code: "uncovered_symbol",
        severity: "warning",
        date: asOf,
        message: t(locale, "portfolioDerive.uncoveredSymbols", {
          asOf,
          universeHash: pricing.snapshot.universeHash,
          symbols: uncovered.join(", "),
        }),
      });
    }
  }
  if (pricing.lateIngested > 0) {
    warnings.push({
      code: "late_ingested",
      severity: "warning",
      date: asOf,
      message: t(locale, "portfolioDerive.lateIngested", {
        count: pricing.lateIngested,
        asOf,
      }),
    });
  }
  return warnings;
}

/** The `note` segment that records which price read produced the marks. */
function pricingNote(
  pricing: "latest" | "asof",
  explicitPrices: boolean,
  evidence: AsOfClosePrices | null,
): string {
  if (explicitPrices) return `pricing=${pricing} (explicit prices; PIT not evaluated)`;
  if (pricing === "latest" || !evidence) return `pricing=${pricing}`;
  const frozen = evidence.snapshot
    ? `data_snapshot=${evidence.snapshot.asOf}#${evidence.snapshot.universeHash.slice(0, 12)}`
    : "data_snapshot=none";
  return `pricing=asof; ${frozen}; lateIngested=${evidence.lateIngested}`;
}

/* -------------------------------------------------------------------------- */
/* Service                                                                     */
/* -------------------------------------------------------------------------- */

/** Book-name prefix; one snapshot series per paper account. */
export const PAPER_PORTFOLIO_PREFIX = "paper:";

/** The book name a paper account derives into by default. */
export function paperPortfolioName(accountId: string): string {
  return `${PAPER_PORTFOLIO_PREFIX}${accountId}`;
}

/** How the marks are read from the store when none are supplied. */
export type PricingMode = "latest" | "asof";

export interface DeriveAndSavePortfolioOptions {
  /** Trading day to reconstruct (`YYYY-MM-DD`); defaults to today (UTC). */
  asOf?: string;
  /**
   * Mark prices; omitted means "read from the store" according to `pricing`.
   * Explicit marks are used as given, so no point-in-time evidence is gathered.
   */
  prices?: ReadonlyMap<string, number>;
  /** Book name override; defaults to `paper:<accountId>`. */
  name?: string;
  /**
   * `"asof"` (default) marks at the newest close that had arrived by the as-of
   * cut-off and reports the PIT evidence; `"latest"` keeps the older
   * "newest bar at or before asOf, regardless of ingest time" mark for
   * comparison. See the module docs.
   */
  pricing?: PricingMode;
}

export interface DeriveAndSavePortfolioResult {
  /** The stored row (`created: false` means an existing day was replaced). */
  snapshot: PortfolioSnapshot;
  created: boolean;
  /** The full derivation, including `null`s the snapshot cannot carry. */
  derived: DerivedPositions;
  /**
   * The fill-replay warnings (`derived.warnings`) followed by the pricing
   * evidence warnings of an as-of run (`no_snapshot`, `uncovered_symbol`,
   * `late_ingested`).
   */
  warnings: DerivationWarning[];
  /** Which price read produced the marks. */
  pricing: PricingMode;
  /** Point-in-time evidence; present only when the as-of store read ran. */
  pit?: PortfolioPit;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Page size used to read the whole fill ledger. */
const FILL_PAGE = 5_000;
/** Refuse absurd ledgers instead of silently deriving from a truncated slice. */
const MAX_FILLS = 200_000;

/** Today as a canonical UTC trading day (`YYYY-MM-DD`). */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function assertAsOf(value: string): void {
  if (!ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw badRequest(`asOf must be a calendar date (YYYY-MM-DD), received "${value}"`);
  }
}

/** Reads every fill up to `asOf`, oldest first, paging so none are truncated. */
async function listAllFills(db: Db, accountId: string, asOf: string): Promise<PaperFill[]> {
  const fills: PaperFill[] = [];
  for (let offset = 0; ; offset += FILL_PAGE) {
    const page = await listPaperFills(db, accountId, { to: asOf, limit: FILL_PAGE, offset });
    fills.push(...page);
    if (page.length < FILL_PAGE) return fills;
    if (fills.length >= MAX_FILLS) {
      throw badRequest(
        `Paper account ${accountId} has more than ${MAX_FILLS} fills up to ${asOf}; derive a narrower asOf range`,
      );
    }
  }
}

/**
 * Derives an account's book at `asOf` and upserts it as a portfolio snapshot.
 *
 * Errors are typed so the HTTP layer can answer without a 500:
 * - unknown account → 404 ({@link notFound});
 * - no fills up to `asOf`, non-positive initial capital, or a fill ledger that
 *   spends more cash than the account started with → 400 ({@link badRequest}).
 *
 * The write is keyed by `(asOf, name)`, so re-running the same day replaces that
 * day in place (`created: false`) instead of appending a duplicate.
 *
 * Marks default to the point-in-time read (`pricing: "asof"`): the newest close
 * that had arrived by the cut-off, with `pit` reporting the day's snapshot and
 * late-ingest count and `warnings` naming the run non-PIT when either fails the
 * {@link isPointInTime} rule. `pricing: "latest"` keeps the pre-PIT mark for
 * comparison and returns no `pit`.
 *
 * `locale` only selects the language of the *pricing-evidence* warnings (the
 * fill-replay warnings are structured `code` + English diagnostic text); the
 * persisted snapshot `note` stays English provenance, because it is stored data.
 */
export async function deriveAndSavePortfolio(
  db: Db,
  accountId: string,
  options: DeriveAndSavePortfolioOptions = {},
  locale: Locale = "zh",
): Promise<DeriveAndSavePortfolioResult> {
  const account = await getPaperAccount(db, accountId);
  if (!account) throw notFound(`Paper account ${accountId} not found`);
  if (!isPositiveFinite(account.initialCapital)) {
    throw badRequest(
      `Paper account ${accountId} has an invalid initial capital (${account.initialCapital}); a book needs a positive baseline`,
    );
  }

  const asOf = options.asOf ?? todayUtc();
  assertAsOf(asOf);

  const fills = await listAllFills(db, accountId, asOf);
  if (fills.length === 0) {
    throw badRequest(`Paper account ${accountId} has no fills up to ${asOf}; nothing to derive`);
  }

  // The marks are needed for exactly the names the ledger traded; resolving them
  // up front keeps the derivation itself pure. Only the as-of read gathers
  // point-in-time evidence; explicit marks and the "latest" read do not.
  const symbols = [...new Set(fills.map((fill) => normalizeSymbol(fill.symbol)))];
  const pricing: PricingMode = options.pricing ?? "asof";
  let prices: ReadonlyMap<string, number>;
  let evidence: AsOfClosePrices | null = null;
  let evidenceWarnings: DerivationWarning[] = [];
  if (options.prices) {
    prices = options.prices;
  } else if (pricing === "latest") {
    prices = await loadLatestClosePrices(db, symbols, asOf);
  } else {
    evidence = await loadAsOfClosePrices(db, { symbols, asOf });
    prices = evidence.prices;
    evidenceWarnings = pricingWarnings(asOf, evidence, symbols, locale);
  }
  const derived = derivePositions({ fills, prices, initialCapital: account.initialCapital });

  if (derived.cash < 0) {
    throw badRequest(
      `Derived cash is negative (${derived.cash.toFixed(2)}): the fills spend more than the account's ${account.initialCapital} initial capital`,
    );
  }
  if (derived.nav < 0) {
    throw badRequest(
      `Derived NAV is negative (${derived.nav.toFixed(2)}); the fill ledger is inconsistent`,
    );
  }

  // Unknown values are omitted, never written as 0: a weight of 0 would read as
  // "the book deliberately holds nothing" rather than "no mark price".
  const positions: PortfolioPositionWrite[] = derived.positions.map((position) => ({
    symbol: position.symbol,
    shares: position.shares,
    ...(position.marketValue === null ? {} : { marketValue: position.marketValue }),
    ...(position.weight === null ? {} : { weight: position.weight }),
  }));

  const name = options.name?.trim() || paperPortfolioName(accountId);
  const warnings = [...derived.warnings, ...evidenceWarnings];
  const warningSummary =
    warnings.length === 0
      ? "no warnings"
      : `${warnings.length} warning(s): ${warnings.map((warning) => warning.code).join(", ")}`;
  const note = `derived from ${fills.length} paper fills as of ${asOf} (${derived.positions.length} open positions, ${warningSummary}); ${pricingNote(pricing, options.prices !== undefined, evidence)}`;

  const { snapshot, created } = await upsertPortfolioSnapshot(db, {
    asOf,
    name,
    nav: derived.nav,
    cash: derived.cash,
    positions,
    note: note.length > 2_000 ? note.slice(0, 2_000) : note,
  });

  const pit: PortfolioPit | undefined = evidence
    ? { asOf, snapshot: evidence.snapshot !== null, lateIngested: evidence.lateIngested }
    : undefined;

  return { snapshot, created, derived, warnings, pricing, ...(pit ? { pit } : {}) };
}
