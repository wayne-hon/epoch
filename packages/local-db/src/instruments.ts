/**
 * Mapping a pack symbol (`600519.SH`) onto the `instruments` row the edge needs.
 *
 * A pack carries bars and a symbol table, not instrument metadata, and the edge
 * must stay useful on first launch when the metadata bundle has not landed yet
 * (or when a pack introduces a symbol the bundle predates). So an install
 * creates a *minimal* instrument row for any symbol it does not know:
 * `name = symbol`, market/currency/exchange inferred from the suffix, equity
 * as the conservative asset class. Anything richer (sector, shares outstanding,
 * board) stays `NULL` until the metadata sync fills it in — and because the
 * insert is `ON CONFLICT (symbol) DO NOTHING`, that sync is never overwritten by
 * a later pack install.
 */

import type { DatabaseSync } from "node:sqlite";

/** Markets the edge can infer from a symbol suffix. */
export type LocalMarket = "cn" | "hk" | "us";

export interface InferredInstrument {
  market: LocalMarket;
  exchange: string;
  /** ISO-4217 currency code for the quote currency. */
  currency: string;
  /** Shares per lot, used when turning pack volumes (lots) back into shares. */
  lotSize: number;
}

/**
 * Suffix → market. Mainland exchanges are all CNY with 100-share lots; the
 * `.SS`/`.SZ` aliases are common in CSV exports and mapped to the canonical
 * exchange codes exactly as the main DB stores them for seeded instruments.
 */
const SUFFIX_RULES: Readonly<Record<string, InferredInstrument>> = {
  SH: { market: "cn", exchange: "SH", currency: "CNY", lotSize: 100 },
  SS: { market: "cn", exchange: "SH", currency: "CNY", lotSize: 100 },
  SZ: { market: "cn", exchange: "SZ", currency: "CNY", lotSize: 100 },
  BJ: { market: "cn", exchange: "BJ", currency: "CNY", lotSize: 100 },
  HK: { market: "hk", exchange: "HKEX", currency: "HKD", lotSize: 100 },
  US: { market: "us", exchange: "US", currency: "USD", lotSize: 1 },
};

/** Conservative fallback: unsuffixed or unknown symbols are treated as US-listed. */
const DEFAULT_RULE: InferredInstrument = {
  market: "us",
  exchange: "US",
  currency: "USD",
  lotSize: 1,
};

/** `600519.SH` → `{ market: "cn", exchange: "SH", currency: "CNY", lotSize: 100 }`. */
export function inferInstrument(symbol: string): InferredInstrument {
  const match = /\.([A-Za-z][A-Za-z0-9]*)$/.exec(symbol.trim());
  const suffix = match?.[1]?.toUpperCase();
  if (suffix !== undefined && Object.hasOwn(SUFFIX_RULES, suffix)) {
    return SUFFIX_RULES[suffix] as InferredInstrument;
  }
  return { ...DEFAULT_RULE };
}

/** Columns present on the `instruments` table of an already-initialised handle. */
export function instrumentColumns(db: DatabaseSync): Set<string> {
  const rows = db.prepare("PRAGMA table_info(instruments)").all() as { name?: string }[];
  return new Set(rows.map((row) => String(row.name)));
}
