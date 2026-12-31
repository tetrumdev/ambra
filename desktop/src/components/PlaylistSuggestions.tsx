import { useEffect, useRef, useSyncExternalStore, type MouseEvent } from "react";
import type { BrowseEntity } from "../utils/browse";
import type { Track } from "../types/music";
import { loadPlaylistSuggestions } from "../api/server";
import { nowPlayingState, useNowPlaying } from "../hooks/useNowPlaying";
import { usePageFilter } from "../hooks/usePageFilter";
import { isTrackAvailable, unavailableReason, useServerOnline, useServiceAvailability } from "../hooks/useServiceAvailability";
import { albumForTrack } from "../utils/browse";
import { suggestionsFor } from "../utils/playlistSuggestions";
import { hasDirectSongAction, playSongOnDoubleClick } from "../utils/trackMenu";
import { ArtistLinks } from "./ArtistLinks";
import { useSongMenus, type OnAction, type SongMenuOptions } from "./HomeView";
import { TrackArtwork } from "./TrackArtwork";
import { formatTime } from "./TrackList";
import { TrackTitleLink } from "./TrackTitleLink";
import "./PlaylistSuggestions.css";

type Props = {
  playlistId: string;
  tracks: Track[];
  /** Resolves to whether the song was added; absent for a playlist that can't be edited. */
  onAdd?: (track: Track) => Promise<boolean>;
  onAction: OnAction;
  onOpenEntity: (entity: BrowseEntity) => void;
  songMenu: SongMenuOptions;
};

/** New songs that suit the playlist, under its own. */
export function PlaylistSuggestions(props: Props) {
  const online = useServerOnline();
  const filtering = usePageFilter().terms.length > 0;
  return online && !filtering && props.tracks.length > 0 ? <Suggestions key={props.playlistId} {...props} /> : null;
}

function Suggestions({ playlistId, tracks, onAdd, onAction, onOpenEntity, songMenu }: Props) {
  const suggestions = suggestionsFor(playlistId, loadPlaylistSuggestions);
  const { shown, loading, error } = useSyncExternalStore(suggestions.subscribe, suggestions.snapshot);
  const connected = useServiceAvailability();
  const nowPlaying = useNowPlaying();
  const { openFor, lit, openMenu, menus } = useSongMenus(shown, onAction, onOpenEntity, songMenu);
  const section = useRef<HTMLElement>(null);

  useEffect(() => suggestions.update(tracks), [suggestions, tracks]);
  useEffect(() => {
    const element = section.current!;
    // Asked for a little before the listener reaches them, never for a playlist only glanced at.
    const near = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      near.disconnect();
      suggestions.start();
    }, { root: element.closest(".libraryView"), rootMargin: "800px" });
    near.observe(element);
    return () => near.disconnect();
  }, [suggestions]);

  const play = (track: Track) => nowPlayingState(nowPlaying, track.globalId) ? nowPlaying.togglePlayback() : onAction("play", shown, track.globalId);
  const add = async (track: Track) => { if (await onAdd?.(track)) suggestions.take(track.globalId); };
  const openRowMenu = (track: Track, event: MouseEvent<HTMLElement>) => {
    if (event.type === "contextmenu" && hasDirectSongAction(event.target)) return;
    event.preventDefault();
    openMenu(track.globalId, event);
  };
  return (
    <section className="playlistSuggestions" ref={section} aria-label="Suggested songs" aria-busy={loading}>
      <div className="playlistSuggestionsHeader">
        <h2>Suggested Songs</h2>
        <button type="button" disabled={loading} onClick={suggestions.refresh.bind(suggestions)}>{error && !shown.length ? "Try again" : "Refresh"}</button>
      </div>
      {shown.map(track => {
        const state = nowPlayingState(nowPlaying, track.globalId);
        const available = isTrackAvailable(track, connected);
        return (
          <div key={track.globalId} className="libraryItem" data-now-playing={state} aria-current={state ? "true" : undefined}
            data-menu-open={lit === track.globalId || undefined} data-unavailable={!available ? "true" : undefined} data-tooltip={unavailableReason(track, connected)}
            onContextMenu={available ? event => openRowMenu(track, event) : undefined}
            onDoubleClick={event => { if (available) playSongOnDoubleClick(event, () => play(track)); }}>
            <div className="trackLeading" inert={!available}>
              <button type="button" className="trackPlayButton" disabled={!available} aria-label={`${state === "playing" ? "Pause" : "Play"} ${track.name}`} onClick={() => play(track)}>
                <img className="trackPlayIcon" src={state === "playing" ? "/pause.svg" : "/play.svg"} alt="" aria-hidden="true" />
              </button>
              <div className="coverImgContainer"><TrackArtwork track={track} alt="" className="coverImg" draggable={false} /></div>
            </div>
            <span className="trackName trackDescriptor"><TrackTitleLink track={track} onOpenEntity={onOpenEntity} className="trackTitleText" /></span>
            <span className="artistName trackDescriptor"><ArtistLinks track={track} onOpenEntity={onOpenEntity} /></span>
            <span className="albumName trackDescriptor">
              <button type="button" className="entityLink" onClick={() => onOpenEntity({ kind: "album", album: albumForTrack(track), revealTrack: { trackId: track.globalId } })}>{track.album}</button>
            </span>
            <span className="trackDuration trackDescriptor">{formatTime(track.durationSeconds)}</span>
            {onAdd
              ? <button type="button" className="playlistSuggestionAdd" aria-label={`Add ${track.name} to this playlist`} data-tooltip="Add to this playlist" onClick={() => void add(track)}>
                  <img src="/add.svg" alt="" aria-hidden="true" />
                </button>
              : <button type="button" className="playlistSuggestionAdd" aria-label={`Actions for ${track.name}`} aria-haspopup="menu" aria-expanded={openFor === track.globalId} onClick={event => openMenu(track.globalId, event)}>
                  <img src="/menu.svg" alt="" aria-hidden="true" />
                </button>}
          </div>
        );
      })}
      {!shown.length && <p className="playlistSuggestionsMessage" role="status">
        {error ? "Suggestions couldn’t load." : loading ? "Finding songs that fit…" : "Nothing new to suggest for this playlist yet."}
      </p>}
      {menus}
    </section>
  );
}
