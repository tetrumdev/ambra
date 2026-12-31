import { trackArtistNames } from "../utils/trackArtists";
import { memo, useEffect, useMemo, useState } from "react";
import {
  highestQualityAlbumArtwork,
  loadAlbumTracks,
  type ArtistProfile,
  type CatalogAlbum,
  type CatalogArtist,
} from "../api/server";
import type { Track } from "../types/music";
import {
  entityKey,
  sortAlbumTracks,
  tracksForEntity,
  type BrowseEntity,
} from "../utils/browse";
import { AlbumArtwork } from "./AlbumArtwork";
import { AlbumArtistLinks } from "./AlbumArtistLinks";
import { TrackCollectionView } from "./TrackCollectionView";
import type { PlaylistMenuOptions } from "./TrackCollectionMenu";
import { ArtistView } from "./ArtistView";
import { AlbumAbout } from "./AlbumAbout";
import { AboutDialog } from "./AboutDialog";
import { TrackColumnsContext, useTrackColumns } from "../hooks/useTrackColumns";
import type { ColumnKey } from "../utils/trackColumnWidths";
import { AlbumCreditsDialog, AlbumVersionsDialog } from "./AlbumDialogs";
import { hasProviderWith } from "../hooks/useServiceAvailability";
import { albumAudioQuality } from "../utils/albumVersions";
import { AlbumActions } from "./AlbumActions";
import { DownloadButton } from "./DownloadButton";
import { isDownloadable } from "../utils/offlineDownloads";
import "./EntityView.css";

