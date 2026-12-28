import { IconButton } from "../design-system/IconButton";
import "./SearchBar.css";
import { isUnmodifiedKey } from "../utils/keyboard";
import type { SearchProvider, StreamingProvider } from "../api/server";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { SearchServices, type SearchService } from "./SearchServices";
import { moveMenuFocus } from "../design-system/menuNavigation";
import { useProviders } from "../hooks/useServiceAvailability";
import { motion } from "../utils/motion";
import { musicProviderName } from "../utils/musicProviderName";
import { providerIcon } from "./ProviderIcon";
import { reducedMotion } from "../utils/reducedMotion";
import { lowGraphics } from "../utils/graphicsTier";
import { forgetSearch, rememberSearch, useSearchHistory } from "../utils/searchHistory";

const searchIcon = "/search.svg";

/** Asks the bar to expand and take focus: "select" picks the whole query, "end" types on after it. */
export type SearchFocusRequest = { id: number; caret: "select" | "end" };

type SearchBarProps = {
  query: string;
  onQueryChange: (query: string) => void;
  provider: SearchProvider;
  providers: StreamingProvider[];
  onProviderChange: (provider: SearchProvider) => void;
  onConfirm: () => void;
  focusRequest: SearchFocusRequest | null;
  /** Hidden on pages without search unless the user summons it. */
  away?: "page" | "dismissed";
  /** Summoned onto a page without search. */
  summoned?: boolean;
  /** Focus left the bar for somewhere else on the page. */
  onLeave?: () => void;
  /** Over the open player, where the screen spans the window; the bar glides when this changes. */
  overPlayer?: boolean;
};

