import { visitingFriend } from "../api/serverConnection";
import { memo, useCallback, useEffect, useInsertionEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { ListeningEntry } from "../hooks/useListeningHistory";
import { useRangeSelection } from "../hooks/useRangeSelection";
import { isTrackAvailable, unavailableReason, useServiceAvailability } from "../hooks/useServiceAvailability";
import { useOptimisticOrder, useTrackReorder } from "../hooks/useTrackReorder";
import { useVirtualWindow } from "../hooks/useVirtualWindow";
import type { QueueEntry, QueueHistoryEntry, QueueId, Track } from "../types/music";
import { albumForTrack, type BrowseEntity } from "../utils/browse";
import { formatTotalDuration } from "../utils/totalDuration";
import { creditsAction, hasDirectSongAction, playSongOnDoubleClick, songMenuPosition, trackPlaybackActions, type MenuPosition } from "../utils/trackMenu";
import { ArtistLinks } from "./ArtistLinks";
import { SidebarResize } from "./SidebarResize";
import { DropdownChevron } from "../design-system/DropdownChevron";
import { useEntryFilter } from "../hooks/usePageFilter";
import { useStableCallback } from "../hooks/useStableCallback";
import { revealListItem } from "../utils/revealListItem";
import { PageFilterBar, type PageFilterBarProps } from "./PageFilterBar";
import { TrackArtwork } from "./TrackArtwork";
import { TrackCollectionMenu, type PlaylistMenuOptions, type TrackCollectionAction } from "./TrackCollectionMenu";
import { VirtualSpacer } from "./VirtualSpacer";
import { useQueueMotion } from "./Queue";
import "./LibraryView.css";
import "./PlaybackSidebar.css";
import { useLens } from "../hooks/useLens";

const views = [
  { id: "queue", label: "Queue", icon: "/queue.svg" },
  { id: "lyrics", label: "Lyrics", icon: "/lyrics.svg" },
] as const;

export type PlaybackSidebarView = typeof views[number]["id"];

type SidebarTracksProps = {
  currentTrack: Track | undefined;
  isPlaying: boolean;
  onTogglePlayback: () => void;
  upcoming: QueueEntry[];
  history: QueueHistoryEntry[];
  onJumpTo: (id: QueueId) => void;
  onReplayHistory: (historyId: string) => void;
  onRemove: (ids: QueueId[]) => void;
  onRemoveHistory: (historyIds: string[]) => void;
  onReorder: (ids: QueueId[]) => void;
  recent: ListeningEntry[];
  recentError: string | null;
  onRecentAction: (action: "standalone" | "next" | "queue", track: Track) => void;
  onOpenEntity: (entity: BrowseEntity) => void;
  playlistOptions: PlaylistMenuOptions;
  savedTrackIds: ReadonlySet<string>;
  addToLibrary: (track: Track) => void;
  /** Narrows the rows shown, from the filter shortcut pressed twice. */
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

const entryId = (entry: SidebarEntry) => entry.id;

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
        <div ref={tabs.group} className="playbackSidebarTabs uiLensGroup" role="tablist" aria-label="Playback sidebar view">
          <span ref={tabs.lens} className="uiLens" aria-hidden="true" />
          {views.map(({ id, label, icon }) => (
            <button key={id} id={`playbackSidebarTab-${id}`} type="button" role="tab" aria-selected={view === id} aria-controls="playbackSidebarPanel"
              aria-label={label} data-tooltip={label} onClick={() => onChangeView(id)}><img src={icon} alt="" /></button>
          ))}
        </div>
        <button type="button" className="xContainer playbackSidebarClose" aria-label="Close playback sidebar"
          onClick={onClose}>
          <img className="closeBtn" src="/x.svg" alt="" />
        </button>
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

type SidebarEntry = { id: string; track: Track; addedBy?: string; queueId?: QueueId; historyId?: string; current?: boolean };
type SidebarMenu = { at: MenuPosition } & (
  | { kind: "song"; id: string }
  /** The song menu for every selected song at once. */
  | { kind: "selection" }
  /** The selection bar's Add to Playlist. */
  | { kind: "picker" }
);
type RowAction = "select" | "toggle" | "menu" | "play" | "start";
type EntryAction = (action: RowAction, event: MouseEvent<HTMLElement>, entry: SidebarEntry) => void;

function SidebarTracks({
  currentTrack, isPlaying, onTogglePlayback, upcoming: upcomingEntries, history: historyEntries,
  onJumpTo, onReplayHistory, onRemove, onRemoveHistory, onReorder,
  recent, recentError, onRecentAction, onOpenEntity, playlistOptions, savedTrackIds, addToLibrary, filter,
}: SidebarTracksProps) {
  const connected = useServiceAvailability();
  const scroller = useRef<HTMLDivElement>(null);
  const nowPlayingRef = useRef<HTMLElement>(null);
  const [menu, setMenu] = useState<SidebarMenu | null>(null);
  // Played songs start folded into one line above now playing, so the queue opens on what's playing.
  const [historyOpen, setHistoryOpen] = useState(false);

  const current = useMemo<SidebarEntry | undefined>(() => currentTrack
    ? { id: `current:${currentTrack.globalId}`, track: currentTrack, current: true }
    : undefined, [currentTrack]);
  const queuedUpcoming = useMemo<SidebarEntry[]>(() => {
    // A queue id is the song's position, so it changes with every song played; keyed by it, every
    // row would be rebuilt (and its cover reloaded) each time. The song and where it came from stay.
    const seen = new Map<string, number>();
    return upcomingEntries.map(entry => {
      const key = `queue:${entry.track.globalId}:${entry.source.kind}:${entry.source.id}:${entry.source.entryId}`;
      const repeat = seen.get(key) ?? 0;
      seen.set(key, repeat + 1);
      return { id: `${key}:${repeat}`, track: entry.track, queueId: entry.queueId, addedBy: entry.addedBy };
    });
  }, [upcomingEntries]);
  // A drop shows at once, and the next drag starts from it, while the queue edit is still on its way.
  const [upcoming, reorderUpcoming] = useOptimisticOrder(queuedUpcoming, entryId, reorder);
  const queueHistory = useMemo<SidebarEntry[]>(
    () => historyEntries.map(entry => ({ id: `history:${entry.historyId}`, track: entry.track, historyId: entry.historyId })),
    [historyEntries]);
  // Played songs: older listening history, then this queue's own plays, the latest just above now playing.
  // A song this queue played, or is playing, shows only there.
  const history = useMemo<SidebarEntry[]>(() => {
    const inQueue = new Set([...queueHistory.map(entry => entry.track.globalId), currentTrack?.globalId]);
    const older = recent.filter(({ track }) => !inQueue.has(track.globalId))
      .sort((a, b) => a.lastPlayedAt - b.lastPlayedAt)
      .map(({ track }) => ({ id: `recent:${track.globalId}`, track }));
    return [...older, ...queueHistory];
  }, [queueHistory, recent, currentTrack?.globalId]);
  const query = filter?.query ?? "";
  const searchable = useMemo(() => historyOpen ? [...history, ...upcoming] : upcoming, [historyOpen, history, upcoming]);
  const { shown: matched, count: matchCount, revealedId, revealKey } = useEntryFilter(searchable, query);
  const shownHistory = useMemo(() => !historyOpen ? [] : matched ? history.filter(entry => matched.has(entry.id)) : history, [historyOpen, history, matched]);
  const shownUpcoming = useMemo(() => matched ? upcoming.filter(entry => matched.has(entry.id)) : upcoming, [upcoming, matched]);
  // A single match shows in context with the whole queue, so it can still be rearranged.
  const filtering = matched !== null;
  const allEntries = useMemo(() => [...shownHistory, ...(current ? [current] : []), ...shownUpcoming], [shownHistory, current, shownUpcoming]);

  const upcomingIds = useMemo(() => upcoming.map(entry => entry.id), [upcoming]);
  const selectableIds = useMemo(() => [...shownHistory, ...shownUpcoming]
    .filter(({ track }) => isTrackAvailable(track, connected)).map(({ id }) => id), [shownHistory, shownUpcoming, connected]);
  const selection = useRangeSelection(selectableIds);
  const selectionOrder = useMemo(() => selectableIds.join("|"), [selectableIds]);
  useEffect(() => { selection.clear(); }, [selectionOrder, selection.clear]);

  const menuId = menu?.kind === "song" ? menu.id : undefined;
  const menuEntry = menuId === undefined ? undefined : allEntries.find(entry => entry.id === menuId);
  const menuAvailable = menuEntry !== undefined && isTrackAvailable(menuEntry.track, connected);
  const menuRemovable = menuEntry?.queueId !== undefined || menuEntry?.historyId !== undefined;
  const menuCanOpen = menuAvailable || menuRemovable;
  useEffect(() => { if (menuId && !menuCanOpen) setMenu(null); }, [menuId, menuCanOpen]);
  const selected = selection.isSelecting ? allEntries.filter(entry => selection.selectedIds.has(entry.id)) : [];
  const removableSelected = selected.filter(entry => entry.queueId !== undefined || entry.historyId !== undefined);

  const closeMenu = () => setMenu(null);

  function reorder(orderedIds: string[]) {
    if (orderedIds.every((id, index) => id === upcomingIds[index])) return;
    const queueIds = new Map(upcoming.map(entry => [entry.id, entry.queueId]));
    const ordered = orderedIds.map(id => queueIds.get(id));
    if (ordered.every(id => id !== undefined)) onReorder(ordered);
  }
  function moveToFront(entries: SidebarEntry[]) {
    const ids = entries.map(({ id }) => id);
    reorder([...ids, ...upcomingIds.filter(id => !ids.includes(id))]);
  }

  const { draggedTrackId, suppressClick, onPointerDown } = useTrackReorder(
    upcomingIds, reorderUpcoming, () => setMenu(null), scroller,
  );
  // Songs added or moved ease into place, as in the big queue, instead of appearing in one frame.
  useQueueMotion(scroller, allEntries.map(entryId).join("|"), draggedTrackId, false);

  function removeEntries(entries: SidebarEntry[]) {
    const queueIds = entries.flatMap(({ queueId }) => queueId === undefined ? [] : [queueId]);
    const historyIds = entries.flatMap(({ historyId }) => historyId === undefined ? [] : [historyId]);
    if (queueIds.length) onRemove(queueIds);
    if (historyIds.length) onRemoveHistory(historyIds);
    selection.clear();
    setMenu(null);
  }

  function playEntry(entry: SidebarEntry) {
    if (entry.current) onTogglePlayback();
    else if (entry.queueId !== undefined) onJumpTo(entry.queueId);
    else if (entry.historyId !== undefined) onReplayHistory(entry.historyId);
    else onRecentAction("standalone", entry.track);
  }

  function playbackActions(entry: SidebarEntry): TrackCollectionAction[] {
    if (entry.current) return [isPlaying
      ? { label: "Pause", icon: "/pause.svg", onSelect: onTogglePlayback }
      : { label: "Play", icon: "/play.svg", onSelect: onTogglePlayback }];
    if (entry.queueId !== undefined) return [
      { label: "Play", icon: "/play.svg", onSelect: () => playEntry(entry) },
      { label: "Move to Front", icon: "/play-next.svg", whenUnavailable: true, disabled: upcoming[0] === entry, onSelect: () => moveToFront([entry]) },
      { label: "Remove from Queue", icon: "/delete.svg", group: "remove" as const, whenUnavailable: true, onSelect: () => removeEntries([entry]) },
    ];
    if (entry.historyId !== undefined) return [
      { label: "Play Again", icon: "/play.svg", onSelect: () => playEntry(entry) },
      { label: "Remove from History", icon: "/delete.svg", group: "remove" as const, whenUnavailable: true, onSelect: () => removeEntries([entry]) },
    ];
    return trackPlaybackActions({
      playOnly: () => onRecentAction("standalone", entry.track),
      playNext: () => onRecentAction("next", entry.track),
      addToQueue: () => onRecentAction("queue", entry.track),
    });
  }

  /** The song playing isn't part of the queue's selection, so it only clears it. */
  function selectEntry(entry: SidebarEntry, modifiers?: MouseEvent) {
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

  // Unfolding shows the latest plays right above now playing, which moves down at most to the
  // middle of the panel; older plays are further up.
  const nowPlayingTopBeforeOpen = useRef<number | null>(null);
  function toggleHistory() {
    const open = !historyOpen;
    const panel = scroller.current;
    const anchor = nowPlayingRef.current;
    nowPlayingTopBeforeOpen.current = open && panel && anchor
      ? anchor.getBoundingClientRect().top - panel.getBoundingClientRect().top
      : null;
    setHistoryOpen(open);
  }
  const historyWasOpen = useRef(historyOpen);
  useLayoutEffect(() => {
    const before = nowPlayingTopBeforeOpen.current;
    nowPlayingTopBeforeOpen.current = null;
    const closed = historyWasOpen.current && !historyOpen;
    historyWasOpen.current = historyOpen;
    const panel = scroller.current;
    const anchor = nowPlayingRef.current;
    // Folding goes back to now playing, which then sits right under the folded bar.
    if (closed && panel) panel.scrollTo({ top: 0, behavior: "instant" });
    if (before === null || !panel || !anchor) return;
    const grown = anchor.getBoundingClientRect().top - panel.getBoundingClientRect().top - before;
    const shift = Math.min(grown, Math.max(0, panel.clientHeight / 2 - before));
    panel.scrollTop += grown - shift;
  }, [historyOpen]);
  // Folding history away with nothing left to fold.
  useEffect(() => { if (!history.length) setHistoryOpen(false); }, [history.length]);

  const rowProps = {
    selecting: selection.isSelecting, selectedIds: selection.selectedIds, menuId,
    onAction, onOpenEntity, draggedId: draggedTrackId, revealedId, revealKey,
  };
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
          ...(selected.every(entry => entry.queueId !== undefined)
            ? [{ label: "Move to Front", icon: "/play-next.svg", onSelect: () => moveToFront(selected) }] : []),
          ...(removableSelected.length ? [{ label: "Remove", icon: "/delete.svg", group: "remove" as const, onSelect: () => removeEntries(removableSelected) }] : []),
          { label: "Deselect All", icon: "/no-select.svg", onSelect: selection.clear },
        ]} />}

      {selection.isSelecting && <div className="selectionActionMenu playbackSidebarSelection uiMenu" role="group" aria-label="Selected songs">
        <button type="button" className="selectionRemoveAction" disabled={!removableSelected.length}
          onClick={() => removeEntries(removableSelected)}>Remove</button>
        {!visitingFriend() && <button type="button" onClick={event => setMenu({ kind: "picker", at: songMenuPosition(event) })}>Add to Playlist</button>}
        <button type="button" onClick={selection.clear}>Cancel</button>
      </div>}

      <div className="playbackSidebarScroll" ref={scroller} data-selecting={selection.isSelecting || undefined}
        onScroll={event => event.currentTarget.toggleAttribute("data-scrolled", event.currentTarget.scrollTop > 0)}>
        {/* Bounds the played bar's stickiness: it scrolls away with now playing. */}
        <div className="playbackSidebarPlayed">
          {history.length > 0 && <div className="playbackSidebarHeading playbackSidebarHistoryBar uiSectionLabel">
            <button type="button" className="playbackSidebarHistoryToggle" aria-expanded={historyOpen}
              aria-controls="playbackSidebarHistory" onClick={toggleHistory}>
              <DropdownChevron />Played ({history.length})
            </button>
            {/* Listening history isn't the queue's to clear; this clears the queue's own plays. */}
            {historyOpen && queueHistory.length > 0 && <button type="button" className="playbackSidebarTextButton"
              onClick={() => removeEntries(queueHistory)}>Clear</button>}
          </div>}
          {historyOpen && recentError && <p className="playbackSidebarMessage uiMessage" role="alert">{recentError}</p>}
          {historyOpen && <SidebarRows id="playbackSidebarHistory" label="Played songs" entries={shownHistory} {...rowProps} />}

          <section className="playbackSidebarSection" ref={nowPlayingRef} aria-labelledby="playbackSidebarNowPlaying">
            <h2 className="playbackSidebarHeading uiSectionLabel" id="playbackSidebarNowPlaying">Now Playing</h2>
            {current
              ? <div className="playbackSidebarRows" role="list" aria-label="Now playing">
                  <SidebarRow entry={current} index={0} isPlaying={isPlaying} {...rowProps}
                    selected={false} menuOpen={menuId === current.id} dragging={false} />
                </div>
              : <p className="playbackSidebarMessage uiMessage">Nothing is playing.</p>}
          </section>
        </div>

        <section className="playbackSidebarSection" aria-labelledby="playbackSidebarUpNext">
          <div className="playbackSidebarHeading uiSectionLabel">
            <h2 id="playbackSidebarUpNext">Up Next</h2>
            {upcoming.length > 0 && <>
              <span className="playbackSidebarMeta">
                {upcoming.length.toLocaleString()} {upcoming.length === 1 ? "song" : "songs"} · {formatTotalDuration(upcomingDuration)}
              </span>
              <button type="button" className="playbackSidebarTextButton" onClick={() => removeEntries(upcoming)}>Clear</button>
            </>}
          </div>
          {upcoming.length > 0
            // A filtered list is only part of the order, so it can't be rearranged.
            ? <SidebarRows label="Upcoming songs" entries={shownUpcoming} onPointerDown={filtering ? undefined : onPointerDown} {...rowProps} />
            : <p className="playbackSidebarMessage uiMessage">Nothing up next.</p>}
        </section>
      </div>
      {filter && <PageFilterBar {...filter} matches={matchCount} label="Filter the queue" className="queueFilter" />}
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

function SidebarRows({ id, label, entries, selectedIds, menuId, draggedId, revealedId, revealKey, ...props }: RowsProps & {
  id?: string;
  label: string;
  entries: SidebarEntry[];
}) {
  const list = useRef<HTMLDivElement>(null);
  const virtual = useVirtualWindow({
    count: entries.length, enabled: entries.length > VIRTUALIZE_AFTER_ROWS, probeRef: list, probeIsContainer: true,
    fallback: { rowHeight: ROW_HEIGHT }, cacheKey: `playback-sidebar:${label}`, overscanRows: 10,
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
    <div className="playbackSidebarRows" id={id} role="list" aria-label={label} ref={list}>
      {virtual.topSpace > 0 && <VirtualSpacer position="top" height={virtual.topSpace} />}
      {entries.slice(virtual.start, virtual.end).map((entry, offset) => <SidebarRow
        key={entry.id} entry={entry} index={virtual.start + offset} {...props}
        selected={selectedIds.has(entry.id)} menuOpen={menuId === entry.id} dragging={entry.id === draggedId}
        revealed={entry.id === revealedId} />)}
      {virtual.bottomSpace > 0 && <VirtualSpacer position="bottom" height={virtual.bottomSpace} />}
    </div>
  );
}

/** A song row with the same parts, classes and gestures as every other song list (TrackList.tsx). */
const SidebarRow = memo(function SidebarRow({
  entry, index, selecting: selectionActive, selected, menuOpen, isPlaying = false, onAction, onOpenEntity,
  onPointerDown, dragging, revealed = false,
}: Omit<RowsProps, "selectedIds" | "menuId" | "draggedId" | "revealedId" | "revealKey"> & {
  revealed?: boolean;
  entry: SidebarEntry;
  index: number;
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
    <div className="libraryItem playbackSidebarRow" role="listitem" data-track-id={entry.id} data-virtual-item=""
      data-unavailable={!available ? "true" : undefined} data-tooltip={unavailableReason(track, connected)} data-played={entry.historyId !== undefined ? "true" : undefined}
      data-now-playing={entry.current ? isPlaying ? "playing" : "paused" : undefined}
      aria-current={entry.current ? "true" : undefined}
      data-selecting={selecting ? "true" : undefined} data-selected={selected ? "true" : undefined}
      data-revealed={revealed ? "true" : undefined} data-menu-open={menuOpen ? "true" : undefined} data-reorderable={onPointerDown && available ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      onPointerDown={onPointerDown && available ? event => onPointerDown(event, index) : undefined}
      onClick={event => onAction("select", event, entry)}
      onContextMenu={event => onAction("menu", event, entry)}
      onDoubleClick={event => playSongOnDoubleClick(event, () => onAction("start", event, entry))}
      onDragStart={event => event.preventDefault()} draggable={false}>
      <div className="trackLeading" inert={!available && !entry.current}>
        {/* Up next counts down the queue as a playlist counts its songs, until the row is hovered. */}
        <button type="button" className="trackPlayButton" disabled={!available && !entry.current}
          data-numbered={entry.queueId !== undefined ? "" : undefined}
          aria-label={`${pausing ? "Pause" : entry.historyId !== undefined ? "Play again" : "Play"} ${track.name}`}
          onClick={event => onAction("play", event, entry)}>
          {entry.queueId !== undefined && <span className="trackNumber" aria-hidden="true">{index + 1}</span>}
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
