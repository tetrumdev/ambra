import { TextField } from "../design-system/TextField";
import { Dialog } from "../design-system/Dialog";
import "./Sidebar.css";
import { ProviderIcon } from "./ProviderIcon";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Playlist, Track } from "../types/music.ts";
import { PlaylistActions } from "./PlaylistActions";
import { PlaylistCover } from "./PlaylistCover";
import { TrackArtwork } from "./TrackArtwork";
import type { LibrarySection } from "./LibraryView";
import { librarySections } from "../utils/librarySections";
import { closeDialog, openDialog } from "../utils/dialogs";
import type { PlaylistServiceGroup } from "../hooks/useServicePlaylists";
import { unavailableReason, useServiceAvailability } from "../hooks/useServiceAvailability";
import { visitingFriend } from "../api/serverConnection";
import { musicProviderName } from "../utils/musicProviderName";
import { DownloadRing } from "./DownloadJobs";
import { DropdownChevron } from "../design-system/DropdownChevron";
import { slideDetails } from "../utils/detailsMotion";
import type { PlaylistGroup, SidebarGroup } from "../utils/preferences";
import { LIKED_PLAYLIST_ID } from "../utils/playlistStorage";
import type { StreamingProvider } from "../api/server";
import { findSongs, songAmong, type SongMatch } from "../utils/sidebarSearch";
import { useSidebarSearch } from "../hooks/useSidebarSearch";
import { MatchedText } from "./MatchedText";
import { useListMotion } from "../hooks/useListMotion";
import { useOptimisticOrder, useTrackReorder } from "../hooks/useTrackReorder";
import { whiteArtwork } from "../utils/artworkPlaceholder";
import { fold } from "../utils/trackFilter";

const noop = () => {};

type PlaylistRowsProps = {
  label: string;
  playlists: Playlist[];
  activePlaylistId: string | null;
  /** With the song to show in it, when the search found the playlist by one. */
  onSelectPlaylist: (playlistId: string, songId?: string) => void;
  /** The songs the search found playlists by. */
  songs: ReadonlyMap<string, SongMatch>;
  query: string;
  /** Absent while filtering, since a partial list can't say where hidden playlists go. */
  onReorder?: (ids: string[]) => void;
  scrollRef: RefObject<HTMLElement | null>;
  actions: (playlist: Playlist) => ReactNode;
  artworkTracks?: ReadonlyMap<string, Track>;
  firstRow?: ReactNode;
  children?: ReactNode;
};

const playlistId = (playlist: Playlist) => playlist.id;
const playlistSource = (playlist: Playlist) => playlist.provider ? musicProviderName(playlist.provider) : "AMBRA";

/** Under a playlist or page: the song in it that the search found. */
function SongFound({ match: { track, others }, query }: { match: SongMatch; query: string }) {
  return <span className="sidebarMatch">
    <MatchedText text={`${track.name} · ${track.artist}`} query={query} />{others > 0 && ` · ${others} more`}
  </span>;
}

function SidebarPlaylistCover({ playlist, tracks }: { playlist: Playlist; tracks: ReadonlyMap<string, Track> }) {
  if (playlist.artwork?.length) return <span className="sidebarCover" aria-hidden="true">
    <PlaylistCover artwork={playlist.artwork} loading="lazy" />
  </span>;

  const covers = new Map<string, Track>();
  for (const id of playlist.trackIds) {
    const track = tracks.get(id);
    if (!track || !track.cover || track.cover === whiteArtwork || covers.has(track.cover)) continue;
    covers.set(track.cover, track);
    if (covers.size === 4) break;
  }
  const artwork = [...covers.values()];
  return <span className="sidebarCover" aria-hidden="true">
    {artwork.length === 0 ? <img className="sidebarCoverIcon" src="/album.svg" alt="" draggable={false} />
      : artwork.length === 1 ? <TrackArtwork className="playlistCover" track={artwork[0]} alt="" draggable={false} />
      : <span className="playlistArtworkGrid">
        {Array.from({ length: 4 }, (_, index) => artwork[index]
          ? <TrackArtwork key={index} track={artwork[index]} alt="" draggable={false} />
          : <span key={index} />)}
      </span>}
  </span>;
}

