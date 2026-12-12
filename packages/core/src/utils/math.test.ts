import { describe, expect, it } from "vitest";
import { average, stdev, sum, variance } from "./math";

describe("math", () => {
  it("computes sums and averages", () => {
    expect(sum([])).toBe(0);
    expect(sum([1, 2, 3])).toBe(6);
    expect(average([])).toBe(0);
    expect(average([2, 4, 6])).toBe(4);
  });

  it("uses sample variance and standard deviation (n - 1)", () => {
    expect(variance([1, 2, 3, 4])).toBeCloseTo(1.6666667, 6);
    expect(stdev([1, 2, 3, 4])).toBeCloseTo(1.2909944, 6);
    // A single observation has no dispersion, not a division by zero.
    expect(variance([5])).toBe(0);
    expect(stdev([5])).toBe(0);
    expect(stdev([])).toBe(0);
  });

  it("keeps the population/sample distinction explicit", () => {
    const values = [2, 4, 4, 4, 5, 5, 7, 9];
    // Population variance is 4; the sample estimate is larger.
    expect(variance(values)).toBeCloseTo(4.5714286, 6);
    expect(stdev(values)).toBeCloseTo(2.1380899, 6);
  });
});
