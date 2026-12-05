import { playlistArtworkUrl } from "../api/playlists";

/** A playlist's own cover (Playlist.artwork): one image, or up to four tiled like the songs' covers. */
export function PlaylistCover({ artwork, loading }: { artwork: string[]; loading?: "lazy" }) {
  if (artwork.length === 1) return <img className="playlistCover" src={playlistArtworkUrl(artwork[0])} alt="" draggable={false} aria-hidden="true" loading={loading} />;
  return (
    <span className="playlistArtworkGrid" aria-hidden="true">
      {Array.from({ length: 4 }, (_, index) => artwork[index]
        ? <img key={index} src={playlistArtworkUrl(artwork[index])} alt="" draggable={false} loading={loading} />
        : <span key={index} />)}
    </span>
  );
}
