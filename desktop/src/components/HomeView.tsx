import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ArrowIcon } from "../design-system/ArrowIcon";
import { ArtworkImage } from "./ArtworkImage";
import { ArtistLinks } from "./ArtistLinks";
import { Dropdown } from "../design-system/Dropdown";
import { MenuDotsIcon } from "./MenuDotsIcon";
import {
  loadProviderRecommendations, loadRecommendationArtwork, type RecommendationMix, type StreamingProvider,
} from "../api/server";
import type { Playlist, Track } from "../types/music";
import type { ListeningEntry } from "../hooks/useListeningHistory";
import { TrackArtwork } from "./TrackArtwork";
import { TrackTitleLink } from "./TrackTitleLink";
import { PlaylistCover } from "./PlaylistCover";
import { TrackPlaybackMenu } from "./TrackPlaybackMenu";
import { TrackCollectionMenu, type PlaylistMenuOptions } from "./TrackCollectionMenu";
import { showTrackCredits } from "../utils/trackCredits";
import { SongContextMenu, isKeyboardMenuClick, playSongOnDoubleClick, songMenuPosition, useMenuHighlight } from "../utils/trackMenu";
import { isTrackAvailable, useServiceAvailability, useServiceStatus } from "../hooks/useServiceAvailability";
import type { EntityAction } from "./EntityView";
import "./HomeView.css";
import { useDiscover } from "../hooks/useDiscover";
import { useRecommendationRequest } from "../hooks/useRecommendationRequest";
import { albumForTrack, type BrowseEntity } from "../utils/browse";
import { reducedMotion } from "../utils/reducedMotion";

const monthMs = 30 * 24 * 60 * 60 * 1000;
const rowLimit = 12;
const recommendationRefreshMs = 10 * 60 * 1000;
const recommendationProviders = { spotify: "Spotify", tidal: "TIDAL", qobuz: "Qobuz" } satisfies Record<StreamingProvider, string>;
export type RecommendationSource = "ambra" | StreamingProvider;
const providers = Object.keys(recommendationProviders) as StreamingProvider[];
const playlistSources = ["ambra", ...providers] as const;
const sourceNames = { ambra: "Ambra", ...recommendationProviders };

function HomeRow({
  title,
  empty,
  children,
  hasItems,
  loading = false,
}: {
  title: string;
  empty: string;
  children?: ReactNode;
  hasItems: boolean;
  loading?: boolean;
}) {
  const row = useRef<HTMLUListElement>(null);
  const [scroll, setScroll] = useState({ left: false, right: false });
  const updateScroll = useCallback(() => {
    const element = row.current;
    const left = Boolean(element && element.scrollLeft > 1);
    const right = Boolean(
      element &&
      element.scrollLeft + element.clientWidth < element.scrollWidth - 1,
    );
    setScroll((current) =>
      current.left === left && current.right === right
        ? current
        : { left, right },
    );
  }, []);
  useEffect(() => {
    updateScroll();
    if (!row.current) return;
    const observer = new ResizeObserver(updateScroll);
    observer.observe(row.current);
    return () => observer.disconnect();
  }, [children, updateScroll]);
  return (
    <section className="homeSection" data-empty={!hasItems || undefined} aria-label={title} aria-busy={loading || undefined}>
      <div className="homeSectionHeader">
        <h2 className="uiSectionTitle">{title}</h2>
        {hasItems && (scroll.left || scroll.right) && (
          <div className="homeRowControls">
            {([-1, 1] as const).map((direction) => (
              <button
                type="button"
                key={direction}
                aria-label={`${direction < 0 ? "Scroll left" : "Scroll right"}: ${title}`}
                disabled={direction < 0 ? !scroll.left : !scroll.right}
                onClick={() =>
                  row.current?.scrollBy({
                    left: direction * row.current.clientWidth * 0.8,
                    behavior: reducedMotion() ? "instant" : "smooth",
                  })
                }
              >
                <ArrowIcon width="20" height="20" style={direction < 0 ? undefined : { scale: "-1 1" }} />
              </button>
            ))}
          </div>
        )}
      </div>
      {hasItems ? (
        <ul className="homeRow" role="list" ref={row} onScroll={updateScroll}>
          {children}
        </ul>
      ) : (
        <p className="homeEmpty uiMessage" role="status">{empty}</p>
      )}
    </section>
  );
}

type OnAction = (action: EntityAction, tracks: Track[], id?: string) => void;

/** Like song rows elsewhere: the play button plays; the cover opens playback options, or plays on double-click with combined menus. */
/** What a song card's options menu needs beyond playback. */
type SongMenuOptions = {
  playlistOptions: PlaylistMenuOptions;
  savedTrackIds: ReadonlySet<string>;
  addToLibrary: (track: Track) => void;
};

