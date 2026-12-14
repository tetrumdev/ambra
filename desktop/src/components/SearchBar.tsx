import { IconButton } from "../design-system/IconButton";
import "./SearchBar.css";
import { isUnmodifiedKey } from "../utils/keyboard";
import type { SearchProvider, StreamingProvider } from "../api/server";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Dropdown } from "../design-system/Dropdown";

const providerNames: Record<SearchProvider, string> = {
  all: "All services",
  tidal: "Tidal",
  qobuz: "Qobuz",
  spotify: "Spotify",
};

const providerIcons: Record<SearchProvider, string> = {
  all: "/routed-search.svg",
  tidal: "/tidal.svg",
  qobuz: "/qobuz.svg",
  spotify: "/spotify.svg",
};

const searchIcon = "/search.svg";

/** How round the bend is where the service column leaves the bar. */
const BEND = 12;

/**
 * The bar's outline with the service column hanging from its right end, as one shape so the
 * column has no seam where it leaves the bar. The column is as wide as the bar is tall, and
 * its corners grow in with its drop, so at no drop the shape is the plain pill. `inset` pulls
 * the outline in, so a 1px stroke sits on the edge of the box.
 */
function searchShape(width: number, height: number, drop: number, inset: number) {
  const radius = height / 2 - inset;
  const left = inset, top = inset, right = width - inset, bottom = height - inset, foot = height + drop - inset;
  const column = right - 2 * radius;
  const corner = Math.min(radius, drop / 2), bend = Math.max(0, Math.min(BEND, drop / 2, column - left - radius));
  return `M${left + radius} ${top}H${right - radius}A${radius} ${radius} 0 0 1 ${right} ${top + radius}`
    + `V${foot - radius}A${radius} ${radius} 0 0 1 ${right - radius} ${foot}`
    + `H${column + corner}A${corner} ${corner} 0 0 1 ${column} ${foot - corner}`
    + `V${bottom + bend}A${bend} ${bend} 0 0 0 ${column - bend} ${bottom}`
    + `H${left + radius}A${radius} ${radius} 0 0 1 ${left} ${top + radius}A${radius} ${radius} 0 0 1 ${left + radius} ${top}Z`;
}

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
}: SearchBarProps) {
  const [searchExpanded, setSearchExpanded] = useState(Boolean(query));
  const input = useRef<HTMLInputElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const edge = useRef<SVGSVGElement>(null);
  // Redrawn whenever the bar or the service column changes size, every frame while either moves.
  useLayoutEffect(() => {
    const box = bar.current;
    const rail = box?.querySelector<HTMLElement>(".dropdownRail");
    if (!box || !rail || !surface.current || !edge.current) return;
    const fill = surface.current;
    const line = edge.current;
    const draw = () => {
      const width = box.offsetWidth;
      const height = box.offsetHeight;
      const drop = rail.getBoundingClientRect().height;
      for (const layer of [fill, line]) {
        layer.style.width = `${width}px`;
        layer.style.height = `${height + drop}px`;
      }
      fill.style.clipPath = `path("${searchShape(width, height, drop, 0)}")`;
      line.firstElementChild?.setAttribute("d", searchShape(width, height, drop, 0.5));
    };
    draw();
    const resized = new ResizeObserver(draw);
    resized.observe(box);
    resized.observe(rail);
    return () => resized.disconnect();
  }, []);
  const pendingFocus = useRef<SearchFocusRequest["caret"] | null>(null);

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

  const options: SearchProvider[] = ["all", ...providers];

  return (
    <div
      ref={bar}
      id="searchBar"
      className="uiSearch"
      role="search"
      data-away={away}
      data-summoned={summoned || undefined}
      inert={away !== undefined}
      onBlur={(event) => {
        const nextTarget = event.relatedTarget;
        if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
        if (!query) setSearchExpanded(false);
        onLeave?.();
      }}
    >
      <div ref={surface} className="searchSurface" aria-hidden="true" />
      <svg ref={edge} className="searchEdge" aria-hidden="true"><path /></svg>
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
              onChange={(event) => onQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (isUnmodifiedKey(event, "Enter")) {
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
      <Dropdown label="Search service" className="searchProviderControl" iconOnly value={provider} disabled={away !== undefined}
        options={options.map(value => ({ value, label: providerNames[value], icon: providerIcons[value] }))}
        onChange={onProviderChange} />
    </div>
  );
}
