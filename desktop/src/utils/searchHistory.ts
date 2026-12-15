import { useMemo, useSyncExternalStore } from "react";
import { getServerItem, serverStateStatus, setServerItem, subscribeServerState } from "./serverState";

/** Shared through the server, so a search made on one device is offered on every other. */
const SEARCH_HISTORY_KEY = "ambra.search-history.v1";
const LIMIT = 30;

function parse(raw: string | null): string[] {
  try {
    const saved: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(saved) ? saved.filter((query): query is string => typeof query === "string" && query.trim() !== "") : [];
  } catch {
    return [];
  }
}

const same = (left: string, right: string) => left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;

function save(change: (history: string[]) => string[]) {
  // Before the server answers there is nothing to add to; the search just isn't remembered.
  if (!serverStateStatus().ready) return;
  try {
    setServerItem(SEARCH_HISTORY_KEY, JSON.stringify(change(parse(getServerItem(SEARCH_HISTORY_KEY))).slice(0, LIMIT)));
  } catch (error) {
    console.warn("Could not save search history:", error);
  }
}

/** Puts a search first, in the spelling last typed. */
export function rememberSearch(query: string) {
  const trimmed = query.trim();
  if (trimmed) save(history => [trimmed, ...history.filter(saved => !same(saved, trimmed))]);
}

export function forgetSearch(query: string) {
  save(history => history.filter(saved => saved !== query));
}

export function useSearchHistory() {
  const raw = useSyncExternalStore(subscribeServerState, () => getServerItem(SEARCH_HISTORY_KEY));
  return useMemo(() => parse(raw), [raw]);
}
