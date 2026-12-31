import { useCardMenu } from "./CardMenu";
import type { CatalogAlbum } from "../api/server";
import { entityProvider, type BrowseEntity } from "../utils/browse";
import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { TrackCollectionMenu } from "./TrackCollectionMenu";
import { chooseDownloadPlace, formatSize, isDownloadable, openDownloadDialog, useDownloadJobs, useDownloadPlace, useShownDownloads, type DownloadPlace } from "../utils/offlineDownloads";
import { getServerConnection } from "../api/serverConnection";
import { isTauri } from "@tauri-apps/api/core";
import { Segmented } from "./settings/SettingsControls";
import { DownloadJobs } from "./DownloadJobs";
import type { Track } from "../types/music";
import { ArtistPortrait } from "./ArtistPortrait";
import { prefetchArtistPage } from "../utils/artistPage";
import {
  libraryAlbums,
  libraryArtists,
  librarySections,
  type LibraryAlbum,
  type LibraryArtist,
} from "../utils/librarySections";
import {
  EmptyCollection,
  TrackCollectionView,
  type TrackCollectionViewProps,
} from "./TrackCollectionView";
import { ArtworkImage } from "./ArtworkImage";
import { Dropdown } from "../design-system/Dropdown";
import { usePageFilter, useReportPageMatches } from "../hooks/usePageFilter";
import { textMatches } from "../utils/trackFilter";
import { PerfProfiler } from "./PerfProfiler";
import { VirtualSpacer } from "./VirtualSpacer";
import { useVirtualWindow } from "../hooks/useVirtualWindow";
import { TrackArtwork } from "./TrackArtwork";
import { ListeningStats } from "./ListeningStats";
import type { OnAction, SongMenuOptions } from "./HomeView";
import type { ListeningEntry } from "../hooks/useListeningHistory";

export type LibrarySection = "artists" | "albums" | "tracks" | "downloaded" | "stats";

type LibraryViewProps = Omit<
  TrackCollectionViewProps,
  "title" | "removalLabel" | "headerContent" | "content" | "summary"
> & {
  section: LibrarySection;
  loading: boolean;
  playlistStatsTracks: readonly Track[];
  listeningEntries: readonly ListeningEntry[];
  onSongAction: OnAction;
  songMenu: SongMenuOptions;
  /** Every song the app has heard of, to show the one being downloaded. */
  knownTracks: readonly Track[];
  /** Opens the page's filter bar, as its shortcut does. */
  onFilter: () => void;
};

type GridSort = "name" | "artist" | "newest" | "tracks";
const gridSorts = {
  artists: [{ value: "name", label: "Name" }, { value: "tracks", label: "Most tracks" }],
  albums: [{ value: "name", label: "Title" }, { value: "artist", label: "Artist" }, { value: "newest", label: "Newest" }, { value: "tracks", label: "Most tracks" }],
} satisfies Record<string, { value: GridSort; label: string }[]>;
/** The order picked for each grid, kept while the app is open. */
const chosenSorts: Record<keyof typeof gridSorts, GridSort> = { artists: "name", albums: "name" };

const VIRTUALIZE_AFTER_ENTITIES = 80;

