import { expect, it, vi } from "vitest";
import { activeDeskQueries, marketData } from "./desk-queries";

it.each([
  [true, false, 1, false],
  [true, true, 0, true],
  [false, true, 0, false],
  [false, false, 0, false],
] as const)("refresh enabled=%s, busy=%s", (isEnabled, isFetching, calls, busy) => {
  const refetch = vi.fn();
  const desk = activeDeskQueries([{ isEnabled, isFetching, refetch }]);
  desk.refresh();
  expect(refetch).toHaveBeenCalledTimes(calls);
  expect(desk.fetching).toBe(busy);
});
it("does not mix cached domestic quotes into another market", () => {
  const cached = { market: "cn" };
  expect(marketData(false, cached)).toBeUndefined();
  expect(marketData(true, cached)).toBe(cached);
});
