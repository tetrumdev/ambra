import { useEffect, useMemo, useState } from "react";
import type { Playlist, Track } from "../types/music";
import type { PlaylistImprovementProgress, PlaylistImprovementReport, PlaylistUpgrade } from "../hooks/usePlaylistImprovement";
import { isTrackAvailable, useServerOnline, useServiceAvailability } from "../hooks/useServiceAvailability";
import { TrackCollectionView, type TrackCollectionViewProps } from "./TrackCollectionView";
import { TrackArtwork } from "./TrackArtwork";
import { PlaylistActions } from "./PlaylistActions";
import { DownloadButton } from "./DownloadButton";
import { exportPlaylist } from "../utils/playlistExport";
import { AlbumArtwork } from "./AlbumArtwork";
import { playlistArtworkUrl } from "../api/playlists";
import { PlaylistCover } from "./PlaylistCover";

type PlaylistViewProps = Omit<
  TrackCollectionViewProps,
  "title" | "titleProvider" | "showProviderIcon" | "removalLabel" | "collapsibleHeader" | "playbackActions" | "compactActions"
> & {
  playlist: Playlist;
  artworkTracks: Track[];
  /** Only editable playlists can be renamed or deleted, and only AMBRA playlists improved. */
  onRename?: (id: string, name: string) => boolean | Promise<boolean>;
  onDelete?: (id: string) => boolean | Promise<boolean>;
  onDuplicate?: () => void;
  onImprove?: () => void;
  /** Changes the cover to a chosen image, or with `null` puts the service's own back. */
  onChangeCover?: (image: Blob | null) => void;
  /** The scan the user asked for, on any playlist. */
  improvementProgress: PlaylistImprovementProgress | null;
  improvementReport?: PlaylistImprovementReport;
  /** Better copies the background found, waiting to be approved or dismissed. */
  suggestions?: PlaylistUpgrade[];
  onApproveSuggestions?: () => void;
  onDismissSuggestions?: () => void;
  /** Searches every service for the songs that can't play. */
  onFindMissing?: () => void;
  onExit: (playlistId: string) => void;
  /** Queues every song after the current one (`next`) or at the end, in order or shuffled, without stopping it. */
  queueAll: (next: boolean, shuffle: boolean) => void;
};

function improvementMessage(progress: PlaylistImprovementProgress | null, report?: PlaylistImprovementReport) {
  if (progress) return `Checking ${progress.done} of ${progress.total} songs…`;
  if (report?.error) return report.error;
  const upgraded = report?.upgrades.length ?? 0;
  if (report?.missing) return upgraded === 0 ? "No copies found for the missing songs."
    : `Found copies for ${upgraded} missing song${upgraded === 1 ? "" : "s"}.`;
  // A change can also move a song off a compilation, or reunite a package, at the same quality.
  if (upgraded === 0) return "Every song is already on the best copy available.";
  return `Moved ${upgraded} song${upgraded === 1 ? "" : "s"} to ${upgraded === 1 ? "a better copy" : "better copies"}.`;
}

