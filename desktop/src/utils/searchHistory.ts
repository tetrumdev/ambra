import { useMemo, useSyncExternalStore } from "react";
import { getServerItem, serverStateStatus, setServerItem, subscribeServerState } from "./serverState";
import { SEARCH_HISTORY_KEY, parseSearches, withSearch, withoutSearch } from "./searchHistoryList";

/** Shared through the server, so a search made on one device is offered on every other. */
function save(change: (history: string[]) => string[]) {
  // Before the server answers there is nothing to add to; the search just isn't remembered.
  if (!serverStateStatus().ready) return;
  try {
    setServerItem(SEARCH_HISTORY_KEY, JSON.stringify(change(parseSearches(getServerItem(SEARCH_HISTORY_KEY)))));
  } catch (error) {
    console.warn("Could not save search history:", error);
  }
}

export function rememberSearch(query: string) {
  if (query.trim()) save(history => withSearch(history, query));
}

export function forgetSearch(query: string) {
  save(history => withoutSearch(history, query));
}

export function useSearchHistory() {
  const raw = useSyncExternalStore(subscribeServerState, () => getServerItem(SEARCH_HISTORY_KEY));
  return useMemo(() => parseSearches(raw), [raw]);
}
