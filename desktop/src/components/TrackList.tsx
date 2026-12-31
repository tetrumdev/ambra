import { useTrackColumns } from "../hooks/useTrackColumns";
import { albumForTrack, artistForTrack, type BrowseEntity, type TrackReveal } from "../utils/browse";
import { isTrackAvailable, unavailableReason, useServiceAvailability } from "../hooks/useServiceAvailability";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { coreView, subscribeCore, warmCoreTrack } from "../api/core";
import { ProviderIcon } from "./ProviderIcon";
import type { GlobalTrackId, Track } from "../types/music";
import { useRangeSelection } from "../hooks/useRangeSelection";
import { useListMotion } from "../hooks/useListMotion";
import { useOptimisticOrder, useTrackReorder, type ReorderRules } from "../hooks/useTrackReorder";
import { movePackaged, packageDrop, packageIndex } from "../utils/playlistPackages";
import { TrackCollectionMenu, type PlaylistMenuOptions } from "./TrackCollectionMenu";
import { creditsAction, hasDirectSongAction, playSongOnDoubleClick, songMenuPosition, trackPlaybackActions, type MenuPosition } from "../utils/trackMenu";
import { downloadActions } from "../utils/downloadActions";
import { useLocalDownloads } from "../utils/offlineDownloads";
import { TrackArtwork } from "./TrackArtwork";
import { VirtualSpacer } from "./VirtualSpacer";
import { ArtistLinks } from "./ArtistLinks";
import { trackArtistNames } from "../utils/trackArtists";
import { visitingFriend } from "../api/serverConnection";
import { PerfProfiler } from "./PerfProfiler";
import { TrackColumnHeader } from "./TrackColumnHeader";
import { TrackExtraCells } from "./TrackExtraCells";
import { useVirtualWindow } from "../hooks/useVirtualWindow";
import { usePageFilteredTracks } from "../hooks/usePageFilter";
import { useStableCallback } from "../hooks/useStableCallback";
import { nowPlayingState, useNowPlaying, type NowPlayingState } from "../hooks/useNowPlaying";
import { revealListItem } from "../utils/revealListItem";
import { useNavActions } from "../utils/keyboardNav";
import { type TrackSort } from "../utils/trackCollectionOrder";

type OpenMenu = { at: MenuPosition } & (
  | { kind: "song"; trackId: GlobalTrackId }
  /** The song menu for every selected song at once. */
  | { kind: "selection" }
);

export type TrackListProps = {
  tracks: Track[];
  revealTrack?: TrackReveal;
  onOpenEntity?: (entity: BrowseEntity) => void;
  /** Album names open the album as it is, rather than showing the song on it. */
  plainAlbumLinks?: boolean;
  savedTrackIds?: ReadonlySet<string>;
  /** Marks the songs downloaded to this device; off where every song is. */
  markDownloads?: boolean;
  showTrackNumbers?: boolean;
  showArtwork?: boolean;
  showRank?: boolean;
  playTrack: (trackId: GlobalTrackId) => void;
  /** Plays just these songs, in this order. */
  playTracks: (tracks: Track[]) => void;
  playStandalone: (trackId: GlobalTrackId) => void;
  /** Both take the songs in the order they should play. */
  addToQueue: (trackIds: GlobalTrackId[]) => void;
  playNext: (trackIds: GlobalTrackId[]) => void;
  removeTracks?: (trackIds: GlobalTrackId[]) => void;
  /** Puts another copy of a song in its place, offered through Versions. */
  replaceTrack?: (trackId: GlobalTrackId, copy: Track) => void;
  removalLabel?: string;
  playlistOptions?: PlaylistMenuOptions;
  addToLibrary?: (trackId: GlobalTrackId) => void;
  showProviderIcon?: boolean;
  reorderTracks?: (orderedTrackIds: GlobalTrackId[]) => void;
  /** Songs bound to play together; shown joined, and moved as one by their first song. */
  packages?: GlobalTrackId[][];
  bindTracks?: (trackIds: GlobalTrackId[]) => void;
  unbindTracks?: (trackIds: GlobalTrackId[]) => void;
  sort?: TrackSort;
  onSortChange?: (sort: TrackSort) => void;
};

