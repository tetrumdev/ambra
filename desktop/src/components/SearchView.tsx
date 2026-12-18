import { albumForTrack, sortAlbumTracks, type BrowseEntity } from "../utils/browse";
import { nowPlayingState, useNowPlaying } from "../hooks/useNowPlaying";
import { ArtistLinks } from "./ArtistLinks";
import { AlbumArtistLinks } from "./AlbumArtistLinks";
import type { SearchCategory } from "../utils/catalogRanking";
import { ProviderIcon } from "./ProviderIcon";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { TrackArtwork } from "./TrackArtwork";
import { ArtistPortrait } from "./ArtistPortrait";
import { prefetchArtistPage } from "../utils/artistPage";
import { loadAlbumTracks, type CatalogArtist, type CatalogAlbum, type SearchProvider } from "../api/server";
import { AlbumMenu } from "./AlbumMenu";
import type { EntityAction } from "./EntityView";
import type { GlobalTrackId, Track } from "../types/music";
import { TrackPlaybackMenu } from "./TrackPlaybackMenu";
import { isTrackAvailable, useServiceAvailability } from "../hooks/useServiceAvailability";
import { TrackCollectionMenu, type PlaylistMenuOptions } from "./TrackCollectionMenu";
import { AlbumVersionsDialog } from "./AlbumDialogs";
import {
  SongContextMenu, isKeyboardMenuClick, playSongOnDoubleClick, songMenuPosition, suppressSongClick,
  pauseTrackAction, trackPlaybackActions, useMenuHighlight,
} from "../utils/trackMenu";
import { showTrackCredits } from "../utils/trackCredits";
import { ArtworkImage } from "./ArtworkImage";
import "./LibraryView.css";
import "./SearchView.css";
import { cancelMotion, expressiveMotion, motion } from "../utils/motion";
import { lowGraphics } from "../utils/graphicsTier";
import { reducedMotion } from "../utils/reducedMotion";
import { useNavActions } from "../utils/keyboardNav";

type SearchViewProps = {
  onOpenEntity: (entity: BrowseEntity) => void;
  playlistOptions: PlaylistMenuOptions;
  query: string;
  provider: SearchProvider;
  tracks: Track[];
  /** The sections in the order to show them (the search's own reading of the query). */
  order: SearchCategory[];
  artists: CatalogArtist[];
  albums: CatalogAlbum[];
  isSearching: boolean;
  error: string | null;
  canRetry: boolean;
  retry: () => void;
  playStandalone: (trackId: GlobalTrackId) => void;
  addToQueue: (trackId: GlobalTrackId) => void;
  playNext: (trackId: GlobalTrackId) => void;
  addToLibrary: (trackId: GlobalTrackId) => void;
  /** An album's library menu: queue, save or add its songs to a playlist. */
  onAlbumAction: (action: EntityAction, tracks: Track[]) => void;
  addTracksToLibrary: (tracks: Track[]) => void;
  savedTrackIds: ReadonlySet<string>;
  registerScrollElement: (element: HTMLDivElement | null) => void;
};

type OpenMenu = {
  kind: "album";
  album: CatalogAlbum;
  x: number;
  y: number;
  flipY?: number;
  alignEnd?: boolean;
} | {
  kind: "playback" | "collection" | "combined";
  trackId: GlobalTrackId;
  x: number;
  y: number;
  /** Where the collection menu opens upward from near the bottom. */
  flipY?: number;
  openedWithKeyboard?: boolean;
  returnFocusTo?: HTMLElement;
  alignEnd?: boolean;
};

type SearchResultProps = {
  onOpenEntity: (entity: BrowseEntity) => void;
  track: Track;
  variant: "featured" | "grid";
  combinedMenu: boolean;
  /** Its menu is open or just closed: keep it looking hovered. */
  menuOpen: boolean;
  playTrack: (trackId: GlobalTrackId) => void;
  openActions: (event: React.MouseEvent, trackId: GlobalTrackId) => void;
  openCollectionMenu: (
    event: React.MouseEvent<HTMLElement>,
    trackId: GlobalTrackId,
  ) => void;
};

const providerNames: Record<SearchProvider, string> = {
  all: "connected services",
  tidal: "Tidal",
  qobuz: "Qobuz",
  spotify: "Spotify",
};

