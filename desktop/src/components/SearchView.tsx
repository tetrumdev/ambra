import { albumForTrack, type BrowseEntity } from "../utils/browse";
import { nowPlayingState, useNowPlaying } from "../hooks/useNowPlaying";
import { ArtistLinks } from "./ArtistLinks";
import { AlbumArtistLinks } from "./AlbumArtistLinks";
import type { SearchCategory } from "../utils/catalogRanking";
import { musicProviderName } from "../utils/musicProviderName";
import { ProviderIcon } from "./ProviderIcon";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { TrackArtwork } from "./TrackArtwork";
import { ArtistPortrait } from "./ArtistPortrait";
import { prefetchArtistPage } from "../utils/artistPage";
import type { CatalogArtist, CatalogAlbum, SearchProvider } from "../api/server";
import { useCardMenu } from "./CardMenu";
import type { EntityAction } from "./EntityView";
import type { GlobalTrackId, Track } from "../types/music";
import { isTrackAvailable, unavailableReason, useServiceAvailability } from "../hooks/useServiceAvailability";
import { TrackCollectionMenu, type PlaylistMenuOptions } from "./TrackCollectionMenu";
import {
  creditsAction, hasDirectSongAction, playSongOnDoubleClick, songMenuPosition, trackPlaybackActions, useMenuHighlight, type MenuPosition,
} from "../utils/trackMenu";
import { ArtworkImage } from "./ArtworkImage";
import "./LibraryView.css";
import "./SearchView.css";
import { cancelMotion, expressiveMotion, motion } from "../utils/motion";
import { lowGraphics } from "../utils/graphicsTier";
import { reducedMotion } from "../utils/reducedMotion";
import { useNavActions } from "../utils/keyboardNav";
import { useRangeSelection } from "../hooks/useRangeSelection";

type SearchViewProps = {
  onOpenEntity: (entity: BrowseEntity) => void;
  playlistOptions: PlaylistMenuOptions;
  query: string;
  /** Set while the results shown still belong to this earlier query. */
  staleQuery: string | null;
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
  playTrack: (trackId: GlobalTrackId) => void;
  playStandalone: (trackId: GlobalTrackId) => void;
  addToQueue: (trackId: GlobalTrackId) => void;
  playNext: (trackId: GlobalTrackId) => void;
  addToLibrary: (trackId: GlobalTrackId) => void;
  /** Queues several selected songs at once, in order. */
  onTracksAction: (action: EntityAction, tracks: Track[]) => void;
  addTracksToLibrary: (tracks: Track[]) => void;
  savedTrackIds: ReadonlySet<string>;
  registerScrollElement: (element: HTMLDivElement | null) => void;
};

/** One song's menu, or without a song the menu for every selected one. */
type OpenMenu = { trackId?: GlobalTrackId; at: MenuPosition };

type SearchResultProps = {
  onOpenEntity: (entity: BrowseEntity) => void;
  track: Track;
  variant: "featured" | "grid";
  selected: boolean;
  selecting: boolean;
  /** Its menu is open or just closed: keep it looking hovered. */
  menuOpen: boolean;
  playTrack: (trackId: GlobalTrackId) => void;
  onSelect: (event: React.MouseEvent, trackId: GlobalTrackId) => void;
  onToggle: (trackId: GlobalTrackId) => void;
  openMenu: (event: React.MouseEvent<HTMLElement>, trackId: GlobalTrackId) => void;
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
  selected,
  selecting,
  menuOpen,
  onOpenEntity,
  playTrack,
  onSelect,
  onToggle,
  openMenu,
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
      data-selected={selected ? "true" : undefined}
      data-selecting={selecting || undefined}
      aria-current={state ? "true" : undefined}
      data-unavailable={!available ? "true" : undefined} data-tooltip={unavailableReason(track, connected)}
      data-variant={variant}
      data-track-id={track.globalId}
      data-glide={`track:${track.globalId}`}
      onClick={available ? event => onSelect(event, track.globalId) : undefined}
      onContextMenu={available ? event => openMenu(event, track.globalId) : undefined}
      onDoubleClick={available ? event => playSongOnDoubleClick(event, () => playSong(false)) : undefined}
    >
      <div className="trackLeading searchResultLeading" inert={!available}>
        <button type="button" className="trackPlayButton" aria-label={`${state === "playing" ? "Pause" : "Play"} ${track.name}`}
          onClick={event => {
            event.stopPropagation();
            playSong(true);
          }}>
          <img src={state === "playing" ? "/pause.svg" : "/play.svg"} alt="" aria-hidden="true" />
        </button>
        <div className="searchResultArtwork">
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
        </div>
      </div>

      <div className="searchResultInfo" inert={!available}>
        <span className="searchResultName" data-tooltip={track.name} data-tooltip-overflow="">{track.name}</span>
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
        aria-label={selecting ? `${selected ? "Deselect" : "Select"} ${track.name}` : `More options for ${track.name}`}
        onClick={event => selecting ? onToggle(track.globalId) : openMenu(event, track.globalId)}
      >
        <img src={!selecting ? "/menu.svg" : selected ? "/select.svg" : "/no-select.svg"} alt="" />
      </button>
    </div>
  );
}

