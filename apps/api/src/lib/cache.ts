interface Entry {
  value: unknown;
  expiresAt: number;
}

/**
 * In-process TTL cache.
 *
 * Deliberately tiny: the interface (`get`/`set`/`wrap`/`invalidate`) is the
 * contract, so swapping in Redis later is a one-file change. Market reads are
 * idempotent and tolerant of a few seconds of staleness, which makes them ideal
 * candidates for request coalescing.
 */
export class TtlCache {
  private store = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number): void {
    this.store.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  async wrap<T>(key: string, ttlMs: number, factory: () => Promise<T>): Promise<T> {
    const cached = this.get<T>(key);
    if (cached !== undefined) return cached;
    const value = await factory();
    this.set(key, value, ttlMs);
    return value;
  }

  /** Milliseconds until `key` expires; `undefined` when it is absent/expired. */
  remainingMs(key: string): number | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    const remaining = entry.expiresAt - this.now();
    if (remaining <= 0) {
      this.store.delete(key);
      return undefined;
    }
    return remaining;
  }

  invalidate(prefix?: string): void {
    if (!prefix) {
      this.store.clear();
      return;
    }
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) this.store.delete(key);
    }
  }
}

export const cacheKeys = {
  summaries: (market?: string) => `market:summaries:${market ?? "all"}`,
  featured: (market?: string) => `watchlist:featured:${market ?? "all"}`,
  /**
   * Live index quotes for the overview header. Short TTL: the vendor chain costs
   * 0.5–1.2s per index (the host governor serialises them), so without this cache
   * every dashboard load after the summary TTL expired paid ~4s again.
   */
  liveIndices: (market?: string) => `market:live-indices:${market ?? "all"}`,
} as const;