/** Album quality in the same shape tracks report it, e.g. "24-bit/96 kHz". */
function albumQuality(album: CatalogAlbum) {
  if (!album.maximumBitDepth) return null;
  return album.maximumSamplingRateKHz
    ? `${album.maximumBitDepth}-bit/${Number(album.maximumSamplingRateKHz.toFixed(1))} kHz`
    : `${album.maximumBitDepth}-bit`;
}

/** Keep visible results easy to follow when a provider's response changes their ranking. */
function useResultGlide(root: React.RefObject<HTMLDivElement | null>, changes: unknown[]) {
  const positions = useRef(new Map<string, { x: number; y: number }>());
  const glides = useRef(new Map<HTMLElement, Animation>());
  const cancelGlides = () => {
    for (const animation of glides.current.values()) cancelMotion(animation);
    glides.current.clear();
    positions.current.clear();
  };
  useLayoutEffect(() => cancelGlides, []);
  const reduced = reducedMotion();
  useLayoutEffect(() => {
    const container = root.current;
    if (!container || reduced || lowGraphics()) { cancelGlides(); return; }
    const base = container.getBoundingClientRect();
    const { scrollLeft, scrollTop } = container;
    const next = new Map<string, { x: number; y: number }>();
    const visible = new Set<HTMLElement>();
    const expressive = expressiveMotion();
    const arrivals: HTMLElement[] = [];
    const moves: { element: HTMLElement; x: number; y: number; opacity: number }[] = [];
    // Batch layout reads before starting or canceling any transitions.
    for (const element of container.querySelectorAll<HTMLElement>("[data-glide]")) {
      const rect = element.getBoundingClientRect();
      if (rect.bottom <= base.top || rect.top >= base.bottom || rect.right <= base.left || rect.left >= base.right) continue;
      visible.add(element);
      const key = element.dataset.glide!;
      const inFlight = glides.current.has(element);
      const style = inFlight ? getComputedStyle(element) : null;
      const transform = style?.transform ?? "none";
      const offset = transform === "none" ? null : new DOMMatrixReadOnly(transform);
      const visualX = rect.left - base.left + scrollLeft;
      const visualY = rect.top - base.top + scrollTop;
      const position = { x: visualX - (offset?.m41 ?? 0), y: visualY - (offset?.m42 ?? 0) };
      next.set(key, position);
      const previous = positions.current.get(key);
      if (!previous) {
        if (expressive && !inFlight) arrivals.push(element);
        continue;
      }
      if (Math.abs(previous.x - position.x) < 0.5 && Math.abs(previous.y - position.y) < 0.5) continue;
      moves.push({ element, x: previous.x - position.x + (offset?.m41 ?? 0), y: previous.y - position.y + (offset?.m42 ?? 0),
        opacity: expressive && style ? Number(style.opacity) : 1 });

    }
    for (const [element, animation] of glides.current) {
      if (visible.has(element)) continue;
      cancelMotion(animation);
      glides.current.delete(element);
    }
    const animate = (element: HTMLElement, frames: Keyframe[], timing: KeyframeAnimationOptions) => {
      const animation = element.animate(frames, timing);
      glides.current.set(element, animation);
      animation.onfinish = () => {
        if (glides.current.get(element) === animation) glides.current.delete(element);
      };
    };
    arrivals.forEach((element, index) => {
      animate(element, [{ opacity: 0, transform: "translateY(12px)" }, { opacity: 1, transform: "none" }],
        { ...motion.smooth, delay: Math.min(index * 35, 240), fill: "backwards" });
    });
    for (const { element, x, y, opacity } of moves) {
      const previous = glides.current.get(element);
      if (previous) cancelMotion(previous);
      if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && opacity === 1) {
        glides.current.delete(element);
        continue;
      }
      const timing = expressive
        ? previous ? { ...motion.smooth, easing: motion.enter.easing } : motion.smooth
        : motion.panel;
      const from = { transform: `translate(${x}px, ${y}px)`, ...(opacity < 1 && { opacity }) };
      animate(element, [from, { transform: "none", ...(opacity < 1 && { opacity: 1 }) }], timing);
    }
    positions.current = next;
  }, [...changes, reduced]);
}