export type EntityPage = {
  tracks?: Track[];
  entire?: boolean;
  profile?: ArtistProfile;
  /** The artist on each service, and the releases loaded from each so far. */
  sources?: CatalogArtist[];
  releases?: Record<string, { albums: CatalogAlbum[]; nextOffset: number | null }>;
  expandedPopular?: boolean;
};
/** "nextAll" plays every given song next, in order; "next" only the chosen one. */
export type EntityAction = "play" | "standalone" | "queue" | "next" | "nextAll" | "shuffle";
const albumExcludedColumns: readonly ColumnKey[] = ["album", "quality", "year", "genre"];
type CatalogEntity = Exclude<BrowseEntity, { kind: "mix" }>;
export type EntityViewProps<Kind extends CatalogEntity["kind"] = CatalogEntity["kind"]> = {
  entity: Extract<CatalogEntity, { kind: Kind }>;
  cache: Map<string, EntityPage>;
  libraryTracks: Track[];
  catalogTracks?: Track[];
  onOpenEntity: (entity: BrowseEntity) => void;
  onAction: (action: EntityAction, tracks: Track[], id?: string) => void;
  onAddTrack: (track: Track) => void;
  /** Saves several songs to the library, in order. */
  onAddTracks: (tracks: Track[]) => void;
  rememberTracks: (tracks: Track[]) => void;
  playlistOptions: PlaylistMenuOptions;
  registerScrollElement: (element: HTMLDivElement | null) => void;
};
// Skip rebuilding the catalog page on unrelated app updates.
export const EntityView = memo(function EntityView(props: EntityViewProps) {
  return props.entity.kind === "artist" ? (
    <ArtistView {...props} entity={props.entity} artist={props.entity.artist} />
  ) : (
    <AlbumView {...props} entity={props.entity} album={props.entity.album} />
  );
});
function AlbumView({
  album,
  ...props
}: EntityViewProps<"album"> & { album: CatalogAlbum }) {
  const columns = useTrackColumns();
  const key = entityKey(props.entity);
  const cached = props.cache.get(key);
  const { revealTrack } = props.entity;
  const saved = useMemo(
    () => tracksForEntity(props.entity, props.libraryTracks),
    [props.entity, props.libraryTracks],
  );
  const savedTrackIds = useMemo(
    () => new Set(saved.map((track) => track.globalId)),
    [saved],
  );
  const [scope, setScope] = useState({
    revealTrack,
    entire: Boolean(props.entity.fromRecommendations || revealTrack) || (cached?.entire ?? true),
    chosen: false,
  });
  const entire = scope.revealTrack !== revealTrack || scope.entire || !saved.length;
  const setEntire = (entire: boolean) => setScope({ revealTrack, entire, chosen: true });
  const [catalogTracks, setCatalogTracks] = useState<Track[] | undefined>(
    cached?.tracks,
  );
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!entire || catalogTracks || album.provider === "local") {
      return;
    }
    const controller = new AbortController();
    setError(null);
    void loadAlbumTracks(album, controller.signal)
      .then((tracks) => {
        if (!controller.signal.aborted)
          setCatalogTracks(sortAlbumTracks(tracks));
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(String(reason));
      });
    return () => controller.abort();
  }, [album.id, album.provider, entire, catalogTracks, attempt]);
  useEffect(() => {
    props.cache.set(key, { tracks: catalogTracks, entire });
    if (catalogTracks) props.rememberTracks(catalogTracks);
  }, [key, catalogTracks, entire, props.cache, props.rememberTracks]);
  const localTracks = useMemo(
    () => revealTrack && album.provider === "local" && props.catalogTracks
      ? tracksForEntity(props.entity, props.catalogTracks) : saved,
    [revealTrack, album.provider, props.entity, props.catalogTracks, saved],
  );
  // Switched to the full list, the saved songs stay until it arrives, so the rest join them; they also stand in when it can't load.
  const tracks = album.provider === "local" ? localTracks
    : entire ? catalogTracks ?? (scope.chosen || error ? saved : []) : saved;
  // Known from the first render, so a tracklist still on its way never reads as an empty album.
  const settled = album.provider === "local" || !entire || catalogTracks !== undefined;
  const loading = !settled && !error;
  const quality = useMemo(() => albumAudioQuality(catalogTracks ?? saved), [catalogTracks, saved]);
  // Only an album by several artists has an artist column; on others it would repeat one name.
  const multiArtist = useMemo(() => new Set(tracks.map(trackArtistNames)).size > 1, [tracks]);
  const albumColumns = useMemo(
    () => ({ ...columns, excluded: multiArtist ? albumExcludedColumns : [...albumExcludedColumns, "artist" as const] }),
    [columns, multiArtist],
  );
  const [dialog, setDialog] = useState<"credits" | "versions" | "about" | null>(null);
  const streamed = album.provider !== "local";
  return (
    <TrackColumnsContext.Provider value={albumColumns}>
    {streamed && <>
      <AlbumCreditsDialog album={album} tracks={catalogTracks ?? saved} open={dialog === "credits"} onClose={() => setDialog(null)}
        onOpenArtist={(artist) => props.onOpenEntity({ kind: "artist", artist })} />
      <AlbumVersionsDialog album={album} open={dialog === "versions"} onClose={() => setDialog(null)}
        onSelect={(version) => props.onOpenEntity({ kind: "album", album: version })} />
      <AboutDialog title={album.title} subtitle={album.artist} open={dialog === "about"} onClose={() => setDialog(null)}>
        <AlbumAbout album={album} track={(catalogTracks ?? saved)[0]} />
      </AboutDialog>
    </>}
    <TrackCollectionView
      className={`entityView albumView${multiArtist ? " multiArtistAlbum" : ""}`}
      collapsibleHeader
      title={album.title}
      tracks={tracks}
      revealTrack={revealTrack}
      playlistOptions={props.playlistOptions}
      headerArtwork={
        <AlbumArtwork
          src={album.imageUrl}
          title={album.title}
          resolveFull={() =>
            album.provider === "local"
              ? Promise.resolve(saved.find((track) => track.fullCover)?.fullCover ?? null)
              : highestQualityAlbumArtwork({
                  provider: album.provider,
                  albumId: album.id,
                  upc: album.upc,
                  coverUrl: album.imageUrl,
                }).then((artwork) => artwork?.url ?? null)
          }
        />
      }
      headerContent={
        <>
          <p className="entityByline">
            <AlbumArtistLinks album={album} tracks={catalogTracks ?? saved} onOpenEntity={props.onOpenEntity} />
            {album.releaseDate ? ` · ${album.releaseDate.slice(0, 4)}` : ""}
            {streamed && <>
              {hasProviderWith("credits") && <button type="button" className="entityBylineAction" aria-haspopup="dialog" onClick={() => setDialog("credits")}>Credits</button>}
              <button type="button" className="entityBylineAction" aria-haspopup="dialog" onClick={() => setDialog("about")}>About</button>
            </>}
          </p>
          {/* Without saved songs there's nothing to switch between. */}
          {streamed && saved.length > 0 && (
            <nav className="browseScope" aria-label="Album songs">
              <button
                type="button"
                aria-current={!entire ? "page" : undefined}
                onClick={() => setEntire(false)}
              >
                Saved songs
              </button>
              <button
                type="button"
                aria-current={entire ? "page" : undefined}
                onClick={() => setEntire(true)}
              >
                Entire tracklist
              </button>
            </nav>
          )}
          {loading && (
            <p className="entityStatus uiMessage" role="status">
              Loading tracks…
            </p>
          )}
          {error && (
            <p className="entityStatus uiMessage" role="alert">
              {error}{" "}
              <button
                type="button"
                className="entityLink"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Retry
              </button>
            </p>
          )}
          {!loading && !error && !tracks.length && (
            <p className="entityStatus uiMessage">
              {entire
                ? "No tracks available."
                : "No saved songs from this album."}
            </p>
          )}
        </>
      }
      showShuffle={false}
      playbackActions={<>
        {isDownloadable(album.id) && <DownloadButton tracks={tracks} title={album.title} disabled={!settled} />}
        <AlbumActions
          title={album.title}
          tracks={tracks}
          savedTrackIds={savedTrackIds}
          onAction={props.onAction}
          onAddTracks={props.onAddTracks}
          playlistOptions={props.playlistOptions}
          onVersions={streamed ? () => setDialog("versions") : undefined}
        />
      </>}
      compactActions={<>
        {isDownloadable(album.id) && <DownloadButton tracks={tracks} title={album.title} disabled={!settled} className="libraryCompactBtn" />}
        <AlbumActions
          title={album.title}
          tracks={tracks}
          savedTrackIds={savedTrackIds}
          onAction={props.onAction}
          onAddTracks={props.onAddTracks}
          playlistOptions={props.playlistOptions}
          onVersions={streamed ? () => setDialog("versions") : undefined}
          className="libraryCompactBtn"
        />
      </>}
      playTrack={(id) => props.onAction("play", tracks, id)}
      playTracks={(selected) => props.onAction("play", selected)}
      playStandalone={(id) => props.onAction("standalone", tracks, id)}
      addToQueue={(ids) =>
        props.onAction(
          "queue",
          tracks.filter((track) => ids.includes(track.globalId)),
        )
      }
      playNext={(ids) =>
        props.onAction(
          "nextAll",
          tracks.filter((track) => ids.includes(track.globalId)),
        )
      }
      shuffleCollection={() => props.onAction("shuffle", tracks)}
      addToLibrary={(id) => {
        const track = tracks.find((track) => track.globalId === id);
        if (track) props.onAddTrack(track);
      }}
      onOpenEntity={props.onOpenEntity}
      summary={settled ? undefined : null}
      summaryDetail={quality}
      showTrackNumbers
      showArtwork={false}
      savedTrackIds={savedTrackIds}
      registerScrollElement={props.registerScrollElement}
    />
    </TrackColumnsContext.Provider>
  );
}
