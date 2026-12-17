/** Shanghai exchange clock, fixed UTC+8 (same convention as jobs and the sampler). */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1_000;

export type AuctionLivePhase = "open" | "close";

/**
 * 仅在撮合后尝试读取确认结果。逐笔可能延迟，轮询不保证新鲜度。
 * - 开盘：09:25–09:31；
 * - 收盘：15:00–15:06。
 */
export function auctionLivePhaseAt(now: Date): AuctionLivePhase | null {
  const local = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  const weekday = local.getUTCDay();
  if (weekday === 0 || weekday === 6) return null;
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (minute >= 9 * 60 + 25 && minute <= 9 * 60 + 31) return "open";
  if (minute >= 15 * 60 && minute <= 15 * 60 + 6) return "close";
  return null;
}

export function validAuctionMatch(
  date: string,
  time: string | undefined,
  phase: AuctionLivePhase,
  now: Date,
) {
  return (
    date === shanghaiDateString(now) &&
    !!time &&
    (phase === "open" ? /^09:25:[0-5]\d$/ : /^15:00:[0-5]\d$/).test(time) &&
    Date.parse(`${date}T${time}+08:00`) <= now.getTime()
  );
}

/** `YYYY-MM-DD` in the exchange's fixed +08:00 clock. */
export function shanghaiDateString(now: Date): string {
  const local = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, "0")}-${String(
    local.getUTCDate(),
  ).padStart(2, "0")}`;
}