/** Playlist links and actions, with drag reordering for groups that support it. */
function PlaylistRows({ label, playlists: givenPlaylists, activePlaylistId, onSelectPlaylist, onReorder, scrollRef, actions, artworkTracks, firstRow, children, songs, query }: PlaylistRowsProps) {
  const [playlists, reorder] = useOptimisticOrder(givenPlaylists, playlistId, onReorder);
  const ids = useMemo(() => playlists.map(playlist => playlist.id), [playlists]);
  const { draggedTrackId, suppressClick, onPointerDown } = useTrackReorder(ids, reorder, noop, scrollRef);
  const list = useRef<HTMLElement>(null);
  useListMotion(() => list.current, ids, query ? null : "", draggedTrackId);
  return <nav ref={list} className={artworkTracks ? "sidebarArtworkRows" : "sidebarLibrarySections sidebarPlaylistItems"} aria-label={label}>
    {firstRow}
    {playlists.map((playlist, index) => {
      const song = songs.get(playlist.id);
      return <div key={playlist.id} className="sidebarPlaylistRow" data-track-id={playlist.id}
        data-current={activePlaylistId === playlist.id || undefined}
        data-dragging={draggedTrackId === playlist.id ? "true" : undefined}
        onPointerDown={event => onPointerDown(event, index)}>
        <button
          type="button"
          className={artworkTracks ? "sidebarBtn sidebarLibraryButton sidebarPlaylistName sidebarArtworkButton" : "sidebarBtn sidebarLibraryButton sidebarPlaylistName"}
          data-drag-handle={artworkTracks ? undefined : ""}
          data-tooltip={artworkTracks ? undefined : playlist.name}
          data-tooltip-overflow={artworkTracks ? undefined : ""}
          onClick={event => {
            if (event.detail === 0 || !suppressClick.current) onSelectPlaylist(playlist.id, song?.track.globalId);
          }}
          data-song-match={song ? "" : undefined}
          aria-current={activePlaylistId === playlist.id ? "page" : undefined}
        >
          {artworkTracks ? <>
            <SidebarPlaylistCover playlist={playlist} tracks={artworkTracks} />
            <span className="sidebarArtworkText">
              <span className="sidebarArtworkName" data-tooltip={playlist.name} data-tooltip-overflow="">{playlist.name}</span>
              {song ? <SongFound match={song} query={query} /> : <span className="sidebarArtworkSource">{playlistSource(playlist)}</span>}
            </span>
          </> : song ? <span className="sidebarArtworkText">
            <span className="sidebarMatchName">{playlist.name}</span>
            <SongFound match={song} query={query} />
          </span> : playlist.name}
        </button>
        {actions(playlist)}
      </div>;
    })}
    {children}
  </nav>;
}

type SidebarProps = {
  onOpenHome: () => void;
  isHomeActive: boolean;
  onOpenSettings: () => void;
  isSettingsActive: boolean;
  activeLibrarySection: LibrarySection | null;
  activePlaylistId: string | null;
  onOpenLibrarySection: (section: LibrarySection, songId?: string) => void;
  /** Every song known here, which searching looks for playlists by. */
  tracks: Track[];
  /** The songs on the library's own song pages. */
  sectionTracks: Partial<Record<LibrarySection, Track[]>>;
  /** The search opened: playlists not loaded yet are needed for it. */
  onSearch: () => void;
  onCreatePlaylist: (name: string) => string | null;
  playlists: Playlist[];
  onSelectPlaylist: (playlistId: string, songId?: string) => void;
  onRenamePlaylist: (id: string, name: string) => boolean | Promise<boolean>;
  onDuplicatePlaylist: (playlist: Playlist) => void;
  onDeletePlaylist: (id: string) => boolean | Promise<boolean>;
  serviceGroups: PlaylistServiceGroup[];
  artworkLibrary?: { playlists: Playlist[]; tracks: Track[] };
  servicePlaylistVisibility: Partial<Record<StreamingProvider, boolean>>;
  playlistGroups: Partial<Record<SidebarGroup, boolean>>;
  onTogglePlaylistGroup: (group: SidebarGroup, expanded: boolean) => void;
  onReorderPlaylists: (group: PlaylistGroup, ids: string[]) => void;
};

