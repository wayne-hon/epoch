import { biyingManifest, routeId } from "./endpoints/biying-manifest";

// Only rows with fixed release times can drive autonomous fetches. Other
// cadences describe the vendor, not a licence to poll an entire universe.
export const biyingFeeds = biyingManifest
  .filter((r) => r[4] !== "pro" && r[4] !== "enterprise")
  .map((r) => {
    const [doc, title, market, , , , rule] = r;
    const clock = /^(?:(sat|bars) )?(\d\d:\d\d)(?:-(\d\d:\d\d))?$/.exec(rule);
    if (!clock && !/^(live(:\d+)?|archive)$/.test(rule)) throw Error(`Invalid BY calendar #${doc}`);
    return {
      doc,
      title,
      market,
      id: routeId(r),
      rule,
      at: clock?.[2] ?? null,
      until: clock?.[3] ?? null,
      weekly: clock?.[1] === "sat",
      intraday: rule.startsWith("live") || rule.startsWith("bars"),
      seconds: rule.startsWith("live:") ? Number(rule.slice(5)) : null,
    };
  });
export type BiyingFeed = (typeof biyingFeeds)[number];
const fixed = new Map(biyingFeeds.filter((f) => f.at).map((f) => [f.id, f]));
const large = new Set(["cn.market.by_109", "cn.market.by_110"]);
export function isLargeFeed(id: string) {
  return large.has(id);
}
export const ordinaryTimeout = 20_000;
export function requestTimeout(id: string) {
  return isLargeFeed(id) ? 180_000 : ordinaryTimeout;
}
export function publicationTime(feed: BiyingFeed, date: string) {
  if (!feed.at) return null;
  const start = Date.parse(`${date}T00:00:00Z`);
  if (feed.weekly && new Date(start).getUTCDay() !== 6) return null;
  return Date.parse(`${date}T${feed.until ?? feed.at}:00+08:00`);
}
/** A new publication epoch must never reuse a prior response or in-flight promise. */
export function releaseKey(id: string, now: number) {
  const feed = fixed.get(id);
  if (!feed) return "";
  const [h, m] = (feed.until ?? feed.at!).split(":").map(Number);
  const shifted = now + 28_800_000 - (h! * 60 + m!) * 60_000;
  // 1970-01-03 was a Saturday.
  return (
    "@" +
    (feed.weekly
      ? Math.floor((shifted - 2 * 86400000) / 604800000)
      : Math.floor(shifted / 86400000))
  );
}

/** One stable label per official branch; do not group unrelated pools or tapes. */
export function documentForAttempt(id: string, p: Record<string, unknown>) {
  if (id === "cn.equity.pools_biying")
    return (
      { limit_up: 14, limit_down: 15, strong: 16, new: 17, broken: 18 } as Record<string, number>
    )[String(p.pool)];
  if (id === "cn.equity.ticks_biying") return p.date ? 302 : 56;
  if (id === "cn.equity.sectors_biying") return p.level === "detail" ? 290 : 289;
  if (/^cn\.equity\.(daily|weekly|monthly|yearly|minute_bars)_biying$/.test(id))
    return String(p.symbol).toUpperCase().endsWith(".BJ") ? 293 : 247;
  return docIds.get(id);
}
const docIds = new Map(biyingFeeds.map((f) => [f.id, f.doc]));
