import { staggerRows } from "../utils/viewMotion";
import "./LibraryView.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { TrackList, type TrackListProps } from "./TrackList";
import { ProviderIcon } from "./ProviderIcon";
import type { MusicProvider } from "../types/music";
import { secureRandomInt } from "../utils/queueModel";
import { formatTotalDuration } from "../utils/totalDuration";
import { useTrackColumns } from "../hooks/useTrackColumns";
import { optionalColumnsTemplate } from "../utils/trackColumnWidths";
import { acceptsPlaybackShortcut } from "../utils/keyboard";
import { announceShortcut, matchingShortcut } from "../utils/shortcuts";
import { useStableCallback } from "../hooks/useStableCallback";

// Gap between the stuck playlist header's contents and the top of the view.
const COLLAPSED_HEADER_INSET = 16;
// Everything the collapse sets on the scroll element; cleared when it detaches.
const COLLAPSE_PROPERTIES = [
  "--playlist-artwork-scale",
  "--playlist-title-scale",
  "--playlist-title-shift",
  "--playlist-actions-progress",
  "--playlist-actions-shift",
  "--playlist-title-text-width",
  "--playlist-details-shift",
  "--playlist-expanded-header-height",
  "--playlist-current-header-height",
  "--playlist-background-scale",
  "--playlist-compact-reserve",
  "--playlist-title-size",
  "--playlist-body-drop",
  "--playlist-headings-shift",
];
/** The header and the column headings are all that read the collapse: set on the scrolling list
    instead, its values would restyle every row on every frame. */
function collapseTargets(element: HTMLElement) {
  return element.querySelectorAll<HTMLElement>(":scope > .libraryHeader, .columnInfo");
}
function setCollapse(element: HTMLElement, property: string, value: string) {
  for (const target of collapseTargets(element)) target.style.setProperty(property, value);
}
/** How far the list scrolls while its header collapses. */
const COLLAPSE_DISTANCE = 280;
/** The smallest a long title shrinks to fit before it is cut off after all. */
const MIN_TITLE_FIT = 0.55;

const smoothstep = (value: number) => value * value * (3 - 2 * value);
const collapseSegment = (progress: number, start: number, end: number) => Math.min(1, Math.max(0, (progress - start) / (end - start)));
/** How far the header has collapsed at a scroll progress (0 to 1): the title's size and sideways shift, and the buttons' trade. */
function headerCollapse(rawProgress: number) {
  // One curve moves the artwork, the title's size and its slide together, so the title never
  // shrinks in place and only then moves; the buttons and details trade on overlapping stretches of it.
  const progress = collapseSegment(rawProgress, 0, 1);
  // Eased only at the ends: a steep middle made the title leap when the scroll was quick.
  const titleProgress = 0.6 * progress + 0.4 * smoothstep(progress);
  const actionsProgress = smoothstep(collapseSegment(progress, 0.05, 0.6));
  const detailsProgress = smoothstep(collapseSegment(progress, 0.2, 0.9));
  const artworkSize = 145 - 101 * titleProgress;
  const titleScale = 1 - 0.375 * titleProgress;
  const titleShift = 165 - (artworkSize + 14 + 6 * (1 - titleProgress));
  return { titleProgress, actionsProgress, detailsProgress, artworkSize, titleScale, titleShift };
}

type HeaderGeometry = {
  expandedHeight: number;
  bodyHeight: number;
  titleHeight: number;
  actionsHeight: number;
  detailsHeight: number;
  /** Header content between the title and the buttons, like an album's byline. */
  extraHeight: number;
  /** How far down the column headings stick, when `lead` holds them off the header. */
  headingsStickAt: number | null;
  /** The title's font size before scaling, after shrinking a long one to fit. */
  titleSize: number;
  actions: HTMLElement | null;
  compactActions: HTMLElement | null;
};

