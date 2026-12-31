import { visitingFriend } from "../api/serverConnection";
import { memo, useCallback, useEffect, useInsertionEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { ListeningEntry } from "../hooks/useListeningHistory";
import { useRangeSelection } from "../hooks/useRangeSelection";
import { isTrackAvailable, unavailableReason, useServiceAvailability } from "../hooks/useServiceAvailability";
import { useQueueList, type QueueListEntry } from "../hooks/useQueueList";
import { useVirtualWindow } from "../hooks/useVirtualWindow";
import type { QueueEntry, QueueHistoryEntry, QueueId, QueueItem, Track } from "../types/music";
import { albumForTrack, type BrowseEntity } from "../utils/browse";
import type { QueueEntryRef } from "../utils/queueNavigation";
import { creditsAction, hasDirectSongAction, playSongOnDoubleClick, songMenuPosition, trackPlaybackActions, type MenuPosition } from "../utils/trackMenu";
import { ArtistLinks } from "./ArtistLinks";
import { SidebarResize } from "./SidebarResize";
import { useStableCallback } from "../hooks/useStableCallback";
import { revealListItem } from "../utils/revealListItem";
import { PageFilterBar, type PageFilterBarProps } from "./PageFilterBar";
import { TrackArtwork } from "./TrackArtwork";
import { TrackCollectionMenu, type PlaylistMenuOptions, type TrackCollectionAction } from "./TrackCollectionMenu";
import { VirtualSpacer } from "./VirtualSpacer";
import { BackToCurrent, QueueHeading } from "./QueueHeading";
import "./LibraryView.css";
import "./PlaybackSidebar.css";
import { useLens } from "../hooks/useLens";

const views = [
  { id: "queue", label: "Queue", icon: "/queue.svg" },
  { id: "lyrics", label: "Lyrics", icon: "/lyrics-fill.svg" },
] as const;

export type PlaybackSidebarView = typeof views[number]["id"];

type SidebarTracksProps = {
  current: QueueItem | undefined;
  isPlaying: boolean;
  onTogglePlayback: () => void;
  upcoming: QueueEntry[];
  history: QueueHistoryEntry[];
  onJumpTo: (id: QueueId) => void;
  onReplayHistory: (historyId: string) => void;
  onRemove: (ids: QueueId[]) => void;
  onRemoveHistory: (historyIds: string[]) => void;
  reorderEntries: (history: QueueEntryRef[], upcoming: QueueEntryRef[]) => void;
  recent: ListeningEntry[];
  recentError: string | null;
  onRecentAction: (action: "standalone" | "next" | "queue", track: Track) => void;
  onOpenEntity: (entity: BrowseEntity) => void;
  playlistOptions: PlaylistMenuOptions;
  savedTrackIds: ReadonlySet<string>;
  addToLibrary: (track: Track) => void;
  /** Narrows the rows shown, from the queue’s search shortcut. */
  filter?: PageFilterBarProps | null;
};

type PlaybackSidebarProps = SidebarTracksProps & {
  view: PlaybackSidebarView;
  preferredWidth: number | null;
  /** The width the user settled on, after a drag ends or a key resizes it. */
  onResize: (width: number) => void;
  onChangeView: (view: PlaybackSidebarView) => void;
  onClose: () => void;
  lyrics: ReactNode;
};

export function PlaybackSidebar({
  view, preferredWidth, onResize, onChangeView, onClose, lyrics, ...tracks
}: PlaybackSidebarProps) {
  const tabs = useLens<HTMLDivElement>('[aria-selected="true"]');
  const aside = useRef<HTMLElement>(null);
  // Tells the track list's container query the sidebar is open (LibraryView.css), in the same commit;
  // first before the list measures itself, as SidebarResize does with the width.
  useInsertionEffect(() => {
    document.querySelector(".appViewport")?.toggleAttribute("data-playback-sidebar", true);
  }, []);
  useLayoutEffect(() => {
    const viewport = aside.current?.parentElement;
    if (!viewport?.matches(".appViewport")) return;
    viewport.toggleAttribute("data-playback-sidebar", true);
    return () => viewport.removeAttribute("data-playback-sidebar");
  }, []);
  return (
    <aside ref={aside} className="playbackSidebar" id="playbackSidebar" aria-label="Playback sidebar"
      onKeyDown={event => { if (event.key === " " && event.target instanceof HTMLButtonElement) event.stopPropagation(); }}>
      <SidebarResize edge="left" property="--playback-sidebar-width" label="Playback sidebar width" controls="playbackSidebar"
        min={MIN_SIDEBAR_WIDTH} max={MAX_SIDEBAR_WIDTH} defaultWidth={windowWidth => Math.min(380, windowWidth * 0.28)}
        preferredWidth={preferredWidth} onResize={onResize} />
      <header className="playbackSidebarHeader">
        <button type="button" className="xContainer playbackSidebarClose" aria-label="Close playback sidebar"
          onClick={onClose}>
          <img className="closeBtn" src="/x.svg" alt="" />
        </button>
        <div ref={tabs.group} className="playbackSidebarTabs uiLensGroup" role="tablist" aria-label="Playback sidebar view">
          <span ref={tabs.lens} className="uiLens" aria-hidden="true" />
          {views.map(({ id, label, icon }) => (
            <button key={id} id={`playbackSidebarTab-${id}`} type="button" role="tab" aria-selected={view === id} aria-controls="playbackSidebarPanel"
              aria-label={label} data-tooltip={label} onClick={() => onChangeView(id)}><img src={icon} alt="" /></button>
          ))}
        </div>
      </header>
      <div className="playbackSidebarPanel" id="playbackSidebarPanel" role="tabpanel" aria-labelledby={`playbackSidebarTab-${view}`}>
        {view === "lyrics" ? lyrics : <SidebarTracks {...tracks} />}
      </div>
    </aside>
  );
}

const MIN_SIDEBAR_WIDTH = 320;
const MAX_SIDEBAR_WIDTH = 520;

const ROW_HEIGHT = 60;
const VIRTUALIZE_AFTER_ROWS = 120;

type SidebarMenu = { at: MenuPosition } & (
  | { kind: "song"; id: string }
  /** The song menu for every selected song at once. */
  | { kind: "selection" }
  /** The selection bar's Add to Playlist. */
  | { kind: "picker" }
);
type RowAction = "select" | "toggle" | "menu" | "play" | "start";
type EntryAction = (action: RowAction, event: MouseEvent<HTMLElement>, entry: QueueListEntry) => void;

function SidebarTracks({
  current, isPlaying, onTogglePlayback, upcoming, history,
  onJumpTo, onReplayHistory, onRemove, onRemoveHistory, reorderEntries,
  recent, recentError, onRecentAction, onOpenEntity, playlistOptions, savedTrackIds, addToLibrary, filter,
}: SidebarTracksProps) {
  const connected = useServiceAvailability();
  const [menu, setMenu] = useState<SidebarMenu | null>(null);
  const older = useMemo(() => [...recent].sort((a, b) => a.lastPlayedAt - b.lastPlayedAt).map(({ track }) => track), [recent]);
  const queue = useQueueList({
    history, current, upcoming, recent: older, query: filter?.query ?? "", reorderEntries, onDragStart: () => setMenu(null),
  });
  const { shown, suppressClick } = queue;

  const selectableIds = useMemo(() => shown
    .filter(entry => !entry.current && isTrackAvailable(entry.track, connected)).map(({ id }) => id), [shown, connected]);
  const selection = useRangeSelection(selectableIds, ids => {
    // Older listening history isn't the queue's to remove.
    const removable = shown.filter(entry => ids.has(entry.id) && !entry.recent);
    if (removable.length) removeEntries(removable);
    return removable.length > 0;
  });
  const selectionOrder = useMemo(() => selectableIds.join("|"), [selectableIds]);
  useEffect(() => { selection.clear(); }, [selectionOrder, selection.clear]);

  const menuId = menu?.kind === "song" ? menu.id : undefined;
  const menuEntry = menuId === undefined ? undefined : shown.find(entry => entry.id === menuId);
  const menuAvailable = menuEntry !== undefined && isTrackAvailable(menuEntry.track, connected);
  const menuRemovable = menuEntry?.queueId !== undefined || menuEntry?.historyId !== undefined;
  const menuCanOpen = menuAvailable || menuRemovable;
  useEffect(() => { if (menuId && !menuCanOpen) setMenu(null); }, [menuId, menuCanOpen]);
  const selected = selection.isSelecting ? shown.filter(entry => selection.selectedIds.has(entry.id)) : [];
  const removableSelected = selected.filter(entry => entry.queueId !== undefined || entry.historyId !== undefined);

  const closeMenu = () => setMenu(null);

  function removeEntries(entries: QueueListEntry[]) {
    const queueIds = entries.flatMap(({ queueId }) => queueId === undefined ? [] : [queueId]);
    const historyIds = entries.flatMap(({ historyId }) => historyId === undefined ? [] : [historyId]);
    if (queueIds.length) onRemove(queueIds);
    if (historyIds.length) onRemoveHistory(historyIds);
    selection.clear();
    setMenu(null);
  }

  function playEntry(entry: QueueListEntry) {
    if (entry.current) { onTogglePlayback(); return; }
    queue.followNext();
    if (entry.queueId !== undefined) onJumpTo(entry.queueId);
    else if (entry.historyId !== undefined) onReplayHistory(entry.historyId);
    else onRecentAction("standalone", entry.track);
  }

  function playbackActions(entry: QueueListEntry): TrackCollectionAction[] {
    if (entry.current) return [isPlaying
      ? { label: "Pause", icon: "/pause.svg", onSelect: onTogglePlayback }
      : { label: "Play", icon: "/play.svg", onSelect: onTogglePlayback }];
    if (entry.queueId !== undefined) return [
      { label: "Play", icon: "/play.svg", onSelect: () => playEntry(entry) },
      { label: "Move to Front", icon: "/play-next.svg", whenUnavailable: true, disabled: entry.queueId === upcoming[0]?.queueId, onSelect: () => queue.queueUp([entry], "next") },
      { label: "Remove from Queue", icon: "/delete.svg", group: "remove" as const, whenUnavailable: true, onSelect: () => removeEntries([entry]) },
    ];
    if (entry.historyId !== undefined) return [
      { label: "Play Again", icon: "/play.svg", onSelect: () => playEntry(entry) },
      ...(current ? [
        { label: "Play Next", icon: "/play-next.svg", onSelect: () => queue.queueUp([entry], "next") },
        { label: "Add to Queue", icon: "/add-to-queue.svg", onSelect: () => queue.queueUp([entry], "last") },
      ] : []),
      { label: "Remove from History", icon: "/delete.svg", group: "remove" as const, whenUnavailable: true, onSelect: () => removeEntries([entry]) },
    ];
    return trackPlaybackActions({
      playOnly: () => onRecentAction("standalone", entry.track),
      playNext: () => onRecentAction("next", entry.track),
      addToQueue: () => onRecentAction("queue", entry.track),
    });
  }

  /** The song playing isn't part of the queue's selection, so it only clears it. */
  function selectEntry(entry: QueueListEntry, modifiers?: MouseEvent) {
    if (selectableIds.includes(entry.id)) selection.select(entry.id, modifiers);
    else selection.clear();
  }

  // Stable, so the playback clock and menus re-render only the rows they change.
  const actions = useRef<EntryAction>(() => {});
  actions.current = (action, event, entry) => {
    const available = isTrackAvailable(entry.track, connected);
    // A click that ended a drag never opens or plays anything.
    if (!entry.current && suppressClick.current && event.detail !== 0) return;
    const removable = entry.queueId !== undefined || entry.historyId !== undefined;
    if (!available && !entry.current && !(action === "menu" && removable)) return;
    switch (action) {
      case "select": if (!hasDirectSongAction(event.target)) selectEntry(entry, event); break;
      case "toggle": selection.toggle(entry.id); break;
      case "menu": {
        const at = songMenuPosition(event);
        if (selection.isSelecting && selection.selectedIds.has(entry.id)) {
          setMenu({ kind: "selection", at });
          break;
        }
        selectEntry(entry);
        setMenu({ kind: "song", id: entry.id, at });
        break;
      }
      case "start":
      case "play":
        if (action === "start" && entry.current && isPlaying) break;
        setMenu(null);
        playEntry(entry);
        break;
    }
  };
  const onAction = useCallback<EntryAction>((action, event, entry) => actions.current(action, event, entry), []);

  const rowProps = {
    selecting: selection.isSelecting, selectedIds: selection.selectedIds, menuId,
    onAction, onOpenEntity, draggedId: queue.draggedId, revealedId: queue.revealedId, revealKey: queue.revealKey,
  };
  const playedByQueue = queue.entries.filter(entry => entry.historyId !== undefined);
  const upcomingEntries = queue.entries.filter(entry => entry.queueId !== undefined);
  const upcomingDuration = upcoming.reduce((total, entry) => total + entry.track.durationSeconds, 0);

  return (
    <>
      {menu?.kind === "song" && menuEntry && menuCanOpen && <TrackCollectionMenu trackId={menuEntry.track.globalId} track={menuEntry.track}
        {...menu.at} onClose={closeMenu}
        playlistOptions={menuAvailable ? playlistOptions : undefined}
        actions={[
          ...playbackActions(menuEntry),
          ...(menuEntry.track.provider !== "local" && !savedTrackIds.has(menuEntry.track.globalId)
            ? [{ label: "Add to Library", icon: "/add.svg", onSelect: () => addToLibrary(menuEntry.track) }] : []),
          { label: "Go to Album", icon: "/album.svg", onSelect: () => onOpenEntity({ kind: "album", album: albumForTrack(menuEntry.track), revealTrack: { trackId: menuEntry.track.globalId } }) },
          ...creditsAction(menuEntry.track),
        ]}
      />}
      {(menu?.kind === "selection" || menu?.kind === "picker") && selected.length > 0 && <TrackCollectionMenu key={menu.kind} trackId=""
        tracks={[...new Map(selected.map(({ track }) => [track.globalId, track])).values()]}
        startWithPlaylistPicker={menu.kind === "picker"} playlistOptions={playlistOptions}
        {...menu.at} onClose={closeMenu}
        actions={[
          ...(current ? [{ label: selected.every(entry => entry.queueId !== undefined) ? "Move to Front" : "Play Next",
            icon: "/play-next.svg", onSelect: () => queue.queueUp(selected, "next") }] : []),
          ...(removableSelected.length ? [{ label: "Remove", icon: "/delete.svg", group: "remove" as const, onSelect: () => removeEntries(removableSelected) }] : []),
          { label: "Deselect All", icon: "/no-select.svg", onSelect: selection.clear },
        ]} />}

      {selection.isSelecting && <div className="selectionActionMenu playbackSidebarSelection uiMenu" role="group" aria-label="Selected songs">
        <button type="button" className="selectionRemoveAction" disabled={!removableSelected.length}
          onClick={() => removeEntries(removableSelected)}>Remove</button>
        {!visitingFriend() && <button type="button" onClick={event => setMenu({ kind: "picker", at: songMenuPosition(event) })}>Add to Playlist</button>}
        <button type="button" onClick={selection.clear}>Cancel</button>
      </div>}

      <QueueHeading section={queue.section} onShow={queue.show}
        played={queue.entries.filter(entry => entry.historyId !== undefined || entry.recent).length}
        upcoming={upcoming.length} durationSeconds={upcomingDuration}
        // Listening history isn't the queue's to clear; this clears the queue's own plays.
        onClearPlayed={playedByQueue.length ? () => removeEntries(playedByQueue) : undefined}
        onClearUpcoming={() => removeEntries(upcomingEntries)} />
      {recentError && queue.section === "played" && <p className="playbackSidebarMessage uiMessage" role="alert">{recentError}</p>}
      <div className="playbackSidebarScroll" {...queue.scrollerProps} data-selecting={selection.isSelecting || undefined}>
        <div style={queue.contentStyle}>
          {queue.showEarlier && <button type="button" className="queueEarlier" onClick={queue.showEarlier}>Show earlier</button>}
          <SidebarRows entries={shown} restIndex={queue.restIndex} isPlaying={isPlaying} listRef={queue.listRef}
            onPointerDown={queue.onPointerDown} {...rowProps} />
          {!current ? <p className="playbackSidebarMessage uiMessage">Nothing is playing.</p>
            : upcoming.length === 0 && <p className="playbackSidebarMessage uiMessage">Nothing up next.</p>}
        </div>
      </div>
      <BackToCurrent away={queue.away} onShow={queue.show} />
      {filter && <PageFilterBar {...filter} matches={queue.matchCount} label="Filter the queue" className="queueFilter" />}
    </>
  );
}

type RowsProps = {
  selecting: boolean;
  selectedIds: ReadonlySet<string>;
  menuId?: string;
  onAction: EntryAction;
  onOpenEntity: (entity: BrowseEntity) => void;
  draggedId: string | null;
  onPointerDown?: (event: React.PointerEvent<HTMLDivElement>, index: number) => void;
  /** The filter's single match, shown in place. */
  revealedId?: string | null;
  revealKey?: string | null;
};

function SidebarRows({ entries, restIndex, isPlaying, listRef: list, selectedIds, menuId, draggedId, revealedId, revealKey, ...props }: RowsProps & {
  entries: QueueListEntry[];
  /** Where what's playing sits; the songs after it are numbered from it. */
  restIndex: number;
  isPlaying: boolean;
  listRef: React.RefObject<HTMLDivElement | null>;
}) {
  const virtual = useVirtualWindow({
    count: entries.length, enabled: entries.length > VIRTUALIZE_AFTER_ROWS, probeRef: list, probeIsContainer: true,
    fallback: { rowHeight: ROW_HEIGHT }, cacheKey: "playback-sidebar", overscanRows: 10,
    pinnedIndex: draggedId ? entries.findIndex(entry => entry.id === draggedId) : null,
  });
  const scrollToRevealed = useStableCallback(() => {
    const index = entries.findIndex(entry => entry.id === revealedId);
    if (index >= 0 && list.current) revealListItem(list.current, index, virtual.start);
  });
  useEffect(() => {
    if (!revealKey) return;
    const frame = requestAnimationFrame(scrollToRevealed);
    return () => cancelAnimationFrame(frame);
  }, [revealKey, scrollToRevealed]);
  return (
    <div className="playbackSidebarRows" role="list" aria-label="Queue" ref={list}>
      {virtual.topSpace > 0 && <VirtualSpacer position="top" height={virtual.topSpace} />}
      {entries.slice(virtual.start, virtual.end).map((entry, offset) => <SidebarRow
        key={entry.id} entry={entry} index={virtual.start + offset} {...props}
        number={entry.queueId === undefined ? undefined : virtual.start + offset - restIndex + (entries[restIndex]?.current ? 0 : 1)}
        isPlaying={entry.current && isPlaying}
        selected={selectedIds.has(entry.id)} menuOpen={menuId === entry.id} dragging={entry.id === draggedId}
        revealed={entry.id === revealedId} />)}
      {virtual.bottomSpace > 0 && <VirtualSpacer position="bottom" height={virtual.bottomSpace} />}
    </div>
  );
}

/** A song row with the same parts, classes and gestures as every other song list (TrackList.tsx). */
const SidebarRow = memo(function SidebarRow({
  entry, index, number, selecting: selectionActive, selected, menuOpen, isPlaying = false, onAction, onOpenEntity,
  onPointerDown, dragging, revealed = false,
}: Omit<RowsProps, "selectedIds" | "menuId" | "draggedId" | "revealedId" | "revealKey"> & {
  revealed?: boolean;
  entry: QueueListEntry;
  index: number;
  /** Its place in what's next. */
  number?: number;
  selected: boolean;
  menuOpen: boolean;
  dragging: boolean;
  isPlaying?: boolean;
}) {
  const connected = useServiceAvailability();
  const { track } = entry;
  const available = isTrackAvailable(track, connected);
  const selecting = selectionActive && available && !entry.current;
  const pausing = entry.current && isPlaying;
  return (
    <div className="libraryItem queueRow playbackSidebarRow" role="listitem" data-track-id={entry.id} data-virtual-item=""
      data-unavailable={!available ? "true" : undefined} data-tooltip={unavailableReason(track, connected)} data-played={entry.historyId !== undefined || entry.recent ? "true" : undefined}
      data-now-playing={entry.current ? isPlaying ? "playing" : "paused" : undefined}
      aria-current={entry.current ? "true" : undefined}
      data-selecting={selecting ? "true" : undefined} data-selected={selected ? "true" : undefined}
      data-revealed={revealed ? "true" : undefined} data-menu-open={menuOpen ? "true" : undefined} data-reorderable={onPointerDown && available && !entry.current ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      onPointerDown={onPointerDown && available && !entry.current ? event => onPointerDown(event, index) : undefined}
      onClick={event => onAction("select", event, entry)}
      onContextMenu={event => onAction("menu", event, entry)}
      onDoubleClick={event => playSongOnDoubleClick(event, () => onAction("start", event, entry))}
      onDragStart={event => event.preventDefault()} draggable={false}>
      <div className="trackLeading" inert={!available && !entry.current}>
        {/* Up next counts down the queue as a playlist counts its songs, until the row is hovered. */}
        <button type="button" className="trackPlayButton" disabled={!available && !entry.current}
          data-numbered={number !== undefined ? "" : undefined}
          aria-label={`${pausing ? "Pause" : entry.historyId !== undefined ? "Play again" : "Play"} ${track.name}`}
          onClick={event => onAction("play", event, entry)}>
          {number !== undefined && <span className="trackNumber" aria-hidden="true">{number}</span>}
          <img src={pausing ? "/pause.svg" : "/play.svg"} alt="" aria-hidden="true" />
        </button>
        <div className="coverImgContainer">
          <TrackArtwork track={track} alt="" className="coverImg" draggable={false} />
        </div>
      </div>
      <span className="trackName playbackSidebarTrackText" inert={!available}>
        <span className="trackTitleText" data-tooltip={track.name} data-tooltip-overflow="">{track.name}</span>
        <small className="playbackSidebarArtists"><ArtistLinks track={track} onOpenEntity={onOpenEntity} />{entry.addedBy && ` · Added by ${entry.addedBy}`}</small>
      </span>
      <button type="button" className="trackCollectionMenuTrigger"
        disabled={!available && entry.queueId === undefined && entry.historyId === undefined}
        aria-label={`${selecting ? selected ? "Deselect" : "Select" : "Actions for"} ${track.name}`}
        aria-pressed={selecting ? selected : undefined}
        aria-haspopup={selecting ? undefined : "menu"}
        aria-expanded={selecting ? undefined : menuOpen}
        data-collection-menu-trigger
        onClick={event => onAction(selecting ? "toggle" : "menu", event, entry)}>
        <img src={selecting ? selected ? "/select.svg" : "/no-select.svg" : "/menu.svg"}
          alt="" className={selecting ? "selectionIndicator" : undefined} />
      </button>
    </div>
  );
});