function formatTime(time: number) {
  const totalSeconds = Math.max(0, Math.floor(time));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");

  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

function SearchResult({
  track,
  variant,
  combinedMenu,
  menuOpen,
  onOpenEntity,
  playTrack,
  openActions,
  openCollectionMenu,
}: SearchResultProps) {
  const connected = useServiceAvailability();
  const available = isTrackAvailable(track, connected);
  const nowPlaying = useNowPlaying();
  const state = nowPlayingState(nowPlaying, track.globalId);
  const quality = (state && nowPlaying.qualityLabel) ?? track.quality;
  function playSong(allowPause: boolean) {
    if (!state) playTrack(track.globalId);
    else if (state === "paused" || allowPause) nowPlaying.togglePlayback();
  }

  return (
    <div
      className="searchResult"
      data-now-playing={state}
      data-menu-open={menuOpen || undefined}
      aria-current={state ? "true" : undefined}
      data-unavailable={!available ? "true" : undefined}
      data-variant={variant}
      data-track-id={track.globalId}
      data-glide={`track:${track.globalId}`}
      onClickCapture={combinedMenu ? suppressSongClick : undefined}
      onClick={available && !combinedMenu ? (event) => openActions(event, track.globalId) : undefined}
      onContextMenu={available ? (event) => openCollectionMenu(event, track.globalId) : undefined}
      onDoubleClick={available && combinedMenu ? event => playSongOnDoubleClick(event, () => playSong(false)) : undefined}
    >
      <div className="trackLeading searchResultLeading" inert={!available}>
        <button type="button" className="trackPlayButton" aria-label={`${state === "playing" ? "Pause" : "Play"} ${track.name}`}
          onClick={event => {
            event.stopPropagation();
            playSong(true);
          }}>
          <img src={state === "playing" ? "/pause.svg" : "/play.svg"} alt="" aria-hidden="true" />
        </button>
        {/* Only the play button plays; the cover and title open the song's playback options. */}
        <button type="button" className="searchResultArtwork" disabled={!available} aria-label={`Playback options for ${track.name}`}>
          <TrackArtwork
            preferProviderThumbnail
            className="searchResultCover"
            track={track}
            alt=""
            width={124}
            height={124}
            loading={variant === "featured" ? "eager" : "lazy"}
            fetchPriority={variant === "featured" ? "high" : "auto"}
            decoding="async"
          />
        </button>
      </div>

      <div className="searchResultInfo" inert={!available}>
        <button type="button" className="searchResultName searchResultTitle" data-tooltip={track.name} data-tooltip-overflow="">{track.name}</button>
        <div className="searchResultArtist">By <ArtistLinks track={track} onOpenEntity={onOpenEntity} /></div>
        <div className="searchResultAlbum">On <button type="button" className="entityLink" onClick={event => { event.stopPropagation(); onOpenEntity({ kind: "album", album: albumForTrack(track), revealTrack: { trackId: track.globalId } }); }}>{track.album}</button></div>
        <div className="searchResultMeta">
          <ProviderIcon provider={track.provider} />
          {quality && <span className="searchResultQuality">· {quality}</span>}
          <span className="searchResultDuration">
            {formatTime(track.durationSeconds)}
          </span>
        </div>
      </div>

      <button
        className="searchResultMenuButton"
        disabled={!available}
        type="button"
        aria-label={`More options for ${track.name}`}
        onClick={(event) => openCollectionMenu(event, track.globalId)}
      >
        <img src="/menu.svg" alt="" />
      </button>
    </div>
  );
}

export function SearchView({
  onOpenEntity,
  query,
  provider,
  tracks,
  order,
  artists,
  albums,
  isSearching,
  error,
  canRetry,
  retry,
  playStandalone,
  addToQueue,
  playNext,
  addToLibrary,
  onAlbumAction,
  addTracksToLibrary,
  savedTrackIds,
  playlistOptions,
  registerScrollElement,
}: SearchViewProps) {
  const combinedMenu = useContext(SongContextMenu);
  const nowPlaying = useNowPlaying();
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
  // Kept after closing, so the dialog still shows its album while it fades.
  const [versions, setVersions] = useState<{ album: CatalogAlbum; open: boolean } | null>(null);
  useEffect(() => setOpenMenu(null), [query, provider, combinedMenu]);
  const root = useRef<HTMLDivElement | null>(null);
  const attachRoot = useCallback((element: HTMLDivElement | null) => {
    root.current = element;
    registerScrollElement(element);
  }, [registerScrollElement]);
  // Each section shows its five best until asked for all; tracks stay one per song.
  const [expanded, setExpanded] = useState<ReadonlySet<"tracks" | "artists" | "albums">>(new Set());
  useEffect(() => setExpanded(new Set()), [query, provider]);
  const toggleSection = (section: "tracks" | "artists" | "albums") => setExpanded(current => {
    const next = new Set(current);
    if (!next.delete(section)) next.add(section);
    return next;
  });
  const shownTracks = useMemo(() => expanded.has("tracks") ? tracks : tracks.slice(0, 5), [expanded, tracks]);
  const shownArtists = useMemo(() => expanded.has("artists") ? artists : artists.slice(0, 5), [expanded, artists]);
  const shownAlbums = useMemo(() => expanded.has("albums") ? albums : albums.slice(0, 5), [expanded, albums]);
  const showAll = (section: "tracks" | "artists" | "albums", total: number) => (expanded.has(section) || total > 5) && (
    <button type="button" className="searchShowAll" aria-expanded={expanded.has(section)} onClick={() => toggleSection(section)}>
      {expanded.has(section) ? "Show fewer" : "Show all"}
    </button>
  );
  useResultGlide(root, [shownTracks, shownArtists, shownAlbums]);
  const [featuredTrack, ...remainingTracks] = shownTracks;
  const litTrackId = useMenuHighlight(openMenu && "trackId" in openMenu ? openMenu.trackId : null);
  const menuTrack = openMenu && "trackId" in openMenu ? shownTracks.find(track => track.globalId === openMenu.trackId) : undefined;
  const sectionStyle = (category: typeof order[number]) => ({ order: order.indexOf(category), gridColumn: order[0] === category ? "1 / -1" : undefined });
  const count = shownTracks.length + shownArtists.length + shownAlbums.length;
  const status = isSearching ? `Searching ${providerNames[provider]}…` : `${count} results from ${error ? "available services" : providerNames[provider]}`;

  // The keyboard's selected result (utils/keyboardNav.ts); albums, artists and "Show all" open as clicked.
  useNavActions((action, item) => {
    if (!root.current?.contains(item) || !item.matches(".searchResult")) return null;
    const track = shownTracks.find(candidate => candidate.globalId === item.dataset.trackId);
    if (!track) return null;
    if (action === "play") { playStandalone(track.globalId); return ""; }
    if (action === "queue") { addToQueue(track.globalId); return `Added “${track.name}” to the queue`; }
    playNext(track.globalId);
    return `“${track.name}” plays next`;
  });

  function openActions(event: React.MouseEvent, trackId: GlobalTrackId) {
    event.preventDefault();
    setOpenMenu({
      kind: "playback",
      openedWithKeyboard: isKeyboardMenuClick(event),
      trackId,
      x: event.clientX,
      y: event.clientY,
    });
  }

  /** The menu button opens below itself; a right-click opens at the pointer. */
  function menuPosition(event: React.MouseEvent<HTMLElement>) {
    if (event.type === "contextmenu") return { x: event.clientX, y: event.clientY, flipY: event.clientY };
    const triggerRect = event.currentTarget.getBoundingClientRect();
    const gap = 4;
    return { x: triggerRect.right - 1, y: triggerRect.bottom + gap, flipY: triggerRect.top - gap, alignEnd: true };
  }

  // Each album's songs, loaded when its menu first opens.
  const albumTracks = useRef(new Map<string, Track[]>());
  const [loadedAlbum, setLoadedAlbum] = useState<{ id: string; tracks: Track[] } | null>(null);
  const openAlbum = openMenu?.kind === "album" ? openMenu.album : null;
  useEffect(() => {
    if (!openAlbum) return;
    if (albumTracks.current.has(openAlbum.id)) return;
    const controller = new AbortController();
    void loadAlbumTracks(openAlbum, controller.signal)
      .then(tracks => {
        const sorted = sortAlbumTracks(tracks);
        albumTracks.current.set(openAlbum.id, sorted);
        if (!controller.signal.aborted) setLoadedAlbum({ id: openAlbum.id, tracks: sorted });
      })
      .catch(() => { if (!controller.signal.aborted) setLoadedAlbum({ id: openAlbum.id, tracks: [] }); });
    return () => controller.abort();
  }, [openAlbum]);
  const openAlbumTracks = openAlbum
    ? albumTracks.current.get(openAlbum.id) ?? (loadedAlbum?.id === openAlbum.id ? loadedAlbum.tracks : null)
    : null;

  function openAlbumMenu(event: React.MouseEvent<HTMLElement>, album: CatalogAlbum) {
    event.preventDefault();
    event.stopPropagation();
    setOpenMenu({ kind: "album", album, ...menuPosition(event) });
  }

  function openCollectionMenu(
    event: React.MouseEvent<HTMLElement>,
    trackId: GlobalTrackId,
  ) {
    if (combinedMenu) {
      setOpenMenu({ kind: "combined", trackId, ...songMenuPosition(event) });
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setOpenMenu({ kind: "collection", trackId, ...menuPosition(event) });
  }

  return (
    <div className="searchView smoothScroll" ref={attachRoot}>
      {openMenu?.kind === "playback" && (
        <TrackPlaybackMenu
          onClose={() => setOpenMenu(null)}
          xPos={openMenu.x}
          yPos={openMenu.y}
          trackId={openMenu.trackId}
          openedWithKeyboard={openMenu.openedWithKeyboard}
          playStandalone={playStandalone}
          addToQueue={addToQueue}
          playNext={playNext}
        />
      )}
      {openMenu?.kind === "album" && (
        <AlbumMenu
          title={openMenu.album.title}
          tracks={openAlbumTracks}
          savedTrackIds={savedTrackIds}
          onAction={onAlbumAction}
          onAddTracks={addTracksToLibrary}
          playlistOptions={playlistOptions}
          onVersions={() => setVersions({ album: openMenu.album, open: true })}
          xPos={openMenu.x}
          yPos={openMenu.y}
          flipY={openMenu.flipY}
          alignEnd={openMenu.alignEnd}
          onClose={() => setOpenMenu(null)}
        />
      )}
      {(openMenu?.kind === "collection" || openMenu?.kind === "combined") && (
        <TrackCollectionMenu
          trackId={openMenu.trackId}
          track={menuTrack}
          playlistOptions={playlistOptions}
          onClose={() => setOpenMenu(null)}
          xPos={openMenu.x}
          yPos={openMenu.y}
          flipY={openMenu.flipY}
          alignEnd={openMenu.alignEnd}
          returnFocusTo={openMenu.returnFocusTo}
          actions={[
            ...(openMenu.kind === "combined" && menuTrack ? [
              ...(nowPlaying.trackId === menuTrack.globalId && nowPlaying.isPlaying ? [pauseTrackAction(nowPlaying.togglePlayback)] : []),
              ...trackPlaybackActions(menuTrack.globalId, { playStandalone, playNext, addToQueue }),
            ] : []),
            { label: "Add to Library", icon: "/add.svg", onSelect: () => addToLibrary(openMenu.trackId) },
            ...(openMenu.kind === "collection" ? [{ label: "Credits", icon: "/credits.svg", group: "details" as const, onSelect: () => showTrackCredits(menuTrack ?? null) }] : []),
          ]}
        />
      )}

      {versions && (
        <AlbumVersionsDialog album={versions.album} open={versions.open}
          onClose={() => setVersions({ ...versions, open: false })}
          onSelect={version => onOpenEntity({ kind: "album", album: version })} />
      )}

      <div className="libraryHeader searchResultsHeader">
        <h1 className="libraryTitle uiPageTitle">Search</h1>
        <p className="searchQuery">Results for “{query.trim()}”</p>
        <p
          className="searchStatus uiMessage"
          role="status"
        >
          {status}
        </p>
        {error && (
          <div className="searchError">
            <p className="searchStatus uiMessage" role="alert">{error}</p>
            {canRetry && <button className="uiButton searchRetryButton" type="button" onClick={retry} disabled={isSearching}>{isSearching ? "Retrying…" : "Retry unavailable services"}</button>}
          </div>
        )}
      </div>

      {count === 0 && !isSearching && !error && <p className="searchEmptyState uiMessage">No matches found. Try another artist, album, or track name.</p>}
      {count > 0 && (
      <div className="searchContent">
      <div className="searchSectionLayout">
      <section className="searchTrackSection" data-primary={order[0] === "tracks"} style={sectionStyle("tracks")} aria-labelledby="searchTracksHeading">
      <h2 className="searchSectionTitle uiSectionTitle"><span id="searchTracksHeading">Tracks</span>{showAll("tracks", tracks.length)}</h2>
      {!featuredTrack && <p className="searchSectionEmpty uiMessage">{isSearching ? "Searching tracks…" : "No tracks found"}</p>}
      {featuredTrack && (
        <div id="searchResults">
          <div id="firstResult">
            {/* Keyed so a new top track gets its own element and glides up from the grid. */}
            <SearchResult
              key={featuredTrack.globalId}
              onOpenEntity={onOpenEntity}
              track={featuredTrack}
              variant="featured"
              combinedMenu={combinedMenu}
              menuOpen={litTrackId === featuredTrack.globalId}
              playTrack={playStandalone}
              openActions={openActions}
              openCollectionMenu={openCollectionMenu}
            />
          </div>

          {remainingTracks.length > 0 && (
            <div id="searchResultGrid">
              {remainingTracks.map((track) => (
                <SearchResult
              onOpenEntity={onOpenEntity}
                  key={track.globalId}
                  track={track}
                  variant="grid"
                  combinedMenu={combinedMenu}
                  menuOpen={litTrackId === track.globalId}
                  playTrack={playStandalone}
                  openActions={openActions}
                  openCollectionMenu={openCollectionMenu}
                />
              ))}
            </div>
          )}
        </div>
      )}
      </section>
      <div className="searchEntitySections">
        <section data-primary={order[0] === "artists"} style={sectionStyle("artists")} aria-labelledby="searchArtistsHeading">
          <h2 className="uiSectionTitle"><span id="searchArtistsHeading">Artists</span>{showAll("artists", artists.length)}</h2>
          {!artists.length && <p className="searchEntityEmpty uiMessage">{isSearching ? "Searching artists…" : "No artists found"}</p>}
          {shownArtists.map(artist => <button type="button" className="searchEntity searchArtist" key={artist.id} data-glide={`artist:${artist.id}`} onPointerEnter={() => prefetchArtistPage(artist)} onFocus={() => prefetchArtistPage(artist)} onClick={() => onOpenEntity({ kind: "artist", artist })}>
            <ArtistPortrait key={artist.id} artist={artist} />
            <div className="searchEntityInfo"><strong className="searchEntityName">{artist.name}</strong><small>Artist</small></div>
          </button>)}
        </section>
        <section data-primary={order[0] === "albums"} style={sectionStyle("albums")} aria-labelledby="searchAlbumsHeading">
          <h2 className="uiSectionTitle"><span id="searchAlbumsHeading">Albums</span>{showAll("albums", albums.length)}</h2>
          {!albums.length && <p className="searchEntityEmpty uiMessage">{isSearching ? "Searching albums…" : "No albums found"}</p>}
          {shownAlbums.map(album => {
            const title = `${album.title}${album.version && !album.title.toLowerCase().includes(album.version.toLowerCase()) ? ` (${album.version})` : ""}`;
            const quality = albumQuality(album);
            const open = () => onOpenEntity({ kind: "album", album });
            // A card rather than one button, so the artist names inside it can be links of their own.
            return <div className="searchEntity searchAlbum" key={album.id} data-glide={`album:${album.id}`} onClick={open}
              onContextMenu={album.provider === "local" ? undefined : event => openAlbumMenu(event, album)}>
              <div className="searchEntityImage"><ArtworkImage src={album.imageUrl} alt={`${album.title} album cover`} loading="lazy" /></div>
              <div className="searchEntityInfo">
                <button type="button" className="searchEntityTitle" onClick={(event) => { event.stopPropagation(); open(); }}><strong className="searchEntityName">{title}</strong></button>
                <span><AlbumArtistLinks album={album} onOpenEntity={onOpenEntity} /></span>
                <small><ProviderIcon provider={album.provider} />{quality ? ` · ${quality}` : ""}{album.releaseDate ? ` · ${album.releaseDate.slice(0, 4)}` : ""}</small>
              </div>
              {album.provider !== "local" && <button type="button" className="searchResultMenuButton" aria-label={`More options for ${title}`} aria-haspopup="menu"
                onClick={event => openAlbumMenu(event, album)}>
                <img src="/menu.svg" alt="" />
              </button>}
            </div>;
          })}
        </section>
      </div>
      </div>
      </div>
      )}
    </div>
  );
}
