import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { albumForTrack, type BrowseEntity } from "../utils/browse";
import { ArtistLinks } from "./ArtistLinks";
import { MenuDotsIcon } from "./MenuDotsIcon";
import { TrackCollectionMenu, type PlaylistMenuOptions, type TrackCollectionAction } from "./TrackCollectionMenu";
import type { Track } from "../types/music";
import { visitingFriend } from "../api/serverConnection";
import "./SongInfo.css";
import { isTrackAvailable, useServiceAvailability } from "../hooks/useServiceAvailability";
import { creditsAction, isKeyboardMenuClick, songMenuPosition, type MenuPosition } from "../utils/trackMenu";

type SongInfoProps = {
  track: Track | undefined;
  onOpenEntity: (entity: BrowseEntity) => void;
  /** The playing song's library menu; without it the title shows no menu button. */
  menu?: {
    playlistOptions: PlaylistMenuOptions;
    inLibrary: boolean;
    /** Off in the expanded bar, which already shows the album name as a link. */
    showAlbumLink: boolean;
    onAddToLibrary: (track: Track) => void;
  };
};

export function SongInfo({ track, onOpenEntity, menu }: SongInfoProps) {
  const connected = useServiceAvailability();
  const available = !track || isTrackAvailable(track, connected);
  const likes = menu?.playlistOptions.likes;
  const liked = Boolean(track && likes?.ids.has(track.globalId));
  const [position, setPosition] = useState<Partial<MenuPosition> & Pick<MenuPosition, "xPos" | "yPos"> & { placement?: "above" } | null>(null);
  // The menu belongs to the song it was opened for.
  useEffect(() => setPosition(null), [track?.globalId]);
  // Only a title cut short fades out, so one that fits keeps its last letters and its heart close by.
  const title = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([{ target }]) => target.toggleAttribute("data-truncated", target.scrollWidth > target.clientWidth));
    observer.observe(title.current!);
    return () => observer.disconnect();
  }, [track?.name]);
  // The compact bar hides the album name, so the menu offers it; the expanded bar shows
  // both album and artist links, so it needs neither.
  const actions: TrackCollectionAction[] = track && menu ? [
    ...(!menu.inLibrary && track.provider !== "local"
      ? [{ label: "Add to Library", icon: "/add.svg", onSelect: () => menu.onAddToLibrary(track) }]
      : []),
    ...(menu.showAlbumLink ? [{ label: "Go to Album", icon: "/album.svg", onSelect: () => onOpenEntity({ kind: "album", album: albumForTrack(track), revealTrack: { trackId: track.globalId } }) }] : []),
    ...creditsAction(track),
  ] : [];
  return (
    <div id="songInfo" inert={!available} data-unavailable={!available ? "true" : undefined}>
      {/* Only as wide as the title and its menu button, so hovering the title is what shows the button. */}
      <div className="songNameRow" onContextMenu={available && track && menu ? event => setPosition(songMenuPosition(event)) : undefined}>
        <span id="songName" ref={title} data-tooltip={track?.name} data-tooltip-overflow="">{track?.name ?? "Nothing Playing"}</span>
        {available && track && likes && !visitingFriend() && (
          <button type="button" className="songLikeButton" aria-label={`Like ${track.name}`} aria-pressed={liked} onClick={() => likes.toggle([track])}>
            <img src={liked ? "/heart-fill.svg" : "/heart.svg"} alt="" aria-hidden="true" />
          </button>
        )}
        {available && track && menu && (
          <button
            type="button"
            className="songMenuButton"
            aria-label={`Library options for ${track.name}`}
            aria-haspopup="menu"
            aria-expanded={position !== null}
            onClick={event => {
              const button = event.currentTarget;
              const rect = button.getBoundingClientRect();
              setPosition({ xPos: rect.left, yPos: rect.top - 6, placement: "above", returnFocusTo: isKeyboardMenuClick(event) ? button : undefined });
            }}
          >
            <MenuDotsIcon />
          </button>
        )}
      </div>
      {track && menu && position && createPortal(
        <TrackCollectionMenu
          trackId={track.globalId}
          track={track}
          playlistOptions={menu.playlistOptions}
          actions={actions}
          {...position}
          onClose={() => setPosition(null)}
        />,
        document.body,
      )}
      {track && (
        <>
          <span id="albumName">
            <span className="label">On </span>
            <button type="button" className="entityLink value" onClick={() => onOpenEntity({ kind: "album", album: albumForTrack(track), revealTrack: { trackId: track.globalId } })}>{track.album}</button>
          </span>
          <span id="artistName">
            <span className="label">Performed by </span>
            <ArtistLinks track={track} onOpenEntity={onOpenEntity} className="entityLink value" />
          </span>
        </>
      )}
    </div>
  );
}
