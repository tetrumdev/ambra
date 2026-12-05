import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { QueueEntry, QueueHistoryEntry, QueueId, Track } from "../types/music";
import { useRangeSelection } from "../hooks/useRangeSelection";
import { useOptimisticOrder, useTrackReorder } from "../hooks/useTrackReorder";
import { useVirtualWindow } from "../hooks/useVirtualWindow";
import type { QueueEntryRef } from "../utils/queueNavigation";
import { formatTotalDuration } from "../utils/totalDuration";
import { TrackArtwork } from "./TrackArtwork";
import { TrackCollectionMenu, type PlaylistMenuOptions } from "./TrackCollectionMenu";
import { isTrackAvailable, useServiceAvailability } from "../hooks/useServiceAvailability";
import { MENU_WIDTH } from "../utils/trackMenu";
import { showTrackCredits } from "../utils/trackCredits";
import { DropdownChevron } from "../design-system/DropdownChevron";
import { TrackColumnHeader } from "./TrackColumnHeader";
import { TrackExtraCells } from "./TrackExtraCells";
import { PerfProfiler } from "./PerfProfiler";
import { reducedMotion } from "../utils/reducedMotion";
import { lowGraphics } from "../utils/graphicsTier";
import { expressiveMotion, motion } from "../utils/motion";
import { VirtualSpacer } from "./VirtualSpacer";
import { trackArtistNames } from "../utils/trackArtists";
import { albumForTrack, type BrowseEntity } from "../utils/browse";
import { ArtistLinks } from "./ArtistLinks";
import "./LibraryView.css";
import "./Queue.css";

export type QueueProps = {
  currentEntry: QueueEntry | undefined;
  upcomingEntries: QueueEntry[];
  historyEntries: QueueHistoryEntry[];
  jumpTo: (queueId: QueueId) => void;
  replayHistory: (historyId: string) => void;
  reorderEntries: (history: QueueEntryRef[], upcoming: QueueEntryRef[]) => void;
  deleteEntries: (queueIds: QueueId[]) => void;
  deleteHistoryEntries: (historyIds: string[]) => void;
  /** The same library and playlist actions every other song list offers. */
  playlistOptions?: PlaylistMenuOptions;
  savedTrackIds?: ReadonlySet<string>;
  addToLibrary?: (track: Track) => void;
  onOpenEntity: (entity: BrowseEntity) => void;
};

type DisplayEntry = {
  id: string;
  track: Track;
  queueId?: QueueId;
  historyId?: string;
  current?: boolean;
  played?: boolean;
};
type MenuKind = "playback" | "collection";
type RowAction = "select" | MenuKind | "play";
type EntryAction = (action: RowAction, event: React.MouseEvent<HTMLElement>, entry: DisplayEntry) => void;

/**
 * Rows keyed by the song and where it came from, not its queue id: that's its position, which
 * a reorder changes, and a drop must land on the same row it picked up. Repeats count up.
 */
function queueEntries(entries: QueueEntry[]): DisplayEntry[] {
  const seen = new Map<string, number>();
  return entries.map(entry => {
    const key = `queue:${entry.track.globalId}:${entry.source.kind}:${entry.source.id}:${entry.source.entryId}`;
    const repeat = seen.get(key) ?? 0;
    seen.set(key, repeat + 1);
    return { id: `${key}:${repeat}`, track: entry.track, queueId: entry.queueId };
  });
}

const entryId = (entry: DisplayEntry) => entry.id;

