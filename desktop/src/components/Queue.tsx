import { creditsAction } from "../utils/trackMenu";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { QueueEntry, QueueHistoryEntry, QueueId, QueueItem, Track } from "../types/music";
import { useRangeSelection } from "../hooks/useRangeSelection";
import { useQueueList, type QueueListEntry } from "../hooks/useQueueList";
import { useVirtualWindow } from "../hooks/useVirtualWindow";
import type { QueueEntryRef } from "../utils/queueNavigation";
import { TrackArtwork } from "./TrackArtwork";
import { TrackCollectionMenu, type PlaylistMenuOptions, type TrackCollectionAction } from "./TrackCollectionMenu";
import { isTrackAvailable, unavailableReason, useServiceAvailability } from "../hooks/useServiceAvailability";
import { TrackColumnHeader } from "./TrackColumnHeader";
import { TrackExtraCells } from "./TrackExtraCells";
import { PerfProfiler } from "./PerfProfiler";
import { reducedMotion } from "../utils/reducedMotion";
import { lowGraphics } from "../utils/graphicsTier";
import { expressiveMotion, motion } from "../utils/motion";
import { VirtualSpacer } from "./VirtualSpacer";
import { albumForTrack, type BrowseEntity } from "../utils/browse";
import { ArtistLinks } from "./ArtistLinks";
import { hasDirectSongAction, playSongOnDoubleClick, songMenuPosition, type MenuPosition } from "../utils/trackMenu";
import { PageFilterBar, type PageFilterBarProps } from "./PageFilterBar";
import { QueueHeading } from "./QueueHeading";
import { useStableCallback } from "../hooks/useStableCallback";
import { revealListItem } from "../utils/revealListItem";
import "./LibraryView.css";
import "./Queue.css";

export type QueueProps = {
  current: QueueItem | undefined;
  isPlaying: boolean;
  onTogglePlayback: () => void;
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
  /** Narrows the rows shown, from the filter shortcut pressed twice. */
  filter?: PageFilterBarProps | null;
};

type RowAction = "select" | "toggle" | "menu" | "play" | "start";
type EntryAction = (action: RowAction, event: React.MouseEvent<HTMLElement>, entry: QueueListEntry) => void;

