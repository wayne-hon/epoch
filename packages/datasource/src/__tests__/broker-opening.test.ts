import { expect, it } from "vitest";
import { BROKER_BOOK_ID, BROKER_BOOK_LIMIT, brokerOpening } from "../broker-opening";
import { builtinEndpoints } from "../endpoints";

const date = "2026-12-17";
const at = Date.parse(`${date}T09:28:08+08:00`);
const print = {
  dm: "600519",
  t: `${date} 09:25:01`,
  o: 1508,
  h: 1508,
  l: 1508,
  p: 1508,
  yc: 1514.02,
  pv: 21158,
  v: 212,
  cje: 31906300,
};
it("permits a full broker snapshot only for the dedicated bulk product", () => {
  const e = builtinEndpoints.find((e) => e.id === BROKER_BOOK_ID)!;
  expect(e.params.safeParse({ limit: BROKER_BOOK_LIMIT }).success).toBe(true);
  expect(e.params.safeParse({ limit: BROKER_BOOK_LIMIT + 1 }).success).toBe(false);
  expect(
    builtinEndpoints
      .find((e) => e.id === "cn.equity.by_34")!
      .params.safeParse({ limit: 8000, symbol: "000001.SZ" }).success,
  ).toBe(false);
});
it("keeps actual shares, not rounded lots, and checks the observation window and traded notional", () => {
  expect(brokerOpening([print], date, at).quotes).toMatchObject([
    { symbol: "600519.SH", volume: 21158, amount: 31906300, price: 1508 },
  ]);
  for (const override of [
    { pv: 0 },
    { pv: 21200 },
    { h: 1509 },
    { dm: "510300" },
    { t: `${date} 09:24:59` },
    { t: `${date} 09:26:01` },
    { t: "2026-12-16 09:25:01" },
    { cje: 1 },
  ])
    expect(brokerOpening([{ ...print, ...override }], date, at).quotes).toHaveLength(0);
  expect(brokerOpening([print, print], date, at).quotes).toHaveLength(0);
  expect(() => brokerOpening([print], date, Date.parse(`${date}T09:30:00+08:00`))).toThrow();
});