function VirtualEntityGrid<T extends { id: string }>({
  items,
  label,
  cacheKey,
  renderItem,
}: {
  items: T[];
  label: string;
  cacheKey: string;
  renderItem: (item: T, index: number) => ReactNode;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const virtual = useVirtualWindow({
    count: items.length,
    enabled: items.length > VIRTUALIZE_AFTER_ENTITIES,
    probeRef: gridRef,
    probeIsContainer: true,
    // The real, responsive grid geometry replaces this before paint. Starting
    // with one column deliberately overestimates height and never under-renders.
    fallback: { rowHeight: 230, columns: 1, rowGap: 28 },
    cacheKey,
    overscanRows: 3,
  });

  return (
    <PerfProfiler id={cacheKey}>
      <div className="libraryEntityGrid" aria-label={label} role="list" ref={gridRef}>
        {virtual.topSpace > 0 && <VirtualSpacer position="top" height={virtual.topSpace} />}
        {items.slice(virtual.start, virtual.end).map((item, windowIndex) =>
          renderItem(item, virtual.start + windowIndex),
        )}
        {virtual.bottomSpace > 0 && <VirtualSpacer position="bottom" height={virtual.bottomSpace} />}
      </div>
    </PerfProfiler>
  );
}

const ArtistCard = memo(function ArtistCard({ artist, index, count, onOpenEntity }: {
  artist: LibraryArtist;
  onOpenEntity?: (entity: BrowseEntity) => void;
  index: number;
  count: number;
}) {
  const catalogArtist = { id: artist.id, provider: entityProvider(artist.id), name: artist.name, imageUrl: artist.imageUrl };
  return (
    <article
      className="libraryEntityCard"
      key={artist.id}
      role="listitem"
      aria-posinset={index + 1}
      aria-setsize={count}
      data-virtual-item=""
    >
      <button type="button" className="libraryEntityButton" onPointerEnter={() => prefetchArtistPage(catalogArtist)} onFocus={() => prefetchArtistPage(catalogArtist)} onClick={() => onOpenEntity?.({ kind: "artist", artist: catalogArtist })}>
      <ArtistPortrait artist={catalogArtist} />
      <h2 data-tooltip={artist.name} data-tooltip-overflow="">{artist.name}</h2>
      <p>
        {artist.albumCount} {artist.albumCount === 1 ? "album" : "albums"}
        {" · "}
        {artist.trackCount} {artist.trackCount === 1 ? "track" : "tracks"}
      </p>
      </button>
    </article>
  );
});

const AlbumCard = memo(function AlbumCard({ album, index, count, onOpenEntity }: {
  album: LibraryAlbum;
  onOpenEntity?: (entity: BrowseEntity) => void;
  index: number;
  count: number;
}) {
  const openCardMenu = useCardMenu();
  const entity = { kind: "album", album: { id: album.id, provider: entityProvider(album.id), title: album.name, artist: album.artist, imageUrl: album.cover, releaseDate: album.releaseYear } } as const;
  return (
    <article
      className="libraryEntityCard"
      key={album.id}
      role="listitem"
      onContextMenu={event => openCardMenu(event, entity)}
      aria-posinset={index + 1}
      aria-setsize={count}
      data-virtual-item=""
    >
      <button type="button" className="libraryEntityButton" onClick={() => onOpenEntity?.(entity)}>
      <ArtworkImage
        className="libraryAlbumCover"
        src={album.cover}
        alt={`${album.name} album cover`}
        loading="lazy"
      />
      <h2 data-tooltip={album.name} data-tooltip-overflow="">{album.name}</h2>
      <p>
        {album.artist}
        {album.releaseYear ? ` · ${album.releaseYear}` : ""}
      </p>
      </button>
    </article>
  );
});

function ArtistSection({ artists, onOpenEntity }: { artists: LibraryArtist[]; onOpenEntity?: (entity: BrowseEntity) => void }) {
  return (
    <VirtualEntityGrid
      items={artists}
      label="Artists"
      cacheKey="artist-grid"
      renderItem={(artist, index) => (
        <ArtistCard key={artist.id} artist={artist} index={index} count={artists.length} onOpenEntity={onOpenEntity} />
      )}
    />
  );
}

function AlbumSection({ albums, onOpenEntity }: { albums: LibraryAlbum[]; onOpenEntity?: (entity: BrowseEntity) => void }) {
  return (
    <VirtualEntityGrid
      items={albums}
      label="Albums"
      cacheKey="album-grid"
      renderItem={(album, index) => (
        <AlbumCard key={album.id} album={album} index={index} count={albums.length} onOpenEntity={onOpenEntity} />
      )}
    />
  );
}

/** The library's own menu, beside Play and Shuffle. */
function LibraryActions({ tracks, downloads, onFilter, className = "libraryMoreBtn" }: { tracks: Track[]; downloads?: boolean; onFilter?: () => void; className?: string }) {
  const [menu, setMenu] = useState<{ x: number; y: number; flipY: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const ids = tracks.map(track => track.globalId);
  return (
    <>
      {onFilter && <button type="button" className={`${className} libraryFilterBtn`} aria-label="Filter songs" data-tooltip="Filter" onClick={onFilter}>
        <img src="/search.svg" alt="" aria-hidden="true" />
      </button>}
      {!downloads && <button
        ref={trigger}
        type="button"
        className={className}
        aria-label="Library options"
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        onClick={event => {
          const bounds = event.currentTarget.getBoundingClientRect();
          setMenu({ x: bounds.right, y: bounds.bottom, flipY: bounds.top });
        }}
      >
        <img src="/menu.svg" alt="" aria-hidden="true" />
      </button>}
      {menu && createPortal(
        <TrackCollectionMenu
          trackId=""
          xPos={menu.x}
          yPos={menu.y}
          flipY={menu.flipY}
          onClose={() => { setMenu(null); trigger.current?.focus(); }}
          actions={[{
            label: "Download Library",
            icon: "/download.svg",
            disabled: !ids.some(isDownloadable),
            onSelect: () => openDownloadDialog(ids, "Library"),
          }]}
        />,
        document.body,
      )}
    </>
  );
}

export const LibraryView = memo(function LibraryView({
  section,
  loading,
  playlistStatsTracks,
  listeningEntries,
  onSongAction,
  songMenu,
  knownTracks,
  onFilter,
  ...props
}: LibraryViewProps) {
  const statsTracks = useMemo(() => {
    if (playlistStatsTracks.length === 0) return props.tracks;
    const savedIds = new Set(props.tracks.map(track => track.globalId));
    return [...props.tracks, ...playlistStatsTracks.filter(track => !savedIds.has(track.globalId))];
  }, [props.tracks, playlistStatsTracks]);
  const grid = section === "artists" || section === "albums" ? section : null;
  const [sort, setSort] = useState<GridSort>(grid ? chosenSorts[grid] : "name");
  const { terms } = usePageFilter();
  const downloads = section === "downloaded";
  const place = useDownloadPlace();
  const { sizeBytes } = useShownDownloads();
  const downloading = useDownloadJobs().some(job => !job.finished);
  const allArtists = useMemo(() => libraryArtists(statsTracks), [statsTracks]);
  const allAlbums = useMemo(() => libraryAlbums(statsTracks), [statsTracks]);
  const artists = useMemo(() => {
    const shown = allArtists.filter(artist => textMatches(artist.name, terms));
    return sort === "tracks" ? shown.sort((a, b) => b.trackCount - a.trackCount) : shown;
  }, [allArtists, terms, sort]);
  const albums = useMemo(() => {
    const shown = allAlbums.filter(album => textMatches(`${album.name}\n${album.artist}\n${album.releaseYear ?? ""}`, terms));
    return sort === "artist" ? shown.sort((a, b) => a.artist.localeCompare(b.artist))
      : sort === "newest" ? shown.sort((a, b) => (b.releaseYear ?? "").localeCompare(a.releaseYear ?? ""))
      : sort === "tracks" ? shown.sort((a, b) => b.trackCount - a.trackCount) : shown;
  }, [allAlbums, terms, sort]);
  useReportPageMatches(grid && terms.length ? (grid === "artists" ? artists : albums).length : null);
  const durationTracks = section === "albums" ? statsTracks : props.tracks;
  const duration = useMemo(() => durationTracks.reduce((total, track) => total + track.durationSeconds, 0), [durationTracks]);
  if (section === "stats") return <ListeningStats entries={listeningEntries} registerScrollElement={props.registerScrollElement}
    songs={{ onAction: onSongAction, onOpenEntity: props.onOpenEntity!, songMenu }} />;
  const empty = section === "artists" ? !allArtists.length : section === "albums" ? !allAlbums.length : !props.tracks.length;
  const guidance = downloads
    ? downloading ? "Songs appear here as they finish."
      : place === "here" ? "Press the arrow on an album or playlist, or choose Download in a song’s menu, to keep it on this computer. It then plays without a connection."
      : "Songs saved on the server play on all your devices, even when their service is signed out."
    : props.emptyAction
      ? "Drop audio files here or scan your music folder to build your library."
      : "Save songs from a connected service or import music in the desktop app.";
  const content =
    empty ? (
      <EmptyCollection message={loading ? "Loading your library…" : guidance} action={loading || downloading && downloads ? undefined : props.emptyAction} />
    ) : grid && !(grid === "artists" ? artists : albums).length ? (
      <EmptyCollection message={`No ${grid} match the filter.`} />
    ) : section === "artists" ? (
      <ArtistSection artists={artists} onOpenEntity={props.onOpenEntity} />
    ) : section === "albums" ? (
      <AlbumSection albums={albums} onOpenEntity={props.onOpenEntity} />
    ) : undefined;

  return (
    <TrackCollectionView
      {...props}
      title={librarySections.find(item => item.id === section)!.label}
      removalLabel={!downloads ? "Remove from Library" : place === "here" ? "Remove Download" : "Remove from Server"}
      markDownloads={!downloads || place === "server"}
      summaryDetail={downloads && sizeBytes > 0 && !terms.length ? formatSize(sizeBytes) : null}
      lead={downloads && <>
        <DownloadJobs tracks={knownTracks} />
        {/* A browser keeps no songs itself, and without a server there is only this computer. */}
        {isTauri() && (getServerConnection()?.server || place === "server") && <div className="downloadPlaces">
          <Segmented<DownloadPlace> label="Downloads on" value={place} onChange={chooseDownloadPlace}
            options={[{ value: "here", label: "This Computer" }, { value: "server", label: "Server" }]} />
        </div>}
      </>}
      showPlaybackActions={!empty && section !== "artists"}
      // Song lists behave like a playlist: the header shrinks into a bar that keeps Play and Shuffle.
      collapsibleHeader={!content}
      headerArtwork={content ? undefined : (
        <div className="playlistArtworkGrid" aria-hidden="true">
          {Array.from({ length: 4 }, (_, index) => {
            const track = props.tracks[index];
            return track ? <TrackArtwork key={`${track.globalId}:${index}`} track={track} alt="" /> : <span key={`empty:${index}`} />;
          })}
        </div>
      )}
      headerContent={grid && !empty && <div className="libraryTools">
        <button type="button" className="uiButton" onClick={onFilter}><img src="/search.svg" alt="" aria-hidden="true" />Filter {grid}</button>
        <Dropdown<GridSort> label={`Sort ${grid} by`} value={sort} options={gridSorts[grid]} onChange={value => { chosenSorts[grid] = value; setSort(value); }} />
      </div>}
      playbackActions={<LibraryActions tracks={props.tracks} downloads={downloads} onFilter={grid ? undefined : onFilter} />}
      compactActions={<LibraryActions tracks={props.tracks} downloads={downloads} className="libraryCompactBtn" />}
      summary={
        empty ? null : section === "artists"
          ? { count: artists.length, unit: "artist", showDuration: false }
          : section === "albums"
            ? { count: albums.length, unit: "album", durationSeconds: duration, showDuration: !terms.length }
            : undefined
      }
      content={content}
    />
  );
});

export function CatalogAlbumGrid({ albums, onOpenEntity }: { albums: CatalogAlbum[]; onOpenEntity: (entity: BrowseEntity) => void }) {
  const openCardMenu = useCardMenu();
  return <VirtualEntityGrid items={albums} label="Albums" cacheKey="catalog-album-grid" renderItem={(album, index) => <article className="libraryEntityCard" onContextMenu={event => openCardMenu(event, { kind: "album", album })} role="listitem" aria-posinset={index + 1} aria-setsize={albums.length} key={album.id} data-virtual-item="">
    <button type="button" className="libraryEntityButton" onClick={() => onOpenEntity({ kind: "album", album })}>
      <ArtworkImage className="libraryAlbumCover" src={album.imageUrl} alt={`${album.title} album cover`} loading="lazy" />
      <h2 data-tooltip={album.title} data-tooltip-overflow="">{album.title}</h2>
      {/* The version sits with the details, where a long title can't cut it off, so an instrumental edition isn't mistaken for a duplicate. */}
      <p>{album.artist}{album.releaseDate ? ` · ${album.releaseDate.slice(0, 4)}` : ""}{album.version && !album.title.toLowerCase().includes(album.version.toLowerCase()) ? ` · ${album.version}` : ""}</p>
    </button>
  </article>} />;
}