function Queue({ open, ...props }: QueueProps & { open: boolean }) {
  const connectedServices = useServiceAvailability();
  const [menu, setMenu] = useState<{ /** Absent for the selection's menu. */ entry?: QueueListEntry; at: MenuPosition } | null>(null);
  const { current, upcomingEntries } = props;
  const queue = useQueueList({
    history: props.historyEntries, current, upcoming: upcomingEntries, query: props.filter?.query ?? "",
    reorderEntries: props.reorderEntries, onDragStart: () => setMenu(null),
  });
  const { shown, suppressClick } = queue;
  const history = queue.entries.filter(entry => entry.historyId !== undefined);
  const upcoming = queue.entries.filter(entry => entry.queueId !== undefined);
  const selectableIds = useMemo(() => shown.filter(entry => !entry.current && isTrackAvailable(entry.track, connectedServices)).map(({ id }) => id), [shown, connectedServices]);
  const selection = useRangeSelection(selectableIds);
  useEffect(() => { if (!open) setMenu(null); }, [open]);
  const columnHeaderRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    selection.clear();
    setMenu(null);
  }, [selectableIds, selection.clear]);

  function playEntry(entry: QueueListEntry) {
    if (entry.current) { props.onTogglePlayback(); return; }
    queue.followNext();
    if (entry.historyId !== undefined) props.replayHistory(entry.historyId);
    else if (entry.queueId !== undefined) props.jumpTo(entry.queueId);
  }

  function removeEntries(removed: QueueListEntry[]) {
    const queueIds = removed.flatMap(entry => entry.queueId === undefined ? [] : [entry.queueId]);
    const historyIds = removed.flatMap(entry => entry.historyId === undefined ? [] : [entry.historyId]);
    if (queueIds.length) props.deleteEntries(queueIds);
    if (historyIds.length) props.deleteHistoryEntries(historyIds);
    selection.clear();
    setMenu(null);
  }

  const selected = selection.isSelecting ? shown.filter(entry => selection.selectedIds.has(entry.id)) : [];
  function entryActions(entry: QueueListEntry): TrackCollectionAction[] {
    const { track } = entry;
    return [
      entry.current && props.isPlaying
        ? { label: "Pause", icon: "/pause.svg", onSelect: () => playEntry(entry) }
        : { label: entry.historyId ? "Play Again" : "Play", icon: "/play.svg", onSelect: () => playEntry(entry) },
      ...(entry.historyId && current ? [
        { label: "Play Next", icon: "/play-next.svg", onSelect: () => queue.queueUp([entry], "next") },
        { label: "Add to Queue", icon: "/add-to-queue.svg", onSelect: () => queue.queueUp([entry], "last") },
      ] : []),
      ...(entry.queueId === undefined ? [] : [
        { label: "Move to Front", icon: "/play-next.svg", whenUnavailable: true, disabled: entry.queueId === upcomingEntries[0]?.queueId, onSelect: () => queue.queueUp([entry], "next") },
      ]),
      ...(entry.current ? [] : [
        { label: entry.historyId ? "Remove from History" : "Remove from Queue", icon: "/delete.svg", group: "remove" as const, whenUnavailable: true, onSelect: () => removeEntries([entry]) },
      ]),
      ...(props.addToLibrary && track.provider !== "local" && !props.savedTrackIds?.has(track.globalId)
        ? [{ label: "Add to Library", icon: "/add.svg", onSelect: () => props.addToLibrary!(track) }] : []),
      { label: "Go to Album", icon: "/album.svg", onSelect: () => props.onOpenEntity({ kind: "album", album: albumForTrack(track), revealTrack: { trackId: track.globalId } }) },
      ...creditsAction(track),
    ];
  }

  const actions = useRef<EntryAction>(() => {});
  actions.current = (action, event, entry) => {
    if (!isTrackAvailable(entry.track) && action !== "menu") return;
    if (!entry.current && suppressClick.current && event.detail !== 0) return;
    switch (action) {
      // The song playing isn't part of the queue's selection, so it only clears it.
      case "select": if (hasDirectSongAction(event.target)) break;
        if (entry.current) selection.clear(); else selection.select(entry.id, event);
        break;
      case "toggle": selection.toggle(entry.id); break;
      case "menu": {
        const at = songMenuPosition(event);
        const together = selection.isSelecting && selection.selectedIds.has(entry.id);
        if (!together) {
          if (isTrackAvailable(entry.track) && !entry.current) selection.select(entry.id); else selection.clear();
        }
        setMenu({ entry: together ? undefined : entry, at });
        break;
      }
      case "start": if (!entry.current || !props.isPlaying) playEntry(entry); break;
      case "play": setMenu(null); playEntry(entry); break;
    }
  };
  const onAction = useCallback<EntryAction>((action, event, entry) => actions.current(action, event, entry), []);
  const rowProps = { selecting: selection.isSelecting, selectedIds: selection.selectedIds, menuEntryId: menu?.entry?.id, onAction, onOpenEntity: props.onOpenEntity, revealedId: queue.revealedId, revealKey: queue.revealKey };
  const duration = upcoming.reduce((total, entry) => total + entry.track.durationSeconds, 0);

  return (
    <PerfProfiler id="queue">
      {open && menu?.entry && createPortal(<TrackCollectionMenu key={menu.entry.id} trackId={menu.entry.track.globalId} onClose={() => setMenu(null)}
        track={menu.entry.track} playlistOptions={props.playlistOptions}
        {...menu.at} actions={entryActions(menu.entry)} />, document.body)}
      {open && menu && !menu.entry && selected.length > 0 && createPortal(<TrackCollectionMenu trackId="" onClose={() => setMenu(null)}
        tracks={[...new Map(selected.map(({ track }) => [track.globalId, track])).values()]} playlistOptions={props.playlistOptions}
        {...menu.at} actions={[
          ...(current ? [{ label: selected.every(entry => entry.queueId !== undefined) ? "Move to Front" : "Play Next",
            icon: "/play-next.svg", onSelect: () => queue.queueUp(selected, "next") }] : []),
          { label: "Remove", icon: "/delete.svg", group: "remove" as const, onSelect: () => removeEntries(selected) },
          { label: "Deselect All", icon: "/no-select.svg", onSelect: selection.clear },
        ]} />, document.body)}
      <div className="queueView">
        <QueueHeading section={queue.section} onShow={queue.show} played={history.length} upcoming={upcoming.length} durationSeconds={duration}
          onClearPlayed={() => removeEntries(history)} onClearUpcoming={() => removeEntries(upcoming)}>
          {selection.isSelecting && <div className="selectionActionMenu" role="group" aria-label="Selected queue entries">
            <button type="button" className="selectionRemoveAction" onClick={() => removeEntries(selected)}>Remove</button>
            <button type="button" onClick={selection.clear}>Cancel</button>
          </div>}
        </QueueHeading>
        <div id="queueList" className="libraryView" data-empty={!shown.length || undefined}
          data-selecting={selection.isSelecting || undefined}>
          {shown.length > 0 && <TrackColumnHeader headerRef={columnHeaderRef} />}
          <div className="queueScroll smoothScroll" {...queue.scrollerProps}>
            <div style={queue.contentStyle}>
              {queue.showEarlier && <button type="button" className="queueEarlier" onClick={queue.showEarlier}>Show earlier</button>}
              <QueueRows entries={shown} isPlaying={props.isPlaying} listRef={queue.listRef} {...rowProps}
                onPointerDown={queue.onPointerDown} draggedId={queue.draggedId} />
              {upcoming.length === 0 && <p className="queueEmpty uiMessage">Nothing up next.</p>}
            </div>
          </div>
        </div>
        {props.filter && <PageFilterBar {...props.filter} matches={queue.matchCount} label="Filter the queue" className="queueFilter" />}
      </div>
    </PerfProfiler>
  );
}