export type TrackCollectionViewProps = TrackListProps & {
  title: string;
  titleProvider?: MusicProvider;
  className?: string;
  playbackActions?: ReactNode;
  /** Icon-only versions of playbackActions, beside the title once the header collapses. */
  compactActions?: ReactNode;
  registerScrollElement: (element: HTMLDivElement | null) => void;
  headerContent?: ReactNode;
  headerArtwork?: ReactNode;
  content?: ReactNode;
  emptyMessage?: string;
  emptyAction?: { label: string; onClick: () => void };
  /** Between the header and the tracks, scrolling with them. */
  lead?: ReactNode;
  /** After the tracks, such as an album's description. */
  footer?: ReactNode;
  /** One more item after the track count and length, such as an album's audio quality. */
  summaryDetail?: string | null;
  showPlaybackActions?: boolean;
  collapsibleHeader?: boolean;
  shuffleCollection?: () => void;
  /** Whether the header offers a Shuffle button; the keyboard shortcut works either way. */
  showShuffle?: boolean;
  summary?: {
    count: number;
    unit: string;
    showDuration?: boolean;
    durationSeconds?: number;
  } | null;
};

export function EmptyCollection({ message, action }: {
  message: string;
  action?: TrackCollectionViewProps["emptyAction"];
}) {
  return <div className="collectionEmpty">
    <p className="uiMessage" role="status">{message}</p>
    {action && <button type="button" className="uiButton" onClick={action.onClick}>{action.label}</button>}
  </div>;
}