export function SearchBar({
  query,
  onQueryChange,
  provider,
  providers,
  onProviderChange,
  onConfirm,
  focusRequest,
  away,
  summoned = false,
  onLeave,
  overPlayer = false,
}: SearchBarProps) {
  const [searchExpanded, setSearchExpanded] = useState(Boolean(query));
  const input = useRef<HTMLInputElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  // Where the bar stood before the player opened or closed, read before the screen resizes under it.
  const placedFor = useRef(overPlayer);
  const glideFrom = useRef<number | null>(null);
  if (placedFor.current !== overPlayer) {
    placedFor.current = overPlayer;
    const box = bar.current;
    glideFrom.current = box && !box.hasAttribute("data-away") ? box.getBoundingClientRect().left : null;
  }
  useLayoutEffect(() => {
    const from = glideFrom.current;
    glideFrom.current = null;
    const box = bar.current;
    if (from === null || !box || reducedMotion() || lowGraphics()) return;
    // After the whole commit, before paint: the playback sidebar mounts later in the tree and sets its width then.
    queueMicrotask(() => {
      if (box.hasAttribute("data-away")) return;
      const distance = from - box.getBoundingClientRect().left;
      if (Math.abs(distance) < 1) return;
      // The screen clips its overflow, and the glide starts over the sidebar beside it.
      const screen = box.parentElement;
      screen?.style.setProperty("overflow", "visible");
      const path = { translate: [`${distance}px 0`, "0 0"] };
      const glide = box.animate(path, motion.smooth);
      // The sidebar that pushed the bar over slides in with it, edge to edge.
      if (!overPlayer) for (const follower of document.querySelectorAll("#playbackSidebar, .appScrollbar"))
        follower.animate(path, motion.smooth);
      glide.finished.catch(() => {}).finally(() => {
        if (!box.getAnimations().some(animation => animation !== glide && animation.playState === "running"))
          screen?.style.removeProperty("overflow");
      });
    });
  }, [overPlayer]);
  const pendingFocus = useRef<SearchFocusRequest["caret"] | null>(null);

  // Keep history open when keyboard focus moves from the field into the list.
  const history = useSearchHistory();
  const [historyFocus, setHistoryFocus] = useState(false);
  const historyList = useRef<HTMLDivElement>(null);
  const [choosingService, setChoosingService] = useState(false);
  const servicesOpen = choosingService && away === undefined;
  const historyOpen = searchExpanded && historyFocus && !servicesOpen && !query && history.length > 0 && away === undefined;
  const pickSearch = (entry: string) => {
    input.current?.focus();
    onQueryChange(entry);
  };

  useEffect(() => {
    if (query) setSearchExpanded(true);
    else if (document.activeElement !== input.current) setSearchExpanded(false);
  }, [query]);

  // Focuses once the input exists, which on a collapsed bar is after it expands.
  const focusPending = () => {
    const field = input.current;
    const caret = pendingFocus.current;
    if (!field || !caret) return;
    pendingFocus.current = null;
    field.focus();
    if (caret === "select") field.select();
    else field.setSelectionRange(field.value.length, field.value.length);
  };
  useLayoutEffect(focusPending, [searchExpanded]);
  useLayoutEffect(() => {
    if (!focusRequest) return;
    pendingFocus.current = focusRequest.caret;
    if (input.current) {
      focusPending();
      return;
    }
    setSearchExpanded(true);
  }, [focusRequest]);

  useProviders();
  const services: SearchService[] = [
    { value: "all", label: "All services", icon: "/routed-search.svg" },
    ...providers.map(value => ({ value, label: musicProviderName(value), icon: providerIcon(value) })),
  ];

  return (
    <div
      ref={bar}
      id="searchBar"
      className="uiSearch"
      role="search"
      data-away={away}
      data-summoned={summoned || undefined}
      data-services-open={servicesOpen || undefined}
      style={{ "--service-count": services.length } as CSSProperties}
      inert={away !== undefined}
      onFocus={(event) => setHistoryFocus(event.target === input.current || Boolean(historyList.current?.contains(event.target)))}
      onBlur={(event) => {
        const nextTarget = event.relatedTarget;
        if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
        setHistoryFocus(false);
        // Leaving the bar for the page keeps the search; the window losing focus doesn't.
        if (document.hasFocus()) rememberSearch(query);
        if (!query) setSearchExpanded(false);
        onLeave?.();
      }}
    >
      <div
        className="searchInputControl"
        data-expanded={searchExpanded ? "true" : undefined}
      >
        {searchExpanded ? (
          <>
            <img
              className="searchInputIcon"
              src={searchIcon}
              alt=""
              aria-hidden="true"
            />
            <input
              spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
              id="input"
              ref={input}
              type="search"
              value={query}
              onChange={(event) => {
                setChoosingService(false);
                onQueryChange(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (isUnmodifiedKey(event, "ArrowDown") && historyOpen) {
                  event.preventDefault();
                  historyList.current?.querySelector<HTMLButtonElement>(".searchHistoryQuery")?.focus();
                } else if (isUnmodifiedKey(event, "Enter")) {
                  event.preventDefault();
                  onConfirm();
                  event.currentTarget.blur();
                } else if (isUnmodifiedKey(event, "Escape")) {
                  event.preventDefault();
                  event.stopPropagation();
                  event.currentTarget.blur();
                }
              }}
              placeholder="Search..."
              aria-label="Search songs"
            />
            {query && (
              <IconButton
                className="searchClearButton"
                icon="/x.svg"
                label="Clear search"
                // Keeps focus in the field so typing carries on after clearing.
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => {
                  onQueryChange("");
                  input.current?.focus();
                }}
              />
            )}
          </>
        ) : (
          <button
            className="searchExpandButton"
            type="button"
            aria-label="Search songs"
            data-tooltip="Search"
            onClick={() => {
              pendingFocus.current = "end";
              setSearchExpanded(true);
            }}
          >
            <img src={searchIcon} alt="" aria-hidden="true" />
          </button>
        )}
      </div>
      <SearchServices value={provider} services={services} open={servicesOpen}
        onOpenChange={setChoosingService} onChange={onProviderChange} />
      <div className="searchHistory" data-open={historyOpen || undefined} inert={!historyOpen}
        // Keeps focus in the field, so a click picks or removes a search and typing carries on.
        onPointerDown={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          const first = historyList.current?.querySelector(".searchHistoryQuery");
          if (isUnmodifiedKey(event, "Escape") || (isUnmodifiedKey(event, "ArrowUp") && event.target === first)) {
            event.preventDefault();
            event.stopPropagation();
            input.current?.focus();
          } else moveMenuFocus(event, ".searchHistoryQuery");
        }}>
        <div ref={historyList} className="searchHistoryList" role="list" aria-label="Recent searches">
          {history.map((entry, index) => (
            <div key={index} className="searchHistoryRow" role="listitem">
              <button className="searchHistoryQuery" type="button" tabIndex={-1} onClick={() => pickSearch(entry)}
                onKeyDown={(event) => {
                  if (!isUnmodifiedKey(event, "Delete") && !isUnmodifiedKey(event, "Backspace")) return;
                  event.preventDefault();
                  // Rows are keyed by place, so focus stays on this one as the next search moves into it;
                  // the last row goes, so focus steps back first.
                  if (index === history.length - 1) {
                    const rows = historyList.current?.querySelectorAll<HTMLButtonElement>(".searchHistoryQuery");
                    (rows?.[index - 1] ?? input.current)?.focus();
                  }
                  forgetSearch(entry);
                }}>
                {entry}
              </button>
              <IconButton className="searchHistoryForget" icon="/x.svg" label={`Remove ${entry} from recent searches`}
                tabIndex={-1} onClick={() => forgetSearch(entry)} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
