import { readFileSync } from "node:fs";

/**
 * Metadata catalog imported from AKShare's published wheel (see
 * `scripts/import-akshare-catalog.mjs`).
 *
 * This is **search only**: an entry describes an upstream interface that we have
 * not necessarily implemented or verified. Executable interfaces live in the
 * endpoint registry, and only those can be run. Keeping the two separate is what
 * stops "it is in the catalog" from being mistaken for "it works".
 */
export interface CatalogEntry {
  id: string;
  title: string;
  category: string;
  sourceUrl: string;
  module: string;
  params: Array<{ name: string; description: string; type: string | null }>;
}

export interface CatalogQuery {
  /** Case-insensitive substring match over id, title and params. */
  q?: string;
  category?: string;
  limit?: number;
}

export interface CatalogStats {
  total: number;
  byCategory: Record<string, number>;
  source: string;
  version: string;
  generatedAt: string;
}

interface CatalogSnapshot {
  source: string;
  version: string;
  generatedAt: string;
  total: number;
  byCategory: Record<string, number>;
  entries: CatalogEntry[];
}

let snapshot: CatalogSnapshot | null = null;

function load(): CatalogSnapshot {
  if (snapshot !== null) return snapshot;
  const raw = readFileSync(new URL("./akshare-catalog.json", import.meta.url), "utf8");
  snapshot = JSON.parse(raw) as CatalogSnapshot;
  return snapshot;
}

function matches(entry: CatalogEntry, needle: string): boolean {
  if (entry.id.includes(needle) || entry.title.toLowerCase().includes(needle)) return true;
  return entry.params.some(
    (param) =>
      param.name.toLowerCase().includes(needle) || param.description.toLowerCase().includes(needle),
  );
}

/** Searches the imported catalog. Never throws on an empty/unknown query. */
export function searchCatalog(query: CatalogQuery = {}): CatalogEntry[] {
  const { entries } = load();
  const needle = (query.q ?? "").trim().toLowerCase();
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
  const results: CatalogEntry[] = [];
  for (const entry of entries) {
    if (query.category !== undefined && entry.category !== query.category) continue;
    if (needle !== "" && !matches(entry, needle)) continue;
    results.push(entry);
    if (results.length >= limit) break;
  }
  return results;
}

export function getCatalogEntry(id: string): CatalogEntry | null {
  return load().entries.find((entry) => entry.id === id) ?? null;
}

export function catalogStats(): CatalogStats {
  const { source, version, generatedAt, total, byCategory } = load();
  return { source, version, generatedAt, total, byCategory };
}
