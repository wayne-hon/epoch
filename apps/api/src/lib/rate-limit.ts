/**
 * Fixed-window, in-process rate limiter.
 *
 * Deliberately small: it protects expensive anonymous compute endpoints from a
 * single caller. A production deployment should also rate-limit at the edge,
 * because per-process counters do not compose across replicas.
 */
export interface RateWindow {
  limit: number;
  windowMs: number;
}

export interface RateDecision {
  allowed: boolean;
  retryAfterMs: number;
  remaining: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket[]>();
  private lastSweep = 0;

  constructor(private readonly windows: readonly RateWindow[]) {}

  check(key: string, now = Date.now()): RateDecision {
    this.sweep(now);
    const buckets = this.buckets.get(key) ?? this.windows.map(() => ({ count: 0, resetAt: 0 }));
    let allowed = true;
    let retryAfterMs = 0;
    let remaining = Number.POSITIVE_INFINITY;

    for (let index = 0; index < this.windows.length; index += 1) {
      const window = this.windows[index];
      const bucket = buckets[index];
      if (!window || !bucket) continue;
      if (now >= bucket.resetAt) {
        bucket.count = 0;
        bucket.resetAt = now + window.windowMs;
      }
      bucket.count += 1;
      if (bucket.count > window.limit) {
        allowed = false;
        retryAfterMs = Math.max(retryAfterMs, bucket.resetAt - now);
      } else {
        remaining = Math.min(remaining, window.limit - bucket.count);
      }
    }

    this.buckets.set(key, buckets);
    return {
      allowed,
      retryAfterMs,
      remaining: Number.isFinite(remaining) ? remaining : 0,
    };
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [key, buckets] of this.buckets) {
      if (buckets.every((bucket) => now >= bucket.resetAt)) this.buckets.delete(key);
    }
  }
}

/** Cheap client identity: edge proxy header first, then a shared bucket. */
export function clientKey(headers: Headers): string {
  return (
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() || headers.get("x-real-ip") || "local"
  );
}

export const VALIDATION_LIMITS: readonly RateWindow[] = [
  { limit: 5, windowMs: 60_000 },
  { limit: 30, windowMs: 3_600_000 },
];
