/** Disabled observers can still expose a previous market's cached data. */
export function marketData<T>(supported: boolean, data: T) {
  return supported ? data : undefined;
}
export function activeDeskQueries(
  queries: readonly { isEnabled: boolean; isFetching: boolean; refetch: () => unknown }[],
) {
  const active = queries.filter((query) => query.isEnabled);
  return {
    fetching: active.some((query) => query.isFetching),
    refresh: () => {
      for (const query of active) if (!query.isFetching) void query.refetch();
    },
  };
}