export function SearchView({
  onOpenEntity,
  query,
  staleQuery,
  provider,
  tracks,
  order,
  artists,
  albums,
  isSearching,
  error,
  canRetry,
  retry,
  playTrack,
  playStandalone,
  addToQueue,
  playNext,
  addToLibrary,
  onTracksAction,
  addTracksToLibrary,
  savedTrackIds,
  playlistOptions,
  registerScrollElement,
}: SearchViewProps) {
  const openCardMenu = useCardMenu();
  const nowPlaying = useNowPlaying();
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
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
  const connected = useServiceAvailability();
  const selectableIds = useMemo(() => shownTracks.filter(track => isTrackAvailable(track, connected)).map(track => track.globalId), [shownTracks, connected]);
  const selection = useRangeSelection(selectableIds);
  useEffect(() => { setOpenMenu(null); selection.clear(); }, [query, provider, selection.clear]);
  const selectedTracks = selection.isSelecting ? shownTracks.filter(track => selection.selectedIds.has(track.globalId)) : [];
  const unsavedSelected = selectedTracks.filter(track => track.provider !== "local" && !savedTrackIds.has(track.globalId));
  function actOnSelection(action: "play" | "queue" | "nextAll") {
    onTracksAction(action, selectedTracks);
    selection.clear();
  }
  useResultGlide(root, [shownTracks, shownArtists, shownAlbums]);
  const [featuredTrack, ...remainingTracks] = shownTracks;
  const litTrackId = useMenuHighlight(openMenu?.trackId);
  const menuTrack = openMenu?.trackId ? shownTracks.find(track => track.globalId === openMenu.trackId) : undefined;
  const sectionStyle = (category: typeof order[number]) => ({ order: order.indexOf(category), gridColumn: order[0] === category ? "1 / -1" : undefined });
  const count = shownTracks.length + shownArtists.length + shownAlbums.length;
  const searched = provider === "all" ? "connected services" : musicProviderName(provider);
  const resultCount = `${count} ${count === 1 ? "result" : "results"}`;
  const status = staleQuery !== null ? `Searching ${searched}… Still showing results for “${staleQuery}”.`
    : isSearching ? count ? `${resultCount} so far, still searching ${searched}…` : `Searching ${searched}…`
    : count ? `${resultCount} from ${error ? "available services" : searched}` : null;

  // The keyboard's selected result (utils/keyboardNav.ts); albums, artists and "Show all" open as clicked.
  useNavActions((action, item) => {
    if (!root.current?.contains(item) || !item.matches(".searchResult")) return null;
    const track = shownTracks.find(candidate => candidate.globalId === item.dataset.trackId);
    if (!track) return null;
    if (action === "select") { selection.select(track.globalId); return ""; }
    if (action === "play") { playTrack(track.globalId); return ""; }
    if (selection.isSelecting && selection.selectedIds.has(track.globalId)) {
      actOnSelection(action === "queue" ? "queue" : "nextAll");
      return "";
    }
    // Both say what they did themselves.
    if (action === "queue") addToQueue(track.globalId); else playNext(track.globalId);
    return "";
  });

  /** A selected song's menu is every selected song's; any other song's selects it alone first. */
  function openSongMenu(event: React.MouseEvent<HTMLElement>, trackId: GlobalTrackId) {
    const at = songMenuPosition(event);
    if (selection.isSelecting && selection.selectedIds.has(trackId)) { setOpenMenu({ at }); return; }
    selection.select(trackId);
    setOpenMenu({ trackId, at });
  }
  const resultProps = {
    onOpenEntity, playTrack, openMenu: openSongMenu, onToggle: selection.toggle, selecting: selection.isSelecting,
    onSelect: (event: React.MouseEvent, trackId: GlobalTrackId) => { if (!hasDirectSongAction(event.target)) selection.select(trackId, event); },
  };

  return (
    <div className="searchView smoothScroll" ref={attachRoot}>
      {openMenu && menuTrack && (
        <TrackCollectionMenu
          trackId={menuTrack.globalId}
          track={menuTrack}
          playlistOptions={playlistOptions}
          onClose={() => setOpenMenu(null)}
          {...openMenu.at}
          actions={[
            ...trackPlaybackActions({
              pause: nowPlaying.trackId === menuTrack.globalId && nowPlaying.isPlaying ? nowPlaying.togglePlayback : undefined,
              playOnly: () => playStandalone(menuTrack.globalId),
              playNext: () => playNext(menuTrack.globalId),
              addToQueue: () => addToQueue(menuTrack.globalId),
            }),
            ...(menuTrack.provider !== "local" && !savedTrackIds.has(menuTrack.globalId)
              ? [{ label: "Add to Library", icon: "/add.svg", onSelect: () => addToLibrary(menuTrack.globalId) }] : []),
            { label: "Go to Album", icon: "/album.svg", onSelect: () => onOpenEntity({ kind: "album", album: albumForTrack(menuTrack), revealTrack: { trackId: menuTrack.globalId } }) },
            ...creditsAction(menuTrack),
          ]}
        />
      )}
      {openMenu && !openMenu.trackId && selectedTracks.length > 0 && (
        <TrackCollectionMenu
          trackId=""
          tracks={selectedTracks}
          playlistOptions={playlistOptions}
          onClose={() => setOpenMenu(null)}
          {...openMenu.at}
          actions={[
            { label: "Play", icon: "/play.svg", onSelect: () => actOnSelection("play") },
            { label: "Play Next", icon: "/play-next.svg", onSelect: () => actOnSelection("nextAll") },
            { label: "Add to Queue", icon: "/add-to-queue.svg", onSelect: () => actOnSelection("queue") },
            ...(unsavedSelected.length ? [{ label: "Add to Library", icon: "/add.svg", onSelect: () => { addTracksToLibrary(unsavedSelected); selection.clear(); } }] : []),
            { label: "Deselect All", icon: "/no-select.svg", onSelect: selection.clear },
          ]}
        />
      )}

      <div className="libraryHeader searchResultsHeader">
        <h1 className="libraryTitle uiPageTitle">Search</h1>
        <p className="searchQuery">{isSearching && (!count || staleQuery !== null) ? "Searching for" : "Results for"} “{query}”</p>
        <p
          className="searchStatus uiMessage"
          role="status"
        >
          {status}
        </p>
        {error && (
          <div className="searchError">
            <p className="searchStatus uiMessage" role="alert">{error}</p>
            {canRetry && <button className="uiButton searchRetryButton" type="button" onClick={retry} disabled={isSearching}>{isSearching ? "Retrying…" : provider === "all" ? "Retry unavailable services" : `Retry ${searched}`}</button>}
          </div>
        )}
      </div>

      {count === 0 && !isSearching && !error && <p className="searchEmptyState uiMessage">No matches found{provider === "all" ? "" : ` on ${searched}`}. Try another artist, album, or track name.</p>}
      {count === 0 && isSearching && <div className="searchSkeleton" aria-hidden="true">
        {Array.from({ length: 6 }, (_, index) => <div key={index}><span /><span /><span /></div>)}
      </div>}
      {count > 0 && (
      <div className="searchContent" data-stale={staleQuery !== null || undefined} inert={staleQuery !== null}>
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
              {...resultProps}
              track={featuredTrack}
              variant="featured"
              selected={selection.selectedIds.has(featuredTrack.globalId)}
              menuOpen={litTrackId === featuredTrack.globalId}
            />
          </div>

          {remainingTracks.length > 0 && (
            <div id="searchResultGrid">
              {remainingTracks.map((track) => (
                <SearchResult
                  {...resultProps}
                  key={track.globalId}
                  track={track}
                  variant="grid"
                  selected={selection.selectedIds.has(track.globalId)}
                  menuOpen={litTrackId === track.globalId}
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
              onContextMenu={event => openCardMenu(event, { kind: "album", album })}>
              <div className="searchEntityImage"><ArtworkImage src={album.imageUrl} alt={`${album.title} album cover`} loading="lazy" /></div>
              <div className="searchEntityInfo">
                <button type="button" className="searchEntityTitle" onClick={(event) => { event.stopPropagation(); open(); }}><strong className="searchEntityName">{title}</strong></button>
                <span>Album by <AlbumArtistLinks album={album} onOpenEntity={onOpenEntity} /></span>
                <small><ProviderIcon provider={album.provider} />{quality ? ` · ${quality}` : ""}{album.releaseDate ? ` · ${album.releaseDate.slice(0, 4)}` : ""}</small>
              </div>
              <button type="button" className="searchResultMenuButton" aria-label={`More options for ${title}`} aria-haspopup="menu"
                onClick={event => openCardMenu(event, { kind: "album", album })}>
                <img src="/menu.svg" alt="" />
              </button>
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
