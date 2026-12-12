import { describe, expect, it } from "vitest";
import { RateLimiter } from "./rate-limit";

describe("RateLimiter", () => {
  it("allows up to the window limit then rejects with a retry hint", () => {
    const limiter = new RateLimiter([{ limit: 2, windowMs: 1_000 }]);
    expect(limiter.check("a", 0).allowed).toBe(true);
    expect(limiter.check("a", 10).allowed).toBe(true);
    const blocked = limiter.check("a", 20);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
  });

  it("resets after the window and isolates keys", () => {
    const limiter = new RateLimiter([{ limit: 1, windowMs: 1_000 }]);
    expect(limiter.check("a", 0).allowed).toBe(true);
    expect(limiter.check("a", 500).allowed).toBe(false);
    expect(limiter.check("b", 500).allowed).toBe(true);
    expect(limiter.check("a", 1_001).allowed).toBe(true);
  });

  it("enforces the tightest of several windows", () => {
    const limiter = new RateLimiter([
      { limit: 2, windowMs: 1_000 },
      { limit: 3, windowMs: 60_000 },
    ]);
    expect(limiter.check("k", 0).allowed).toBe(true);
    expect(limiter.check("k", 1).allowed).toBe(true);
    expect(limiter.check("k", 2).allowed).toBe(false);
  });
});
