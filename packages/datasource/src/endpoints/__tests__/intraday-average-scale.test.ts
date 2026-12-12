import { describe, expect, it } from "vitest";
import { sanitiseAveragePrice } from "../equity.intraday-today";

/**
 * Regression guard for the negative-axis bug (2026-12-07).
 *
 * `688146.SH` came back from the vendor with a running average 100x too small
 * (price 178.12, average 1.781). Plotted on the same scale, that single point
 * dragged the price axis down to zero and painted a negative range.
 */
describe("sanitiseAveragePrice", () => {
  it("keeps an average that is on the price's scale", () => {
    expect(sanitiseAveragePrice(178.1, 178.12)).toBe(178.1);
    expect(sanitiseAveragePrice(1477.02, 1513)).toBe(1477.02);
  });

  it("rescales the vendor's 100x unit slip instead of dropping it", () => {
    expect(sanitiseAveragePrice(1.781, 178.12)).toBe(178.1);
    expect(sanitiseAveragePrice(15.13, 1513)).toBe(1513);
  });

  it("drops an average that is still implausible after rescaling", () => {
    // 1.7 against a 1781 price is not a 100x slip: it stays unusable.
    expect(sanitiseAveragePrice(1.7, 1781.2)).toBeUndefined();
    expect(sanitiseAveragePrice(5000, 10)).toBeUndefined();
    expect(sanitiseAveragePrice(0.5, 100)).toBeUndefined();
  });

  it("drops a missing or non-positive pair", () => {
    expect(sanitiseAveragePrice(undefined, 10)).toBeUndefined();
    expect(sanitiseAveragePrice(0, 10)).toBeUndefined();
    expect(sanitiseAveragePrice(-3, 10)).toBeUndefined();
    expect(sanitiseAveragePrice(10, undefined)).toBeUndefined();
    expect(sanitiseAveragePrice(10, 0)).toBeUndefined();
  });
});
