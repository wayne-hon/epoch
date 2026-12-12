/** Shanghai exchange clock, fixed UTC+8 (same convention as jobs and the sampler). */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1_000;

export type AuctionLivePhase = "open" | "close";

/**
 * 实时竞价窗口（含撮合落定后的短暂余量）：
 * - 开盘：09:15–09:31（09:25 撮合后仍可拿到匹配结果）；
 * - 收盘：15:00–15:06。
 *
 * 窗口内分时接口直接向厂商拉**最新逐笔**，不等待 09:31/15:01 的留痕任务，因此
 * 左栏竞价在盘中就是实时的（分时自身每 15s 轮询一次）。
 */
export function auctionLivePhaseAt(now: Date): AuctionLivePhase | null {
  const local = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  const weekday = local.getUTCDay();
  if (weekday === 0 || weekday === 6) return null;
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (minute >= 9 * 60 + 15 && minute <= 9 * 60 + 31) return "open";
  if (minute >= 15 * 60 && minute <= 15 * 60 + 6) return "close";
  return null;
}

/** `YYYY-MM-DD` in the exchange's fixed +08:00 clock. */
export function shanghaiDateString(now: Date): string {
  const local = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, "0")}-${String(
    local.getUTCDate(),
  ).padStart(2, "0")}`;
}