// Collections longer than this render only the rows near the viewport. Shorter
// ones (most playlists and albums) render in full, exactly as before.
const VIRTUALIZE_AFTER_ROWS = 120;

export function formatTime(time: number) {
  const totalSeconds = Math.max(0, Math.floor(time));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = String(Math.ceil(totalSeconds % 60)).padStart(2, "0");

  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

const trackId = (track: Track) => track.globalId;

export function TrackList({
  tracks: givenTracks,
  revealTrack,
  plainAlbumLinks = false,
  onOpenEntity, savedTrackIds, markDownloads = true, showTrackNumbers = false, showRank = false, showArtwork = true,
  playTrack,
  playTracks,
  playStandalone,
  addToQueue,
  playNext,
  removeTracks,
  replaceTrack,
  removalLabel = "Remove from collection",
  addToLibrary,
  playlistOptions,
  showProviderIcon = false,
  reorderTracks: reorderGivenTracks,
  packages,
  bindTracks,
  unbindTracks,
  sort = null,
  onSortChange,
}: TrackListProps) {
  // A drop shows at once, and the next drag starts from it, while the edit is still being saved.
  const [allTracks, reorderAllTracks] = useOptimisticOrder(givenTracks, trackId, reorderGivenTracks);
  const connected = useServiceAvailability();
  const likes = visitingFriend() ? undefined : playlistOptions?.likes;
  const downloads = useLocalDownloads();
  const { hidden: hiddenColumns, excluded: excludedColumns } = useTrackColumns();
  const { shown: tracks, filtering, reveal } = usePageFilteredTracks(allTracks, revealTrack);
  const nowPlaying = useNowPlaying();
  // A filtered list hides songs, so reordering it can't say where they belong.
  const reorderTracks = filtering ? undefined : reorderAllTracks;
  // Ranks and fallback numbers keep counting the whole list while it is filtered.
  const positions = useMemo(
    () => filtering ? new Map(allTracks.map((track, index) => [track.globalId, index])) : null,
    [allTracks, filtering],
  );
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
  const menuTrack = openMenu?.kind === "song" ? tracks.find(track => track.globalId === openMenu.trackId) : undefined;
  const showDiscNumbers = useMemo(() => tracks.some(track => (track.discNumber ?? 1) > 1), [tracks]);
  const entityActions = useRef(onOpenEntity);
  entityActions.current = onOpenEntity;
  const openEntity = useCallback((entity: BrowseEntity) => entityActions.current?.(entity), []);
  const trackIds = useMemo(
    () => tracks.map((track) => track.globalId),
    [tracks],
  );
  const selectableIds = useMemo(() => tracks.filter(track => isTrackAvailable(track, connected)).map(track => track.globalId), [tracks, connected]);
  const selection = useRangeSelection(selectableIds, () => {
    if (!removeTracks || columnHeaderRef.current?.closest("[inert]")) return false;
    removeSelection();
    return true;
  });
  useEffect(() => { selection.clear(); setOpenMenu(null); }, [connected]);
  // Only the packaged songs this list shows; a song missing from it can't hold a package open.
  const shownPackages = useMemo(() => {
    const shown = new Set(trackIds);
    return (packages ?? []).map(pack => pack.filter(id => shown.has(id))).filter(pack => pack.length >= 2);
  }, [packages, trackIds]);
  const packed = useMemo(() => packageIndex(shownPackages), [shownPackages]);
  const reorderRules = useMemo<ReorderRules | undefined>(() => shownPackages.length ? {
    resolve: (sourceId, target) => packageDrop(shownPackages, sourceId, target),
    move: (ids, sourceId, target) => movePackaged(ids, shownPackages, sourceId, target),
    group: sourceId => packed.get(sourceId)?.[0] === sourceId ? packed.get(sourceId)! : [sourceId],
    within: sourceId => packed.get(sourceId)?.[0] !== sourceId ? packed.get(sourceId) : undefined,
  } : undefined, [shownPackages, packed]);
  const firstTrack = tracks[0];
  const outputId = useSyncExternalStore(subscribeCore, () => coreView()?.output?.endpointId);
  useEffect(() => {
    if (!firstTrack || !isTrackAvailable(firstTrack, connected)) return;
    void warmCoreTrack(firstTrack).catch(() => {});
  }, [firstTrack, connected, outputId]);
  const warmTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(warmTimer.current), []);
  const { draggedTrackId, draggedGroupIds, collapsedGroupIds, suppressClick, onPointerDown } = useTrackReorder(
    trackIds,
    reorderTracks,
    () => {
      setOpenMenu(null);
      clearTimeout(warmTimer.current);
    },
    undefined,
    undefined,
    reorderRules,
  );
  // A package's first song carries the whole package.
  const draggedPackage = draggedTrackId !== null && packed.get(draggedTrackId)?.[0] === draggedTrackId
    ? packed.get(draggedTrackId)!
    : null;
  // Any other bound song moves only within its binding, which stands out from the rest of the list.
  const movingWithin = draggedTrackId !== null && !draggedPackage ? packed.get(draggedTrackId) : undefined;

  const columnHeaderRef = useRef<HTMLDivElement>(null);
  useListMotion(() => columnHeaderRef.current?.parentElement, trackIds,
    filtering ? null : JSON.stringify(sort), draggedTrackId);
  const draggedIndex = useMemo(
    () => (draggedTrackId === null ? null : trackIds.indexOf(draggedTrackId)),
    [draggedTrackId, trackIds],
  );
  const pinnedRange = useMemo<readonly [number, number] | null>(() => {
    if (!draggedGroupIds.length) return null;
    const indices = draggedGroupIds.map(id => trackIds.indexOf(id)).filter(index => index >= 0);
    return indices.length ? [Math.min(...indices), Math.max(...indices)] : null;
  }, [draggedGroupIds, trackIds]);
  const virtual = useVirtualWindow({
    count: tracks.length,
    enabled: tracks.length > VIRTUALIZE_AFTER_ROWS,
    probeRef: columnHeaderRef,
    probeIsContainer: false,
    fallback: { rowHeight: 66 },
    cacheKey: "track-list",
    overscanRows: 10,
    pinnedIndex: pinnedRange ? null : draggedIndex,
    pinnedRange,
  });
  const scrollToRevealedTrack = useStableCallback(() => {
    if (!reveal.highlighted) return;
    const index = tracks.findIndex(track => track.globalId === reveal.target);
    const list = columnHeaderRef.current?.parentElement;
    if (index >= 0 && list) revealListItem(list, index, virtual.start);
  });
  useEffect(() => {
    if (!reveal.key) return;
    // The page restores its previous scroll position before revealing a newly opened song.
    const frame = requestAnimationFrame(scrollToRevealedTrack);
    return () => cancelAnimationFrame(frame);
  }, [reveal.key, scrollToRevealedTrack]);

  // The keyboard's selected song (utils/keyboardNav.ts), when it's one of these.
  useNavActions((action, item) => {
    if (!columnHeaderRef.current?.parentElement?.contains(item)) return null;
    const track = tracks.find(candidate => candidate.globalId === item.dataset.trackId);
    if (!track) return null;
    if (!isTrackAvailable(track, connected)) return `“${track.name}” isn't available. ${unavailableReason(track, connected)}`;
    if (action === "select") { selection.select(track.globalId); return ""; }
    if (action === "play") { playTrack(track.globalId); return ""; }
    // With several songs selected, the queue shortcuts act on them all, as their menu does.
    if (selection.isSelecting && selection.selectedIds.has(track.globalId)) {
      if (action === "queue") queueSelection(); else playSelectionNext();
      return "";
    }
    // Both say what they did themselves.
    if (action === "queue") addToQueue([track.globalId]); else playNext([track.globalId]);
    return "";
  });

  const selectedTracks = tracks.filter(track => selection.selectedIds.has(track.globalId));
  const selectedIds = selectedTracks.map(track => track.globalId);
  function playSelectionNext() {
    playNext(selectedIds);
    selection.clear();
  }
  function queueSelection() {
    addToQueue(selectedIds);
    selection.clear();
  }

  const selectionPackaged = [...selection.selectedIds].some(id => packed.has(id));
  function bindSelection() {
    if (!bindTracks || selection.selectedIds.size < 2) return;
    bindTracks([...selection.selectedIds]);
    selection.clear();
  }
  function unbindSelection() {
    if (!unbindTracks || !selectionPackaged) return;
    unbindTracks([...selection.selectedIds]);
    selection.clear();
  }

  function removeSelection() {
    if (!removeTracks || selection.selectedIds.size === 0) return;
    removeTracks([...selection.selectedIds]);
    selection.clear();
    setOpenMenu(null);
  }

  /** A selected song's menu is every selected song's; any other song's selects it alone first. */
  function showMenu(event: React.MouseEvent<HTMLDivElement>, trackId: GlobalTrackId) {
    const at = songMenuPosition(event);
    if (selection.isSelecting && selection.selectedIds.has(trackId)) {
      setOpenMenu({ kind: "selection", at });
      return;
    }
    if (selectableIds.includes(trackId)) selection.select(trackId); else selection.clear();
    setOpenMenu({ kind: "song", trackId, at });
  }

  // Stable event entry point lets playback clock updates skip every unchanged row.
  const actions = useRef<(action: RowAction, event: React.MouseEvent<HTMLDivElement>, index: number) => void>(() => {});
  actions.current = (action, event, index) => {
    const track = tracks[index];
    if (!track) return;
    const available = isTrackAvailable(track, connected);
    if (!available && (!removeTracks || action !== "menu")) return;
    if (suppressClick.current && action !== "warm" && action !== "cancelWarm") return;
    switch (action) {
      case "select": if (!hasDirectSongAction(event.target)) selection.select(track.globalId, event); break;
      case "toggle": event.stopPropagation(); selection.toggle(track.globalId); break;
      case "like": event.stopPropagation(); likes?.toggle([track]); break;
      case "menu": showMenu(event, track.globalId); break;
      case "play":
      case "start":
        if (track.globalId !== nowPlaying.trackId) playTrack(track.globalId);
        else if (action === "play" || !nowPlaying.isPlaying) nowPlaying.togglePlayback();
        break;
      case "cancelWarm": clearTimeout(warmTimer.current); break;
      case "warm":
        clearTimeout(warmTimer.current);
        warmTimer.current = setTimeout(() => {
          void warmCoreTrack(track).catch(() => {});
        }, 100);
        break;
    }
  };
  const onRowAction = useCallback((action: RowAction, event: React.MouseEvent, index: number) => {
    actions.current(action, event as React.MouseEvent<HTMLDivElement>, index);
  }, []);

  return (
    <PerfProfiler id="track-list">
    <>
      {openMenu?.kind === "selection" && selectedTracks.length > 0 && (
        <TrackCollectionMenu
          trackId=""
          tracks={selectedTracks}
          playlistOptions={playlistOptions}
          downloads={false}
          onClose={() => setOpenMenu(null)}
          {...openMenu.at}
          actions={[
            { label: "Play", icon: "/play.svg", onSelect: () => { playTracks(selectedTracks); selection.clear(); } },
            { label: "Play Next", icon: "/play-next.svg", onSelect: playSelectionNext },
            { label: "Add to Queue", icon: "/add-to-queue.svg", onSelect: queueSelection },
            ...(removeTracks ? [{ label: removalLabel, icon: "/delete.svg", group: "remove" as const, onSelect: removeSelection }] : []),
            ...(addToLibrary && selectedIds.some(id => !savedTrackIds?.has(id)) ? [{
              label: "Add to Library", icon: "/add.svg", onSelect: () => { for (const id of selectedIds) if (!savedTrackIds?.has(id)) addToLibrary(id); selection.clear(); },
            }] : []),
            ...(bindTracks && selectedIds.length >= 2 ? [{ label: "Bind", icon: "/bind.svg", onSelect: bindSelection }] : []),
            ...(unbindTracks && selectionPackaged ? [{ label: "Unbind", icon: "/unbind.svg", onSelect: unbindSelection }] : []),
            ...downloadActions(selectedIds, `${selectedIds.length} songs`),
            { label: "Deselect All", icon: "/no-select.svg", onSelect: selection.clear },
          ]}
        />
      )}
      {openMenu?.kind === "song" && (
        <TrackCollectionMenu
          trackId={openMenu.trackId}
          playlistOptions={playlistOptions}
          onClose={() => setOpenMenu(null)}
          {...openMenu.at}
          track={menuTrack}
          replaceTrack={replaceTrack && menuTrack ? copy => replaceTrack(menuTrack.globalId, copy) : undefined}
          actions={[
            ...(menuTrack && isTrackAvailable(menuTrack, connected) ? trackPlaybackActions({
              pause: menuTrack.globalId === nowPlaying.trackId && nowPlaying.isPlaying ? nowPlaying.togglePlayback : undefined,
              play: () => playTrack(menuTrack.globalId),
              playOnly: () => playStandalone(menuTrack.globalId),
              playNext: () => playNext([menuTrack.globalId]),
              addToQueue: () => addToQueue([menuTrack.globalId]),
            }) : []),
            ...(removeTracks ? [{
              label: removalLabel,
              icon: "/delete.svg", group: "remove" as const,
              whenUnavailable: true,
              onSelect: () => removeTracks([openMenu.trackId]),
            }] : []),
            ...(addToLibrary && !savedTrackIds?.has(openMenu.trackId) ? [{
              label: "Add to Library",
              icon: "/add.svg",
              onSelect: () => addToLibrary(openMenu.trackId),
            }] : []),
            // With its column hidden, the menu is the way to a song's artist.
            ...(onOpenEntity && menuTrack && isTrackAvailable(menuTrack, connected) && hiddenColumns.includes("artist") ? [{
              label: "Go to Artist", icon: "/artist.svg", onSelect: () => onOpenEntity({ kind: "artist", artist: artistForTrack(menuTrack) }),
            }] : []),
            ...(onOpenEntity && menuTrack && isTrackAvailable(menuTrack, connected) && !excludedColumns?.includes("album") ? [{
              label: "Go to Album", icon: "/album.svg", onSelect: () => onOpenEntity({ kind: "album", album: albumForTrack(menuTrack), revealTrack: { trackId: menuTrack.globalId } }),
            }] : []),
            ...creditsAction(menuTrack ?? null),
          ]}
        />
      )}
      <TrackColumnHeader headerRef={columnHeaderRef} sort={sort} onSortChange={onSortChange} />
      {virtual.topSpace > 0 && <VirtualSpacer position="top" height={virtual.topSpace} />}
      {tracks.slice(virtual.start, virtual.end).map((track, windowIndex) => {
        const index = virtual.start + windowIndex;
        const pack = packed.get(track.globalId);
        const packagePosition = pack && (packed.get(trackIds[index - 1]) !== pack ? "first"
          : packed.get(trackIds[index + 1]) !== pack ? "last" : "middle");
        return (
          <TrackRow key={track.globalId} track={track} index={index} position={positions?.get(track.globalId) ?? index}
            available={isTrackAvailable(track, connected)} unavailable={unavailableReason(track, connected)} removable={Boolean(removeTracks)}
            onOpenEntity={onOpenEntity && isTrackAvailable(track, connected) ? openEntity : undefined} saved={savedTrackIds?.has(track.globalId)} downloaded={markDownloads && downloads.has(track.globalId)} showTrackNumbers={showTrackNumbers} showRank={showRank} showDiscNumbers={showDiscNumbers} showArtwork={showArtwork}
            plainAlbumLinks={plainAlbumLinks}
            liked={likes?.ids.has(track.globalId)}
            selected={selection.selectedIds.has(track.globalId)}
            selecting={selection.isSelecting && isTrackAvailable(track, connected)}
            menuOpen={openMenu?.kind === "song" && openMenu.trackId === track.globalId}
            showProviderIcon={showProviderIcon}
            reorderable={Boolean(reorderTracks) && isTrackAvailable(track, connected)}
            dragging={draggedTrackId === track.globalId || Boolean(draggedPackage?.includes(track.globalId))}
            packagePosition={packagePosition}
            packageCarried={collapsedGroupIds.includes(track.globalId)}
            bindStep={pack?.indexOf(track.globalId)}
            withinDrag={movingWithin ? (movingWithin.includes(track.globalId) ? "inside" : "outside") : undefined}
            revealed={reveal.highlighted && reveal.target === track.globalId}
            nowPlaying={nowPlayingState(nowPlaying, track.globalId)}
            onAction={onRowAction}
            onPointerDown={onPointerDown}
          />
        );
      })}
      {virtual.bottomSpace > 0 && <VirtualSpacer position="bottom" height={virtual.bottomSpace} />}
    </>
    </PerfProfiler>
  );
}

