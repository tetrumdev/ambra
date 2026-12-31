import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { hasOwnFieldMenu } from "../components/FieldMenu";
import { FILTERABLE } from "../components/PageElementFilter";
import { acceptsPlaybackShortcut, isTypingTarget, SIDEBAR_ROOT } from "../utils/keyboard";
import { actOnCursor, flashItem, installPointerCursor, moveCursor, moveSidebar } from "../utils/keyboardNav";
import { announceShortcut, matchesShortcut, matchingShortcut } from "../utils/shortcuts";
import { enterView } from "../utils/viewMotion";
import { useStableCallback } from "./useStableCallback";

/** Restores scroll and owns the interactions shared by the mounted workspace pages. */
export function usePageLayout(
  viewKey: string, isPlayerView: boolean, openQueue: () => void, queueShown: boolean,
  /** What the filter belongs to, where one view has several pages. */
  filterKey = viewKey,
) {
  const mainRef = useRef<HTMLElement>(null);
  const [activeScrollElement, setActiveScrollElement] =
    useState<HTMLDivElement | null>(null);
  const scrollPositionsRef = useRef(new Map<string, number>());
  const registeredScrollElementRef = useRef<HTMLDivElement | null>(null);
  const restoreScrollFrameRef = useRef<number | null>(null);
  // Each page scroller's position as of its last scroll event, so leaving a page reads no layout.
  const scrolledToRef = useRef(new WeakMap<HTMLElement, number>());

  const registerScrollElement = useCallback(
    (element: HTMLDivElement | null) => {
      if (restoreScrollFrameRef.current !== null) {
        cancelAnimationFrame(restoreScrollFrameRef.current);
        restoreScrollFrameRef.current = null;
      }

      if (element === null) {
        const registeredElement = registeredScrollElementRef.current;
        if (registeredElement) {
          scrollPositionsRef.current.set(
            viewKey,
            scrolledToRef.current.get(registeredElement) ?? 0,
          );
          registeredScrollElementRef.current = null;
        }
        setActiveScrollElement(null);
        return;
      }

      registeredScrollElementRef.current = element;
      const scrolledTo = scrolledToRef.current;
      if (!scrolledTo.has(element)) {
        scrolledTo.set(element, 0);
        element.addEventListener("scroll", () => scrolledTo.set(element, element.scrollTop), { passive: true });
      }
      const savedPosition = scrollPositionsRef.current.get(viewKey) ?? 0;
      setActiveScrollElement(element);
      // A page opening at the top is already there: writing scrollTop would lay the page out mid-commit.
      if (savedPosition === 0 && scrolledTo.get(element) === 0) return;
      element.scrollTop = savedPosition;
      scrolledTo.set(element, savedPosition);
      restoreScrollFrameRef.current = requestAnimationFrame(() => {
        if (registeredScrollElementRef.current === element) {
          element.scrollTop = savedPosition;
        }
        restoreScrollFrameRef.current = null;
      });
    },
    [viewKey],
  );

  useEffect(() => {
    const disableContextMenu = (event: MouseEvent) => {
      // A field keeps the system's own Cut, Copy and Paste where the app has none (FieldMenu.tsx).
      if (hasOwnFieldMenu() || !isTypingTarget(event.target)) event.preventDefault();
    };

    const disableNativeDrag = (event: DragEvent) => {
      event.preventDefault();
    };

    const verticalOnly = "#library, #search, #queue, .libraryView, .searchView, #queueList";
    // Only the page and the listed areas: other scrollers, such as the lyrics, scroll every frame,
    // and reading layout there forced a style pass over every lyric letter. This also covers drags:
    // a drag that scrolls one of them sideways fires a scroll event here before the frame paints.
    const resetScrolled = (event: Event) => {
      const target = event.target;
      if (target === document) document.scrollingElement?.scrollTo({ left: 0 });
      else if (target instanceof HTMLElement && target.matches(verticalOnly) && target.scrollLeft !== 0) target.scrollLeft = 0;
    };

    window.addEventListener("contextmenu", disableContextMenu, true);
    window.addEventListener("dragstart", disableNativeDrag, true);
    window.addEventListener("scroll", resetScrolled, true);
    return () => {
      window.removeEventListener("contextmenu", disableContextMenu, true);
      window.removeEventListener("dragstart", disableNativeDrag, true);
      window.removeEventListener("scroll", resetScrolled, true);
    };
  }, []);

  // The page's lists and the sidebar, item by item (utils/keyboardNav.ts). Captured first, so a
  // key that moves through a list doesn't also seek or change the volume.
  const handleListShortcut = useStableCallback((event: KeyboardEvent) => {
    if (isPlayerView || !acceptsPlaybackShortcut(event, true)) return;
    const id = matchingShortcut(event, [
      "listNext", "listPrevious", "listFirst", "listLast", "playSelected", "addSelectedToQueue", "playSelectedNext",
      "sidebarNext", "sidebarPrevious",
    ] as const);
    if (!id) return;
    const main = mainRef.current;
    const focused = document.activeElement;
    if (focused?.closest("#playbackSidebar")) return;
    const inSidebar = focused instanceof Element && focused.closest(SIDEBAR_ROOT) !== null;
    // The sidebar is a list too: once it has the keyboard, the list keys move through it.
    const sidebarStep = id === "sidebarNext" || (inSidebar && id === "listNext") ? 1
      : id === "sidebarPrevious" || (inSidebar && id === "listPrevious") ? -1 : 0;
    if (sidebarStep) {
      if (moveSidebar(main, sidebarStep)) event.preventDefault();
      return;
    }
    if (inSidebar) return;
    if (id === "listNext" || id === "listPrevious" || id === "listFirst" || id === "listLast") {
      const move = id === "listNext" ? 1 : id === "listPrevious" ? -1 : id === "listFirst" ? "first" : "last";
      // A page without a list keeps the key, so it scrolls as usual.
      if (moveCursor(main, move)) event.preventDefault();
      return;
    }
    // A focused control other than the selected item keeps Enter for itself.
    const target = event.target instanceof Element ? event.target : null;
    const control = target?.closest("button, a, summary, input, select, textarea, [role='button']");
    if (control && !control.matches("[data-nav-cursor]")) return;
    const action = id === "playSelected" ? "play" : id === "addSelectedToQueue" ? "queue" : "next";
    if (event.repeat) { event.preventDefault(); return; }
    const result = actOnCursor(main, action);
    if (!result) return;
    event.preventDefault();
    flashItem(result.item);
    if (result.text === null) announceShortcut(action === "queue" ? "Only songs can be queued" : "Only songs can play next");
    else if (result.text) announceShortcut(result.text);
  });
  useEffect(() => {
    window.addEventListener("keydown", handleListShortcut, true);
    const removePointerCursor = installPointerCursor();
    return () => {
      window.removeEventListener("keydown", handleListShortcut, true);
      removePointerCursor();
    };
  }, [handleListShortcut]);
  // Run the selected entrance on the page’s first paint.
  const shownView = useRef(viewKey);
  useLayoutEffect(() => {
    if (shownView.current === viewKey) return;
    shownView.current = viewKey;
    // The page is the last thing in the screen, after the search bar and sidebar.
    if (!isPlayerView) enterView(mainRef.current?.lastElementChild);
  }, [viewKey, isPlayerView]);

  // / filters what the page lists; each page starts unfiltered.
  const [pageFilter, setPageFilter] = useState<{ view: string; query: string; focus: number } | null>(null);
  useEffect(() => setPageFilter(current => current && current.view !== filterKey ? null : current), [filterKey]);
  const activePageFilter = pageFilter?.view === filterKey && !isPlayerView ? pageFilter : null;
  // Pressed twice, or by a shortcut of its own, the queue is filtered instead, opening if need be.
  const [queueFilter, setQueueFilter] = useState<{ query: string; focus: number } | null>(null);
  useEffect(() => { if (!queueShown) setQueueFilter(null); }, [queueShown]);
  const filterQueue = useStableCallback(() => {
    setPageFilter(null);
    openQueue();
    setQueueFilter(current => ({ query: current?.query ?? "", focus: (current?.focus ?? 0) + 1 }));
  });
  const lastSlash = useRef(0);
  const handlePageFilterShortcut = useStableCallback((event: KeyboardEvent) => {
    if (matchesShortcut(event, "searchQueue") && acceptsPlaybackShortcut(event)) {
      event.preventDefault();
      if (!event.repeat) filterQueue();
      return;
    }
    if (!matchesShortcut(event, "filterPage") || !acceptsPlaybackShortcut(event) || event.repeat) return;
    const now = performance.now();
    const again = now - lastSlash.current < 500;
    lastSlash.current = again ? 0 : now;
    if (again) {
      event.preventDefault();
      filterQueue();
      return;
    }
    if (isPlayerView || !mainRef.current?.querySelector(FILTERABLE)) return;
    event.preventDefault();
    openPageFilter();
  });
  const openPageFilter = useStableCallback(() => {
    setPageFilter(current => ({
      view: filterKey,
      query: current?.view === filterKey ? current.query : "",
      focus: (current?.focus ?? 0) + 1,
    }));
  });
  useEffect(() => {
    window.addEventListener("keydown", handlePageFilterShortcut);
    return () => window.removeEventListener("keydown", handlePageFilterShortcut);
  }, [handlePageFilterShortcut]);

  return {
    mainRef,
    activeScrollElement,
    registerScrollElement,
    openPageFilter,
    pageFilter: activePageFilter && {
      query: activePageFilter.query,
      focusRequest: activePageFilter.focus,
      onQueryChange: (query: string) => setPageFilter(current => current && { ...current, query }),
      onClose: () => setPageFilter(null),
      // The shortcut again, with nothing typed yet, moves the filter to the queue.
      onShortcutAgain: filterQueue,
    },
    queueFilter: queueFilter && queueShown ? {
      query: queueFilter.query,
      focusRequest: queueFilter.focus,
      onQueryChange: (query: string) => setQueueFilter(current => current && { ...current, query }),
      onClose: () => setQueueFilter(null),
    } : null,
  };
}
