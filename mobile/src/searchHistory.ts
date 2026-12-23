import { useSyncExternalStore } from "react";
import { SEARCH_HISTORY_KEY, parseSearches, withSearch, withoutSearch } from "../../desktop/src/utils/searchHistoryList";
import { editState, refreshState, stateValue } from "./sharedState";

/** Recent searches, shared with desktop through the server (`desktop/src/utils/searchHistory.ts`). */
let history: string[] = [];
const listeners = new Set<() => void>();

function publish(next: string[]) {
  history = next;
  for (const listener of listeners) listener();
}

/** Out of the server's reach, what was last shown stays. */
export async function loadSearchHistory() {
  try { publish(parseSearches(stateValue(await refreshState(), SEARCH_HISTORY_KEY))); } catch { /* shown again next time */ }
}

/** Shown at once; a change the server didn't take is undone by reading its list again. */
function change(next: (saved: string[]) => string[]) {
  publish(next(history));
  editState(SEARCH_HISTORY_KEY, raw => JSON.stringify(next(parseSearches(raw)))).catch(loadSearchHistory);
}

export function rememberSearch(query: string) {
  const trimmed = query.trim();
  if (trimmed && history[0] !== trimmed) change(saved => withSearch(saved, trimmed));
}

export const forgetSearch = (query: string) => change(saved => withoutSearch(saved, query));

export const useSearchHistory = () => useSyncExternalStore(
  listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  () => history,
);
