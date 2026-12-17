import { toBiyingPoolSymbol } from "./endpoints/equity.pools-biying";

export const BROKER_BOOK_ID = "cn.equity.by_245";
export const BROKER_BOOK_LIMIT = 12000;
export function brokerOpening(rows: unknown[], date: string, receivedAt: number) {
  const start = Date.parse(`${date}T09:25:00+08:00`);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(receivedAt) ||
    receivedAt < start ||
    receivedAt >= start + 300000
  )
    throw Error("Not a preopen snapshot");
  const seen = new Set<string>();
  const conflicts = new Set<string>();
  const quotes = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.dm !== "string" || !/^(?:6\d{5}|(?:00|30)\d{4}|920\d{3})$/.test(r.dm)) continue;
    const symbol = toBiyingPoolSymbol(r.dm);
    if (!symbol) continue;
    if (seen.has(symbol)) conflicts.add(symbol);
    seen.add(symbol);
    const clock = String(r.t);
    if (!clock.startsWith(`${date} 09:25:`) || !/^\d{4}-\d\d-\d\d 09:25:[0-5]\d$/.test(clock))
      continue;
    const time = `${clock.replace(" ", "T")}+08:00`;
    if (Date.parse(time) > receivedAt) continue;
    const price = Number(r.p),
      prevClose = Number(r.yc),
      volume = Number(r.pv),
      amount = Number(r.cje);
    if (
      ![price, prevClose, volume, amount].every((n) => Number.isFinite(n) && n > 0) ||
      !Number.isSafeInteger(volume) ||
      [r.o, r.h, r.l].some((v) => Number(v) !== price)
    )
      continue;
    if (Math.abs(volume * price - amount) > Math.max(101, amount * 0.001)) continue;
    quotes.push({ symbol, time, price, prevClose, volume, amount });
  }
  return { source: BROKER_BOOK_ID, quotes: quotes.filter((q) => !conflicts.has(q.symbol)) };
}