export function PlaylistView({
  playlist,
  artworkTracks,
  onRename,
  onDelete,
  onDuplicate,
  onImprove,
  onChangeCover,
  improvementProgress,
  improvementReport,
  suggestions: allSuggestions,
  onApproveSuggestions,
  onDismissSuggestions,
  onFindMissing,
  onExit,
  queueAll,
  tracks,
  headerArtwork,
  ...props
}: PlaylistViewProps) {
  // What a scan reported belongs to this visit; leaving the playlist clears it.
  useEffect(() => () => onExit(playlist.id), [onExit, playlist.id]);
  const [showing, setShowing] = useState<"upgrades" | "suggestions" | null>(null);
  const connected = useServiceAvailability();
  const serverOnline = useServerOnline();
  // Songs gone while the server is unreachable aren't missing; nothing could be searched for them anyway.
  const missingCount = useMemo(() => serverOnline && onFindMissing ? artworkTracks.filter(track => !isTrackAvailable(track, connected)).length : 0,
    [serverOnline, onFindMissing, artworkTracks, connected]);
  // Only suggestions for songs still in the playlist, as it is now.
  const suggestions = useMemo(() => (allSuggestions ?? []).filter(upgrade => playlist.trackIds.includes(upgrade.from.globalId)),
    [allSuggestions, playlist.trackIds]);
  const suggestedIds = useMemo(() => new Set(suggestions.map(upgrade => upgrade.from.globalId)), [suggestions]);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportCsv = async () => {
    setExporting(true);
    setExportError(null);
    // The playlist's own order, every song, whatever the view is sorted or filtered by.
    try { await exportPlaylist(playlist.name, artworkTracks); }
    catch (reason) { setExportError(String(reason)); }
    finally { setExporting(false); }
  };
  const progress = improvementProgress?.playlistId === playlist.id ? improvementProgress : null;
  const upgradedIds = useMemo(
    () => new Set(improvementReport?.upgrades.map(upgrade => upgrade.to.globalId)),
    [improvementReport],
  );
  const canShow = !progress && upgradedIds.size > 0;
  const shownIds = showing === "upgrades" && canShow ? upgradedIds : showing === "suggestions" && suggestedIds.size ? suggestedIds : null;
  // The page's Play and Shuffle replace the queue; these keep the song playing.
  const queueMenu = (shuffle: boolean) => [
    { label: "Play Next", icon: "/play-next.svg", onSelect: () => queueAll(true, shuffle) },
    { label: "Add to Queue", icon: "/add-to-queue.svg", onSelect: () => queueAll(false, shuffle) },
  ];
  const menuActions = [
    { label: "Play and…", icon: "/play.svg", disabled: !tracks.length, submenu: queueMenu(false) },
    { label: "Shuffle and…", icon: "/shuffle.svg", disabled: !tracks.length, submenu: queueMenu(true) },
    ...(onDuplicate ? [{ label: "Duplicate Playlist", icon: "/duplicate.svg", onSelect: onDuplicate }] : []),
    ...(onImprove ? [{
      label: improvementProgress ? "Improving…" : "Improve Playlist",
      icon: "/sparkle.svg",
      disabled: Boolean(improvementProgress) || artworkTracks.length === 0,
      onSelect: onImprove,
    }] : []),
    {
      label: exporting ? "Exporting…" : "Export Playlist",
      icon: "/duplicate.svg",
      disabled: exporting || artworkTracks.length === 0,
      onSelect: () => void exportCsv(),
    },
  ];

  return (
    <TrackCollectionView
      {...props}
      tracks={shownIds ? tracks.filter(track => shownIds.has(track.globalId)) : tracks}
      title={playlist.name}
      titleProvider={playlist.provider}
      plainAlbumLinks
      showProviderIcon={!playlist.provider}
      showRank
      removalLabel="Remove from Playlist"
      collapsibleHeader
      compactActions={<>
        <DownloadButton tracks={artworkTracks} title={playlist.name} className="libraryCompactBtn" />
        <PlaylistActions
          playlist={playlist}
          className="libraryCompactBtn"
          onRename={onRename}
          onDelete={onDelete}
          onChangeCover={onChangeCover}
          actions={menuActions}
          downloadTrackIds={artworkTracks.map(track => track.globalId)}
        >
          <img src="/menu.svg" alt="" aria-hidden="true" />
        </PlaylistActions>
      </>}
      playbackActions={
        <>
          <DownloadButton tracks={artworkTracks} title={playlist.name} />
          <PlaylistActions
            playlist={playlist}
            className="libraryMoreBtn"
            onRename={onRename}
            onDelete={onDelete}
            onChangeCover={onChangeCover}
            actions={menuActions}
            downloadTrackIds={artworkTracks.map(track => track.globalId)}
          >
            <img src="/menu.svg" alt="" aria-hidden="true" />
          </PlaylistActions>
          {exportError && (
            <p className="playlistImproveStatus uiMessage" role="alert"><span>{exportError}</span></p>
          )}
          {(progress || improvementReport) && (
            <p className="playlistImproveStatus uiMessage" role="status">
              <span>{improvementMessage(progress, improvementReport)}</span>
              {canShow && (
                <button type="button" className="playlistImproveShow" onClick={() => setShowing(value => value === "upgrades" ? null : "upgrades")}>
                  {showing === "upgrades" ? "Hide" : "Show"}
                </button>
              )}
            </p>
          )}
          {!progress && suggestions.length > 0 && onApproveSuggestions && onDismissSuggestions && (
            <p className="uiMessage playlistRecommendation" role="status">
              <span>Recommended: {suggestions.length} better cop{suggestions.length === 1 ? "y" : "ies"}</span>
              <span className="playlistRecommendationActions">
                <button type="button" className="playlistImproveShow" onClick={() => setShowing(value => value === "suggestions" ? null : "suggestions")}>
                  {showing === "suggestions" ? "Hide" : "Show"}
                </button>
                <button type="button" className="playlistImproveShow" onClick={() => { setShowing(null); onApproveSuggestions(); }}>Approve</button>
                <button type="button" className="playlistImproveShow" onClick={() => { setShowing(null); onDismissSuggestions(); }}>Dismiss</button>
              </span>
            </p>
          )}
          {!progress && missingCount > 0 && onFindMissing && (
            <p className="playlistImproveStatus uiMessage" role="status">
              <span>{missingCount} missing</span>
              <button type="button" className="playlistImproveShow" disabled={Boolean(improvementProgress)} onClick={onFindMissing}>Find Missing Copies</button>
            </p>
          )}
        </>
      }
      headerArtwork={headerArtwork ?? (playlist.artwork?.length === 1
        ? <AlbumArtwork src={playlistArtworkUrl(playlist.artwork[0])} title={playlist.name} />
        : playlist.artwork?.length ? <PlaylistCover artwork={playlist.artwork} /> : (
        <div className="playlistArtworkGrid" aria-hidden="true">
          {Array.from({ length: 4 }, (_, index) => {
            const track = artworkTracks[index];
            return track ? (
              <TrackArtwork
                key={`${track.globalId}:${index}`}
                track={track}
                alt=""
              />
            ) : (
              <span key={`empty:${index}`} />
            );
          })}
        </div>
      ))}
    />
  );
}
