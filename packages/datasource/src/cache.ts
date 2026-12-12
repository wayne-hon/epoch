/**
 * TTL cache with request coalescing, modelled on AKTools' `ResultCache` +
 * `InFlight` pair (they are one concept: "one upstream call per key at a time").
 *
 * The key is `endpoint id + stable params`, built by `endpointCacheKey`, so two
 * callers passing the same params in a different key order still share one
 * entry. Errors are never cached.
 */

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

export type CacheSource = "cache" | "inflight" | "upstream";

export interface CachedResult<T> {
  value: T;
  /** Where the value came from; `inflight` means it joined a pending call. */
  source: CacheSource;
}

export interface TtlCacheOptions {
  /** Injectable clock (ms since epoch); defaults to `Date.now`. */
  now?: () => number;
  /** Soft cap on entries; oldest insertion is evicted first. Defaults to 512. */
  maxEntries?: number;
}

export class TtlCache {
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(options: TtlCacheOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxEntries = Math.max(1, options.maxEntries ?? 512);
  }

  /** Cached value, or `undefined` when missing/expired. */
  get<T>(key: string): T | undefined {
    const entry = this.live(key);
    if (!entry) return undefined;
    // Re-insert on hit to keep the eviction order LRU-ish.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value as T;
  }

  /** Presence check that also treats cached `undefined` values as present. */
  has(key: string): boolean {
    return this.live(key) !== undefined;
  }

  set<T>(key: string, value: T, ttlMs: number): void {
    if (!(ttlMs > 0)) {
      this.entries.delete(key);
      return;
    }
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  /** Drop entries by key prefix, or everything when no prefix is given. */
  invalidate(prefix?: string): void {
    if (!prefix) {
      this.entries.clear();
      return;
    }
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }

  /** Live (non-expired) entry count. */
  get size(): number {
    const now = this.now();
    for (const [key, entry] of [...this.entries]) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
    return this.entries.size;
  }

  /**
   * Read through the cache, coalescing identical concurrent calls.
   *
   * `ttlMs <= 0` disables both caching and coalescing (a transient read should
   * not serialise behind a slow one). Rejections propagate to every waiter and
   * are not cached.
   */
  async fetch<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<CachedResult<T>> {
    if (ttlMs > 0) {
      // Single clock read: `has` + `get` could straddle an expiry boundary and
      // report a hit whose value was already evicted.
      const entry = this.live(key);
      if (entry) {
        this.entries.delete(key);
        this.entries.set(key, entry);
        return { value: entry.value as T, source: "cache" };
      }
    }

    const pending = this.inflight.get(key);
    if (pending) {
      return { value: (await pending) as T, source: "inflight" };
    }

    const promise = (async (): Promise<T> => {
      try {
        const value = await loader();
        if (ttlMs > 0) this.set(key, value, ttlMs);
        return value;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, promise);

    return { value: await promise, source: "upstream" };
  }

  private live(key: string): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
}

/** Cache key for one endpoint call: `id:{stable json of params}`. */
export function endpointCacheKey(id: string, params: unknown): string {
  return `${id}:${stableStringify(params)}`;
}

/**
 * Deterministic JSON: object keys are sorted, arrays keep their order.
 * Values JSON cannot represent (undefined, functions) collapse to `null`, which
 * matches what a query string round trip would produce.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const json = JSON.stringify(value);
    return json === undefined ? "null" : json;
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}