export function TrackCollectionView({
  title,
  titleProvider,
  className = "",
  playbackActions,
  compactActions,
  registerScrollElement,
  headerContent,
  headerArtwork,
  content,
  emptyMessage,
  emptyAction,
  lead,
  footer,
  showPlaybackActions = true,
  collapsibleHeader = false,
  shuffleCollection,
  showShuffle = true,
  summary,
  summaryDetail,
  ...trackListProps
}: TrackCollectionViewProps) {
  const { extra, excluded } = useTrackColumns();
  const { tracks, playTrack } = trackListProps;
  const summaryCount = summary?.count ?? tracks.length;
  const summaryUnit = summary?.unit ?? "track";
  const showDuration = summary?.showDuration ?? true;
  const summaryDuration = summary?.durationSeconds;
  const totalDurationSeconds = useMemo(() => summaryDuration ?? tracks.reduce(
    (total, track) => total + track.durationSeconds,
    0,
  ), [tracks, summaryDuration]);
  function formatUnit(value: number, unit: string) {
    return `${value} ${unit}${value === 1 ? "" : "s"}`;
  }

  const firstTrack = tracks[0];
  const isEmpty = tracks.length === 0;
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const headerGeometryRef = useRef<HeaderGeometry | null>(null);
  const collapseFrameRef = useRef<number | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrollTopRef = useRef(0);
  /** The geometry last drawn fully collapsed, until the header opens again or is measured anew. */
  const collapsedRef = useRef<HeaderGeometry | null>(null);

  const updateCollapsibleHeader = useCallback((element: HTMLDivElement) => {
    const geometry = headerGeometryRef.current;
    if (!collapsibleHeader || !geometry) return;

    // The header keeps its expanded footprint in the layout and only its visible
    // box shrinks, so collapsing never moves the content being scrolled.
    // Locked to the scroll, not eased behind it: the column headings and the rows under the
    // header follow the scroll exactly, and a lagging header drifts apart from them on a quick flick.
    const rawProgress = Math.min(1, Math.max(0, element.scrollTop / COLLAPSE_DISTANCE));
    // Past the collapse nothing here changes, and writing it again would restyle the header every frame.
    const settled = rawProgress === 1 && element.scrollTop >= (geometry.headingsStickAt ?? 0) + geometry.expandedHeight;
    if (settled && collapsedRef.current === geometry && !element.hasAttribute("data-playlist-actions-settled")) {
      lastScrollTopRef.current = element.scrollTop;
      return;
    }
    collapsedRef.current = settled ? geometry : null;
    const { titleProgress, actionsProgress, detailsProgress, artworkSize, titleScale, titleShift } = headerCollapse(rawProgress);
    const actionsShift =
      geometry.titleHeight * (1 - titleScale) + 8 * titleProgress + 6 * detailsProgress;
    const detailsShift = actionsShift + (geometry.extraHeight + geometry.actionsHeight + 8) * detailsProgress;
    const bodyHeight = geometry.bodyHeight
      - geometry.titleHeight * (1 - titleScale)
      - 12 * titleProgress
      - (geometry.extraHeight + geometry.actionsHeight + geometry.detailsHeight + 14) * detailsProgress;
    // Whole screen pixels, so the column headings (a layer of their own) stay sharp at rest.
    const pixels = window.devicePixelRatio || 1;
    const currentHeight = geometry.expandedHeight -
      Math.round((geometry.expandedHeight - Math.max(44, artworkSize, bodyHeight)) * pixels) / pixels;

    setCollapse(element, "--playlist-artwork-scale", String(artworkSize / 145));
    setCollapse(element, "--playlist-title-scale", String(titleScale));
    setCollapse(element, "--playlist-title-shift", `${titleShift}px`);
    // Collapsing, the title row settles centred on the artwork beside it: the title's visual
    // centre (0.58em, as .libraryCompactActions) meets the artwork's middle.
    const bodyDrop = (artworkSize / 2 - geometry.titleSize * titleScale * 0.58) * titleProgress;
    setCollapse(element, "--playlist-body-drop", `${bodyDrop}px`);
    setCollapse(element, "--playlist-actions-progress", String(actionsProgress));
    setCollapse(element, "--playlist-actions-shift", `${actionsShift}px`);
    setCollapse(element, "--playlist-details-shift", `${detailsShift}px`);
    setCollapse(element, "--playlist-current-header-height", `${currentHeight}px`);
    // The headings only follow the header up once they have met it, past what stands between them.
    if (geometry.headingsStickAt !== null) setCollapse(element, "--playlist-headings-shift",
      `${Math.max(currentHeight - geometry.expandedHeight, Math.min(0, geometry.headingsStickAt - element.scrollTop))}px`);
    setCollapse(element, 
      "--playlist-background-scale",
      String(
        (currentHeight + COLLAPSED_HEADER_INSET) /
        (geometry.expandedHeight + COLLAPSED_HEADER_INSET),
      ),
    );
    const actionsHidden = actionsProgress >= 0.999;
    element.toggleAttribute("data-playlist-actions-hidden", actionsHidden);
    // The full and compact buttons trade places halfway, so one set is always there to press.
    const compact = actionsProgress >= 0.5;
    if (geometry.actions) geometry.actions.inert = compact;
    if (geometry.compactActions) geometry.compactActions.inert = !compact;
    // Left halfway between the two, the fainter set fades out once scrolling stops, and back on the next
    // scroll; the full set, once gone, stays gone until scrolling heads back up, rather than flash in and out.
    // A re-measure with no scroll (the search bar opening over the header) keeps the settled set as it is.
    if (element.scrollTop === lastScrollTopRef.current && element.hasAttribute("data-playlist-actions-settled")) return;
    const scrollingDown = element.scrollTop > lastScrollTopRef.current;
    lastScrollTopRef.current = element.scrollTop;
    if (!(scrollingDown && element.getAttribute("data-playlist-actions-settled") === "compact")) {
      element.removeAttribute("data-playlist-actions-settled");
    }
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = actionsProgress > 0.001 && actionsProgress < 0.999
      ? setTimeout(() => {
        settleTimerRef.current = null;
        element.setAttribute("data-playlist-actions-settled", compact ? "compact" : "full");
      }, 160)
      : null;
  }, [collapsibleHeader]);

  const scheduleCollapsibleHeader = useCallback((element: HTMLDivElement) => {
    if (collapseFrameRef.current !== null) return;
    collapseFrameRef.current = requestAnimationFrame(() => {
      collapseFrameRef.current = null;
      updateCollapsibleHeader(element);
    });
  }, [updateCollapsibleHeader]);

  // The first tracks to show, whether there at once or once they load, settle in row by row.
  const rowsArrived = useRef(false);
  useLayoutEffect(() => {
    const element = scrollElementRef.current;
    if (rowsArrived.current || isEmpty || !element) return;
    rowsArrived.current = true;
    staggerRows(element, ".libraryItem");
  }, [isEmpty]);

  // A new sort starts at its first songs, with the header still collapsed if it was.
  const sort = trackListProps.sort;
  const shownSort = useRef(sort);
  useLayoutEffect(() => {
    if (shownSort.current === sort) return;
    shownSort.current = sort;
    const element = scrollElementRef.current;
    if (element) element.scrollTop = Math.min(element.scrollTop, COLLAPSE_DISTANCE);
  }, [sort]);

  const setScrollElement = useCallback((element: HTMLDivElement | null) => {
    scrollElementRef.current = element;
    registerScrollElement(element);
  }, [registerScrollElement]);

  useLayoutEffect(() => {
    const element = scrollElementRef.current;
    if (!element || !collapsibleHeader) return;
    const header = element.querySelector<HTMLElement>(".libraryHeader");
    const body = header?.querySelector<HTMLElement>(".libraryHeaderBody");
    const titleElement = header?.querySelector<HTMLElement>(".libraryTitle");
    if (!header || !body || !titleElement) return;
    const actions = body.querySelector<HTMLElement>(".libraryPlayActions");
    const compactActions = body.querySelector<HTMLElement>(".libraryCompactActions");
    const titleText = titleElement.querySelector<HTMLElement>(".libraryTitleText");
    const titleLabel = titleText?.querySelector<HTMLElement>(".libraryTitleLabel");
    const details = body.querySelector<HTMLElement>(".libraryInfo");
    const extra = body.querySelector<HTMLElement>(".libraryHeaderExtra");
    const leadElement = element.querySelector<HTMLElement>(":scope > .collectionLead");
    let measureFrame: number | null = null;

    // The logo keeps its width when the label is clipped, so add back the hidden title text.
    const titleWidth = () => (titleText?.offsetWidth ?? 0) +
      (titleLabel ? titleLabel.scrollWidth - titleLabel.clientWidth : 0);

    const measure = () => {
      measureFrame = null;
      // A long title shrinks to fit rather than be cut off, wherever the collapse has it: its room
      // narrows as the compact buttons come in beside it (and the search bar, over the stuck header).
      titleElement.style.fontSize = "";
      const fullSize = parseFloat(getComputedStyle(titleElement).fontSize);
      const natural = titleWidth();
      const shiftNow = parseFloat(header.style.getPropertyValue("--playlist-title-shift")) || 0;
      const bodyRight = body.getBoundingClientRect().left + shiftNow + body.clientWidth;
      const search = document.getElementById("searchBar");
      const searchLeft = search && !search.hasAttribute("data-away") ? search.getBoundingClientRect().left : Infinity;
      const searchOverlap = Math.max(0, bodyRight - searchLeft + 16);
      const titleFit = (reserve: number) => {
        let fit = 1;
        for (let step = 0; natural && step <= 20; step++) {
          const at = headerCollapse(step / 20);
          fit = Math.min(fit, (body.clientWidth + at.titleShift - reserve * at.actionsProgress) / (natural * at.titleScale));
        }
        return fit;
      };
      // The compact row's counts give way before the title shrinks: the expanded header still shows them.
      compactActions?.removeAttribute("data-without-info");
      let reserve = (compactActions?.offsetWidth ?? 0) + 16 + searchOverlap;
      if (compactActions && titleFit(reserve) < 1 && compactActions.querySelector(".libraryCompactInfo")) {
        compactActions.setAttribute("data-without-info", "");
        reserve = compactActions.offsetWidth + 16 + searchOverlap;
      }
      const fit = Math.max(MIN_TITLE_FIT, titleFit(reserve));
      if (fit < 1) titleElement.style.fontSize = `${fullSize * fit}px`;
      setCollapse(element, "--playlist-title-size", `${fullSize * fit}px`);
      // Contents retain their intrinsic dimensions; transforms never trigger this observer.
      const bodyHeight = body.getBoundingClientRect().height;
      const expandedHeight = Math.max(145, bodyHeight);
      const headings = leadElement && element.querySelector<HTMLElement>(".columnInfo");
      const headingsStickAt = headings ? leadElement.getBoundingClientRect().bottom - element.getBoundingClientRect().top + element.scrollTop
        + parseFloat(getComputedStyle(headings).marginTop) - (expandedHeight + 16) : null;
      headerGeometryRef.current = {
        expandedHeight,
        bodyHeight,
        titleHeight: titleElement.offsetHeight,
        actionsHeight: actions?.offsetHeight ?? 0,
        detailsHeight: details?.offsetHeight ?? 0,
        extraHeight: extra?.offsetHeight ?? 0,
        headingsStickAt,
        titleSize: fullSize * fit,
        actions,
        compactActions,
      };
      setCollapse(element, "--playlist-expanded-header-height", `${expandedHeight}px`);
      // Untransformed, so the compact buttons can follow the title's end as it shrinks.
      if (titleText) setCollapse(element, "--playlist-title-text-width", `${titleWidth()}px`);
      // The title gives way to the compact row, counts included, once it has room to show.
      if (compactActions) setCollapse(element, "--playlist-compact-reserve", `${reserve}px`);
      updateCollapsibleHeader(element);
    };
    const scheduleMeasure = () => {
      if (measureFrame === null) measureFrame = requestAnimationFrame(measure);
    };
    measure();
    const resizeObserver = new ResizeObserver(scheduleMeasure);
    resizeObserver.observe(element);
    resizeObserver.observe(body);
    if (leadElement) resizeObserver.observe(leadElement);
    if (compactActions) resizeObserver.observe(compactActions);
    // The search bar widens over the stuck header as it opens.
    const search = document.getElementById("searchBar");
    if (search) resizeObserver.observe(search);
    // Native sticky positioning includes the top spacer and navigation automatically.
    for (let sibling = header.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      resizeObserver.observe(sibling);
    }
    window.addEventListener("resize", scheduleMeasure);
    // The title's width changes once its font arrives.
    let disposed = false;
    void document.fonts.ready.then(() => { if (!disposed) scheduleMeasure(); });

    return () => {
      disposed = true;
      if (measureFrame !== null) cancelAnimationFrame(measureFrame);
      if (collapseFrameRef.current !== null) cancelAnimationFrame(collapseFrameRef.current);
      collapseFrameRef.current = null;
      headerGeometryRef.current = null;
      resizeObserver.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      for (const target of collapseTargets(element)) for (const property of COLLAPSE_PROPERTIES) target.style.removeProperty(property);
      element.removeAttribute("data-playlist-actions-hidden");
      if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
      element.removeAttribute("data-playlist-actions-settled");
      titleElement.style.fontSize = "";
      if (actions) actions.inert = false;
      if (compactActions) { compactActions.inert = false; compactActions.removeAttribute("data-without-info"); }
    };
  }, [collapsibleHeader, updateCollapsibleHeader, title, titleProvider, showPlaybackActions, summary === null, !lead]);

  function handlePlay() {
    if (firstTrack) playTrack(firstTrack.globalId);
  }

  function handleShuffle() {
    if (shuffleCollection) {
      shuffleCollection();
      return;
    }
    if (!isEmpty) {
      const randomTrack = tracks[secureRandomInt(tracks.length)];
      playTrack(randomTrack.globalId);
    }
  }

  // Play and Shuffle by keyboard, while this list is the page on screen.
  const handleShortcut = useStableCallback((event: KeyboardEvent) => {
    const id = matchingShortcut(event, ["playCollection", "shuffleCollection"] as const);
    if (!id || !showPlaybackActions || !acceptsPlaybackShortcut(event)) return;
    if (scrollElementRef.current?.closest("[inert]")) return;
    event.preventDefault();
    if (event.repeat) return;
    if (isEmpty) { announceShortcut("No songs to play"); return; }
    if (id === "playCollection") handlePlay();
    else handleShuffle();
    announceShortcut(`${id === "playCollection" ? "Playing" : "Shuffling"} “${title}”`);
  });
  useEffect(() => {
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [handleShortcut]);

  const summaryCounts = <>
    <span className="numOfTracks">
      {formatUnit(summaryCount, summaryUnit)}
    </span>
    {showDuration && (
      <>
        <span className="separator">•</span>
        <span className="playlistLength">
          {formatTotalDuration(totalDurationSeconds)}
        </span>
      </>
    )}
  </>;

  return (
    <div
      className={`libraryView smoothScroll ${className}${collapsibleHeader ? " playlistView" : ""}`}
      style={excluded ? { "--library-extra-columns": optionalColumnsTemplate(extra.filter(key => !excluded.includes(key))) } as CSSProperties : undefined}
      ref={setScrollElement}
      onScroll={
        collapsibleHeader
          ? (event) => scheduleCollapsibleHeader(event.currentTarget)
          : undefined
      }
    >
      {collapsibleHeader && (
        <div className="playlistHeaderAnchor" aria-hidden="true" />
      )}
      <div className="libraryHeader">
        {headerArtwork && (
          <div className="libraryHeaderArtwork">{headerArtwork}</div>
        )}
        <div className={headerArtwork || collapsibleHeader ? "libraryHeaderBody" : undefined}>
          <h1 className="libraryTitle uiPageTitle">
            {titleProvider ? (
              <span className="libraryTitleText libraryTitleWithProvider">
                <span className="libraryTitleLabel">{title}</span>
                <ProviderIcon provider={titleProvider} className="libraryTitleProvider" />
              </span>
            ) : collapsibleHeader ? <span className="libraryTitleText">{title}</span> : title}
          </h1>
          {collapsibleHeader && showPlaybackActions && (
            <div className="libraryCompactActions">
              <button type="button" className="libraryCompactBtn libraryCompactPlay" onClick={handlePlay} disabled={isEmpty} aria-label="Play">
                <img src="/play.svg" alt="" aria-hidden="true" />
              </button>
              {showShuffle && <button type="button" className="libraryCompactBtn" onClick={handleShuffle} disabled={isEmpty} aria-label="Shuffle">
                <img src="/shuffle.svg" alt="" aria-hidden="true" />
              </button>}
              {compactActions}
              {summary !== null && <span className="libraryCompactInfo">{summaryCounts}</span>}
            </div>
          )}
          {collapsibleHeader && headerContent ? <div className="libraryHeaderExtra">{headerContent}</div> : headerContent}
          {showPlaybackActions && (
            <div className="libraryPlayActions">
              <button
                type="button"
                className="libraryPlayBtn"
                onClick={handlePlay}
                disabled={isEmpty}
              >
                <img src="/play.svg" alt="" aria-hidden="true" />
                <span>Play</span>
              </button>
              {showShuffle && <button
                type="button"
                className="libraryShuffleBtn"
                onClick={handleShuffle}
                disabled={isEmpty}
              >
                <img src="/shuffle.svg" alt="" aria-hidden="true" />
                <span>Shuffle</span>
              </button>}
              {playbackActions}
            </div>
          )}
          {summary !== null && <div className="libraryInfo">
            {summaryCounts}
            {summaryDetail && (
              <>
                <span className="separator">•</span>
                <span className="collectionQuality">{summaryDetail}</span>
              </>
            )}
          </div>}
        </div>
      </div>
      {lead && <div className="collectionLead">{lead}</div>}
      {content ?? (isEmpty && emptyMessage
        ? <EmptyCollection message={emptyMessage} action={emptyAction} />
        : <TrackList {...trackListProps} />)}
      {footer}
    </div>
  );
}
