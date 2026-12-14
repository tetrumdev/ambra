import { useTrackColumns } from "../hooks/useTrackColumns";
import { albumForTrack, artistForTrack, type BrowseEntity, type TrackReveal } from "../utils/browse";
import { isTrackAvailable, useServiceAvailability } from "../hooks/useServiceAvailability";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { coreView, subscribeCore, warmCoreTrack } from "../api/core";
import { ProviderIcon } from "./ProviderIcon";
import type { GlobalTrackId, Track } from "../types/music";
import { useRangeSelection } from "../hooks/useRangeSelection";
import { useOptimisticOrder, useTrackReorder, type ReorderRules } from "../hooks/useTrackReorder";
import { movePackaged, packageDrop, packageIndex } from "../utils/playlistPackages";
import { TrackPlaybackMenu } from "./TrackPlaybackMenu";
import { TrackCollectionMenu, type PlaylistMenuOptions } from "./TrackCollectionMenu";
import {
  SongContextMenu, isKeyboardMenuClick, playSongOnDoubleClick, songMenuPosition, suppressSongClick,
  pauseTrackAction, trackPlaybackActions,
} from "../utils/trackMenu";
import { showTrackCredits } from "../utils/trackCredits";
import { isDownloadable, openDownloadDialog } from "../utils/offlineDownloads";
import { showTrackVersions } from "../utils/trackVersions";
import { TrackArtwork } from "./TrackArtwork";
import { VirtualSpacer } from "./VirtualSpacer";
import { ArtistLinks } from "./ArtistLinks";
import { TrackTitleLink } from "./TrackTitleLink";
import { trackArtistNames } from "../utils/trackArtists";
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

type OpenMenu =
  | {
      kind: "playback";
      openedWithKeyboard: boolean;
      trackId: GlobalTrackId;
      x: number;
      y: number;
    }
  | {
      kind: "collection" | "combined";
      trackId: GlobalTrackId;
      x: number;
      y: number;
      flipY: number;
      returnFocusTo?: HTMLElement;
      extendSelection?: boolean;
      alignEnd?: boolean;
    }
  /** The song menu for every selected song at once. */
  | { kind: "selection"; x: number; y: number; flipY: number };

