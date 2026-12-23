/** The recent searches as saved for every device: desktop's and the phone's stores share these. */
export const SEARCH_HISTORY_KEY = "ambra.search-history.v1";
const LIMIT = 30;

export function parseSearches(raw: string | null): string[] {
  try {
    const saved: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(saved) ? saved.filter((query): query is string => typeof query === "string" && query.trim() !== "") : [];
  } catch {
    return [];
  }
}

const same = (left: string, right: string) => left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;

/** Puts a search first, in the spelling last typed. */
export function withSearch(history: string[], query: string): string[] {
  const trimmed = query.trim();
  return trimmed ? [trimmed, ...history.filter(saved => !same(saved, trimmed))].slice(0, LIMIT) : history;
}

export const withoutSearch = (history: string[], query: string) => history.filter(saved => saved !== query);
