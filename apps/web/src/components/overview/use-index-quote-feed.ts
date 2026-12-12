"use client";

import { useQuery } from "@tanstack/react-query";
import { isBatchComplete, type LiveSession, type QuotesResponse, useLivePolling } from "@/lib/live";
import { indexQuotesQuery } from "@/lib/queries";
import { INDEX_QUOTE_INTERVAL_MS, INDEX_SYMBOLS } from "./live-indices";

/**
 * Realtime index feed for one market (`GET /api/v1/index/quotes`).
 *
 * One request answers the three registry indices, so the strip shares a single
 * cache entry between the dashboard and the cockpit. The hook only owns the
 * query and the degraded states; merging the payload over the overview rows
 * stays pure (`live-indices.ts`).
 *
 * Degradation is explicit rather than exceptional: `fallback` flips when the
 * route is not deployed (404 → `unavailable`), when the upstream returns a
 * partial batch, or when the market is not covered by the A-share route. The
 * caller then keeps polling `overviewQuery` — the strip renders those rows with
 * a grey 「缓存」 badge instead of claiming realtime.
 */
export interface IndexQuoteFeed {
  /** Wire envelope from the index-quote route; `undefined` before the first answer. */
  quotes: QuotesResponse | undefined;
  /** Every requested index came back with a usable quote. */
  realtime: boolean;
  /** The feed cannot carry the strip right now: the caller must poll the overview. */
  fallback: boolean;
  /** First index-quote read is still in flight. */
  pending: boolean;
  isFetching: boolean;
  session: LiveSession | null;
  refetch: () => void;
}

export function useIndexQuoteFeed(market = "cn"): IndexQuoteFeed {
  const polling = useLivePolling("index", market);
  // The index-quote route covers the A-share indices only; every other market
  // keeps the overview path (one tab switch must not fire a 400 every 2 s).
  const supported = market === "cn";
  const query = useQuery(
    indexQuotesQuery([...INDEX_SYMBOLS], {
      enabled: supported && polling.visible,
      // 2 s inside a live session; nothing at all when closed or tab hidden.
      refetchInterval: supported && polling.polling ? INDEX_QUOTE_INTERVAL_MS : false,
    }),
  );

  const data = query.data;
  const complete = data?.status === "ok" && isBatchComplete(data, INDEX_SYMBOLS);

  return {
    quotes: data,
    realtime: complete,
    // Pending is not a fallback: the overview read is already in flight next to
    // it, and flipping this early would make a healthy feed look degraded.
    fallback: !supported || (data !== undefined && !complete),
    pending: supported && query.isPending,
    isFetching: query.isFetching,
    session: polling.session,
    refetch: () => void query.refetch(),
  };
}