type CardMenu =
  | { kind: "playback"; id: string; x: number; y: number; openedWithKeyboard: boolean }
  | { kind: "collection"; id: string; x: number; y: number; flipY: number; returnFocusTo: HTMLElement };

function SongCards({
  tracks,
  onAction,
  onOpenEntity,
  songMenu,
}: {
  tracks: Track[];
  onAction: OnAction;
  onOpenEntity: (entity: BrowseEntity) => void;
  songMenu: SongMenuOptions;
}) {
  const connected = useServiceAvailability();
  const combinedMenu = useContext(SongContextMenu);
  const [menu, setMenu] = useState<CardMenu | null>(null);
  const lit = useMenuHighlight(menu?.id);
  const menuTrack = menu && tracks.find(track => track.globalId === menu.id);
  useEffect(() => setMenu(null), [combinedMenu]);
  return (
    <>
      {tracks.map((track) => (
        <li className="homeCard" key={track.globalId} data-menu-open={lit === track.globalId || undefined} data-unavailable={!isTrackAvailable(track, connected) ? "true" : undefined}
          onContextMenu={combinedMenu && isTrackAvailable(track, connected) ? event =>
            setMenu({ kind: "playback", id: track.globalId, ...songMenuPosition(event), openedWithKeyboard: false }) : undefined}>
          <button
            className="homeCardButton"
            disabled={!isTrackAvailable(track, connected)}
            type="button"
            aria-haspopup="menu"
            aria-label={`Playback options for ${track.name} by ${track.artist}`}
            onClick={event => {
              const keyboard = isKeyboardMenuClick(event);
              if (combinedMenu && !keyboard) return;
              const { x, y } = songMenuPosition(event);
              setMenu({ kind: "playback", id: track.globalId, x, y, openedWithKeyboard: keyboard });
            }}
            onDoubleClick={combinedMenu
              ? event => playSongOnDoubleClick(event, () => onAction("play", tracks, track.globalId))
              : undefined}
          >
            <div className="homeArtwork">
              <TrackArtwork track={track} alt="" />
              <span className="homeShade" aria-hidden="true" />
            </div>
          </button>
          <button
            className="homeCardOptions"
            disabled={!isTrackAvailable(track, connected)}
            type="button"
            aria-haspopup="menu"
            aria-expanded={menu?.id === track.globalId}
            aria-label={`Options for ${track.name} by ${track.artist}`}
            onClick={(event) => {
              const bounds = event.currentTarget.getBoundingClientRect();
              setMenu({
                kind: "collection",
                id: track.globalId,
                x: bounds.right,
                y: bounds.bottom + 4,
                flipY: bounds.top - 4,
                returnFocusTo: event.currentTarget,
              });
            }}
          >
            <MenuDotsIcon />
          </button>
          <TrackTitleLink track={track} onOpenEntity={onOpenEntity} className="homeCardTitle" />
          <div className="homeCardDetail homeCardArtists">
            <ArtistLinks track={track} onOpenEntity={onOpenEntity} />
          </div>
        </li>
      ))}
      {/* Portaled: a list can only hold items, and the row scrolls and clips. */}
      {menu?.kind === "playback" &&
        createPortal(
          <TrackPlaybackMenu
            onClose={() => setMenu(null)}
            xPos={menu.x}
            yPos={menu.y}
            trackId={menu.id}
            openedWithKeyboard={menu.openedWithKeyboard}
            playTrack={(id) => onAction("play", tracks, id)}
            playStandalone={(id) => onAction("standalone", tracks, id)}
            addToQueue={(id) =>
              onAction(
                "queue",
                tracks.filter((track) => track.globalId === id),
              )
            }
            playNext={(id) => onAction("next", tracks, id)}
          />,
          document.body,
        )}
      {menu?.kind === "collection" && menuTrack &&
        createPortal(
          <TrackCollectionMenu
            trackId={menuTrack.globalId}
            track={menuTrack}
            playlistOptions={songMenu.playlistOptions}
            onClose={() => setMenu(null)}
            xPos={menu.x}
            yPos={menu.y}
            flipY={menu.flipY}
            alignEnd
            returnFocusTo={menu.returnFocusTo}
            actions={[
              ...(menuTrack.provider !== "local" && !songMenu.savedTrackIds.has(menuTrack.globalId)
                ? [{ label: "Add to Library", icon: "/add.svg", onSelect: () => songMenu.addToLibrary(menuTrack) }] : []),
              { label: "Go to Album", icon: "/album.svg", onSelect: () => onOpenEntity({ kind: "album", album: albumForTrack(menuTrack), revealTrack: { trackId: menuTrack.globalId } }) },
              { label: "Credits", icon: "/credits.svg", group: "details" as const, onSelect: () => showTrackCredits(menuTrack) },
            ]}
          />,
          document.body,
        )}
    </>
  );
}