type RowProps = {
  selecting: boolean;
  selectedIds: ReadonlySet<string>;
  menuEntryId?: string;
  onAction: EntryAction;
  onOpenEntity: (entity: BrowseEntity) => void;
  onPointerDown?: (event: React.PointerEvent<HTMLDivElement>, index: number) => void;
  /** The filter's single match, shown in place. */
  revealedId?: string | null;
  revealKey?: string | null;
};

function QueueRows({ entries, isPlaying, listRef: rowsRef, draggedId, revealedId, revealKey, ...props }: RowProps & {
  entries: QueueListEntry[];
  isPlaying: boolean;
  listRef: React.RefObject<HTMLDivElement | null>;
  draggedId?: string | null;
}) {
  const virtual = useVirtualWindow({
    count: entries.length, enabled: entries.length > 120, probeRef: rowsRef, probeIsContainer: true,
    fallback: { rowHeight: 64 }, cacheKey: "bigscreen-queue", overscanRows: 10,
    pinnedIndex: draggedId ? entries.findIndex(entry => entry.id === draggedId) : null,
  });
  const scrollToRevealed = useStableCallback(() => {
    const index = entries.findIndex(entry => entry.id === revealedId);
    if (index >= 0 && rowsRef.current) revealListItem(rowsRef.current, index, virtual.start);
  });
  useEffect(() => {
    if (!revealKey) return;
    const frame = requestAnimationFrame(scrollToRevealed);
    return () => cancelAnimationFrame(frame);
  }, [revealKey, scrollToRevealed]);
  return (
    <div className="queueEntries" role="list" aria-label="Queue" ref={rowsRef}>
      {virtual.topSpace > 0 && <VirtualSpacer position="top" height={virtual.topSpace} />}
      {entries.slice(virtual.start, virtual.end).map((entry, offset) => <QueueRow
        key={entry.id} entry={entry} index={virtual.start + offset} {...props} isPlaying={entry.current && isPlaying}
        selected={props.selectedIds.has(entry.id)} menuOpen={props.menuEntryId === entry.id} dragging={entry.id === draggedId}
        revealed={entry.id === revealedId}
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
const QueueRow = memo(function QueueRow({ entry, index, selecting: selectionActive, selected, menuOpen, isPlaying = false, onAction, onOpenEntity, onPointerDown, dragging, revealed }: Omit<RowProps, "selectedIds" | "menuEntryId" | "revealedId" | "revealKey"> & {
  entry: QueueListEntry;
  index: number;
  selected: boolean;
  isPlaying?: boolean;
  menuOpen?: boolean;
  dragging?: boolean;
  revealed?: boolean;
}) {
  const connected = useServiceAvailability();
  const available = isTrackAvailable(entry.track, connected);
  const selecting = selectionActive && available && !entry.current;
  const draggable = onPointerDown && available && !entry.current;
  return (
    <div className="libraryItem queueRow queueItem" role="listitem" data-virtual-item="" data-track-id={entry.id}
      data-played={entry.historyId !== undefined ? "true" : undefined}
      data-now-playing={entry.current ? isPlaying ? "playing" : "paused" : undefined} aria-current={entry.current ? "true" : undefined}
      data-unavailable={!available ? "true" : undefined} data-tooltip={unavailableReason(entry.track, connected)}
      data-selected={selected ? "true" : undefined} data-selecting={selecting ? "true" : undefined}
      data-menu-open={menuOpen ? "true" : undefined} data-revealed={revealed ? "true" : undefined}
      data-reorderable={draggable ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined} draggable={false}
      onClick={event => onAction("select", event, entry)}
      onContextMenu={event => onAction("menu", event, entry)}
      onDoubleClick={event => playSongOnDoubleClick(event, () => onAction("start", event, entry))}
      onPointerDown={draggable ? event => onPointerDown(event, index) : undefined} onDragStart={event => event.preventDefault()}>
      <div className="trackLeading" inert={!available}>
        <button type="button" className="trackPlayButton" disabled={!available}
          aria-label={`${isPlaying ? "Pause" : entry.historyId !== undefined ? "Play again" : "Play"} ${entry.track.name}`}
          onClick={event => onAction("play", event, entry)}>
          <img src={isPlaying ? "/pause.svg" : "/play.svg"} alt="" aria-hidden="true" />
        </button>
        <div className="coverImgContainer"><TrackArtwork track={entry.track} alt={`${entry.track.album} album cover`} className="coverImg" draggable={false} /></div>
      </div>
      <span className="trackName trackDescriptor" inert={!available}>
        <span className="trackTitleText">{entry.track.name}</span>
        <small className="queueTrackArtist"><ArtistLinks track={entry.track} onOpenEntity={onOpenEntity} />{entry.addedBy && ` · Added by ${entry.addedBy}`}</small>
      </span>
      <span className="artistName trackDescriptor" inert={!available}><ArtistLinks track={entry.track} onOpenEntity={onOpenEntity} /></span>
      <span className="albumName trackDescriptor" inert={!available}>
        <button type="button" className="entityLink" onClick={event => { event.stopPropagation(); onOpenEntity({ kind: "album", album: albumForTrack(entry.track) }); }}>{entry.track.album}</button>
      </span>
      <TrackExtraCells track={entry.track} />
      <span className="trackDuration trackDescriptor">{formatDuration(entry.track.durationSeconds)}</span>
      <button type="button" className="trackCollectionMenuTrigger"
        aria-label={`${selecting ? selected ? "Deselect" : "Select" : "Actions for"} ${entry.track.name}`}
        aria-haspopup={selecting ? undefined : "menu"}
        aria-expanded={selecting ? undefined : menuOpen}
        onClick={event => onAction(selecting ? "toggle" : "menu", event, entry)}
        data-collection-menu-trigger>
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
  // Already open when the player opens, it's there with the player rather than sliding in after it.
  const [openOnArrival, setOpenOnArrival] = useState(open);
  if (!open && openOnArrival) setOpenOnArrival(false);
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
    <aside id="bigscreenQueue" className="bigscreenQueue" aria-label="Queue"
      data-open={open || undefined} data-open-on-arrival={openOnArrival || undefined} inert={!open} aria-hidden={!open} onTransitionEnd={settle}>
      {(open || (retained && !instant)) && <Queue {...props} open={open} />}
    </aside>
  );
}
