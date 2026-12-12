"use client";

import { useCallback, useEffect, useState } from "react";
import {
  EMPTY_WATCHLIST_STATE,
  type LocalWatchlistState,
  parseLocalWatchlistState,
  WATCHLIST_STORAGE_KEY,
} from "./model";

/**
 * Local overlay state with `localStorage` persistence.
 *
 * The read happens in an effect (never during render) so the server HTML and the
 * first client paint are identical; `hydrated` tells the page when the overlay
 * has been applied, which is what lets it show the skeleton instead of flashing
 * the un-edited server order. A storage failure (private mode, quota) keeps the
 * state in memory and never breaks the page.
 */
export function useLocalWatchlist(): {
  state: LocalWatchlistState;
  hydrated: boolean;
  setState: (next: LocalWatchlistState) => void;
} {
  const [state, setStateState] = useState<LocalWatchlistState>(EMPTY_WATCHLIST_STATE);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    try {
      setStateState(parseLocalWatchlistState(window.localStorage.getItem(WATCHLIST_STORAGE_KEY)));
    } catch {
      setStateState(EMPTY_WATCHLIST_STATE);
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      window.localStorage.setItem(WATCHLIST_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // A blocked storage area is a valid environment; the edits stay in memory.
    }
  }, [state, hydrated]);

  const setState = useCallback((next: LocalWatchlistState) => setStateState(next), []);

  return { state, hydrated, setState };
}