function RecommendationCard({ title, imageUrl, albumImageUrls, onClick, detail }: {
  title: string;
  imageUrl: string | null;
  albumImageUrls?: string[];
  onClick: () => void;
  detail?: string;
}) {
  return (
    <li className="homeCard">
      <button type="button" className="homeCardButton" onClick={onClick}>
        <div className="homeArtwork">
          {imageUrl
            ? <ArtworkImage src={imageUrl} alt="" />
            : albumImageUrls?.length
              ? <div className="playlistArtworkGrid homeMixArtwork" aria-hidden="true">
                  {albumImageUrls.map(url => <ArtworkImage key={url} src={url} alt="" />)}
                </div>
              : <span className="homePlaylistPlaceholder" aria-hidden="true">♫</span>}
        </div>
        <span className="homeCardTitle" data-tooltip={title} data-tooltip-overflow="">{title}</span>
        {detail && <span className="homeCardDetail">{detail}</span>}
      </button>
    </li>
  );
}

function ProviderMixCard({ provider, mix, onOpenEntity }: {
  provider: StreamingProvider;
  mix: RecommendationMix;
  onOpenEntity: (entity: BrowseEntity) => void;
}) {
  const id = mix.id;
  const load = useCallback((signal: AbortSignal) => loadRecommendationArtwork(provider, id, signal), [provider, id]);
  const { value } = useRecommendationRequest(mix.artworkFallback ? load : null, recommendationRefreshMs);
  const imageUrl = mix.imageUrl ?? value?.imageUrl ?? null;
  return <RecommendationCard title={mix.title} imageUrl={imageUrl} albumImageUrls={value?.albumImageUrls}
    onClick={() => onOpenEntity({ kind: "mix", mix: { ...mix, imageUrl, provider } })} />;
}