function Queue({ open, ...props }: QueueProps & { open: boolean }) {
  const connectedServices = useServiceAvailability();
  const current = useMemo<DisplayEntry | undefined>(() => props.currentEntry ? {
    id: `current:${props.currentEntry.track.globalId}`, track: props.currentEntry.track, queueId: props.currentEntry.queueId, current: true,
  } : undefined, [props.currentEntry]);
  const queuedUpcoming = useMemo(() => queueEntries(props.upcomingEntries), [props.upcomingEntries]);
  const queuedHistory = useMemo(() => props.historyEntries.map((entry): DisplayEntry => ({
    id: `history:${entry.historyId}`, track: entry.track, historyId: entry.historyId, played: true,
  })), [props.historyEntries]);
  const entries = useMemo(() => [...queuedHistory, ...(current ? [current] : []), ...queuedUpcoming], [current, queuedUpcoming, queuedHistory]);
  // History and upcoming reorder as one list; whatever lands behind now playing is history, the rest is up next.
  const reorder = useCallback((orderedIds: string[]) => {
    const refs = new Map<string, QueueEntryRef>();
    for (const entry of entries) {
      if (entry.historyId !== undefined) refs.set(entry.id, { historyId: entry.historyId });
      else if (entry.queueId !== undefined && !entry.current) refs.set(entry.id, { queueId: entry.queueId });
    }
    const split = current ? orderedIds.indexOf(current.id) : orderedIds.length;
    const others = orderedIds.filter(id => id !== current?.id);
    if (split < 0 || others.some(id => !refs.has(id))) return;
    props.reorderEntries(others.slice(0, split).map(id => refs.get(id)!), others.slice(split).map(id => refs.get(id)!));
  }, [entries, current, props.reorderEntries]);
  // A drop shows at once, and the next drag starts from it, while the queue edit is on its way.
  const [shown, reorderShown] = useOptimisticOrder(entries, entryId, reorder);
  const { history, upcoming } = useMemo(() => {
    const at = current ? shown.findIndex(entry => entry.id === current.id) : -1;
    if (at < 0) return { history: queuedHistory, upcoming: queuedUpcoming };
    return { history: shown.slice(0, at).map(entry => entry.played ? entry : { ...entry, played: true }), upcoming: shown.slice(at + 1) };
  }, [shown, current, queuedHistory, queuedUpcoming]);
  // History starts folded into a single row above now playing, so the queue opens on what is playing.
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyShown = historyOpen && history.length > 0;
  const ids = useMemo(() => [...history, ...(current ? [current] : []), ...upcoming].map(entry => entry.id), [history, current, upcoming]);
  const selectableIds = useMemo(() => [...history, ...upcoming].filter(entry => isTrackAvailable(entry.track, connectedServices)).map(entry => entry.id), [history, upcoming, connectedServices]);
  const selection = useRangeSelection(selectableIds);
  const [menu, setMenu] = useState<{ kind: MenuKind; entry: DisplayEntry; x: number; y: number; flipY: number } | null>(null);
  useEffect(() => { if (!open) setMenu(null); }, [open]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const currentRef = useRef<HTMLElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);
  const columnHeaderRef = useRef<HTMLDivElement>(null);
  const followCurrent = useRef(true);
  // Scrolled away from now playing, which offers the way back.
  const [awayFromCurrent, setAwayFromCurrent] = useState(false);
  const currentScrollTop = useCallback(() => {
    const scroller = scrollRef.current;
    const anchor = currentRef.current;
    // Folded, history is one row; it stays in view instead of being scrolled past.
    if (!scroller || !anchor || !historyShown) return 0;
    return Math.max(0, anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
  }, [historyShown]);
  const jumpToCurrent = useCallback(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = currentScrollTop();
    followCurrent.current = true;
    setAwayFromCurrent(false);
  }, [currentScrollTop]);
  useLayoutEffect(() => {
    if (!followCurrent.current) return;
    const frame = requestAnimationFrame(jumpToCurrent);
    return () => cancelAnimationFrame(frame);
  }, [current?.id, history.length, jumpToCurrent]);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const tail = tailRef.current;
    if (!scroller || !tail) return;
    // Now playing can always scroll to the top, even when little or nothing follows it.
    const fit = () => {
      tail.style.minHeight = `${scroller.clientHeight}px`;
      if (followCurrent.current) jumpToCurrent();
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [jumpToCurrent]);

  function trackScrollPosition() {
    followCurrent.current = Math.abs((scrollRef.current?.scrollTop ?? 0) - currentScrollTop()) <= 24;
    setAwayFromCurrent(!followCurrent.current);
  }

  // Where now playing sat on screen just before history unfolded above it.
  const tailTopBeforeOpen = useRef<number | null>(null);
  function toggleHistory() {
    const open = !historyOpen;
    tailTopBeforeOpen.current = open && scrollRef.current && tailRef.current
      ? tailRef.current.getBoundingClientRect().top - scrollRef.current.getBoundingClientRect().top
      : null;
    setHistoryOpen(open);
    followCurrent.current = !open;
  }
  // Unfolding reveals the latest plays, right above now playing, which moves down at most to the
  // middle of the list; older plays are further up.
  useLayoutEffect(() => {
    const before = tailTopBeforeOpen.current;
    tailTopBeforeOpen.current = null;
    const scroller = scrollRef.current;
    const tail = tailRef.current;
    if (before === null || !scroller || !tail) return;
    const grown = tail.getBoundingClientRect().top - scroller.getBoundingClientRect().top - before;
    const shift = Math.min(grown, Math.max(0, scroller.clientHeight / 2 - before));
    scroller.scrollTop += grown - shift;
  }, [historyOpen]);
  const { draggedTrackId, suppressClick, onPointerDown } = useTrackReorder(
    ids, reorderShown, () => setMenu(null), scrollRef, scrollRef,
  );
  useQueueMotion(scrollRef, ids.join("|"), draggedTrackId);
  // Up next rows count from 0, but sit after history and now playing in the shared list.
  const upcomingOffset = history.length + (current ? 1 : 0);
  const onUpcomingPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>, index: number) =>
    onPointerDown(event, upcomingOffset + index), [onPointerDown, upcomingOffset]);
  const signature = ids.join("|");
  useEffect(() => {
    selection.clear();
    setMenu(null);
  }, [signature, selection.clear]);

  function playEntry(entry: DisplayEntry) {
    if (entry.current) return;
    if (entry.historyId) props.replayHistory(entry.historyId);
    else if (entry.queueId !== undefined) props.jumpTo(entry.queueId);
  }

  function removeEntries(removed: DisplayEntry[]) {
    const queueIds = removed.flatMap(entry => entry.queueId === undefined ? [] : [entry.queueId]);
    const historyIds = removed.flatMap(entry => entry.historyId === undefined ? [] : [entry.historyId]);
    if (queueIds.length) props.deleteEntries(queueIds);
    if (historyIds.length) props.deleteHistoryEntries(historyIds);
    selection.clear();
    setMenu(null);
  }

  const actions = useRef<EntryAction>(() => {});
  actions.current = (action, event, entry) => {
    if (!isTrackAvailable(entry.track) && action !== "collection") return;
    if (entry.current && action !== "collection") return;
    if (suppressClick.current && !entry.current && action !== "select") return;
    if (isTrackAvailable(entry.track) && !entry.current && (action === "select" || selection.isSelecting)) {
      event.preventDefault();
      event.stopPropagation();
      setMenu(null);
      selection.toggle(selectableIds.indexOf(entry.id), event.shiftKey);
    } else if (action === "play") {
      event.stopPropagation();
      setMenu(null);
      playEntry(entry);
    } else if (action === "playback" || action === "collection") {
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      const trigger = action === "collection";
      setMenu({ kind: action, entry, x: trigger ? rect.right - MENU_WIDTH : event.clientX, y: trigger ? rect.bottom + 4 : event.clientY, flipY: trigger ? rect.top - 4 : event.clientY });
    }
  };
  const onAction = useCallback<EntryAction>((action, event, entry) => actions.current(action, event, entry), []);
  const rowProps = { selecting: selection.isSelecting, selectedIds: selection.selectedIds, menuEntryId: menu?.entry.id, menuKind: menu?.kind, onAction, onOpenEntity: props.onOpenEntity };
  const duration = upcoming.reduce((total, entry) => total + entry.track.durationSeconds, 0);

  return (
    <PerfProfiler id="queue">
      {open && menu && createPortal(<TrackCollectionMenu key={`${menu.entry.id}:${menu.kind}`} trackId={menu.entry.track.globalId} onClose={() => setMenu(null)}
        playlistOptions={menu.kind === "collection" ? props.playlistOptions : undefined}
        xPos={menu.x} yPos={menu.y} flipY={menu.flipY} actions={menu.kind === "playback" ? [
          { label: "Play from here", icon: "/skip.svg", onSelect: () => playEntry(menu.entry) },
          { label: menu.entry.historyId ? "Remove from history" : "Remove from queue", icon: "/delete.svg", onSelect: () => removeEntries([menu.entry]) },
        ] : [
          ...(!isTrackAvailable(menu.entry.track) ? [{ label: menu.entry.historyId ? "Remove from history" : "Remove from queue", icon: "/delete.svg", whenUnavailable: true, onSelect: () => removeEntries([menu.entry]) }] : []),
          ...(props.addToLibrary && menu.entry.track.provider !== "local" && !props.savedTrackIds?.has(menu.entry.track.globalId)
            ? [{ label: "Add to Library", icon: "/add.svg", onSelect: () => props.addToLibrary!(menu.entry.track) }] : []),
          { label: "Credits", icon: "/credits.svg", onSelect: () => showTrackCredits(menu.entry.track) },
        ]} />, document.body)}
      <div className="queueView">
        <header className="libraryHeader queueHeader">
          <h1 id="bigscreenQueueTitle" className="libraryTitle uiPageTitle">Queue</h1>
          {selection.isSelecting ? <div className="selectionActionMenu" role="group" aria-label="Selected queue entries">
            <button type="button" className="selectionRemoveAction" disabled={!selection.selectedIds.size}
              onClick={() => removeEntries([...history, ...upcoming].filter(entry => selection.selectedIds.has(entry.id)))}>Remove</button>
            <button type="button" onClick={selection.clear}>Cancel</button>
          </div> : <div className="libraryInfo">
            <span>{upcoming.length ? `${upcoming.length} ${upcoming.length === 1 ? "song" : "songs"} up next` : "Nothing up next"}</span>
            {upcoming.length > 0 && <><span className="separator">•</span><span>{formatTotalDuration(duration)}</span>
              <span className="separator">•</span>
              <button type="button" className="queueTextButton" onClick={() => removeEntries(upcoming)}>Clear</button></>}
          </div>}
        </header>
        {/* Keep the column labels visible above the scrolling rows. */}
        <div id="queueList" className="libraryView" data-selecting={selection.isSelecting ? "true" : undefined}>
          {(history.length > 0 || current || upcoming.length > 0) && <TrackColumnHeader headerRef={columnHeaderRef} />}
          <div className="queueScroll smoothScroll" ref={scrollRef} onScroll={trackScrollPosition}>
          {history.length > 0 && <div className="queueHistoryBar">
            <button type="button" className="queueSectionTitle queueHistoryToggle uiSectionLabel" aria-expanded={historyShown}
              aria-controls="queueHistory" onClick={toggleHistory}>
              <DropdownChevron />Played ({history.length})
            </button>
            {historyShown && <button type="button" className="queueTextButton"
              onClick={() => removeEntries(history)}>Clear</button>}
          </div>}
          <section id="queueHistory" className="queueSection" aria-label="Played tracks" hidden={!historyShown}>
            {historyShown && <QueueRows entries={history} label="Queue history" {...rowProps} onPointerDown={onPointerDown}
              draggedId={draggedTrackId} />}
          </section>
          <div className="queueTail" ref={tailRef}>
            <section id="currentQueueTrack" className="queueSection" aria-label="Now playing" ref={currentRef} hidden={!current}>
              <h2 className="queueSectionTitle uiSectionLabel">Now Playing</h2>
              {current && <QueueRow entry={current} index={0} {...rowProps} selected={selection.selectedIds.has(current.id)}
                menuOpen={menu?.entry.id === current.id} />}
            </section>
            <section id="upcomingQueueTracks" className="queueSection" aria-label="Upcoming tracks" hidden={!upcoming.length}>
              <h2 className="queueSectionTitle uiSectionLabel">Up Next</h2>
              <QueueRows entries={upcoming} label="Upcoming queue" {...rowProps} onPointerDown={onUpcomingPointerDown}
                draggedId={draggedTrackId} />
            </section>
            {!history.length && !current && !upcoming.length && <p className="queueEmpty uiMessage">Queue is empty</p>}
          </div>
          </div>
        </div>
        {current && awayFromCurrent && (
          <button type="button" className="queueResume" onClick={jumpToCurrent}>
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="m6 4 8 6-8 6Z" />
            </svg>
            Back to now playing
          </button>
        )}
      </div>
    </PerfProfiler>
  );
}

