import { WatchlistPageSkeleton } from "@/components/watchlist/loading";

/**
 * Route-level loading boundary: the same skeleton the in-page data boundary
 * uses, so navigating to /watchlist never flashes an empty white frame.
 */
export default function Loading() {
  return (
    <div className="p-1.5">
      <WatchlistPageSkeleton />
    </div>
  );
}