function ProviderHome({ provider, onOpenEntity }: {
  provider: StreamingProvider; onOpenEntity: (entity: BrowseEntity) => void;
}) {
  const load = useCallback((signal: AbortSignal) => loadProviderRecommendations(provider, signal), [provider]);
  const { value, error, retry } = useRecommendationRequest(load,
    provider === "spotify" || provider === "qobuz" ? recommendationRefreshMs : undefined);
  const defaultSection = provider === "qobuz" ? "Your mixes" : "Made for you";
  const sections = new Map<string, RecommendationMix[]>();
  for (const mix of value?.mixes ?? []) {
    const title = mix.section || defaultSection;
    const section = sections.get(title);
    if (section) section.push(mix);
    else sections.set(title, [mix]);
  }
  const albums = (value?.albums ?? []).filter(album => album.provider === provider)
    .sort((a, b) => (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") || a.title.localeCompare(b.title));
  return (
    <>
      {!sections.size && <HomeRow
        title={defaultSection}
        empty={error ? `Could not load ${recommendationProviders[provider]} recommendations.`
          : value ? "Your personalized mixes will appear here when available." : "Loading recommendations…"}
        hasItems={false}
        loading={!value && !error}
      />}
      {[...sections].map(([title, mixes]) => (
        <HomeRow key={title} title={title} empty="" hasItems>
          {mixes.map(mix => (
            <ProviderMixCard key={mix.id} provider={provider} mix={mix} onOpenEntity={onOpenEntity} />
          ))}
        </HomeRow>
      ))}
      {error && <button className="homeRetry uiButton" type="button" onClick={retry}>Retry recommendations</button>}
      {albums.length > 0 && (
        <HomeRow title={provider === "qobuz" ? "Release Watch" : "Recommended albums"} empty="" hasItems>
          {albums.map(album => (
            <RecommendationCard key={album.id} title={album.title} imageUrl={album.imageUrl}
              detail={album.artist} onClick={() => onOpenEntity({ kind: "album", album, fromRecommendations: true })} />
          ))}
        </HomeRow>
      )}
    </>
  );
}

type AmbraHomeProps = {
  entries: ListeningEntry[];
  tracks: Track[];
  /** Saved library songs; with playlist songs, the only ones "Haven't played in a while" offers. */
  libraryTracks: Track[];
  playlists: Playlist[];
  error: string | null;
  onAction: OnAction;
  onSelectPlaylist: (id: string) => void;
  songMenu: SongMenuOptions;
};

export function HomeView({ registerScrollElement, onOpenEntity, selectedSource, onSelectSource, ...props }: AmbraHomeProps & {
  registerScrollElement: (element: HTMLDivElement | null) => void;
  onOpenEntity: (entity: BrowseEntity) => void;
  selectedSource: RecommendationSource;
  onSelectSource: (source: RecommendationSource) => void;
}) {
  const connected = useServiceStatus();
  const source = selectedSource !== "ambra" && connected?.[selectedSource] ? selectedSource : "ambra";
  useEffect(() => {
    if (connected && selectedSource !== source) onSelectSource(source);
  }, [connected, selectedSource, source, onSelectSource]);

  return (
    <div className="libraryView homeView smoothScroll" ref={registerScrollElement}>
      <header className="homeHeader">
        <h1 className="libraryTitle uiPageTitle">Home</h1>
        <Dropdown label="Recommendation source" className="homeSource" value={source} onChange={onSelectSource}
          options={playlistSources.filter(value => value === "ambra" || connected?.[value])
            .map(value => ({ value, label: sourceNames[value], icon: value === "ambra" ? "/ambraIcon.svg" : `/${value}.svg` }))} />
      </header>
      {source === "ambra" ? <AmbraHome {...props} onOpenEntity={onOpenEntity} /> : (
        <ProviderHome key={source} provider={source} onOpenEntity={onOpenEntity} />
      )}
    </div>
  );
}

function AmbraHome({ entries, tracks, libraryTracks, playlists, error, onAction, onSelectPlaylist, onOpenEntity, songMenu }: AmbraHomeProps & {
  onOpenEntity: (entity: BrowseEntity) => void;
}) {
  const discover = useDiscover(entries);
  const tracksById = useMemo(
    () => new Map(tracks.map((track) => [track.globalId, track])),
    [tracks],
  );
  const cutoff = Date.now() - monthMs;
  const ordered = useMemo(
    () => [...entries].sort((a, b) => b.lastPlayedAt - a.lastPlayedAt),
    [entries],
  );
  const resolve = (entry: ListeningEntry) =>
    tracksById.get(entry.track.globalId) ?? entry.track;
  const recent = ordered
    .filter((entry) => entry.lastPlayedAt > cutoff)
    .slice(0, rowLimit)
    .map(resolve);
  const saved = useMemo(
    () => new Set([...libraryTracks.map(track => track.globalId), ...playlists.flatMap(playlist => playlist.trackIds)]),
    [libraryTracks, playlists],
  );
  const older = ordered
    .filter((entry) => entry.lastPlayedAt <= cutoff && saved.has(entry.track.globalId))
    .reverse()
    .slice(0, rowLimit)
    .map(resolve);

  return (
    <>
      {error && (
        <p className="homeError uiMessage" role="alert">
          {error}
        </p>
      )}
      <HomeRow
        title="Recently played"
        empty="Play a song to start your listening history."
        hasItems={recent.length > 0}
      >
        <SongCards tracks={recent} onAction={onAction} onOpenEntity={onOpenEntity} songMenu={songMenu} />
      </HomeRow>
      {playlistSources.map(source => {
        const group = playlists.filter(playlist => (playlist.provider ?? "ambra") === source);
        if (!group.length && (source !== "ambra" || playlists.length)) return null;
        return (
          <HomeRow key={source} title={source === "ambra" ? "Your playlists" : `${recommendationProviders[source]} playlists`}
            empty="Create a playlist in the sidebar or connect a music service."
            hasItems={group.length > 0}>
            {group.map(playlist => {
              const artwork = playlist.trackIds
                .map(id => tracksById.get(id))
                .filter((track): track is Track => Boolean(track))
                .slice(0, 4);
              const count = playlist.trackCount ?? playlist.trackIds.length;
              return (
                <li className="homeCard" key={playlist.id}>
                  <button className="homeCardButton" type="button" onClick={() => onSelectPlaylist(playlist.id)}>
                    <div className="homeArtwork homePlaylistArtwork" aria-hidden="true">
                      {playlist.artwork?.length ? <PlaylistCover artwork={playlist.artwork} /> : artwork.length > 0 ? (
                        <div className="playlistArtworkGrid">
                          {Array.from({ length: 4 }, (_, index) => artwork[index]
                            ? <TrackArtwork key={index} track={artwork[index]} alt="" />
                            : <span key={index} />)}
                        </div>
                      ) : <span className="homePlaylistPlaceholder">♫</span>}
                    </div>
                    <span className="homeCardTitle" data-tooltip={playlist.name} data-tooltip-overflow="">{playlist.name}</span>
                    <span className="homeCardDetail">{count} {count === 1 ? "song" : "songs"}</span>
                  </button>
                </li>
              );
            })}
          </HomeRow>
        );
      })}
      <HomeRow
        title="Haven’t played in a while"
        empty="Saved songs return here after 30 days without a play."
        hasItems={older.length > 0}
      >
        <SongCards tracks={older} onAction={onAction} onOpenEntity={onOpenEntity} songMenu={songMenu} />
      </HomeRow>
      <HomeRow
        title="Discover"
        empty={discover.message}
        hasItems={discover.tracks.length > 0}
        loading={discover.loading}
      >
        <SongCards tracks={discover.tracks} onAction={onAction} onOpenEntity={onOpenEntity} songMenu={songMenu} />
      </HomeRow>
    </>
  );
}
