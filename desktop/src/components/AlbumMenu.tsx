import { createPortal } from "react-dom";
import { visitingFriend } from "../api/serverConnection";
import type { Track } from "../types/music";
import { TrackCollectionMenu, type PlaylistMenuOptions, type TrackCollectionAction } from "./TrackCollectionMenu";
import type { EntityAction } from "./EntityView";
import { isDownloadable, openDownloadDialog } from "../utils/offlineDownloads";

export type AlbumMenuProps = {
  title: string;
  /** The album's songs; null while they load. */
  tracks: Track[] | null;
  savedTrackIds: ReadonlySet<string>;
  onAction: (action: EntityAction, tracks: Track[]) => void;
  onAddTracks: (tracks: Track[]) => void;
  playlistOptions?: PlaylistMenuOptions;
  xPos: number;
  alignEnd?: boolean;
  yPos: number;
  flipY?: number;
  onClose: () => void;
  /** Offers Play and Shuffle, for a card's menu; an album's own page has its buttons beside it. */
  playable?: boolean;
  /** Names the album in the queue actions, for a card's menu, which could pass for a song's. */
  album?: boolean;
  returnFocusTo?: HTMLElement;
  /** Opens the album's Versions; absent where it has none to find. */
  onVersions?: () => void;
};

/** An album's library menu: the same actions a song's has, for every song on it. */
export function AlbumMenu({ title, tracks, savedTrackIds, onAction, onAddTracks, playlistOptions, xPos, yPos, flipY, alignEnd, onClose, playable, album, returnFocusTo, onVersions }: AlbumMenuProps) {
  const songs = tracks ?? [];
  const unsaved = songs.filter(track => !savedTrackIds.has(track.globalId) && track.provider !== "local");
  const downloads = songs.map(track => track.globalId).filter(isDownloadable);
  const loading = tracks === null;
  const actions: TrackCollectionAction[] = [
    ...(playable && !visitingFriend() ? [
      { label: "Play", icon: "/play.svg", disabled: !songs.length, onSelect: () => onAction("play", songs) },
      { label: "Shuffle", icon: "/shuffle.svg", disabled: !songs.length, onSelect: () => onAction("shuffle", songs) },
    ] : []),
    { label: album ? "Add Album to Queue" : "Add to Queue", icon: "/add-to-queue.svg", disabled: !songs.length, onSelect: () => onAction("queue", songs) },
    { label: album ? "Play Album Next" : "Play Next", icon: "/play-next.svg", disabled: !songs.length, onSelect: () => onAction("nextAll", songs) },
    ...(visitingFriend() ? [] : [{
      label: loading ? "Loading songs…" : unsaved.length || !songs.length ? "Add to Library" : "In Library",
      icon: "/add.svg",
      disabled: !unsaved.length,
      onSelect: () => onAddTracks(unsaved),
    }]),
    ...(onVersions ? [{ label: "Versions", icon: "/versions.svg", group: "details" as const, onSelect: onVersions }] : []),
    ...(downloads.length ? [{ label: "Download", icon: "/download.svg", group: "download" as const, onSelect: () => openDownloadDialog(downloads, title) }] : []),
  ];
  // Portaled, so a clipped header or a scrolling grid can't trap the fixed menu.
  return createPortal(
    <TrackCollectionMenu
      trackId=""
      tracks={tracks}
      playlistOptions={playlistOptions}
      xPos={xPos}
      alignEnd={alignEnd}
      yPos={yPos}
      flipY={flipY}
      returnFocusTo={returnFocusTo}
      onClose={onClose}
      actions={actions}
    />,
    document.body,
  );
}