export type TrackListProps = {
  tracks: Track[];
  revealTrack?: TrackReveal;
  onOpenEntity?: (entity: BrowseEntity) => void;
  /** Song titles reveal their track, and album names open the album page. */
  linkTrackTitles?: boolean;
  savedTrackIds?: ReadonlySet<string>;
  showTrackNumbers?: boolean;
  showArtwork?: boolean;
  showRank?: boolean;
  playTrack: (trackId: GlobalTrackId) => void;
  playStandalone: (trackId: GlobalTrackId) => void;
  addToQueue: (trackId: GlobalTrackId) => void;
  playNext: (trackId: GlobalTrackId) => void;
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

function formatTime(time: number) {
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
  linkTrackTitles = false,
  onOpenEntity, savedTrackIds, showTrackNumbers = false, showRank = false, showArtwork = true,
  playTrack,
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
  const combinedMenu = useContext(SongContextMenu);
  const connected = useServiceAvailability();
  const { hidden: hiddenColumns } = useTrackColumns();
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
  const menuTrack = openMenu && openMenu.kind !== "selection" ? tracks.find(track => track.globalId === openMenu.trackId) : undefined;
  const showDiscNumbers = useMemo(() => tracks.some(track => (track.discNumber ?? 1) > 1), [tracks]);
  const entityActions = useRef(onOpenEntity);
  entityActions.current = onOpenEntity;
  const openEntity = useCallback((entity: BrowseEntity) => entityActions.current?.(entity), []);
  const trackIds = useMemo(
    () => tracks.map((track) => track.globalId),
    [tracks],
  );
  const selectableIds = useMemo(() => tracks.filter(track => isTrackAvailable(track, connected)).map(track => track.globalId), [tracks, connected]);
  const selection = useRangeSelection(selectableIds);
  useEffect(() => { selection.clear(); setOpenMenu(null); }, [connected]);
  useEffect(() => setOpenMenu(null), [combinedMenu]);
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
    fallback: { rowHeight: 76 },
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
    if (!isTrackAvailable(track, connected)) return `“${track.name}” isn't available`;
    if (action === "play") { playTrack(track.globalId); return ""; }
    if (action === "queue") { addToQueue(track.globalId); return `Added “${track.name}” to the queue`; }
    playNext(track.globalId);
    return `“${track.name}” plays next`;
  });

  function selectTrack(event: React.MouseEvent, index: number) {
    event.preventDefault();
    event.stopPropagation();
    setOpenMenu(null);
    selection.toggle(selectableIds.indexOf(tracks[index].globalId), event.shiftKey);
  }

  function handleTrackClick(event: React.MouseEvent, index: number) {
    if (selection.isSelecting) selectTrack(event, index);
  }

  function handleTrackContextMenu(event: React.MouseEvent, index: number) {
    if (!removeTracks) return;
    if (selection.isSelecting) { showSelectionMenu(event, index); return; }
    selectTrack(event, index);
  }

  /** While selecting, a song's menu is every selected song's: right-clicking one outside the selection adds it first. */
  function showSelectionMenu(event: React.MouseEvent, index: number) {
    event.preventDefault();
    event.stopPropagation();
    const id = tracks[index]?.globalId;
    if (id && !selection.selectedIds.has(id)) selection.toggle(selectableIds.indexOf(id), false);
    setOpenMenu({ kind: "selection", ...songMenuPosition(event as React.MouseEvent<HTMLDivElement>) });
  }
  const selectedTracks = tracks.filter(track => selection.selectedIds.has(track.globalId));
  const selectedIds = selectedTracks.map(track => track.globalId);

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

  function showPlaybackMenu(event: React.MouseEvent, trackId: GlobalTrackId) {
    const target = event.target as HTMLElement;
    const clickedRow = target === event.currentTarget;
    const clickedTrigger = target.closest("[data-playback-menu-trigger]");

    if (!clickedRow && !clickedTrigger) return;

    setOpenMenu({
      kind: "playback",
      openedWithKeyboard: isKeyboardMenuClick(event),
      trackId,
      x: event.clientX,
      y: event.clientY,
    });
  }

  function showCollectionMenu(
    event: React.MouseEvent<HTMLDivElement>,
    trackId: GlobalTrackId,
  ) {
    if (combinedMenu) {
      showCombinedMenu(event, trackId);
      return;
    }
    event.stopPropagation();
    if (!removeTracks && !addToLibrary && !playlistOptions) {
      setOpenMenu({
        kind: "playback",
        openedWithKeyboard: isKeyboardMenuClick(event),
        trackId,
        x: event.clientX,
        y: event.clientY,
      });
      return;
    }

    const triggerRect = event.currentTarget.getBoundingClientRect();
    const gap = 4;

    setOpenMenu({
      kind: "collection",
      trackId,
      // As far in from the trigger's edge as it sits below it, clear of the column border.
      x: triggerRect.right - gap,
      alignEnd: true,
      y: triggerRect.bottom + gap,
      flipY: triggerRect.top - gap,
    });
  }

  function showCombinedMenu(event: React.MouseEvent<HTMLDivElement>, trackId: GlobalTrackId) {
    if (selection.isSelecting) { showSelectionMenu(event, tracks.findIndex(track => track.globalId === trackId)); return; }
    setOpenMenu({ kind: "combined", trackId, ...songMenuPosition(event), extendSelection: event.shiftKey });
  }

  // Stable event entry point lets playback clock updates skip every unchanged row.
  const actions = useRef<(action: RowAction, event: React.MouseEvent<HTMLDivElement>, index: number) => void>(() => {});
  actions.current = (action, event, index) => {
    const track = tracks[index];
    if (!track) return;
    const available = isTrackAvailable(track, connected);
    if (!available && (!removeTracks || (action !== "collection" && action !== "combined"))) return;
    if (
      suppressClick.current &&
      ["select", "playback", "collection", "combined", "play", "start"].includes(action)
    ) {
      return;
    }
    switch (action) {
      case "select": handleTrackClick(event, index); break;
      case "playback": showPlaybackMenu(event, track.globalId); break;
      case "context": handleTrackContextMenu(event, index); break;
      case "collection": showCollectionMenu(event, track.globalId); break;
      case "combined": showCombinedMenu(event, track.globalId); break;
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
      {openMenu?.kind === "playback" && (
        <TrackPlaybackMenu
          onClose={() => setOpenMenu(null)}
          xPos={openMenu.x}
          yPos={openMenu.y}
          trackId={openMenu.trackId}
          openedWithKeyboard={openMenu.openedWithKeyboard}
          playTrack={playTrack}
          playStandalone={playStandalone}
          addToQueue={addToQueue}
          playNext={playNext}
        />
      )}
      {openMenu?.kind === "selection" && selectedTracks.length > 0 && (
        <TrackCollectionMenu
          trackId=""
          tracks={selectedTracks}
          songSelection
          playlistOptions={playlistOptions}
          downloads={false}
          onClose={() => setOpenMenu(null)}
          xPos={openMenu.x}
          yPos={openMenu.y}
          flipY={openMenu.flipY}
          actions={[
            // Played next in reverse, so they come up in the order they're listed.
            { label: "Play Next", icon: "/play-next.svg", onSelect: () => { for (const id of [...selectedIds].reverse()) playNext(id); selection.clear(); } },
            { label: "Add to Queue", icon: "/add-to-queue.svg", onSelect: () => { for (const id of selectedIds) addToQueue(id); selection.clear(); } },
            ...(removeTracks ? [{ label: removalLabel, icon: "/delete.svg", group: "remove" as const, onSelect: removeSelection }] : []),
            ...(addToLibrary && selectedIds.some(id => !savedTrackIds?.has(id)) ? [{
              label: "Add to Library", icon: "/add.svg", onSelect: () => { for (const id of selectedIds) if (!savedTrackIds?.has(id)) addToLibrary(id); selection.clear(); },
            }] : []),
            ...(bindTracks && selectedIds.length >= 2 ? [{ label: "Bind", icon: "/bind.svg", onSelect: bindSelection }] : []),
            ...(unbindTracks && selectionPackaged ? [{ label: "Unbind", icon: "/unbind.svg", onSelect: unbindSelection }] : []),
            ...(selectedIds.some(isDownloadable) ? [{ label: "Download", icon: "/download.svg", group: "download" as const, onSelect: () => openDownloadDialog(selectedIds, `${selectedIds.length} songs`) }] : []),
            { label: "Deselect All", icon: "/no-select.svg", onSelect: selection.clear },
          ]}
        />
      )}
      {openMenu && openMenu.kind !== "playback" && openMenu.kind !== "selection" && (
        <TrackCollectionMenu
          trackId={openMenu.trackId}
          playlistOptions={playlistOptions}
          onClose={() => setOpenMenu(null)}
          xPos={openMenu.x}
          yPos={openMenu.y}
          flipY={openMenu.flipY}
          alignEnd={openMenu.alignEnd}
          returnFocusTo={openMenu.returnFocusTo}
          actions={[
            ...(openMenu.kind === "combined" && menuTrack && isTrackAvailable(menuTrack, connected) ? [
              ...(menuTrack.globalId === nowPlaying.trackId && nowPlaying.isPlaying ? [pauseTrackAction(nowPlaying.togglePlayback)] : []),
              ...trackPlaybackActions(menuTrack.globalId, { playTrack, playStandalone, addToQueue, playNext }),
              ...(removeTracks ? [{
                label: selection.selectedIds.has(menuTrack.globalId) ? "Deselect Song" : "Select Song",
                icon: selection.selectedIds.has(menuTrack.globalId) ? "/select.svg" : "/no-select.svg",
                onSelect: () => selection.toggle(selectableIds.indexOf(menuTrack.globalId), Boolean(openMenu.extendSelection)),
              }] : []),
            ] : []),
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
            // With its column hidden, the menu is the way to a song's artist or album.
            ...(onOpenEntity && menuTrack && isTrackAvailable(menuTrack, connected) && hiddenColumns.includes("artist") ? [{
              label: "Go to Artist", icon: "/artist.svg", onSelect: () => onOpenEntity({ kind: "artist", artist: artistForTrack(menuTrack) }),
            }] : []),
            ...(onOpenEntity && menuTrack && isTrackAvailable(menuTrack, connected) && hiddenColumns.includes("album") ? [{
              label: "Go to Album", icon: "/album.svg", onSelect: () => onOpenEntity({ kind: "album", album: albumForTrack(menuTrack), revealTrack: { trackId: menuTrack.globalId } }),
            }] : []),
            // Offered for a missing song too: another service's copy is how it comes back.
            ...(replaceTrack && menuTrack && menuTrack.provider !== "local" ? [{
              label: "Versions", icon: "/sparkle.svg", group: "details" as const, whenUnavailable: true,
              onSelect: () => showTrackVersions({ track: menuTrack, onReplace: copy => replaceTrack(menuTrack.globalId, copy) }),
            }] : []),
            ...(openMenu.kind === "collection" ? [{ label: "Credits", icon: "/credits.svg", group: "details" as const, onSelect: () => showTrackCredits(menuTrack ?? null) }] : []),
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
            available={isTrackAvailable(track, connected)} removable={Boolean(removeTracks)}
            onOpenEntity={onOpenEntity && isTrackAvailable(track, connected) ? openEntity : undefined} saved={savedTrackIds?.has(track.globalId)} showTrackNumbers={showTrackNumbers} showRank={showRank} showDiscNumbers={showDiscNumbers} showArtwork={showArtwork}
            linkTrackTitles={linkTrackTitles}
            selected={selection.selectedIds.has(track.globalId)}
            selecting={selection.isSelecting && isTrackAvailable(track, connected)}
            combinedMenu={combinedMenu}
            menuOpen={openMenu?.kind !== "selection" && openMenu?.trackId === track.globalId}
            collectionMenuOpen={openMenu?.kind !== "selection" && openMenu?.trackId === track.globalId && openMenu.kind !== "playback"}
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

type RowAction = "select" | "playback" | "context" | "collection" | "combined" | "play" | "start" | "warm" | "cancelWarm";
const TrackRow = memo(function TrackRow({ track, index, position, available, removable, onOpenEntity, linkTrackTitles, saved, showTrackNumbers, showRank, showDiscNumbers, showArtwork, selected, selecting, combinedMenu, menuOpen, collectionMenuOpen, showProviderIcon, reorderable, dragging, packagePosition, packageCarried, bindStep, withinDrag, revealed, nowPlaying, onAction, onPointerDown }: {
  track: Track;
  available: boolean;
  removable: boolean;
  index: number;
  /** Where the song sits in the whole, unfiltered list. */
  position: number;
  onOpenEntity?: (entity: BrowseEntity) => void;
  linkTrackTitles: boolean;
  saved?: boolean;
  showTrackNumbers: boolean;
  showRank: boolean;
  showDiscNumbers: boolean;
  showArtwork: boolean;
  selected: boolean;
  selecting: boolean;
  combinedMenu: boolean;
  menuOpen: boolean;
  collectionMenuOpen: boolean;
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
      data-unavailable={!available ? "true" : undefined}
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
      onClickCapture={combinedMenu ? suppressSongClick : event => onAction("select", event, index)}
      onClick={combinedMenu ? undefined : event => onAction("playback", event, index)}
      onContextMenu={event => onAction(combinedMenu ? "combined" : "context", event, index)}
      onDoubleClick={combinedMenu ? event => playSongOnDoubleClick(event, () => onAction("start", event, index)) : undefined}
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
          <img src={nowPlaying === "playing" ? "/pause.svg" : "/play.svg"} alt="" aria-hidden="true" />
        </button>
        {showArtwork && (
          // Only the play button plays; the cover opens the song's playback options.
          <button type="button" className="coverImgContainer" data-playback-menu-trigger data-drag-handle
            disabled={!available} aria-label={`Playback options for ${track.name}`}>
            <TrackArtwork track={track} alt="" className="coverImg" draggable={false} />
          </button>
        )}
      </div>
      <span
        className={`trackName trackDescriptor${showProviderIcon ? " trackNameWithProvider" : ""}`}
        data-playback-menu-trigger
      >
        <span className="trackTitleText trackTitleWithDetails">
          {onOpenEntity && linkTrackTitles && !selecting
            ? <TrackTitleLink track={track} onOpenEntity={onOpenEntity} />
            : <span className="trackTitleText" data-tooltip={track.name} data-tooltip-overflow="">{track.name}</span>}
          {saved && (
            <svg className="savedTrackBadge" viewBox="0 0 16 16" role="img" aria-label="In your library">
              <title>In your library</title>
              <circle cx="8" cy="8" r="7" />
              <path d="M4.9 8.2l2.1 2.1 4.1-4.4" />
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
          const album = albumForTrack(track);
          onOpenEntity(linkTrackTitles ? { kind: "album", album } : { kind: "album", album, revealTrack: { trackId: track.globalId } });
        }}>{track.album}</button> : track.album}
      </span>
      <TrackExtraCells track={track} />
      <span
        className="trackDuration trackDescriptor"
        data-playback-menu-trigger
      >
        {formatTime(track.durationSeconds)}
      </span>
      {packagePosition && <span className="trackBinding" role="img"
        aria-label={packagePosition === "first" ? "First bound song" : packagePosition === "last" ? "Last bound song" : "Bound song"} />}
      <button
        type="button"
        className="trackCollectionMenuTrigger"
        disabled={!available && !removable}
        aria-label={`${selecting && !combinedMenu ? selected ? "Deselect" : "Select" : "Actions for"} ${track.name}`}
        aria-haspopup={selecting && !combinedMenu ? undefined : "menu"}
        aria-expanded={selecting && !combinedMenu ? undefined : collectionMenuOpen}
        onClick={(event) => onAction("collection", event, index)}
        data-collection-menu-trigger
        data-collection-menu-open={collectionMenuOpen ? "true" : undefined}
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