type Placed = { top: number; element: HTMLElement };

/**
 * Songs move rather than jump: when the queue changes (the next song starts, songs are removed or
 * added), rows glide from where they were to where they are, a song that left lifts away and fades
 * from its place, and a new one fades in. Positions are kept in the list's own coordinates, so
 * scrolling in between doesn't count as moving. A drag's drop animates itself (useTrackReorder).
 */
function useQueueMotion(scrollRef: React.RefObject<HTMLDivElement | null>, signature: string, draggedId: string | null) {
  const placed = useRef<Map<string, Placed> | null>(null);
  const shown = useRef(signature);
  const dragEnded = useRef(0);
  const wasDragging = useRef(false);
  useLayoutEffect(() => {
    if (wasDragging.current && !draggedId) dragEnded.current = performance.now();
    wasDragging.current = !!draggedId;
    if (reducedMotion() || lowGraphics()) {
      placed.current = null;
      shown.current = signature;
      return;
    }
    const scroller = scrollRef.current;
    if (!scroller) return;
    const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
    const now = new Map<string, Placed>();
    for (const element of scroller.querySelectorAll<HTMLElement>("[data-track-id]")) {
      if (element.dataset.queueGhost) continue;
      now.set(element.dataset.trackId!, { top: element.getBoundingClientRect().top - origin, element });
    }
    const before = placed.current;
    const changed = shown.current !== signature;
    placed.current = now;
    shown.current = signature;
    if (!before || !changed || draggedId || performance.now() - dragEnded.current < 500) return;
    const expressive = expressiveMotion();
    const glide = expressive ? { duration: 340, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" } : motion.panel;
    const viewTop = scroller.scrollTop - 80;
    const viewBottom = scroller.scrollTop + scroller.clientHeight + 80;
    const seen = (top: number) => top > viewTop && top < viewBottom;
    for (const [id, { top, element }] of now) {
      const was = before.get(id);
      if (!was) {
        if (seen(top)) {
          if (expressive) element.animate(
            [{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }],
            { ...glide, delay: 80, fill: "backwards" },
          );
          else element.animate([{ opacity: 0.6 }, { opacity: 1 }], motion.feedback);
        }
        continue;
      }
      const moved = was.top - top;
      if (Math.abs(moved) > 0.5 && (seen(top) || seen(was.top))) element.animate([{ transform: `translateY(${moved}px)` }, { transform: "none" }], glide);
    }
    for (const [id, { top, element }] of before) {
      if (now.has(id) || !seen(top)) continue;
      // The row React let go of, set back where it was for a moment to fade out.
      const ghost = document.createElement("div");
      ghost.className = "queueEntries queueGhost";
      ghost.inert = true;
      ghost.setAttribute("aria-hidden", "true");
      ghost.style.top = `${top}px`;
      element.dataset.queueGhost = "true";
      ghost.append(element);
      scroller.append(ghost);
      const end = expressive ? { opacity: 0, transform: "translateY(-14px) scale(0.98)" } : { opacity: 0 };
      ghost.animate([{ opacity: 1 }, end], expressive ? { ...glide, duration: 260 } : motion.feedback).finished
        .catch(() => {}).finally(() => ghost.remove());
    }
  });
}

type RowProps = {
  selecting: boolean;
  selectedIds: ReadonlySet<string>;
  menuEntryId?: string;
  menuKind?: MenuKind;
  onAction: EntryAction;
  onOpenEntity: (entity: BrowseEntity) => void;
  onPointerDown?: (event: React.PointerEvent<HTMLDivElement>, index: number) => void;
};

function QueueRows({ entries, label, draggedId, ...props }: RowProps & {
  entries: DisplayEntry[];
  label: string;
  draggedId?: string | null;
}) {
  const rowsRef = useRef<HTMLDivElement>(null);
  const virtual = useVirtualWindow({
    count: entries.length, enabled: entries.length > 120, probeRef: rowsRef, probeIsContainer: true,
    fallback: { rowHeight: 64 }, cacheKey: label, overscanRows: 10,
    pinnedIndex: draggedId ? entries.findIndex(entry => entry.id === draggedId) : null,
  });
  return (
    <div className="queueEntries" role="list" aria-label={label} ref={rowsRef}>
      {virtual.topSpace > 0 && <VirtualSpacer position="top" height={virtual.topSpace} />}
      {entries.slice(virtual.start, virtual.end).map((entry, offset) => <QueueRow
        key={entry.id} entry={entry} index={virtual.start + offset} {...props}
        selected={props.selectedIds.has(entry.id)} menuOpen={props.menuEntryId === entry.id} dragging={entry.id === draggedId}
      />)}
      {virtual.bottomSpace > 0 && <VirtualSpacer position="bottom" height={virtual.bottomSpace} />}
    </div>
  );
}

function formatDuration(durationSeconds: number) {
  const seconds = Math.max(0, Math.floor(durationSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

// Mirrors TrackList's rows so the queue reads like any other collection.
const QueueRow = memo(function QueueRow({ entry, index, selecting: selectionActive, selected, menuOpen, menuKind, onAction, onOpenEntity, onPointerDown, dragging }: Omit<RowProps, "selectedIds" | "menuEntryId"> & {
  entry: DisplayEntry;
  index: number;
  selected: boolean;
  menuOpen?: boolean;
  dragging?: boolean;
}) {
  const connected = useServiceAvailability();
  const available = isTrackAvailable(entry.track, connected);
  const selecting = selectionActive && !entry.current && available;
  const collectionMenuOpen = menuOpen && menuKind === "collection";
  const artists = trackArtistNames(entry.track);
  return (
    <div className="libraryItem queueItem" role="listitem" data-virtual-item="" data-track-id={entry.id}
      data-unavailable={!available ? "true" : undefined}
      data-selected={selected ? "true" : undefined} data-selecting={selecting ? "true" : undefined}
      data-menu-open={menuOpen ? "true" : undefined}
      data-current={entry.current ? "true" : undefined} data-reorderable={onPointerDown ? "true" : undefined}
      data-played={entry.played ? "true" : undefined} aria-current={entry.current ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined} draggable={false}
      onClickCapture={event => { if (selecting) onAction("select", event, entry); }}
      onClick={entry.current ? undefined : event => onAction("playback", event, entry)}
      onContextMenu={entry.current ? undefined : event => onAction("select", event, entry)}
      onPointerDown={available ? event => onPointerDown?.(event, index) : undefined} onDragStart={event => event.preventDefault()}>
      <div className="trackLeading" inert={!available}>
        <button type="button" className="trackPlayButton" disabled={entry.current || !available}
          aria-label={entry.current ? `${entry.track.name} is playing` : `Play ${entry.track.name}`}
          onClick={event => onAction("play", event, entry)}>
          <img src="/play.svg" alt="" aria-hidden="true" />
        </button>
        <div className="coverImgContainer"><TrackArtwork track={entry.track} alt={`${entry.track.album} album cover`} className="coverImg" draggable={false} /></div>
      </div>
      <span className="trackName trackDescriptor" inert={!available}>
        <span className="trackTitleText" title={entry.track.name}>{entry.track.name}</span>
        <small className="queueTrackArtist"><ArtistLinks track={entry.track} onOpenEntity={onOpenEntity} /></small>
      </span>
      <span className="artistName trackDescriptor" title={artists} inert={!available}><ArtistLinks track={entry.track} onOpenEntity={onOpenEntity} /></span>
      <span className="albumName trackDescriptor" title={entry.track.album} inert={!available}>
        <button type="button" className="entityLink" onClick={event => { event.stopPropagation(); onOpenEntity({ kind: "album", album: albumForTrack(entry.track) }); }}>{entry.track.album}</button>
      </span>
      <TrackExtraCells track={entry.track} />
      <span className="trackDuration trackDescriptor">{formatDuration(entry.track.durationSeconds)}</span>
      <button type="button" className="trackCollectionMenuTrigger"
        aria-label={`${selecting ? selected ? "Deselect" : "Select" : "Library options for"} ${entry.track.name}`}
        aria-haspopup={selecting ? undefined : "menu"}
        aria-expanded={selecting ? undefined : collectionMenuOpen}
        onClick={event => onAction("collection", event, entry)}
        data-collection-menu-trigger data-collection-menu-open={collectionMenuOpen && !selecting ? "true" : undefined}>
        <img src={selecting ? selected ? "/select.svg" : "/no-select.svg" : "/menu.svg"}
          alt={selecting ? "Selection status" : "Menu"} className={selecting ? "selectionIndicator" : undefined} />
      </button>
    </div>
  );
});

/**
 * Keep the queue's rows mounted through the exit so the panel can reverse mid-transition.
 */
export function BigscreenQueue({ open, ...props }: QueueProps & { open: boolean }) {
  const [retained, setRetained] = useState(open);
  if (open && !retained) setRetained(true);
  const instant = reducedMotion() || lowGraphics();
  const duration = expressiveMotion() ? motion.smooth.duration : motion.enter.duration;
  useEffect(() => {
    if (open || !retained) return;
    if (instant) { setRetained(false); return; }
    // A toggle before the next paint may leave no transition to end.
    const timer = setTimeout(() => setRetained(false), duration + 50);
    return () => clearTimeout(timer);
  }, [open, retained, instant, duration]);
  const settle = (event: React.TransitionEvent<HTMLElement>) => {
    if (!open && event.target === event.currentTarget && event.propertyName === "opacity") setRetained(false);
  };
  return (
    <aside id="bigscreenQueue" className="bigscreenQueue" aria-labelledby="bigscreenQueueTitle"
      data-open={open || undefined} inert={!open} aria-hidden={!open} onTransitionEnd={settle}>
      {(open || (retained && !instant)) && <Queue {...props} open={open} />}
    </aside>
  );
}