export function Sidebar({
  onOpenHome,
  isHomeActive,
  onOpenSettings,
  isSettingsActive,
  activeLibrarySection,
  activePlaylistId,
  onOpenLibrarySection,
  tracks,
  sectionTracks,
  onSearch,
  onCreatePlaylist,
  playlists,
  onSelectPlaylist,
  onRenamePlaylist,
  onDuplicatePlaylist,
  onDeletePlaylist,
  serviceGroups,
  artworkLibrary,
  servicePlaylistVisibility,
  playlistGroups,
  onTogglePlaylistGroup,
  onReorderPlaylists,
}: SidebarProps) {
  const [isCreatingPlaylist, setIsCreatingPlaylist] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [createError, setCreateError] = useState(false);
  const createDialog = useRef<HTMLDialogElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Narrows the sidebar to the playlists and pages of that name, or with a song or artist of that name in them.
  const { query, field, onKeyDown } = useSidebarSearch({
    root: sidebarRef, placeholder: "Search", label: "Search playlists and the songs in them", onSummon: onSearch,
    openBest: () => {
      // A playlist of that name first, then one with the song, then whatever page is left.
      const find = (selector: string) => sidebarRef.current?.querySelector<HTMLElement>(selector);
      (find(".sidebarPlaylistName:not([data-song-match])") ?? find(".sidebarPlaylistName") ?? find("#libraryContainer .sidebarBtn"))?.click();
    },
  });
  const matches = (text: string) => !query || fold(text).includes(fold(query));
  const found = useMemo(() => findSongs(query, tracks), [query, tracks]);
  const songs = new Map<string, SongMatch>();
  const filterPlaylists = (group: string, items: Playlist[]) => matches(group) ? items : items.filter(playlist => {
    if (matches(playlist.name)) return true;
    const song = songAmong(playlist.trackIds, found);
    if (song) songs.set(playlist.id, song);
    return song !== null;
  });
  // Liked Songs sits in My Library, which a friend's library doesn't show.
  const liked = visitingFriend() ? undefined : playlists.find(playlist => playlist.id === LIKED_PLAYLIST_ID);
  const listedPlaylists = useMemo(() => liked ? playlists.filter(playlist => playlist !== liked) : playlists, [playlists, liked]);
  const ambraPlaylists = filterPlaylists("AMBRA", listedPlaylists);
  const libraryTracks = artworkLibrary?.tracks;
  const artworkTracks = useMemo(() => libraryTracks
    ? new Map(libraryTracks.map(track => [track.globalId, track]))
    : undefined, [libraryTracks]);
  const visibleArtworkPlaylists = query
    ? artworkLibrary?.playlists.filter(playlist => filterPlaylists(playlistSource(playlist), [playlist]).length > 0)
    : artworkLibrary?.playlists;

  /** The song a library page is found by, when not by its own name. */
  const sectionSong = (section: LibrarySection, label: string) => !found.size || matches(label) ? null
    : songAmong(sectionTracks[section]?.map(track => track.globalId) ?? [], found);
  const downloadedSong = artworkLibrary ? sectionSong("downloaded", "Downloads") : null;

  const connected = useServiceAvailability();
  /** Why a service's saved playlists can't be used now. */
  const groupProblem = (provider: StreamingProvider, items: Playlist[]) => items.length ? unavailableReason(`${provider}:`, connected) : undefined;

  const playlistActions = (playlist: Playlist) => {
    const canEdit = !playlist.provider || playlist.editable;
    return <PlaylistActions playlist={playlist} onRename={canEdit ? onRenamePlaylist : undefined}
      onDelete={canEdit ? onDeletePlaylist : undefined}
      actions={[{ label: "Duplicate Playlist", icon: "/duplicate.svg", onSelect: () => onDuplicatePlaylist(playlist) }]} />;
  };

  useEffect(() => {
    if (isCreatingPlaylist) openDialog(createDialog.current);
    else closeDialog(createDialog.current);
  }, [isCreatingPlaylist]);

  function cancelCreatingPlaylist() {
    setIsCreatingPlaylist(false);
    setCreateError(false);
  }

  function beginCreatingPlaylist() {
    setIsCreatingPlaylist(true);
    setNewPlaylistName("New Playlist");
    setCreateError(false);
  }

  return (
    <>
      <div id="sidebarMain" ref={sidebarRef} onKeyDown={onKeyDown}>
        <div id="libraryContainer" ref={scrollRef}>
          {field}
          {matches("Home") && <button
            type="button"
            onClick={onOpenHome}
            className="sidebarBtn sidebarLibraryButton sidebarHomeButton"
            aria-current={isHomeActive ? "page" : undefined}
          >
            Home
          </button>}
          {visibleArtworkPlaylists ? <>
            <hr className="sidebarDivider" />
            <h2 className="sidebarHeading uiSectionLabel">Your Library</h2>
            <PlaylistRows query={query} songs={songs} label="Your Library" playlists={visibleArtworkPlaylists} activePlaylistId={activePlaylistId}
              onSelectPlaylist={onSelectPlaylist} scrollRef={scrollRef} actions={playlistActions} artworkTracks={artworkTracks}
              firstRow={!visitingFriend() && (matches("Downloads") || downloadedSong) && <div className="sidebarPlaylistRow" data-current={activeLibrarySection === "downloaded" || undefined}>
                <button type="button" className="sidebarBtn sidebarLibraryButton sidebarPlaylistName sidebarArtworkButton"
                  onClick={() => onOpenLibrarySection("downloaded", downloadedSong?.track.globalId)}
                  aria-current={activeLibrarySection === "downloaded" ? "page" : undefined}>
                  <span className="sidebarCover" aria-hidden="true">
                    <img className="sidebarCoverIcon" src="/download.svg" alt="" draggable={false} />
                  </span>
                  {downloadedSong ? <span className="sidebarArtworkText">
                    <span className="sidebarArtworkName">Downloads</span>
                    <SongFound match={downloadedSong} query={query} />
                  </span> : <span className="sidebarArtworkName">Downloads</span>}
                  <DownloadRing />
                </button>
              </div>}>
              {query && !matches("Downloads") && !downloadedSong && !visibleArtworkPlaylists.length && (
                <p className="sidebarSyncMessage uiMessage">No matching playlists.</p>
              )}
              {serviceGroups.map(({ provider, playlists, error: failure }) => ({ provider, error: groupProblem(provider, playlists) ?? failure }))
                .map(({ provider, error }) => servicePlaylistVisibility[provider] !== false && error && (
                <p key={provider} className="sidebarSyncMessage uiMessage" role="alert">{musicProviderName(provider)}: {error}</p>
              ))}
            </PlaylistRows>
          </> : <>
            {query && !matches("Home") && <p className="sidebarSyncMessage sidebarNoMatches uiMessage" role="status">No matches.</p>}
            {(() => {
              const sections = visitingFriend() ? [] : librarySections.flatMap(({ id, label }) => {
                const song = sectionSong(id, label);
                const section = { id: id as string, label, song, active: activeLibrarySection === id, open: () => onOpenLibrarySection(id, song?.track.globalId) };
                if (id !== "tracks" || !liked) return [section];
                const likedSong = matches(liked.name) ? null : songAmong(liked.trackIds, found);
                return [section, {
                  id: liked.id, label: liked.name, song: likedSong, active: activePlaylistId === liked.id,
                  open: () => onSelectPlaylist(liked.id, likedSong?.track.globalId),
                }];
              }).filter(({ label, song }) => song || matches("My Library") || matches(label));
              return sections.length > 0 && <details className="sidebarPlaylistGroup playlistDropdown sidebarLibraryGroup" open={query ? true : playlistGroups.library !== false}
                onToggle={event => { if (!query) onTogglePlaylistGroup("library", event.currentTarget.open); }}>
                <summary className="uiSectionLabel" onClick={slideDetails}><DropdownChevron />My Library<DownloadRing /></summary>
                <nav className="sidebarLibrarySections" aria-label="Library sections">
                  {sections.map(({ id, label, song, active, open }) => (
                    <button
                      type="button"
                      className="sidebarBtn sidebarLibraryButton"
                      key={id}
                      onClick={open}
                      aria-current={active ? "page" : undefined}
                    >
                      {song ? <span className="sidebarArtworkText">
                        <span className="sidebarMatchName">{label}</span>
                        <SongFound match={song} query={query} />
                      </span> : label}
                      {id === "downloaded" && <DownloadRing />}
                    </button>
                  ))}
                </nav>
              </details>;
            })()}
            {(ambraPlaylists.length > 0 || serviceGroups.some(group => servicePlaylistVisibility[group.provider] !== false
              && (!query || filterPlaylists(musicProviderName(group.provider), group.playlists).length > 0))) && <>
              <hr className="sidebarDivider" />
              <h2 className="sidebarHeading uiSectionLabel">Playlists</h2>
            </>}
            <div id="playlistContainer">
              {/* While filtering, every group with a match stays open, without changing what's remembered. */}
              {ambraPlaylists.length > 0 && <details className="sidebarPlaylistGroup playlistDropdown" open={query ? true : playlistGroups.ambra !== false}
                onToggle={event => { if (!query) onTogglePlaylistGroup("ambra", event.currentTarget.open); }}>
                <summary onClick={slideDetails}><DropdownChevron /><ProviderIcon provider="local" label="AMBRA" /> ({listedPlaylists.length})</summary>
                <PlaylistRows query={query} songs={songs} label="AMBRA playlists" playlists={ambraPlaylists} activePlaylistId={activePlaylistId} onSelectPlaylist={onSelectPlaylist}
                  onReorder={query ? undefined : ids => onReorderPlaylists("ambra", liked ? [liked.id, ...ids] : ids)} scrollRef={scrollRef}
                  actions={playlistActions} />
              </details>}
              {serviceGroups.map(group => {
                const { provider } = group;
                if (servicePlaylistVisibility[provider] === false) return null;
                const problem = groupProblem(provider, group.playlists);
                const shown = filterPlaylists(musicProviderName(provider), group.playlists);
                if (query && !shown.length) return null;
                return <details className="sidebarPlaylistGroup playlistDropdown" key={provider} data-unavailable={problem ? "true" : undefined} data-tooltip={problem} open={query ? true : playlistGroups[provider] !== false}
                  onToggle={event => { if (!query) onTogglePlaylistGroup(provider, event.currentTarget.open); }}>
                  <summary onClick={slideDetails}><DropdownChevron /><ProviderIcon provider={provider} /> ({group.playlists.length})</summary>
                  <PlaylistRows query={query} songs={songs} label={`${musicProviderName(provider)} playlists`} playlists={shown} activePlaylistId={activePlaylistId} onSelectPlaylist={onSelectPlaylist}
                    onReorder={query ? undefined : ids => onReorderPlaylists(provider, ids)} scrollRef={scrollRef}
                    actions={playlistActions}>
                    {(problem ?? group.error) && <p className="sidebarSyncMessage uiMessage" role={problem ? "status" : "alert"}>{problem ?? group.error}</p>}
                  </PlaylistRows>
                </details>;
              })}
            </div>
          </>}
        </div>
        <div className="sidebarFooter">
          {!visitingFriend() && <button type="button" onClick={beginCreatingPlaylist} id="createPlaylistBtn" aria-label="Create Playlist">Create Playlist</button>}
          <button
            type="button"
            className="sidebarBtn sidebarLibraryButton sidebarSettingsButton"
            onClick={onOpenSettings}
            aria-current={isSettingsActive ? "page" : undefined}
          >
            <img src="/settings.svg" alt="" />
            <span>Settings</span>
          </button>
        </div>
      </div>
      <Dialog
        ref={createDialog}
        className="playlistEditDialog"
        aria-label="Create playlist"
        onDismiss={cancelCreatingPlaylist}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const playlistId = onCreatePlaylist(newPlaylistName);
            if (!playlistId) {
              setCreateError(true);
              return;
            }
            setIsCreatingPlaylist(false);
            setCreateError(false);
            onSelectPlaylist(playlistId);
          }}
        >
          <div className="uiDialogContent">
            <h2 className="uiSectionLabel">New playlist</h2>
            <TextField title
              data-dialog-focus=""
              aria-label="Playlist name"
              value={newPlaylistName}
              onFocus={(event) => event.currentTarget.select()}
              placeholder="Playlist name"
              onChange={(event) => { setNewPlaylistName(event.target.value); setCreateError(false); }}
            />
            {createError && (
              <p role="alert">Couldn’t create the playlist. Try again.</p>
            )}
          </div>
          <div className="playlistEditButtons">
            <button type="button" className="uiButton playlistEditCancel" onClick={cancelCreatingPlaylist}>Cancel</button>
            <button className="uiButton uiButtonPrimary" type="submit" disabled={!newPlaylistName.trim()}>
              Create
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