/**
 * A bound song's own pace (see .libraryItem[data-package]): each further song unfolds a little
 * quicker than the one before, so the binding moves as one body.
 */
function bindTiming(step: number) {
  return {
    "--bind-step": step,
    "--bind-speed": `${Math.round(Math.max(150, 300 * 0.85 ** (step - 1)))}ms`,
  } as React.CSSProperties;
}

type RowAction = "select" | "toggle" | "like" | "menu" | "play" | "start" | "warm" | "cancelWarm";
const TrackRow = memo(function TrackRow({ track, index, position, available, unavailable, removable, onOpenEntity, plainAlbumLinks, saved, downloaded, showTrackNumbers, showRank, showDiscNumbers, showArtwork, liked, selected, selecting, menuOpen, showProviderIcon, reorderable, dragging, packagePosition, packageCarried, bindStep, withinDrag, revealed, nowPlaying, onAction, onPointerDown }: {
  track: Track;
  available: boolean;
  /** Why it isn't available. */
  unavailable?: string;
  removable: boolean;
  index: number;
  /** Where the song sits in the whole, unfiltered list. */
  position: number;
  onOpenEntity?: (entity: BrowseEntity) => void;
  plainAlbumLinks: boolean;
  saved?: boolean;
  downloaded: boolean;
  showTrackNumbers: boolean;
  showRank: boolean;
  showDiscNumbers: boolean;
  showArtwork: boolean;
  /** Unset where songs can't be liked. */
  liked?: boolean;
  selected: boolean;
  selecting: boolean;
  menuOpen: boolean;
  showProviderIcon: boolean;
  reorderable: boolean;
  dragging: boolean;
  packagePosition?: "first" | "middle" | "last";
  packageCarried: boolean;
  /** Where the song sits in its binding, which sets how soon it's drawn up into the first song. */
  bindStep?: number;
  /** While a bound song moves within its binding: whether this song is in that binding. */
  withinDrag?: "inside" | "outside";
  /** Highlighted until the listener interacts with the page. */
  revealed: boolean;
  nowPlaying: NowPlayingState;
  onAction: (action: RowAction, event: React.MouseEvent, index: number) => void;
  onPointerDown: (event: React.PointerEvent<HTMLDivElement>, index: number) => void;
}) {
  return (
    <div
      className="libraryItem"
      data-unavailable={!available ? "true" : undefined} data-tooltip={unavailable}
      data-selected={
        selected ? "true" : undefined
      }
      data-selecting={selecting ? "true" : undefined}
      data-menu-open={
        menuOpen ? "true" : undefined
      }
      data-reorderable={reorderable ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      data-package={packagePosition}
      data-package-carried={packageCarried ? "true" : undefined}
      data-within-drag={withinDrag}
      style={bindStep ? bindTiming(bindStep) : undefined}
      data-revealed={revealed ? "true" : undefined}
      data-now-playing={nowPlaying}
      aria-current={nowPlaying ? "true" : undefined}
      data-track-id={track.globalId}
      data-virtual-item=""
      draggable={false}
      onClick={event => onAction("select", event, index)}
      onContextMenu={event => onAction("menu", event, index)}
      onDoubleClick={event => playSongOnDoubleClick(event, () => onAction("start", event, index))}
      onPointerDown={available ? (event) => onPointerDown(event, index) : undefined}
      onDragStart={(event) => event.preventDefault()}
    >
      <div className="trackLeading" inert={!available}>
        {/* The number holds the play button's place until the row is hovered or playing. */}
        <button type="button" className="trackPlayButton" data-numbered={showRank || showTrackNumbers ? "" : undefined} aria-label={`${nowPlaying === "playing" ? "Pause" : "Play"} ${track.name}`}
          disabled={!available}
          onClick={event => { event.stopPropagation(); onAction("play", event, index); }}
          onMouseEnter={nowPlaying ? undefined : event => onAction("warm", event, index)}
          onMouseLeave={nowPlaying ? undefined : event => onAction("cancelWarm", event, index)}>
          {(showRank || showTrackNumbers) && <span className="trackNumber" aria-hidden="true">{showRank ? position + 1 : <>{showDiscNumbers ? `${track.discNumber ?? 1}.` : ""}{track.trackNumber ?? position + 1}</>}</span>}
          <img className="trackPlayIcon" src={nowPlaying === "playing" ? "/pause.svg" : "/play.svg"} alt="" aria-hidden="true" />
        </button>
        {showArtwork && (
          <div className="coverImgContainer">
            <TrackArtwork track={track} alt="" className="coverImg" draggable={false} />
          </div>
        )}
      </div>
      <span
        className={`trackName trackDescriptor${showProviderIcon ? " trackNameWithProvider" : ""}`}
      >
        <span className="trackTitleText trackTitleWithDetails">
          <span className="trackTitleText" data-tooltip={track.name} data-tooltip-overflow="">{track.name}</span>
          {saved && (
            <svg className="savedTrackBadge" viewBox="0 0 16 16" role="img" aria-label="In your library">
              <title>In your library</title>
              <circle cx="8" cy="8" r="7" />
              <path d="M4.9 8.2l2.1 2.1 4.1-4.4" />
            </svg>
          )}
          {downloaded && (
            <svg className="savedTrackBadge" viewBox="0 0 16 16" role="img" aria-label="Downloaded">
              <title>Downloaded</title>
              <circle cx="8" cy="8" r="7" />
              <path d="M8 4.4v7M5.1 8.6L8 11.5l2.9-2.9" />
            </svg>
          )}
        </span>
        {showProviderIcon && (
          <ProviderIcon provider={track.provider} />
        )}
      </span>
      <span className="artistName trackDescriptor">{onOpenEntity ? <ArtistLinks track={track} onOpenEntity={onOpenEntity} /> : trackArtistNames(track)}</span>
      <span className="albumName trackDescriptor">
        {onOpenEntity ? <button type="button" className="entityLink" onClick={event => {
          event.stopPropagation();
          onOpenEntity({ kind: "album", album: albumForTrack(track), ...(!plainAlbumLinks && { revealTrack: { trackId: track.globalId } }) });
        }}>{track.album}</button> : track.album}
      </span>
      <TrackExtraCells track={track} />
      <span className="trackDuration trackDescriptor">{formatTime(track.durationSeconds)}</span>
      {packagePosition && <span className="trackBinding" role="img"
        aria-label={packagePosition === "first" ? "First bound song" : packagePosition === "last" ? "Last bound song" : "Bound song"} />}
      {/* In the slot of the button below, which only the keyboard and a selection show. */}
      {liked !== undefined && !selecting && (
        <button type="button" className="trackLikeButton" disabled={!available} aria-label={`Like ${track.name}`} aria-pressed={liked}
          onClick={event => onAction("like", event, index)}>
          <img src={liked ? "/heart-fill.svg" : "/heart.svg"} alt="" aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        className="trackCollectionMenuTrigger"
        disabled={!available && !removable}
        aria-label={`${selecting ? selected ? "Deselect" : "Select" : "Actions for"} ${track.name}`}
        aria-haspopup={selecting ? undefined : "menu"}
        aria-expanded={selecting ? undefined : menuOpen}
        onClick={(event) => onAction(selecting ? "toggle" : "menu", event, index)}
        data-collection-menu-trigger
      >
        <img
          src={
            selecting
              ? selected
                ? "/select.svg"
                : "/no-select.svg"
              : "/menu.svg"
          }
          alt={selecting ? "Selection status" : "Menu"}
          className={
            selecting ? "selectionIndicator" : undefined
          }
        />
      </button>
    </div>
  );
});
